/**
 * Reverse Proxy Server — unified OpenAI-compatible API endpoint
 * that routes requests to gateway adapters (IDE + local + relay/API).
 *
 * Endpoints:
 *   POST /v1/chat/completions  — OpenAI-compatible chat (stream/non-stream)
 *   POST /v1/messages          — Anthropic-compatible messages
 *   GET  /v1/models            — Aggregated model list from public adapters
 *   GET  /health               — Health check
 *   GET  /reservoir/stats      — Reservoir cache statistics
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const { getDataHome, getLegacyDataHome } = require('../../utils/dataHome');
const maskToken = require('../../utils/maskToken');
const ensureDir = require('../../utils/mkdirpSync');
const normalizeAuthToken = require('../../utils/normalizeAuthToken');
const parseBoolean = require('../../utils/parseBoolean');

const { resolveProxyCorsOrigin } = require('./corsUtils');
const customerQuotaEnforcer = require('./customerQuotaEnforcer');
const modelRouter = require('./modelRouter');
const protocolConverter = require('./protocolConverter');
const responseSessionStore = require('./responseSessionStore');
const webSearchInterceptor = require('./webSearchInterceptor');
const { PROTOCOLS } = protocolConverter;
const {
  buildRuntimeStatus,
  writeRuntimeStatus: writeRuntimeStatusFiles,
  clearRuntimeStatus: clearRuntimeStatusFiles,
} = require('./proxyRuntimeStatus');
const inboundWire = require('./inboundWire');
const { MANAGED_TOKEN_HASH_PREFIX, hashToken, tokenMatches } = require('./gatewayTokenCrypto');
const { rateLimitPerMinute, createTokenGuard } = require('./gatewayRequestGuard');
const { persistedAuthTokenCandidates, strictAuthSourceError } = require('./proxyAuthSource');

let _server = null;
let _httpServer = null;
let _httpsServer = null;
let _runtime = null;
let _gateway = null;
let _memoryAuthToken = '';
let _memoryManagedTokens = [];
let _authSourceConflict = null;
let _authConflictWarned = false;
let _authConfigWarned = new Set();
const _authConfigCache = new Map();
let _runtimeStartedAt = 0;

const KHY_DIR = getDataHome();
const LEGACY_KHY_DIR = getLegacyDataHome();
const PROXY_AUTH_FILE = path.join(KHY_DIR, 'proxy_server_auth.json');
const LEGACY_PROXY_AUTH_FILE = path.join(LEGACY_KHY_DIR, 'proxy_server_auth.json');
const PROXY_RUNTIME_FILE = path.join(KHY_DIR, 'proxy_server_runtime.json');
const LEGACY_PROXY_RUNTIME_FILE = path.join(LEGACY_KHY_DIR, 'proxy_server_runtime.json');
const PORT_RETRY_LIMIT = 10;
const REQUEST_JOURNAL_FILE = path.join(KHY_DIR, 'gateway_unfinished_requests.jsonl');
const REQUEST_JOURNAL_LIMIT = 1024 * 1024;
const REQUEST_JOURNAL = new Map();
const _tokenGuard = createTokenGuard();
const _gatewayStats = {
  startedAt: Date.now(),
  totalRequests: 0,
  unauthorized: 0,
  rateLimited: 0,
  serverErrors: 0,
};
let _journalWriteQueue = Promise.resolve();
let _journalRecoveryDone = false;
let _statusHeartbeat = null;
let _shutdownRequested = false;
const _bootId = crypto.randomUUID();
process.env.KHY_PROXY_BOOT_ID = _bootId;

function sameDataHome(a, b) {
  try {
    const na = path.resolve(String(a || ''));
    const nb = path.resolve(String(b || ''));
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
  } catch {
    return false;
  }
}

function runtimeIdentity(runtime) {
  if (!runtime || typeof runtime !== 'object') {
    return runtime;
  }
  return { ...runtime, dataHome: KHY_DIR };
}

function getGateway() {
  if (!_gateway) {
    _gateway = require('./aiGateway');
  }
  return _gateway;
}

let _expandModelService;
function getExpandModelService() {
  if (!_expandModelService) {
    _expandModelService = require('../expandModelService');
  }
  return _expandModelService;
}

// ccSwitch 活跃卡片（桌面端「端点与密钥管理」激活的那张卡）→ 网关路由。
// 惰性 require：store 在加载时读 dataHome，探活/列表等不碰卡片的路径不该被它拖住。
let _ccSwitchStore;
function getCcSwitchStore() {
  if (!_ccSwitchStore) {
    try {
      _ccSwitchStore = require('../domain/config/ccSwitch/store');
    } catch {
      _ccSwitchStore = null; // store 不可用 → 无卡片路由，逐字节回退今日行为
    }
  }
  return _ccSwitchStore;
}

let _ccSwitchRouteResolver;
function getCcSwitchRouteResolver() {
  if (!_ccSwitchRouteResolver) {
    try {
      _ccSwitchRouteResolver = require('../domain/config/ccSwitch/routeResolver');
    } catch {
      _ccSwitchRouteResolver = null;
    }
  }
  return _ccSwitchRouteResolver;
}

const PUBLIC_ADAPTERS = [
  'kiro',
  'cursor',
  'claude',
  'codex',
  'trae',
  'warp',
  'vscode',
  'localLLM',
  'ollama',
  'cursor2api',
  'relay_api',
  'api',
];
const ADAPTER_KEY_TO_PREFIX = modelRouter.DEFAULT_ADAPTER_TO_PREFIX;

const LOW_TIER_MODEL_PATTERN = /(mini|lite|flash|haiku|small|7b|8b|3b|1\.5b|nano|tiny)/i;
const _reservoir = new Map();

// 后台低频清理：惰性 TTL 检查之外的兜底，避免过期条目长期驻留内存。
const RESERVOIR_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const _reservoirSweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, item] of _reservoir) {
    if (!item || now > item.expiresAt) {
      _reservoir.delete(key);
    }
  }
}, RESERVOIR_SWEEP_INTERVAL_MS);
if (typeof _reservoirSweepTimer.unref === 'function') {
  _reservoirSweepTimer.unref();
}

function parseList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// 收敛到 utils/mkdirpSync 单一真源(逐字节委托,调用点不变)

function mergeAbortSignals(...signals) {
  const activeSignals = signals.filter(
    (signal) => signal && typeof signal.addEventListener === 'function'
  );
  if (activeSignals.length === 0) {
    return null;
  }
  if (activeSignals.length === 1) {
    return activeSignals[0];
  }

  const merged = new AbortController();
  const cleanup = [];
  const forwardAbort = (source) => {
    if (merged.signal.aborted) {
      return;
    }
    const reason = source && 'reason' in source ? source.reason : undefined;
    try {
      merged.abort(reason);
    } catch {
      merged.abort();
    }
    while (cleanup.length > 0) {
      const detach = cleanup.pop();
      try {
        detach();
      } catch {
        /* ignore */
      }
    }
  };

  for (const signal of activeSignals) {
    if (signal.aborted) {
      forwardAbort(signal);
      break;
    }
    const onAbort = () => forwardAbort(signal);
    signal.addEventListener('abort', onAbort, { once: true });
    cleanup.push(() => signal.removeEventListener('abort', onAbort));
  }

  return merged.signal;
}

/**
 * Repair unpaired tool_use/tool_result blocks in a messages array.
 * Degrades assistant tool_use blocks that lack matching tool_result
 * in the next user message to plain text, preventing Bedrock API errors.
 */
function _repairToolUsePairing(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return messages;
  }
  const repaired = messages.map((m) => ({ ...m }));
  for (let i = 0; i < repaired.length; i++) {
    const msg = repaired[i];
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) {
      continue;
    }
    const toolUseIds = new Set();
    for (const block of msg.content) {
      if (block && block.type === 'tool_use' && block.id) {
        toolUseIds.add(block.id);
      }
    }
    if (toolUseIds.size === 0) {
      continue;
    }
    const next = repaired[i + 1];
    const resultIds = new Set();
    if (next && Array.isArray(next.content)) {
      for (const block of next.content) {
        if (block && block.type === 'tool_result' && block.tool_use_id) {
          resultIds.add(block.tool_use_id);
        }
      }
    }
    let allMatched = true;
    for (const id of toolUseIds) {
      if (!resultIds.has(id)) {
        allMatched = false;
        break;
      }
    }
    if (!allMatched) {
      const textParts = [];
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          const inputStr = block.input ? JSON.stringify(block.input).slice(0, 200) : '';
          textParts.push(
            `[Called tool: ${block.name || 'unknown'}${inputStr ? ` with ${inputStr}` : ''}]`
          );
        }
      }
      repaired[i] = { ...msg, content: textParts.join('\n') || '[assistant response]' };
      if (next && Array.isArray(next.content)) {
        const filtered = next.content.filter(
          (b) => b.type !== 'tool_result' || !toolUseIds.has(b.tool_use_id)
        );
        if (filtered.length === 0) {
          repaired[i + 1] = { ...next, content: '[tool results unavailable]' };
        } else if (filtered.length !== next.content.length) {
          repaired[i + 1] = { ...next, content: filtered };
        }
      }
    }
  }
  return repaired;
}

function shouldExposeRawRelayModels() {
  return parseBoolean(process.env.PROXY_EXPOSE_RAW_RELAY_MODELS, true);
}

// 模型清单出口白名单（2026-12-14）：PROXY_MODEL_ALLOWLIST="api/api:vectide:glm-5.3,..."
// 逗号分隔全量 id；未设置=不过滤。仅作用于 GET /v1/models 列表，不影响路由。
function getModelAllowlist() {
  const raw = String(process.env.PROXY_MODEL_ALLOWLIST || '').trim();
  if (!raw) return null;
  const set = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  return set.size ? set : null;
}

function toPort(raw, fallback = null) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const n = parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n <= 0 || n > 65535) {
    return fallback;
  }
  return n;
}

function loadTlsCredentials(options = {}) {
  const certPem = String(options.tlsCertPem ?? process.env.PROXY_TLS_CERT_PEM ?? '').trim();
  const keyPem = String(options.tlsKeyPem ?? process.env.PROXY_TLS_KEY_PEM ?? '').trim();
  if (certPem && keyPem) {
    return {
      cert: certPem,
      key: keyPem,
      source: 'env-pem',
      certFile: '',
      keyFile: '',
    };
  }

  const certFile = String(options.tlsCertFile ?? process.env.PROXY_TLS_CERT_FILE ?? '').trim();
  const keyFile = String(options.tlsKeyFile ?? process.env.PROXY_TLS_KEY_FILE ?? '').trim();
  if (certFile || keyFile) {
    if (!certFile || !keyFile) {
      throw new Error('HTTPS 需要同时提供证书与私钥：PROXY_TLS_CERT_FILE + PROXY_TLS_KEY_FILE');
    }
    if (!fs.existsSync(certFile)) {
      throw new Error(`HTTPS 证书文件不存在: ${certFile}`);
    }
    if (!fs.existsSync(keyFile)) {
      throw new Error(`HTTPS 私钥文件不存在: ${keyFile}`);
    }
    return {
      cert: fs.readFileSync(certFile, 'utf8'),
      key: fs.readFileSync(keyFile, 'utf8'),
      source: 'file',
      certFile,
      keyFile,
    };
  }

  return null;
}

const RUNTIME_STATUS_FILES = [PROXY_RUNTIME_FILE, LEGACY_PROXY_RUNTIME_FILE];

function writeRuntimeStatus(runtime) {
  writeRuntimeStatusFiles(runtime, RUNTIME_STATUS_FILES, _runtimeStartedAt);
}

function clearRuntimeStatus() {
  clearRuntimeStatusFiles(RUNTIME_STATUS_FILES);
  if (_statusHeartbeat) {
    clearInterval(_statusHeartbeat);
    _statusHeartbeat = null;
  }
}

function resolvePrimaryAuthTokenForShutdown() {
  return resolvePrimaryAuthToken().token;
}

function startRuntimeHeartbeat() {
  if (_statusHeartbeat) clearInterval(_statusHeartbeat);
  _statusHeartbeat = setInterval(() => {
    if (_runtime && !_shutdownRequested) writeRuntimeStatus(_runtime);
  }, 15_000);
  if (_statusHeartbeat.unref) _statusHeartbeat.unref();
}

function cloneStartConfig(config = {}) {
  return {
    host: config.host || '127.0.0.1',
    http: {
      enabled: config.http?.enabled === true,
      port: config.http?.enabled ? config.http.port : null,
    },
    https: {
      enabled: config.https?.enabled === true,
      port: config.https?.enabled ? config.https.port : null,
      cert: config.https?.cert || '',
      key: config.https?.key || '',
      certSource: config.https?.certSource || '',
      certFile: config.https?.certFile || '',
      keyFile: config.https?.keyFile || '',
    },
  };
}

function bumpStartConfigPorts(config = {}, step = 1) {
  const next = cloneStartConfig(config);
  if (next.http.enabled && Number.isFinite(next.http.port)) {
    next.http.port = Math.min(next.http.port + step, 65535);
  }
  if (next.https.enabled && Number.isFinite(next.https.port)) {
    next.https.port = Math.min(next.https.port + step, 65535);
  }
  return next;
}

function resolveStartConfig(portOrOptions = null) {
  const options =
    portOrOptions && typeof portOrOptions === 'object'
      ? { ...portOrOptions }
      : { port: portOrOptions };

  const host = String(options.host || process.env.PROXY_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const basePort = toPort(options.port, toPort(process.env.PROXY_PORT, 9100)) || 9100;

  const httpsOnly = parseBoolean(
    options.httpsOnly ?? options.https_only ?? process.env.PROXY_HTTPS_ONLY,
    false
  );
  let httpsEnabled = parseBoolean(options.https ?? process.env.PROXY_ENABLE_HTTPS, false);
  if (options.tlsCertFile || options.tlsKeyFile || options.tlsCertPem || options.tlsKeyPem) {
    httpsEnabled = true;
  }
  if (httpsOnly) {
    httpsEnabled = true;
  }

  let httpEnabled = parseBoolean(options.http ?? process.env.PROXY_ENABLE_HTTP, true);
  if (httpsOnly) {
    httpEnabled = false;
  }

  if (!httpEnabled && !httpsEnabled) {
    throw new Error('HTTP 与 HTTPS 不能同时禁用');
  }

  // Safe default: a local protocol bridge must not be exposed to the LAN by
  // accident. Non-loopback binding requires an explicit opt-in AND TLS.
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (!loopbackHosts.has(host.toLowerCase())) {
    const allowNonLocal = parseBoolean(process.env.KHY_PROXY_ALLOW_NONLOCAL, false);
    if (!allowNonLocal || !httpsEnabled) {
      throw new Error(
        'Safe default: the proxy binds loopback only (127.0.0.1). ' +
          'Set KHY_PROXY_ALLOW_NONLOCAL=1 together with HTTPS to expose it on the LAN.'
      );
    }
  }

  const httpPort = httpEnabled ? toPort(options.httpPort, basePort) : null;
  const httpsPort = httpsEnabled
    ? toPort(
        options.httpsPort,
        toPort(
          process.env.PROXY_HTTPS_PORT,
          httpsOnly ? basePort : httpEnabled ? Math.min(basePort + 1, 65535) : basePort
        )
      )
    : null;

  if (httpEnabled && !httpPort) {
    throw new Error('HTTP 端口无效');
  }
  if (httpsEnabled && !httpsPort) {
    throw new Error('HTTPS 端口无效');
  }
  if (httpEnabled && httpsEnabled && httpPort === httpsPort) {
    throw new Error(`HTTP 与 HTTPS 端口冲突: ${httpPort}`);
  }

  let tls = null;
  if (httpsEnabled) {
    tls = loadTlsCredentials(options);
    if (!tls) {
      throw new Error(
        'HTTPS 已启用，但未配置证书。请设置 PROXY_TLS_CERT_FILE/PROXY_TLS_KEY_FILE 或 PROXY_TLS_CERT_PEM/PROXY_TLS_KEY_PEM'
      );
    }
  }

  return {
    host,
    http: {
      enabled: httpEnabled,
      port: httpPort,
    },
    https: {
      enabled: httpsEnabled,
      port: httpsPort,
      cert: tls?.cert || '',
      key: tls?.key || '',
      certSource: tls?.source || '',
      certFile: tls?.certFile || '',
      keyFile: tls?.keyFile || '',
    },
  };
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }
    try {
      server.close(resolve);
      try {
        server.closeIdleConnections?.();
      } catch {
        /* unsupported on older runtimes */
      }
    } catch {
      resolve();
    }
  });
}

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function generateAuthToken() {
  return `khy-${crypto.randomBytes(24).toString('hex')}`;
}

// 收敛到 utils/maskToken 单一真源(逐字节委托,调用点不变)

function normalizeTokenId(raw, fallback = '') {
  const id = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  return id || fallback;
}

function generateTokenId(existing = new Set()) {
  for (let i = 0; i < 10; i += 1) {
    const id = `tk_${crypto.randomBytes(4).toString('hex')}`;
    if (!existing.has(id)) {
      return id;
    }
  }
  return `tk_${Date.now().toString(36)}`;
}

function normalizeIdArray(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((item) => String(item || '').trim()).filter(Boolean))];
}

function normalizeManagedTokens(rawTokens) {
  const rows = Array.isArray(rawTokens) ? rawTokens : [];
  const usedIds = new Set();
  const now = new Date().toISOString();
  const out = [];

  for (const row of rows) {
    const legacyToken = normalizeAuthToken(row?.token, { allowEmpty: true });
    const tokenHash = String(row?.tokenHash || '')
      .trim()
      .toLowerCase()
      .replace(/^sha256:/, '');
    const effectiveHash = /^[a-f0-9]{64}$/.test(tokenHash)
      ? tokenHash
      : legacyToken
        ? hashToken(legacyToken)
        : '';
    if (!effectiveHash) {
      continue;
    }

    let id = normalizeTokenId(row?.id);
    if (!id || usedIds.has(id)) {
      id = generateTokenId(usedIds);
    }
    usedIds.add(id);

    const label = String(row?.label || row?.name || '')
      .trim()
      .slice(0, 120);
    const enabled = row?.enabled !== false;
    out.push({
      id,
      label,
      tokenHash: effectiveHash,
      tokenMasked: String(row?.tokenMasked || (legacyToken ? maskToken(legacyToken) : '')).trim(),
      enabled,
      profileIds: normalizeIdArray(row?.profileIds),
      familyIds: normalizeIdArray(row?.familyIds),
      createdAt: row?.createdAt || now,
      updatedAt: row?.updatedAt || row?.createdAt || now,
    });
  }

  return out;
}

function toManagedTokenView(item) {
  const hash = String(item.tokenHash || '');
  return {
    id: item.id,
    label: item.label || '',
    enabled: item.enabled !== false,
    profileIds: normalizeIdArray(item.profileIds),
    familyIds: normalizeIdArray(item.familyIds),
    tokenMasked: item.tokenMasked || (hash ? `sha256:${hash.slice(0, 6)}…${hash.slice(-4)}` : ''),
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
  };
}

function findManagedTokenByPresented(rawTokens, presented) {
  const wanted = hashToken(presented);
  let found = null;
  for (const row of normalizeManagedTokens(rawTokens)) {
    if (crypto.timingSafeEqual(Buffer.from(String(row.tokenHash)), Buffer.from(wanted))) {
      found = row;
    }
  }
  return found;
}

function loadAuthConfig() {
  const candidates = [PROXY_AUTH_FILE, LEGACY_PROXY_AUTH_FILE];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) {
        continue;
      }
      const stat = fs.statSync(filePath);
      const cached = _authConfigCache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.value;
      }
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const rawManaged = Array.isArray(raw.managedTokens) ? raw.managedTokens : [];
      const needsMigration = rawManaged.some((row) => row && row.token && !row.tokenHash);
      const value = {
        authToken: normalizeAuthToken(raw.authToken, { allowEmpty: true }),
        managedTokens: normalizeManagedTokens(raw.managedTokens),
        updatedAt: raw.updatedAt || null,
      };
      _authConfigCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value });
      if (needsMigration) {
        try {
          const migrated = {
            ...raw,
            managedTokens: value.managedTokens,
            updatedAt: new Date().toISOString(),
          };
          fs.writeFileSync(filePath, JSON.stringify(migrated, null, 2), 'utf-8');
          restrictSecretFile(filePath);
          const after = fs.statSync(filePath);
          _authConfigCache.set(filePath, { mtimeMs: after.mtimeMs, size: after.size, value });
        } catch {
          /* keep the in-memory hashed view even if the one-time rewrite fails */
        }
      }
      return value;
    } catch (err) {
      if (!_authConfigWarned.has(filePath)) {
        _authConfigWarned.add(filePath);
        console.warn(
          `[Proxy] Ignoring unreadable auth config ${filePath}: ${String(err && err.message ? err.message : err).slice(0, 160)}`
        );
      }
      // try next file
    }
  }
  return {
    authToken: _memoryAuthToken || '',
    managedTokens: normalizeManagedTokens(_memoryManagedTokens),
  };
}

/**
 * Best-effort hardening of the auth file. The token is a bearer credential:
 * keep it owner-only (POSIX mode; Windows ACL when icacls is available).
 *
 * @param {string} filePath
 */
function restrictSecretFile(filePath) {
  let ok = true;
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    ok = false;
  }
  if (process.platform !== 'win32') {
    return ok;
  }
  try {
    const user = process.env.USERNAME || process.env.USER || '';
    if (!user) {
      return false;
    }
    require('child_process').execFileSync(
      'icacls',
      [filePath, '/inheritance:r', '/grant:r', `${user}:F`],
      { stdio: 'ignore', windowsHide: true, timeout: 5000 }
    );
    return true;
  } catch {
    return false;
  }
}

function saveAuthConfig(next = {}) {
  const current = loadAuthConfig();
  const authToken = normalizeAuthToken(
    next.authToken !== undefined ? next.authToken : current.authToken,
    { allowEmpty: true }
  );
  const merged = {
    ...current,
    ...next,
    authToken,
    managedTokens: normalizeManagedTokens(
      next.managedTokens !== undefined ? next.managedTokens : current.managedTokens
    ),
    updatedAt: new Date().toISOString(),
  };
  _memoryAuthToken = String(merged.authToken || '');
  _memoryManagedTokens = normalizeManagedTokens(merged.managedTokens);
  try {
    ensureDir(path.dirname(PROXY_AUTH_FILE));
    fs.writeFileSync(PROXY_AUTH_FILE, JSON.stringify(merged, null, 2), 'utf-8');
    _authConfigCache.delete(PROXY_AUTH_FILE);
    if (!restrictSecretFile(PROXY_AUTH_FILE) && !_authConfigWarned.has('permissions')) {
      _authConfigWarned.add('permissions');
      console.warn(`[Proxy] Could not tighten permissions on ${PROXY_AUTH_FILE}; the auth token may be readable by other local users.`);
    }
  } catch {
    // Read-only env fallback: keep token for current process lifecycle.
    _memoryAuthToken = String(merged.authToken || '');
    _memoryManagedTokens = normalizeManagedTokens(merged.managedTokens);
  }
  return merged;
}

function resolvePrimaryAuthToken(options = {}) {
  const strict = options.strict === true;
  const envToken = normalizeAuthToken(process.env.PROXY_AUTH_TOKEN, { allowEmpty: true });
  const cfg = loadAuthConfig();
  const sourceHint = String(process.env.KHY_PROXY_TOKEN_SOURCE || '')
    .trim()
    .toLowerCase();
  const candidates = persistedAuthTokenCandidates([PROXY_AUTH_FILE, LEGACY_PROXY_AUTH_FILE]);
  const persistedTokens = [...new Set(candidates.map((c) => c.token))];

  if (strict) {
    const error = strictAuthSourceError({ envToken, sourceHint, persistedTokens, candidates });
    if (error) throw new Error(error);
  }

  const preferPersisted = sourceHint === 'persisted';

  if (envToken && !(preferPersisted && cfg.authToken)) {
    process.env.PROXY_AUTH_TOKEN = envToken;
    if (cfg.authToken && cfg.authToken !== envToken) {
      _authSourceConflict = {
        active: 'env',
        envTokenMasked: maskToken(envToken),
        persistedTokenMasked: maskToken(cfg.authToken),
      };
      if (!_authConflictWarned) {
        _authConflictWarned = true;
        console.warn(
          '[Proxy] PROXY_AUTH_TOKEN differs from the persisted auth token; clients using the persisted token will get 401. ' +
            'Unset PROXY_AUTH_TOKEN, or set KHY_PROXY_TOKEN_SOURCE=persisted to use the saved token.'
        );
      }
    } else {
      _authSourceConflict = null;
    }
    return { token: envToken, source: 'env', generated: false };
  }

  if (cfg.authToken) {
    _authSourceConflict = envToken
      ? {
          active: 'persisted',
          envTokenMasked: maskToken(envToken),
          persistedTokenMasked: maskToken(cfg.authToken),
        }
      : null;
    return { token: cfg.authToken, source: 'persisted', generated: false };
  }

  const generated = generateAuthToken();
  saveAuthConfig({ authToken: generated });
  _authSourceConflict = null;
  return { token: generated, source: 'generated', generated: true };
}

function setAuthToken(rawToken) {
  const token = normalizeAuthToken(rawToken, { allowEmpty: false });
  if (!token) {
    throw new Error('token 不能为空');
  }
  saveAuthConfig({ authToken: token });
  return {
    authToken: token,
    authTokenMasked: maskToken(token),
  };
}

function rotateAuthToken() {
  const token = generateAuthToken();
  saveAuthConfig({ authToken: token });
  return {
    authToken: token,
    authTokenMasked: maskToken(token),
  };
}

function getAuthStatus(options = {}) {
  const reveal = options.reveal === true;
  const primary = resolvePrimaryAuthToken({ strict: options.strict === true });
  const cfg = loadAuthConfig();
  const managedTokens = normalizeManagedTokens(cfg.managedTokens);
  const authTokens = buildAuthTokenSet(primary.token, { managedTokens });
  return {
    authToken: reveal ? primary.token : maskToken(primary.token),
    authTokenMasked: maskToken(primary.token),
    tokenRevealed: reveal,
    source: primary.source,
    sourceConflict: _authSourceConflict,
    dataHome: KHY_DIR,
    generated: primary.generated,
    tokenCount: authTokens.size,
    managedTokenCount: managedTokens.length,
    managedTokenEnabledCount: managedTokens.filter((t) => t.enabled !== false).length,
    managedTokens: managedTokens.map(toManagedTokenView),
  };
}

function buildAuthTokenSet(primaryToken, { managedTokens = [] } = {}) {
  const tokens = new Set();
  const primary = normalizeAuthToken(primaryToken, { allowEmpty: true });
  if (primary) {
    tokens.add(primary);
  }
  for (const t of parseList(process.env.PROXY_AUTH_TOKENS)) {
    const n = normalizeAuthToken(t, { allowEmpty: true });
    if (n) {
      tokens.add(n);
    }
  }
  for (const row of normalizeManagedTokens(managedTokens)) {
    if (row.enabled === false) {
      continue;
    }
    if (row.tokenHash) {
      tokens.add(`${MANAGED_TOKEN_HASH_PREFIX}${row.tokenHash}`);
    }
  }
  return tokens;
}

function listManagedTokens() {
  const cfg = loadAuthConfig();
  const rows = normalizeManagedTokens(cfg.managedTokens);
  return rows.map(toManagedTokenView);
}

function createManagedToken({ label = '', token = '', enabled = true, profileIds = [], familyIds = [] } = {}) {
  const cfg = loadAuthConfig();
  const rows = normalizeManagedTokens(cfg.managedTokens);
  const used = new Set(rows.map((r) => r.id));
  const createdToken = normalizeAuthToken(token, { allowEmpty: true }) || generateAuthToken();
  const entry = {
    id: generateTokenId(used),
    label: String(label || '')
      .trim()
      .slice(0, 120),
    tokenHash: hashToken(createdToken),
    tokenMasked: maskToken(createdToken),
    enabled: enabled !== false,
    profileIds: normalizeIdArray(profileIds),
    familyIds: normalizeIdArray(familyIds),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  rows.push(entry);
  saveAuthConfig({ managedTokens: rows });
  return {
    ...toManagedTokenView(entry),
    token: createdToken,
  };
}

function setManagedTokenEnabled(tokenId, enabled) {
  const id = normalizeTokenId(tokenId);
  if (!id) {
    throw new Error('token id 不能为空');
  }
  const cfg = loadAuthConfig();
  const rows = normalizeManagedTokens(cfg.managedTokens);
  const idx = rows.findIndex((r) => r.id === id);
  if (idx < 0) {
    throw new Error(`未找到 token: ${tokenId}`);
  }
  rows[idx] = {
    ...rows[idx],
    enabled: enabled !== false,
    updatedAt: new Date().toISOString(),
  };
  saveAuthConfig({ managedTokens: rows });
  return toManagedTokenView(rows[idx]);
}

function deleteManagedToken(tokenId) {
  const id = normalizeTokenId(tokenId);
  if (!id) {
    throw new Error('token id 不能为空');
  }
  const cfg = loadAuthConfig();
  const rows = normalizeManagedTokens(cfg.managedTokens);
  const idx = rows.findIndex((r) => r.id === id);
  if (idx < 0) {
    throw new Error(`未找到 token: ${tokenId}`);
  }
  const removed = rows[idx];
  rows.splice(idx, 1);
  saveAuthConfig({ managedTokens: rows });
  return toManagedTokenView(removed);
}

function rotateManagedToken(tokenId, nextToken = '') {
  const id = normalizeTokenId(tokenId);
  if (!id) {
    throw new Error('token id 不能为空');
  }
  const cfg = loadAuthConfig();
  const rows = normalizeManagedTokens(cfg.managedTokens);
  const idx = rows.findIndex((r) => r.id === id);
  if (idx < 0) {
    throw new Error(`未找到 token: ${tokenId}`);
  }
  const token = normalizeAuthToken(nextToken, { allowEmpty: true }) || generateAuthToken();
  rows[idx] = {
    ...rows[idx],
    tokenHash: hashToken(token),
    tokenMasked: maskToken(token),
    updatedAt: new Date().toISOString(),
  };
  saveAuthConfig({ managedTokens: rows });
  return {
    ...toManagedTokenView(rows[idx]),
    token,
  };
}

function normalizeText(input) {
  return String(input || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isLowTierRoute(route, options) {
  const adapter = String(route?.adapterKey || '').toLowerCase();
  if (adapter === 'localllm' || adapter === 'ollama') {
    return true;
  }
  const model = String(options?.model || route?.modelId || '').toLowerCase();
  return LOW_TIER_MODEL_PATTERN.test(model);
}

function optimizeLowTier(route, prompt, options) {
  if (!isLowTierRoute(route, options)) {
    return { prompt, options };
  }

  const maxChars = Math.max(
    2000,
    parseInt(process.env.PROXY_LOW_MODEL_MAX_CHARS || '12000', 10) || 12000
  );
  const cleanedMessages = Array.isArray(options.messages)
    ? options.messages
        .map((m) => ({ ...m, content: normalizeText(m.content) }))
        .filter((m) => m.content.length > 0)
    : [];

  let total = cleanedMessages.reduce((sum, m) => sum + m.content.length, 0);
  if (total > maxChars && cleanedMessages.length > 1) {
    // Keep latest messages for smaller models.
    const kept = [];
    for (let i = cleanedMessages.length - 1; i >= 0; i--) {
      const msg = cleanedMessages[i];
      if (msg.content.length > maxChars && kept.length === 0) {
        kept.unshift({ ...msg, content: msg.content.slice(-maxChars) });
        total = maxChars;
        break;
      }
      if (total > maxChars) {
        total -= msg.content.length;
        continue;
      }
      kept.unshift(msg);
    }
    cleanedMessages.length = 0;
    cleanedMessages.push(...kept);
  }

  const system = normalizeText(options.system || '');
  const nextPrompt = normalizeText(
    [system ? `System: ${system}` : '', ...cleanedMessages.map((m) => `${m.role}: ${m.content}`)]
      .filter(Boolean)
      .join('\n')
  );

  return {
    prompt: nextPrompt || prompt,
    options: {
      ...options,
      system: system || undefined,
      messages: cleanedMessages,
      // 输出上限：防止小模型中途截断 tool_call
      maxTokens: Math.min(
        options.maxTokens || 4096,
        parseInt(process.env.PROXY_LOW_TIER_MAX_TOKENS, 10) || 4096
      ),
      _isLowTierModel: true,
    },
  };
}

function getReservoirConfig() {
  return {
    enabled: process.env.PROXY_RESERVOIR_ENABLED !== 'false',
    ttlMs: Math.max(1000, parseInt(process.env.PROXY_RESERVOIR_TTL_MS || '300000', 10) || 300000),
    maxEntries: Math.max(50, parseInt(process.env.PROXY_RESERVOIR_MAX_ENTRIES || '500', 10) || 500),
  };
}

function makeReservoirKey(kind, route, prompt, options) {
  return JSON.stringify({
    k: kind,
    a: route?.adapterKey || 'auto',
    m: options?.model || '',
    t: options?.temperature ?? null,
    n: options?.maxTokens ?? null,
    s: options?.system || '',
    x: options?.messages || [],
    p: prompt || '',
  });
}

function reservoirGet(key) {
  const cfg = getReservoirConfig();
  if (!cfg.enabled) {
    return null;
  }

  const item = _reservoir.get(key);
  if (!item) {
    return null;
  }
  if (Date.now() > item.expiresAt) {
    _reservoir.delete(key);
    return null;
  }
  return item.value;
}

function reservoirSet(key, value) {
  const cfg = getReservoirConfig();
  if (!cfg.enabled) {
    return;
  }

  _reservoir.set(key, {
    value,
    expiresAt: Date.now() + cfg.ttlMs,
  });

  if (_reservoir.size > cfg.maxEntries) {
    const overflow = _reservoir.size - cfg.maxEntries;
    let i = 0;
    for (const k of _reservoir.keys()) {
      _reservoir.delete(k);
      i += 1;
      if (i >= overflow) {
        break;
      }
    }
  }
}

// (Batch 5 清理:reservoirGetDegraded / withFallbackMeta / extractOpenAIContent / sanitizeIpHeaders
// 四个本地函数全仓零引用、未导出,已删除;函数声明无顶层副作用,删除不改变任何行为。)

// normalizeModelId 已收敛至 gateway/_modelIdParse.js(Batch 2 纯函数原子层);
// 保留本地常量名,调用点逐字节不变。
const normalizeModelId = require('./_modelIdParse').normalizeModelIdTrimQuotes;

/**
 * Parse request body as JSON.
 * 请求体设硬上限，防止异常/恶意客户端无限累积导致 OOM/DoS。
 */
const MAX_BODY_BYTES = (() => {
  const configured = Number(process.env.KHY_GATEWAY_MAX_BODY_BYTES);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 50 * 1024 * 1024;
})(); // default 50MB, overridable via KHY_GATEWAY_MAX_BODY_BYTES

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      req.resume();
      reject(err);
      return;
    }
    let data = '';
    let received = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) {
        return;
      } // 已超限：继续排空但不再累积
      received += Buffer.byteLength(chunk);
      if (received > MAX_BODY_BYTES) {
        tooLarge = true;
        data = '';
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (tooLarge) {
        return;
      }
      try {
        const parsed = JSON.parse(data);
        req.body = parsed;
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Send JSON response.
 */
function sendJson(res, status, data, origin, extraHeaders) {
  const body = JSON.stringify(data);
  const corsOrigin = typeof origin === 'string' && origin ? origin : 'null';
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': corsOrigin,
    Vary: 'Origin',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
  });
  res.end(body);
}

/**
 * 模型身份响应头：每次模型响应都必须带 x-khy-alias / x-khy-resolved-model，
 * 发生替换/故障转移时带 x-khy-failover-from（阶段 3 的「已从 X 切换到 Y」同源）。
 */
function _identityHeaders({ requestedModel, route, result } = {}) {
  try {
    const mi = require('./modelIdentity');
    const meta = (route && route.metadata) || {};
    const raw = mi.responseIdentity({
      requestedModel: requestedModel || meta.requestedModel || (route && route.modelId) || '',
      routeModel: route && route.modelId,
      servedModel: result && result.model,
      adapterType: (result && result.actualAdapter) || (route && route.adapterKey),
      provider: route && route.apiPoolProvider,
    });
    if (!raw || !raw.alias) return {};
    const safe = (v) => String(v || '').replace(/[^\x20-\x7E]/g, '').slice(0, 256);
    const headers = {
      'x-khy-alias': safe(raw.alias),
      'x-khy-resolved-model': safe(raw.resolvedModel),
      'Access-Control-Expose-Headers': 'x-khy-resolved-model, x-khy-alias, x-khy-failover-from',
    };
    if (raw.failoverFrom) headers['x-khy-failover-from'] = safe(raw.failoverFrom);
    return headers;
  } catch {
    return {};
  }
}

const KHY_EXPAND_IDENTITY_HEADERS = Object.freeze({
  'x-khy-alias': 'khy-expand',
  'x-khy-resolved-model': 'khy-expand',
});

/**
 * Extract base64 data URLs from message content blocks and return
 * an array of { base64, mimeType } objects suitable for gateway
 * generateOptions.images.  Only image_url blocks are collected; text
 * blocks are silently skipped.
 */
function extractImagesFromMessages(messages) {
  if (!Array.isArray(messages)) {
    return [];
  }
  const images = [];
  for (const msg of messages) {
    const content = msg.content;
    if (typeof content === 'string') {
      continue;
    } // text-only message
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (part && part.type === 'image_url') {
        const url = part.image_url?.url || part.image_url;
        if (typeof url === 'string' && url.startsWith('data:')) {
          const match = url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            images.push({ base64: match[2], mimeType: match[1] });
          }
        }
      }
    }
  }
  return images;
}

function flattenMessageContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      if (part?.text) {
        return String(part.text);
      }
      if (part?.type === 'image_url') {
        return '[image]';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function familyBindingAllowsProfile(binding, profileId) {
  const id = String(profileId || '').trim();
  if (!id) return null;
  if (normalizeIdArray(binding && binding.profileIds).includes(id)) return '';

  const familyIds = normalizeIdArray(binding && binding.familyIds);
  if (familyIds.length === 0) return null;
  try {
    const vaultModule = require('../familyVaultRuntime');
    const runtime = typeof vaultModule.getDefaultRuntime === 'function'
      ? vaultModule.getDefaultRuntime()
      : vaultModule;
    const familyId = String(runtime && runtime.familyId ? runtime.familyId : '');
    if (!familyId || !familyIds.includes(familyId)) return null;
    if (!runtime || typeof runtime.getProfile !== 'function' || !runtime.getProfile(id)) return null;
    return familyId;
  } catch {
    // A locked/unavailable vault cannot prove family ownership.
    return null;
  }
}

function familyContextFromReq(req) {
  const body = req && req.body ? req.body : {};
  const headers = (req && req.headers) || {};
  const context = {
    familyId: body.familyId || headers['x-khy-family-id'] || undefined,
    profileId: body.profileId || headers['x-khy-profile-id'] || undefined,
    profileRevision: body.profileRevision || headers['x-khy-profile-revision'] || undefined,
    deviceId: body.deviceId || headers['x-khy-device-id'] || undefined,
    executorNodeId: body.executorNodeId || headers['x-khy-executor-node-id'] || undefined,
    requestId: body.requestId || headers['x-khy-request-id'] || undefined,
  };
  if (context.profileId) {
    const customer = req && req._khyQuotaCustomer;
    const managedToken = req && req._khyManagedToken;
    if (customer) {
      const boundFamilyId = familyBindingAllowsProfile(customer, context.profileId);
      if (boundFamilyId === null) {
        const error = new Error(
          `Forbidden — authenticated token is not bound to family profile ${String(context.profileId)}`
        );
        error.statusCode = 403;
        throw error;
      }
      if (boundFamilyId) context.familyId = boundFamilyId;
    } else if (managedToken) {
      const boundFamilyId = familyBindingAllowsProfile(managedToken, context.profileId);
      if (boundFamilyId === null) {
        const error = new Error(
          `Forbidden — authenticated token is not bound to family profile ${String(context.profileId)}`
        );
        error.statusCode = 403;
        throw error;
      }
      if (boundFamilyId) context.familyId = boundFamilyId;
    }
    // Primary/PROXY_AUTH_TOKENS callers are internal trusted channels and keep
    // the legacy profile behaviour. Managed callers above must prove ownership.
  }
  return context;
}

async function recoverUnfinishedRequests() {
  if (_journalRecoveryDone) return;
  _journalRecoveryDone = true;
  try {
    const stat = await fs.promises.stat(REQUEST_JOURNAL_FILE);
    if (stat.size > REQUEST_JOURNAL_LIMIT) {
      await fs.promises.writeFile(REQUEST_JOURNAL_FILE, '', 'utf-8');
      return;
    }
    const raw = await fs.promises.readFile(REQUEST_JOURNAL_FILE, 'utf-8');
    const rows = raw.split(/\r?\n/).filter(Boolean);
    // A crash can leave a half-written final line without a newline; appending a
    // recovery record straight onto it would merge both into one unparsable line
    // and lose the record we just wrote. Terminate the dangling line first.
    let prefix = raw.length > 0 && !raw.endsWith('\n') ? '\n' : '';
    const unfinished = new Map();
    for (const line of rows) {
      try {
        const row = JSON.parse(line);
        if (!row || !row.requestId) continue;
        // Append-only journal: the latest record per request wins. A completed
        // row (including an earlier recovery record) must clear the request,
        // otherwise every restart would re-recover the same dead request.
        if (row.completed) unfinished.delete(String(row.requestId));
        else unfinished.set(String(row.requestId), row);
      } catch {
        /* ignore a truncated final record */
      }
    }
    for (const row of unfinished.values()) {
      const recovered = {
        requestId: row.requestId,
        model: row.model,
        adapter: row.adapter,
        startedAt: row.startedAt,
        updatedAt: Date.now(),
        emittedChars: Number(row.emittedChars) || 0,
        completed: true,
        state: 'interrupted_after_restart',
        outcome: 'process_restart',
        restartRecovery: '上游流不可续接；请由客户端重试或恢复会话',
      };
      await fs.promises.appendFile(
        REQUEST_JOURNAL_FILE,
        `${prefix}${JSON.stringify(recovered)}\n`,
        'utf-8'
      );
      prefix = '';
    }
  } catch {
    /* no journal yet or unreadable; requests still proceed */
  }
}

function journalRequest(requestId, patch) {
  const row = REQUEST_JOURNAL.get(requestId);
  if (!row) return;
  const now = Date.now();
  Object.assign(row, patch, { updatedAt: now });
  if (patch.state === 'progress' && now - (row.lastJournalAt || 0) < 1000) return;
  row.lastJournalAt = now;
  const snapshot = { ...row };
  delete snapshot.lastJournalAt;
  _journalWriteQueue = _journalWriteQueue
    .then(() => fs.promises.mkdir(path.dirname(REQUEST_JOURNAL_FILE), { recursive: true }))
    .then(async () => {
      try {
        const stat = await fs.promises.stat(REQUEST_JOURNAL_FILE);
        if (stat.size > REQUEST_JOURNAL_LIMIT) await fs.promises.writeFile(REQUEST_JOURNAL_FILE, '', 'utf-8');
      } catch {
        /* first journal entry */
      }
      await fs.promises.appendFile(REQUEST_JOURNAL_FILE, `${JSON.stringify(snapshot)}\n`, 'utf-8');
    })
    .catch(() => {
      /* request journaling is best effort */
    })
    .finally(() => {
      if (_shutdownRequested && REQUEST_JOURNAL.size === 0) clearRuntimeStatus();
    });
  if (patch.completed) REQUEST_JOURNAL.delete(requestId);
}

async function generateByRoute(gw, route, prompt, options) {
  // Peel off the quota-metering context before handing options to the gateway.
  const { quotaCustomer, ...restOptions } = options || {};
  const requestId = String(restOptions.requestId || crypto.randomUUID());
  const journal = {
    requestId,
    model: String(restOptions.model || route?.modelId || 'unknown').slice(0, 120),
    adapter: String(route?.adapterKey || restOptions.preferredAdapter || 'unknown').slice(0, 80),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    emittedChars: 0,
    completed: false,
    restartRecovery: '上游流不可续接；请由客户端重试或恢复会话',
  };
  REQUEST_JOURNAL.set(requestId, journal);
  journalRequest(requestId, { state: 'started' });
  const mergedOptions = {
    ...restOptions,
    preferredAdapter: route?.preferredAdapter || options.preferredAdapter || undefined,
    preferredModel: route?.preferredModel || options.preferredModel || undefined,
    strictPreferred:
      route?.strictPreferred !== undefined ? !!route.strictPreferred : options.strictPreferred,
    // Durable "user explicitly pinned this channel" signal. When true the gateway
    // must never relax strict and cascade into an unselected adapter (e.g. trae);
    // it retries within the chosen channel and otherwise fails with a clear cause.
    userPinnedAdapter: route?.userPinned === true ? true : options.userPinnedAdapter || undefined,
  };
  const onChunk = mergedOptions.onChunk;
  mergedOptions.onChunk = (chunk) => {
    if (chunk?.type === 'text') journal.emittedChars += String(chunk.text || '').length;
    try {
      onChunk?.(chunk);
    } finally {
      journalRequest(requestId, { state: 'progress', emittedChars: journal.emittedChars });
    }
  };
  mergedOptions.requestId = requestId;
  let result;
  try {
    result = await gw.generate(prompt, mergedOptions);
    journalRequest(requestId, { state: 'completed', completed: true, outcome: result?.success ? 'success' : 'failure' });
  } catch (error) {
    journalRequest(requestId, { state: 'interrupted', completed: true, outcome: 'error', errorType: String(error?.name || 'Error').slice(0, 80) });
    throw error;
  }
  // Single accounting point for customer usage (requests/tokens/cost CNY):
  // every proxied generation funnels through here, so no route double-counts.
  if (quotaCustomer && quotaCustomer.id) {
    try {
      customerQuotaEnforcer.recordUsage(quotaCustomer.id, {
        result,
        adapterKey: route?.adapterKey || null,
      });
    } catch {
      /* usage metering must never break the response path */
    }
  }
  return result;
}

/**
 * Normalize a gateway tokenUsage object into canonical usage keys.
 * Returns null when no usage was reported (so fromCanonical can omit it).
 *
 * @param {object|null} usage
 * @returns {{inputTokens:number, outputTokens:number, totalTokens:number}|null}
 */
function toCanonicalUsage(usage) {
  if (!usage) {
    return null;
  }
  const input = Number(usage.inputTokens ?? usage.input_tokens ?? 0) || 0;
  const output = Number(usage.outputTokens ?? usage.output_tokens ?? 0) || 0;
  const total = Number(usage.totalTokens ?? usage.total_tokens) || input + output;
  if (input === 0 && output === 0 && total === 0) {
    return null;
  }
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

/**
 * Persist a completed Responses turn for `previous_response_id` chaining.
 * Stores the full conversation (prior history already prepended into
 * `canonical.messages`, plus the assistant turn just produced) under the
 * session id. A `store:false` request still receives the id but is not saved.
 *
 * @param {object|null} codexSession  { id, store } from handleMultiProtocol, or null
 * @param {Array}  priorMessages      canonical.messages sent to the model
 * @param {string} assistantContent   the assistant's text reply
 * @param {Array|null} assistantToolCalls  [{ id, name, arguments }] or null
 */
/** Best-effort parse of a function_call arguments JSON string → object. */
function parseCodexArgs(args) {
  if (!args) {
    return {};
  }
  if (typeof args === 'object') {
    return args;
  }
  try {
    return JSON.parse(args);
  } catch {
    return { _raw: String(args) };
  }
}

function persistCodexTurn(codexSession, priorMessages, assistantContent, assistantToolCalls) {
  if (!codexSession || !codexSession.store) {
    return;
  }
  try {
    const assistantMsg = {
      role: 'assistant',
      content: assistantContent || '',
      thinking: null,
      toolCalls:
        Array.isArray(assistantToolCalls) && assistantToolCalls.length > 0
          ? assistantToolCalls
          : null,
      toolResults: null,
    };
    responseSessionStore.put(codexSession.id, {
      messages: [...(priorMessages || []), assistantMsg],
      createdAt: Date.now(),
    });
  } catch {
    /* persistence is best-effort; never break the response */
  }
}

function recordTrainingSample(prompt, reply, meta = {}) {
  const p = String(prompt || '').trim();
  const r = String(reply || '').trim();
  if (!p || !r) {
    return;
  }
  try {
    const training = require('../modelTrainingService');
    const saved = training.recordConversation(p, r, {
      provider: meta.provider || 'proxy',
      model: meta.model || '',
      quality: 'neutral',
      tokenCount: meta.tokenCount || 0,
    });
    if (
      saved &&
      !saved.accepted &&
      String(process.env.PROXY_TRAINING_DEBUG || '').toLowerCase() === 'true'
    ) {
      console.warn('[proxyServer] training sample skipped', {
        reasons: saved.reasons || [],
        path: saved.path || '',
      });
    }
  } catch {
    /* best-effort */
  }
  try {
    const habits = require('../usageHabitService');
    habits.recordModelUsage(
      meta.adapter || meta.provider || 'proxy',
      meta.model || '',
      'conversation',
      1
    );
    habits.recordInteraction(p);
  } catch {
    /* best-effort */
  }
}

/**
 * Handle POST /v1/chat/completions
 */
async function handleChatCompletions(req, res) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  const body = await parseBody(req);
  const {
    messages: rawMsgs,
    model,
    stream,
    temperature,
    max_tokens: maxTokens,
    max_completion_tokens: maxCompletionTokens,
  } = body;

  if (!rawMsgs?.length) {
    return sendJson(res, 400, { error: { message: 'messages required' } }, resolvedCorsOrigin);
  }

  // Extract images from message content blocks BEFORE flattening —
  // flattenMessageContent discards image data.
  const _rawImages = extractImagesFromMessages(rawMsgs);

  // Extract system prompt and convert to flat prompt
  let system;
  const messages = [];
  for (const m of rawMsgs) {
    if (m.role === 'system') {
      system = flattenMessageContent(m.content);
      continue;
    }
    messages.push({ role: m.role, content: flattenMessageContent(m.content) });
  }

  const prompt = [
    system ? `System: ${system}` : '',
    ...messages.map((m) => `${m.role}: ${m.content}`),
  ]
    .filter(Boolean)
    .join('\n');

  // Tool-capable requests need the structured path so the outgoing body carries
  // tool schemas and tool_use/tool_result blocks. Plain text keeps the legacy
  // flat prompt byte-for-byte (pinned by proxyServer.coverage.test.js).
  const toolWire = inboundWire.normalizeOpenAIChat(body);

  // ── ExpandModel 拦截 ──
  try {
    const expandSvc = getExpandModelService();
    if (expandSvc.isExpandModel(model)) {
      const userText =
        messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content)
          .pop() || prompt;
      return _handleExpandChatCompletions(req, res, {
        model,
        stream,
        userText,
        messages,
        system,
        temperature,
        maxTokens,
        maxCompletionTokens,
      });
    }
  } catch {
    /* expandModelService not available, proceed normally */
  }

  // OpenAI inbound also honors ccSwitch card wires + slot target protocols
  // (three-protocol mutual conversion), not just the Anthropic inbound path.
  const route = applyCardProtocolBridge(modelRouter.resolveModelRoute({ model }));
  const gw = getGateway();
  if (!gw.isInitialized()) {
    await gw.init();
  }

  const generateOptions = {
    ...familyContextFromReq(req),
    system: system || undefined,
    messages,
    model: route.modelId || undefined,
    temperature: typeof temperature === 'number' ? temperature : undefined,
    maxTokens:
      typeof maxTokens === 'number'
        ? maxTokens
        : typeof maxCompletionTokens === 'number'
          ? maxCompletionTokens
          : undefined,
    images: toolWire ? undefined : _rawImages.length > 0 ? _rawImages : undefined,
    rawMessages: toolWire ? toolWire.rawMessages : undefined,
    tools: toolWire ? toolWire.tools : undefined,
    toolChoice: toolWire ? toolWire.toolChoice : undefined,
    quotaCustomer: req._khyQuotaCustomer || undefined,
    apiPoolProvider: route.apiPoolProvider || undefined,
    apiEndpoint: route._relayBridge?.endpoint,
    apiKey: route._relayBridge?.key,
    serviceType: route._relayBridge?.serviceType,
    _relayBridgeModel: route._relayBridge?.model,
  };
  const optimized = optimizeLowTier(route, prompt, generateOptions);
  const runPrompt = optimized.prompt;
  const runOptions = optimized.options;

  if (stream) {
    // SSE streaming response
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': resolvedCorsOrigin,
      ..._identityHeaders({ requestedModel: model, route }),
    });

    const responseId = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const streamModel =
      model ||
      (route.adapterKey
        ? `${ADAPTER_KEY_TO_PREFIX[route.adapterKey] || route.adapterKey}/${route.modelId || 'default'}`
        : route.modelId || 'default');

    const sendSSE = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    let streamToolIndex = 0;
    let sawToolCall = false;

    try {
      const result = await generateByRoute(gw, route, runPrompt, {
        ...runOptions,
        onChunk: (chunk) => {
          if (chunk.type === 'text' && chunk.text) {
            sendSSE({
              id: responseId,
              object: 'chat.completion.chunk',
              created,
              model: streamModel,
              choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }],
            });
            return;
          }
          const rawInput =
            chunk.type === 'tool_use_input_delta'
              ? String(chunk.partialJson || '')
              : typeof chunk.input === 'string'
                ? chunk.input
                : chunk.type === 'tool_use' || chunk.type === 'tool_use_end'
                  ? JSON.stringify(chunk.input || chunk.arguments || {})
                  : '';
          if (toolWire) {
            // The caller declared tools → emit standard OpenAI delta.tool_calls.
            if (chunk.type === 'tool_use_start') {
              sawToolCall = true;
              sendSSE({
                id: responseId,
                object: 'chat.completion.chunk',
                created,
                model: streamModel,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: streamToolIndex++,
                          id: chunk.toolUseId || chunk.id || '',
                          type: 'function',
                          function: { name: chunk.name || '', arguments: '' },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              });
            } else if (chunk.type === 'tool_use_input_delta') {
              sendSSE({
                id: responseId,
                object: 'chat.completion.chunk',
                created,
                model: streamModel,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: Math.max(0, streamToolIndex - 1),
                          function: { arguments: rawInput },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              });
            } else if (chunk.type === 'tool_use') {
              sawToolCall = true;
              sendSSE({
                id: responseId,
                object: 'chat.completion.chunk',
                created,
                model: streamModel,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: streamToolIndex++,
                          id: chunk.id || '',
                          type: 'function',
                          function: { name: chunk.name || '', arguments: rawInput },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              });
            }
            return;
          }
          if (chunk.type === 'tool_use') {
            // Legacy custom event (frontend renders tool cards from it).
            sendSSE({
              type: 'tool_use',
              id: chunk.id || '',
              tool: chunk.name || 'unknown',
              name: chunk.name || '',
              input: rawInput,
            });
          }
        },
      });

      if (!result.success) {
        throw new Error(result.error || result.content || 'Generation failed');
      }

      const responseModel =
        model ||
        (route.adapterKey
          ? `${ADAPTER_KEY_TO_PREFIX[route.adapterKey] || route.adapterKey}/${result.model || route.modelId || 'default'}`
          : result.model || 'default');

      recordTrainingSample(runPrompt, result.content, {
        provider: result.provider || route.adapterKey || 'proxy',
        adapter: route.adapterKey || result.adapter || null,
        model: responseModel,
      });

      sendSSE({
        id: responseId,
        object: 'chat.completion.chunk',
        created,
        model: responseModel,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: sawToolCall ? 'tool_calls' : 'stop',
          },
        ],
      });
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      res.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
      res.end();
    }
  } else {
    // Non-streaming
    try {
      const reservoirKey = makeReservoirKey('chat', route, runPrompt, runOptions);
      const cached = reservoirGet(reservoirKey);
      if (cached) {
        return sendJson(
          res,
          200,
          cached,
          resolvedCorsOrigin,
          _identityHeaders({ requestedModel: model, route })
        );
      }

      const result = await generateByRoute(gw, route, runPrompt, runOptions);

      if (!result.success) {
        const status = Number(result.status || result.httpStatus);
        return sendJson(
          res,
          Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500,
          {
            error: {
              message: result.error || result.content || 'Generation failed',
              ...(result.errorType ? { type: result.errorType } : {}),
            },
          },
          resolvedCorsOrigin
        );
      }

      const responseModel =
        model ||
        (route.adapterKey
          ? `${ADAPTER_KEY_TO_PREFIX[route.adapterKey] || route.adapterKey}/${result.model || route.modelId || 'default'}`
          : result.model || 'default');

      const toolUseBlocks = Array.isArray(result.toolUseBlocks) ? result.toolUseBlocks : [];
      const toolCalls = toolUseBlocks.map((block) => ({
        id: block.id || '',
        type: 'function',
        function: {
          name: block.name || '',
          arguments:
            typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {}),
        },
      }));

      const usageCanonical = toCanonicalUsage(result.tokenUsage);
      const responseBody = {
        id: `chatcmpl-${crypto.randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: responseModel,
        choices: [
          {
            index: 0,
            message:
              toolCalls.length > 0
                ? { role: 'assistant', content: result.content || null, tool_calls: toolCalls }
                : { role: 'assistant', content: result.content },
            finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          },
        ],
        usage: usageCanonical
          ? {
              prompt_tokens: usageCanonical.inputTokens,
              completion_tokens: usageCanonical.outputTokens,
              total_tokens: usageCanonical.totalTokens,
            }
          : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      };
      recordTrainingSample(runPrompt, result.content, {
        provider: result.provider || route.adapterKey || 'proxy',
        adapter: route.adapterKey || result.adapter || null,
        model: responseModel,
      });
      reservoirSet(reservoirKey, responseBody);
      sendJson(
        res,
        200,
        responseBody,
        resolvedCorsOrigin,
        _identityHeaders({ requestedModel: model, route, result })
      );
    } catch (err) {
      sendJson(res, 500, { error: { message: err.message } }, resolvedCorsOrigin);
    }
  }
}

/**
 * A ccSwitch card pinned to a native Anthropic / Gemini / Responses upstream
 * cannot go through the generic `api` adapter (its pool path always speaks the
 * pool's wire, defaulting to OpenAI chat). cardProtocolBridge re-points those
 * routes at relay_api with the card's endpoint + key + service type.
 *
 * Fail-soft: anything unexpected returns the original route.
 *
 * @param {object} route
 * @returns {object}
 */
function applyCardProtocolBridge(route) {
  return require('./cardProtocolBridge').applyCardProtocolBridge(route);
}

/**
 * Handle multi-protocol requests — converts input protocol to canonical,
 * generates via gateway, then converts response back to source protocol.
 */
async function handleMultiProtocol(req, res, sourceProtocol, inboundMeta = {}) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  let body = await parseBody(req);
  if (sourceProtocol === PROTOCOLS.ANTHROPIC) {
    // Claude Code 2.1.3xx puts environment/context in messages[] as role
    // "system"; strict Anthropic upstreams reject it. Lift before routing.
    body = inboundWire.liftAnthropicSystemMessages(body);
  }

  // ── WebSearch 服务端工具拦截 ──
  // Claude Code 的 WebSearch 会发出仅含 web_search 工具的专用子请求，期望上游
  // 服务端执行搜索并返回 server_tool_use → web_search_tool_result。非 Anthropic
  // 后端无法执行该服务端工具，会导致 "Did 0 searches" 死循环。这里在路由前用
  // KHY 自带的多引擎搜索直接合成响应，绕过模型后端，对所有适配器一致生效。
  if (
    sourceProtocol === PROTOCOLS.ANTHROPIC &&
    String(process.env.PROXY_WEBSEARCH_INTERCEPT || 'true').toLowerCase() !== 'false' &&
    webSearchInterceptor.isPureWebSearchRequest(body)
  ) {
    try {
      const handled = await webSearchInterceptor.handleWebSearchRequest(req, res, body);
      if (handled) {
        return;
      }
    } catch (err) {
      // 拦截失败则继续走正常路由，避免拦截器自身故障阻断请求。
      if (String(process.env.PROXY_TOOL_DEBUG || '').toLowerCase() === 'true') {
        console.log(`[proxy:websearch] handler error, fallthrough: ${err && err.message}`);
      }
    }
  }

  const { canonical, detectedProtocol } = protocolConverter.convertRequest(body, sourceProtocol);

  // Gemini's wire facts live outside the body the shared converter sees: the
  // model is usually a URL segment, streaming is implied by the method name,
  // and omitted generationConfig values must not become fabricated defaults.
  if (sourceProtocol === PROTOCOLS.GEMINI) {
    inboundWire.normalizeGeminiRequest(canonical, {
      modelFromPath: inboundMeta.modelFromPath,
      stream: inboundMeta.streamFromPath === true || body.stream === true,
      rawBody: body,
    });
  }

  // ── Responses API session chaining (previous_response_id / store) ──
  // Only the codex/Responses inbound protocol carries these fields. We mint one
  // stable `resp_…` id up front: it is BOTH the id streamed/returned to the
  // client AND the key the turn is persisted under, so a follow-up request's
  // `previous_response_id` resolves the very thread the client just saw.
  const codexSession =
    sourceProtocol === PROTOCOLS.CODEX
      ? {
          id: `resp_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
          store: body.store !== false,
        }
      : null;
  if (codexSession && body.previous_response_id) {
    const prior = responseSessionStore.get(body.previous_response_id);
    if (prior && Array.isArray(prior.messages)) {
      // Prepend persisted history so the model sees the full thread without the
      // client re-sending it.
      canonical.messages = [...prior.messages, ...canonical.messages];
    } else if (String(process.env.RESPONSES_STORE_STRICT || 'true').toLowerCase() !== 'false') {
      // Unknown / expired id → Responses-style 400 (env-relaxable to ignore).
      return sendJson(
        res,
        400,
        {
          error: {
            message: `Previous response '${body.previous_response_id}' not found or expired.`,
            type: 'invalid_request_error',
            code: 'previous_response_not_found',
            param: 'previous_response_id',
          },
        },
        resolvedCorsOrigin
      );
    }
  }

  // ── ExpandModel 拦截 ──
  try {
    const expandSvc = getExpandModelService();
    if (expandSvc.isExpandModel(canonical.model)) {
      const userText =
        (canonical.messages || [])
          .filter((m) => m.role === 'user')
          .map((m) =>
            typeof m.content === 'string'
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .filter((b) => b.type === 'text')
                    .map((b) => b.text)
                    .join('\n')
                : ''
          )
          .pop() || '';
      const isStream = canonical.metadata?.stream || body.stream;
      return _handleExpandMultiProtocol(req, res, {
        userText,
        messages: canonical.messages,
        system: canonical.system,
        temperature: canonical.metadata?.temperature,
        maxTokens: canonical.metadata?.maxTokens,
        stream: isStream,
        protocol: detectedProtocol || sourceProtocol,
      });
    }
  } catch {
    /* proceed normally */
  }

  const baseRoute = modelRouter.resolveModelRoute({ model: canonical.model || null });

  // ── ccSwitch 活跃卡片路由 ──
  // 用户在桌面端为这个 app（Claude Code / Codex / …）激活了一张端点卡片时，来自该
  // app 的请求应打到卡片自己的上游。resolveCardRoute 把路由改写为
  // adapterKey='api' + apiPoolProvider='cc_switch_<cardId>'（卡片 key 在 apiKeyPool
  // 里的命名空间），api 适配器据此注入卡片的 key/endpoint、模型名用卡片里的裸 id。
  //
  // 显式模型名前缀（claude/…、trae/…、route-map）与用户钉选永远优先于卡片 —— 卡片
  // 只是默认，不是枷锁（resolveCardRoute 自己就是这条口径）。没有活跃卡片 /
  // store 不可用 → 返回 null，路由逐字节回退今日行为。
  const _cardRoute = (() => {
    try {
      const store = getCcSwitchStore();
      const resolver = getCcSwitchRouteResolver();
      if (!store || !resolver || typeof resolver.resolveCardRoute !== 'function') {
        return null;
      }
      return resolver.resolveCardRoute(baseRoute, { sourceProtocol, store });
    } catch {
      return null; // 卡片路由绝不许阻断请求
    }
  })();
  const route = applyCardProtocolBridge(_cardRoute || baseRoute);

  // Self-proxy loop guard: our own CLI marks its requests. If the resolved
  // upstream is a relay/pool route, that upstream is this same gateway.
  if (
    String(req.headers['x-khy-self-proxy'] || '') === '1' &&
    (route.adapterKey === 'relay_api' || route.apiPoolProvider)
  ) {
    return sendJson(
      res,
      400,
      inboundWire.protocolErrorBody(
        detectedProtocol || sourceProtocol,
        400,
        'Self-proxy loop refused: upstream resolves back to this gateway'
      ),
      resolvedCorsOrigin
    );
  }

  // Anthropic 协议（Claude Code 接入）：强制级联模式，让 kiro → trae → codex 等
  // IDE 适配器依次尝试，不绑死单一通道。
  // 但用户显式路由（route-map / explicit）保留 strict，避免
  // sensenova-6.7-flash-lite 等直连 API 模型被 kiro 截走。
  // cc-switch 卡片路由同理：卡片是用户为这个 app 显式激活的上游，放宽它等于让
  // IDE 适配器把请求截走（routeResolver.CARD_ROUTE_SOURCE 同款论证）。
  const routeSource = route.metadata?.source || route.source || '';
  if (sourceProtocol === PROTOCOLS.ANTHROPIC) {
    if (
      routeSource !== 'explicit' &&
      routeSource !== 'route-map' &&
      routeSource !== getCcSwitchRouteResolver()?.CARD_ROUTE_SOURCE
    ) {
      route.strictPreferred = false;
      route.preferredAdapter = null;
    }
  }

  // Claude Code 发来的 claude-* 模型名 → 优先走 claude 适配器（透传模式），
  // 避免被 kiro 截走导致 tool_use 重组出错。
  // 仅当用户未显式指定适配器前缀时生效（trae/deepseek-v3 会正常路由）。
  // 活跃卡片同样压过这条**启发式**：卡片是用户为这个 app 显式激活的上游，
  // 而 claude-* 前缀只是「看起来像官方模型」的名字猜测。
  if (
    sourceProtocol === PROTOCOLS.ANTHROPIC &&
    routeSource !== 'explicit' &&
    routeSource !== 'route-map' &&
    routeSource !== getCcSwitchRouteResolver()?.CARD_ROUTE_SOURCE &&
    /^claude[-_]/i.test(String(canonical.model || ''))
  ) {
    // 如果 claude 适配器可用（有 API key 或已登录），优先透传
    const _gw = getGateway();
    const _claudeAdapter = _gw?.getAdapters()?.find((a) => a.key === 'claude');
    const _claudeAvailable =
      _claudeAdapter && typeof _claudeAdapter.adapter?.isAvailable === 'function'
        ? _claudeAdapter.adapter.isAvailable()
        : false;
    if (_claudeAvailable) {
      route.adapterKey = 'claude';
      route.preferredAdapter = 'claude';
      route.strictPreferred = true;
    } else {
      // claude 不可用，清空模型名让级联适配器自动选择
      route.modelId = null;
      route.preferredModel = null;
    }
  }

  // Preserve structured messages for adapters that support multi-turn
  // content 扁平化为纯文本，供只接受字符串的适配器使用。
  // rawMessages 使用原始请求体中的 messages（body.messages），而非 canonical.messages，
  // 因为 canonical 会把 tool_use/tool_result 从 content 数组中提取到 toolCalls/toolResults 顶层字段，
  // 但 kiroAdapter/relayApiAdapter 期望原始 Anthropic 格式（content 数组内含 tool_use/tool_result 块）。
  const structuredMessages = canonical.messages.map((m) => {
    const base = { role: m.role };
    if (typeof m.content === 'string') {
      base.content = m.content;
    } else if (Array.isArray(m.content)) {
      base.content = m.content.map((b) => (b.type === 'text' ? b.text || '' : '')).join('');
    } else {
      base.content = '';
    }
    if (m.toolCalls) {
      base.toolCalls = m.toolCalls;
    }
    if (m.toolResults) {
      base.toolResults = m.toolResults;
    }
    if (m.thinking) {
      base.thinking = m.thinking;
    }
    return base;
  });

  // Flat prompt as fallback for adapters that only accept a string
  const prompt = [
    canonical.system ? `System: ${canonical.system}` : '',
    ...structuredMessages.map((m) => `${m.role}: ${m.content}`),
  ]
    .filter(Boolean)
    .join('\n');

  // ── Repair unpaired tool_use/tool_result in raw messages ──────────
  // Bedrock requires every tool_use to have a matching tool_result.
  // If the client session state is corrupted (interrupted tool, truncation),
  // degrade unpaired tool_use blocks to text before passing to adapters.
  let repairedRawMessages = body.messages || undefined;
  if (Array.isArray(repairedRawMessages) && repairedRawMessages.length > 0) {
    repairedRawMessages = _repairToolUsePairing(repairedRawMessages);
  } else if (sourceProtocol !== PROTOCOLS.ANTHROPIC) {
    // Gemini / Responses inbound carry no Anthropic-shaped messages. Rebuild
    // them from canonical so tools and tool results survive into the B layer
    // (which expects Anthropic content blocks). Text-only requests are
    // unaffected: the simple-message path ignores rawMessages without tools.
    try {
      const rebuilt = protocolConverter.buildRequestBody(canonical, PROTOCOLS.ANTHROPIC);
      if (Array.isArray(rebuilt.messages) && rebuilt.messages.length > 0) {
        repairedRawMessages = _repairToolUsePairing(rebuilt.messages);
      }
    } catch {
      /* keep legacy flat path */
    }
  }

  // Extract images from message content blocks before they are lost in
  // structuredMessages flattening.  The gateway's generate() expects
  // images as options.images[], not embedded in message content.
  const _extractedImages = extractImagesFromMessages(repairedRawMessages || body.messages);

  const generateOptions = {
    ...familyContextFromReq(req),
    system: canonical.system || undefined,
    messages: structuredMessages,
    rawMessages: repairedRawMessages, // 原始 Anthropic 请求体中的 messages，已修复 tool_use/tool_result 配对
    model: route.modelId || undefined,
    temperature: canonical.metadata.temperature || undefined,
    maxTokens: canonical.metadata.maxTokens || undefined,
    // 采样/控制参数透传 —— 由 B 层 handler 按目标协议条件写入 body
    topP: canonical.metadata.topP ?? undefined,
    stopSequences: canonical.metadata.stopSequences || undefined,
    toolChoice: canonical.toolChoice || undefined,
    frequencyPenalty: canonical.metadata.frequencyPenalty ?? undefined,
    presencePenalty: canonical.metadata.presencePenalty ?? undefined,
    seed: canonical.metadata.seed ?? undefined,
    responseFormat: canonical.metadata.responseFormat ?? undefined,
    reasoningEffort: canonical.metadata.reasoningEffort ?? undefined,
    thinking: canonical.metadata.thinking ?? undefined,
    tools: canonical.tools || undefined,
    rawTools: body.tools || undefined, // 保留原始工具定义（含服务端工具 type 字段如 web_search_20250305）
    images: _extractedImages.length > 0 ? _extractedImages : undefined,
    // ccSwitch 活跃卡片：把卡片在 apiKeyPool 里的命名空间透传给 api 适配器
    // （aiGateway._resolveApiPoolProviderForRequest 的显式 pool 提示第一位）。
    // 缺省 undefined → 老路径按模型名/通配池解析，逐字节不变。
    apiPoolProvider: route.apiPoolProvider || undefined,
    // Native Gemini / Responses card bridge: relay_api consumes these directly.
    apiEndpoint: route._relayBridge?.endpoint,
    apiKey: route._relayBridge?.key,
    serviceType: route._relayBridge?.serviceType,
    _relayBridgeModel: route._relayBridge?.model,
    // 'slot' = 用户显式指定的线；'card' = 跟随卡片声明。学到的线只覆盖后者。
    _relayProtocolSource: route._relayBridge?.protocolSource,
    // 同模型多上游候选（当前卡恒第一）。key 只走 options，不进日志。
    _upstreamCandidates: route._relayBridge?.candidates,
    // 透传 CC 追踪头部
    _ccTraceHeaders: req._ccTraceHeaders || undefined,
    // 透传 CC 的 anthropic-beta 头部
    _anthropicBeta: req.headers['anthropic-beta'] || undefined,
    quotaCustomer: req._khyQuotaCustomer || undefined,
  };

  // 清理 CC 实验字段：非 Anthropic 直连的适配器不认识 strict/eager_input_streaming/defer_loading
  // 对齐 CC 的 CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS 行为
  if (
    Array.isArray(generateOptions.tools) &&
    generateOptions.tools.length > 0 &&
    route.adapterKey !== 'claude' &&
    route.adapterKey !== 'api'
  ) {
    generateOptions.tools = generateOptions.tools.map((t) => {
      const { strict, eager_input_streaming, defer_loading, ...clean } = t;
      return clean;
    });
  }

  // 调试：工具/消息传递链路
  if (String(process.env.PROXY_TOOL_DEBUG || '').toLowerCase() === 'true') {
    const toolCount = canonical.tools?.length || 0;
    const rawMsgCount = canonical.messages?.length || 0;
    const hasToolUseInMsgs = canonical.messages?.some(
      (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use')
    );
    const hasToolResultInMsgs = canonical.messages?.some(
      (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')
    );
    console.log(
      `[proxy:tool-debug] tools=${toolCount} rawMsgs=${rawMsgCount} hasToolUse=${hasToolUseInMsgs} hasToolResult=${hasToolResultInMsgs} route=${route.adapterKey}/${route.modelId}`
    );
  }
  const optimized = optimizeLowTier(route, prompt, generateOptions);
  const runPrompt = optimized.prompt;
  const runOptions = optimized.options;

  const gw = getGateway();
  if (!gw.isInitialized()) {
    await gw.init();
  }

  const outputProtocol = detectedProtocol;

  if (canonical.metadata.stream) {
    // ── Anthropic 原生透传：如果目标是 claude Direct 且协议是 Anthropic，
    // 直接把上游 SSE 原样 pipe 到下游，跳过 parse→reconstruct 链路 ──
    // Only claudeAdapter supports onRawChunk/passthroughStream — do NOT include
    // 'api' or 'relay_api' here; they use OpenAI protocol upstream and would
    // produce an empty SSE stream since onRawChunk is never called.
    const isAnthropicPassthrough =
      sourceProtocol === PROTOCOLS.ANTHROPIC &&
      outputProtocol === PROTOCOLS.ANTHROPIC &&
      route.adapterKey === 'claude' &&
      String(process.env.PROXY_ANTHROPIC_PASSTHROUGH || 'true').toLowerCase() !== 'false';

    if (isAnthropicPassthrough) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': resolvedCorsOrigin,
        ..._identityHeaders({ requestedModel: canonical.model || body.model, route }),
      });
      try {
        const result = await generateByRoute(gw, route, runPrompt, {
          ...runOptions,
          passthroughStream: true,
          onRawChunk: (buf) => {
            try {
              res.write(buf);
            } catch {
              /* client disconnected */
            }
          },
        });
        if (!result.success && !result.passthrough) {
          // 透传不可用（适配器不支持），回退到重组模式
          // 此分支不应触发（只有 claude Direct 模式进此路径）
          const sseEvent = (eventType, data) => {
            res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
          };
          sseEvent('error', {
            type: 'error',
            error: { type: 'api_error', message: result.error || 'Passthrough failed' },
          });
        }
        res.end();
        return;
      } catch (err) {
        // 透传失败，发送错误事件
        try {
          res.write(
            `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } })}\n\n`
          );
        } catch {
          /* client disconnected */
        }
        res.end();
        return;
      }
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': resolvedCorsOrigin,
      ..._identityHeaders({ requestedModel: canonical.model || body.model, route }),
    });

    const isAnthropic = outputProtocol === PROTOCOLS.ANTHROPIC;
    // Codex = OpenAI Responses API wire format. Gets its own true-streaming state
    // machine (response.* semantic events) below; the legacy `!isAnthropic` blob
    // path is reserved for plain OpenAI/Gemini and left untouched (zero regression).
    const isCodex = outputProtocol === PROTOCOLS.CODEX;
    const isGemini = outputProtocol === PROTOCOLS.GEMINI;
    const msgId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const resolvedModel = canonical.model || 'default';

    // Anthropic SSE 辅助函数
    const sseEvent = (eventType, data) => {
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    if (isAnthropic) {
      // 1) message_start
      sseEvent('message_start', {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          content: [],
          model: resolvedModel,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
      sseEvent('ping', { type: 'ping' });
      // 注意：不再预开 content_block，等待首个 chunk 确定 block 类型
    }

    let fullContent = '';
    let outputTokens = 0;
    let blockIndex = 0;
    let hasThinkingBlock = false;
    let hasTextBlock = false;
    let hasToolUse = false;
    const streamToolUseBlocks = [];
    let tokenUsage = null;
    const heartbeatMs = Math.max(5000, Math.min(30000, Number(process.env.PROXY_SSE_HEARTBEAT_MS) || 15000));
    let heartbeat = null;
    const clearHeartbeat = () => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    };

    // ── Codex (Responses API) streaming state machine ──
    // Emits the real ordered event stream a strict Responses client expects:
    //   response.created → response.in_progress
    //   message: output_item.added → content_part.added → output_text.delta*
    //            → output_text.done → content_part.done → output_item.done
    //   function_call: output_item.added → function_call_arguments.delta*
    //            → function_call_arguments.done → output_item.done
    //   response.completed   (NO [DONE] sentinel — completed is terminal)
    // Every event carries a monotonic sequence_number (from 0). Two distinct ids
    // per tool call: item_id (`fc_…`, keys arg-delta events) vs call_id (`call_…`,
    // referenced by the client's next function_call_output).
    let codexSeq = 0;
    let codexOutputIndex = 0;
    let codexMsgItemId = null;
    let codexMsgOpen = false;
    let codexMsgText = '';
    let codexCurrentTool = null; // in-flight incremental function_call entry
    const codexToolItems = []; // { itemId, callId, name, arguments } for the final snapshot
    const codexRespId =
      (codexSession && codexSession.id) ||
      `resp_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const codexEvent = (eventType, data) => {
      const payload = { type: eventType, sequence_number: codexSeq++, ...data };
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const codexSnapshot = (status, output, usage) => ({
      id: codexRespId,
      object: 'response',
      status,
      model: resolvedModel,
      output: output || [],
      usage: usage || null,
    });
    const codexOpenMsg = () => {
      if (codexMsgOpen) {
        return;
      }
      codexMsgItemId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      codexMsgText = '';
      codexEvent('response.output_item.added', {
        output_index: codexOutputIndex,
        item: {
          id: codexMsgItemId,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [],
        },
      });
      codexEvent('response.content_part.added', {
        item_id: codexMsgItemId,
        output_index: codexOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      codexMsgOpen = true;
    };
    const codexCloseMsg = () => {
      if (!codexMsgOpen) {
        return;
      }
      codexEvent('response.output_text.done', {
        item_id: codexMsgItemId,
        output_index: codexOutputIndex,
        content_index: 0,
        text: codexMsgText,
      });
      codexEvent('response.content_part.done', {
        item_id: codexMsgItemId,
        output_index: codexOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: codexMsgText, annotations: [] },
      });
      codexEvent('response.output_item.done', {
        output_index: codexOutputIndex,
        item: {
          id: codexMsgItemId,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: codexMsgText, annotations: [] }],
        },
      });
      codexOutputIndex++;
      codexMsgOpen = false;
    };
    // Emit a complete function_call item in one shot (whole-chunk + fallback paths).
    const codexEmitToolBlock = (callId, name, argsStr) => {
      const itemId = `fc_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      codexToolItems.push({ itemId, callId, name, arguments: argsStr });
      codexEvent('response.output_item.added', {
        output_index: codexOutputIndex,
        item: {
          id: itemId,
          type: 'function_call',
          status: 'in_progress',
          name,
          call_id: callId,
          arguments: '',
        },
      });
      codexEvent('response.function_call_arguments.delta', {
        item_id: itemId,
        output_index: codexOutputIndex,
        delta: argsStr,
      });
      codexEvent('response.function_call_arguments.done', {
        item_id: itemId,
        output_index: codexOutputIndex,
        arguments: argsStr,
      });
      codexEvent('response.output_item.done', {
        output_index: codexOutputIndex,
        item: {
          id: itemId,
          type: 'function_call',
          status: 'completed',
          name,
          call_id: callId,
          arguments: argsStr,
        },
      });
      codexOutputIndex++;
    };
    // Final response snapshot output[] built from the ACTUAL streamed items (same
    // ids the client already saw), guaranteeing stream/snapshot consistency.
    const codexBuildFinalOutput = () => {
      const output = [];
      if (fullContent) {
        output.push({
          type: 'message',
          id: codexMsgItemId || `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: fullContent, annotations: [] }],
        });
      }
      for (const t of codexToolItems) {
        output.push({
          type: 'function_call',
          id: t.itemId,
          call_id: t.callId,
          name: t.name,
          arguments: t.arguments,
          status: 'completed',
        });
      }
      return output;
    };
    const codexUsage = () =>
      tokenUsage
        ? {
            input_tokens: tokenUsage.inputTokens || 0,
            output_tokens: tokenUsage.outputTokens || 0,
            total_tokens: (tokenUsage.inputTokens || 0) + (tokenUsage.outputTokens || 0),
          }
        : { input_tokens: 0, output_tokens: outputTokens, total_tokens: outputTokens };

    if (isCodex) {
      codexEvent('response.created', { response: codexSnapshot('in_progress', [], null) });
      codexEvent('response.in_progress', { response: codexSnapshot('in_progress', [], null) });
    }

    // 代理层默认不额外强杀流；仅在显式启用时补一层 idle abort。
    const STREAM_IDLE_TIMEOUT_MS = parseInt(
      process.env.PROXY_STREAM_IDLE_TIMEOUT_MS || '90000',
      10
    );
    const PROXY_STREAM_IDLE_ABORT_ENABLED = parseBoolean(
      process.env.PROXY_STREAM_IDLE_ABORT_ENABLED,
      false
    );
    const streamIdleAc = PROXY_STREAM_IDLE_ABORT_ENABLED ? new AbortController() : null;
    let streamIdleTimer = null;
    const resetStreamIdle = () => {
      if (!streamIdleAc) {
        return;
      }
      if (streamIdleTimer) {
        clearTimeout(streamIdleTimer);
      }
      streamIdleTimer = setTimeout(() => {
        streamIdleAc.abort('stream idle timeout');
      }, STREAM_IDLE_TIMEOUT_MS);
    };
    const clearStreamIdle = () => {
      if (streamIdleTimer) {
        clearTimeout(streamIdleTimer);
        streamIdleTimer = null;
      }
    };
    if (streamIdleAc) {
      resetStreamIdle();
    } // 首次启动

    // 客户端提前断开时中止上游生成，否则上游继续产出，白烧 token/配额。
    const clientAbortAc = new AbortController();
    let streamFinished = false;
    let unsupportedAnthropicReset = false;
    const onClientClose = () => {
      if (streamFinished) {
        return;
      } // 正常结束后不误 abort
      streamFinished = true;
      clearStreamIdle();
      clearHeartbeat();
      try {
        clientAbortAc.abort('client disconnected');
      } catch {
        /* ignore */
      }
    };
    const detachClientClose = () => {
      try {
        res.removeListener('close', onClientClose);
      } catch {
        /* ignore */
      }
      try {
        req.removeListener('close', onClientClose);
      } catch {
        /* ignore */
      }
    };
    res.on('close', onClientClose);
    req.on('close', onClientClose);
    if (isAnthropic) {
      heartbeat = setInterval(() => {
        if (!streamFinished && !res.destroyed) {
          try {
            sseEvent('ping', { type: 'ping' });
          } catch {
            /* client may have disconnected */
          }
        }
      }, heartbeatMs);
      if (heartbeat.unref) heartbeat.unref();
    }

    const mergedAbortSignal = mergeAbortSignals(
      runOptions.abortSignal || null,
      streamIdleAc ? streamIdleAc.signal : null,
      clientAbortAc.signal
    );

    try {
      const result = await generateByRoute(gw, route, runPrompt, {
        ...runOptions,
        ...(mergedAbortSignal ? { abortSignal: mergedAbortSignal } : {}),
          onChunk: (chunk) => {
            if (unsupportedAnthropicReset || streamFinished) return;
            if (streamIdleAc) {
              resetStreamIdle();
            } // 每收到 chunk 重置计时器

            if (chunk.type === 'token_usage') {

            // 保存 token usage 供 message_delta 使用
            tokenUsage = chunk;
            return;
          }
          if (chunk.type === 'status') {
            if (isAnthropic) {
              sseEvent('ping', { type: 'ping' });
            }
            return;
          }
          if (chunk.type === 'reset') {
            if (isAnthropic && (fullContent || hasTextBlock)) {
              // Anthropic Messages SSE is append-only; content_block_stop cannot retract
              // text already observed by the client. Finish honestly with an API error.
              unsupportedAnthropicReset = true;
              streamFinished = true;
              clearHeartbeat();
              clearStreamIdle();
              clientAbortAc.abort('Anthropic stream reset is unsupported');
              try {
                sseEvent('error', {
                  type: 'error',
                  error: {
                    type: 'api_error',
                    message: '本轮上游已切换，但 Anthropic SSE 无法撤回已发送草稿；请重新发送请求。',
                  },
                });
                sseEvent('message_stop', { type: 'message_stop' });
                res.end();
              } catch {
                /* client may have disconnected */
              }
            }
            return;
          }

          if (isCodex) {
            // ── Responses API streaming state machine ──
            if (chunk.type === 'text') {
              codexOpenMsg();
              fullContent += chunk.text;
              codexMsgText += chunk.text;
              outputTokens++;
              codexEvent('response.output_text.delta', {
                item_id: codexMsgItemId,
                output_index: codexOutputIndex,
                content_index: 0,
                delta: chunk.text,
              });
            } else if (chunk.type === 'tool_use_start') {
              codexCloseMsg();
              const itemId = `fc_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
              const callId =
                chunk.toolUseId || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
              codexCurrentTool = {
                itemId,
                callId,
                name: chunk.name,
                outputIndex: codexOutputIndex,
                arguments: '',
              };
              codexToolItems.push(codexCurrentTool);
              codexEvent('response.output_item.added', {
                output_index: codexOutputIndex,
                item: {
                  id: itemId,
                  type: 'function_call',
                  status: 'in_progress',
                  name: chunk.name,
                  call_id: callId,
                  arguments: '',
                },
              });
            } else if (chunk.type === 'tool_use_input_delta') {
              if (codexCurrentTool) {
                const part = chunk.partialJson || '';
                codexCurrentTool.arguments += part;
                codexEvent('response.function_call_arguments.delta', {
                  item_id: codexCurrentTool.itemId,
                  output_index: codexCurrentTool.outputIndex,
                  delta: part,
                });
              }
            } else if (chunk.type === 'tool_use_end') {
              hasToolUse = true;
              if (codexCurrentTool) {
                codexEvent('response.function_call_arguments.done', {
                  item_id: codexCurrentTool.itemId,
                  output_index: codexCurrentTool.outputIndex,
                  arguments: codexCurrentTool.arguments,
                });
                codexEvent('response.output_item.done', {
                  output_index: codexCurrentTool.outputIndex,
                  item: {
                    id: codexCurrentTool.itemId,
                    type: 'function_call',
                    status: 'completed',
                    name: codexCurrentTool.name,
                    call_id: codexCurrentTool.callId,
                    arguments: codexCurrentTool.arguments,
                  },
                });
                codexOutputIndex++;
                codexCurrentTool = null;
              }
            } else if (chunk.type === 'tool_use') {
              // Whole-chunk tool call (adapters that don't stream arg deltas).
              codexCloseMsg();
              hasToolUse = true;
              const callId =
                chunk.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
              codexEmitToolBlock(
                callId,
                chunk.name,
                JSON.stringify(chunk.input || chunk.arguments || {})
              );
            }
            // thinking / thinking_signature are dropped in v1 (no malformed
            // reasoning item; clients tolerate its absence).
            return;
          }

          if (!isAnthropic) {
            if (isGemini) {
              // Gemini SSE: each frame is a GenerateContentResponse; no
              // content_block_* events and no [DONE] sentinel.
              if (chunk.type === 'text') {
                fullContent += chunk.text;
                outputTokens++;
                res.write(`data: ${JSON.stringify(inboundWire.geminiTextFrame(chunk.text))}\n\n`);
              } else if (chunk.type === 'thinking') {
                res.write(
                  `data: ${JSON.stringify(inboundWire.geminiThoughtFrame(chunk.text))}\n\n`
                );
              }
              return;
            }
            // OpenAI / 通用格式：只转发 text
            if (chunk.type === 'text') {
              fullContent += chunk.text;
              outputTokens++;
              res.write(
                `data: ${JSON.stringify({ type: 'content_block_delta', delta: { text: chunk.text } })}\n\n`
              );
            }
            return;
          }

          // ── Anthropic SSE 状态机 ──

          // 辅助：关闭已开的 thinking block
          const closeThinking = () => {
            if (hasThinkingBlock) {
              sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
              blockIndex++;
              hasThinkingBlock = false;
            }
          };
          // 辅助：关闭已开的 text block
          const closeText = () => {
            if (hasTextBlock) {
              sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
              blockIndex++;
              hasTextBlock = false;
            }
          };

          if (chunk.type === 'thinking') {
            // thinking 块：需先关闭已开的 text block（thinking→text→thinking 切换场景）
            closeText();
            if (!hasThinkingBlock) {
              sseEvent('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'thinking', thinking: '' },
              });
              hasThinkingBlock = true;
            }
            sseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'thinking_delta', thinking: chunk.text },
            });
          } else if (chunk.type === 'thinking_signature') {
            // thinking 签名 + 关闭 thinking block
            if (hasThinkingBlock) {
              sseEvent('content_block_delta', {
                type: 'content_block_delta',
                index: blockIndex,
                delta: { type: 'signature_delta', signature: chunk.signature },
              });
              sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
              blockIndex++;
              hasThinkingBlock = false;
            }
          } else if (chunk.type === 'text') {
            // text 块：需先关闭已开的 thinking block
            closeThinking();
            if (!hasTextBlock) {
              sseEvent('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'text', text: '' },
              });
              hasTextBlock = true;
            }
            fullContent += chunk.text;
            outputTokens++;
            sseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'text_delta', text: chunk.text },
            });
          } else if (chunk.type === 'tool_use_start') {
            // 增量 tool_use 开始（kiroAdapter 发出）
            closeThinking();
            closeText();
            const toolId =
              chunk.toolUseId || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
            sseEvent('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'tool_use', id: toolId, name: chunk.name, input: {} },
            });
          } else if (chunk.type === 'tool_use_input_delta') {
            // 增量 tool_use input 片段
            sseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'input_json_delta', partial_json: chunk.partialJson },
            });
          } else if (chunk.type === 'tool_use_end') {
            // 增量 tool_use 结束
            hasToolUse = true;
            streamToolUseBlocks.push(chunk);
            sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            blockIndex++;
          } else if (chunk.type === 'tool_use') {
            // 旧格式兼容（其他适配器可能仍发完整 tool_use chunk）
            closeThinking();
            closeText();
            hasToolUse = true;
            const toolId =
              chunk.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
            streamToolUseBlocks.push(chunk);
            sseEvent('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'tool_use', id: toolId, name: chunk.name, input: {} },
            });
            sseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify(chunk.input || chunk.arguments || {}),
              },
            });
            sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            blockIndex++;
          }
        },
      });
      if (!result.success) {
        throw new Error(result.error || result.content || 'Generation failed');
      }
      if (unsupportedAnthropicReset) {
        detachClientClose();
        return;
      }
      if (!fullContent && result.content) {
        fullContent = result.content;
      }

      const finalModel = canonical.model || result.model || 'default';

      // 调试：结果工具信息
      if (String(process.env.PROXY_TOOL_DEBUG || '').toLowerCase() === 'true') {
        console.log(
          `[proxy:tool-debug] result: success=${result.success} stopReason=${result.stopReason} toolUseBlocks=${result.toolUseBlocks?.length || 0} hasToolUseInStream=${hasToolUse} streamToolUseBlocks=${streamToolUseBlocks?.length || 0} contentLen=${fullContent?.length || 0}`
        );
      }

      recordTrainingSample(runPrompt, fullContent, {
        provider: result.provider || route.adapterKey || 'proxy',
        adapter: route.adapterKey || result.adapter || null,
        model: finalModel,
      });

      // 如果 result 返回了 toolUseBlocks 但流式未收到 tool_use chunk，补发
      if (!hasToolUse && Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0) {
        if (isCodex) {
          // Codex fallback: close any open message item, then emit a full
          // function_call item sequence per tool block.
          codexCloseMsg();
          hasToolUse = true;
          for (const tc of result.toolUseBlocks) {
            const callId = tc.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
            codexEmitToolBlock(callId, tc.name, JSON.stringify(tc.input || tc.arguments || {}));
          }
        } else if (!isGemini) {
          // 关闭已开的 thinking/text block
          if (hasThinkingBlock) {
            sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            blockIndex++;
            hasThinkingBlock = false;
          }
          if (hasTextBlock) {
            sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            blockIndex++;
            hasTextBlock = false;
          }
          hasToolUse = true;
          for (const tc of result.toolUseBlocks) {
            const toolId = tc.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
            sseEvent('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'tool_use', id: toolId, name: tc.name, input: {} },
            });
            sseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify(tc.input || tc.arguments || {}),
              },
            });
            sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            blockIndex++;
          }
        }
      }

      if (isCodex) {
        // Close any still-open message item, then emit the terminal
        // response.completed with a snapshot built from the streamed items.
        codexCloseMsg();
        const finalOutput = codexBuildFinalOutput();
        const status = codexToolItems.length > 0 ? 'requires_action' : 'completed';
        codexEvent('response.completed', {
          response: codexSnapshot(status, finalOutput, codexUsage()),
        });
        // NO `data: [DONE]` — response.completed is the terminal event.
        // Persist the turn for previous_response_id chaining (store:true only).
        persistCodexTurn(
          codexSession,
          canonical.messages,
          fullContent,
          codexToolItems.map((t) => ({
            id: t.callId,
            name: t.name,
            arguments: parseCodexArgs(t.arguments),
          }))
        );
      } else if (isAnthropic) {
        // 关闭未关闭的 thinking/text block
        if (hasThinkingBlock) {
          sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
          blockIndex++;
          hasThinkingBlock = false;
        }
        if (hasTextBlock) {
          sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
          blockIndex++;
          hasTextBlock = false;
        }
        // message_delta — stop_reason 取决于是否有 tool_use，usage 优先使用真实 token 统计
        sseEvent('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: hasToolUse ? 'tool_use' : 'end_turn', stop_sequence: null },
          usage: {
            output_tokens: tokenUsage ? tokenUsage.outputTokens : outputTokens,
            input_tokens: tokenUsage ? tokenUsage.inputTokens : 0,
            cache_read_input_tokens: tokenUsage ? tokenUsage.cacheReadInputTokens || 0 : 0,
            cache_creation_input_tokens: tokenUsage ? tokenUsage.cacheWriteInputTokens || 0 : 0,
          },
        });
        // message_stop
        sseEvent('message_stop', { type: 'message_stop' });
      } else if (isGemini) {
        const geminiToolBlocks =
          Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0
            ? result.toolUseBlocks
            : streamToolUseBlocks;
        const geminiToolCalls = geminiToolBlocks.map((tc) => ({
          name: tc.name,
          args: tc.input || tc.arguments || {},
        }));
        const geminiUsage = tokenUsage
          ? {
              inputTokens: tokenUsage.inputTokens || 0,
              outputTokens: tokenUsage.outputTokens || 0,
              totalTokens: (tokenUsage.inputTokens || 0) + (tokenUsage.outputTokens || 0),
            }
          : null;
        const geminiFrame = inboundWire.geminiFinalFrame({
          model: finalModel,
          finishReason: 'STOP',
          usage: geminiUsage,
          toolCalls: geminiToolCalls,
        });
        res.write(`data: ${JSON.stringify(geminiFrame)}\n\n`);
        // Gemini SSE has no [DONE] sentinel; the final frame is terminal.
      } else {
        const elseToolCalls =
          Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0
            ? result.toolUseBlocks.map((tc) => ({
                id: tc.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
                name: tc.name,
                arguments: tc.input || tc.arguments || {},
              }))
            : null;
        const canonicalResp = {
          id: msgId,
          model: finalModel,
          content: fullContent,
          thinking: null,
          toolCalls: elseToolCalls,
          stopReason: elseToolCalls ? 'tool_use' : 'end_turn',
          usage: toCanonicalUsage(tokenUsage),
        };
        const formatted = protocolConverter.convertResponse(canonicalResp, outputProtocol);
        res.write(`data: ${JSON.stringify(formatted)}\n\n`);
        res.write('data: [DONE]\n\n');
      }
      streamFinished = true;
      clearHeartbeat();
      res.end();
      clearStreamIdle();
      detachClientClose();
    } catch (err) {
      if (process.env.KHY_GATEWAY_DEBUG === '1') {
        console.error(`[proxy-stream-error] ${err && err.message ? err.message : String(err)}`);
      }
      streamFinished = true;
      clearHeartbeat();
      clearStreamIdle();
      detachClientClose();
      if (unsupportedAnthropicReset) {
        return;
      }
      if (isCodex) {
        // Guarantee a complete, well-formed terminal sequence even on mid-stream
        // failure: close any dangling message/tool item, then emit
        // response.completed (never leave a half-open item).
        try {
          if (codexCurrentTool) {
            codexEvent('response.function_call_arguments.done', {
              item_id: codexCurrentTool.itemId,
              output_index: codexCurrentTool.outputIndex,
              arguments: codexCurrentTool.arguments,
            });
            codexEvent('response.output_item.done', {
              output_index: codexCurrentTool.outputIndex,
              item: {
                id: codexCurrentTool.itemId,
                type: 'function_call',
                status: 'completed',
                name: codexCurrentTool.name,
                call_id: codexCurrentTool.callId,
                arguments: codexCurrentTool.arguments,
              },
            });
            codexOutputIndex++;
            codexCurrentTool = null;
          }
          codexCloseMsg();
          const status = codexToolItems.length > 0 ? 'requires_action' : 'completed';
          codexEvent('response.completed', {
            response: codexSnapshot(status, codexBuildFinalOutput(), codexUsage()),
          });
        } catch {
          /* client may have disconnected */
        }
      } else if (isAnthropic) {
        // 流中断时确保 content_block 正确关闭（对齐 CC 的孤儿 tool_use 处理）
        try {
          if (hasThinkingBlock) {
            sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
          } else if (hasTextBlock) {
            sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
          }
        } catch {}
        // 发送 message_delta + message_stop 确保 SSE 序列完整
        try {
          sseEvent('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: {
              output_tokens: tokenUsage ? tokenUsage.outputTokens : outputTokens,
              input_tokens: tokenUsage ? tokenUsage.inputTokens : 0,
            },
          });
          sseEvent('message_stop', { type: 'message_stop' });
        } catch {
          /* client may have disconnected */
        }
      } else {
        res.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
      }
      res.end();
    }
  } else {
    try {
      const reservoirKey = makeReservoirKey(
        `proto:${sourceProtocol}`,
        route,
        runPrompt,
        runOptions
      );
      const cached = reservoirGet(reservoirKey);
      if (cached) {
        return sendJson(
          res,
          200,
          cached,
          resolvedCorsOrigin,
          _identityHeaders({ requestedModel: canonical.model || body.model, route })
        );
      }

      const result = await generateByRoute(gw, route, runPrompt, runOptions);
      if (!result.success) {
        const status = Number(result.status || result.httpStatus);
        const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
        return sendJson(
          res,
          code,
          inboundWire.protocolErrorBody(
            outputProtocol,
            code,
            result.error || result.content || 'Generation failed',
            { type: result.errorType }
          ),
          resolvedCorsOrigin
        );
      }

      const resolvedModel = canonical.model || result.model || 'default';
      const toolCalls =
        Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0
          ? result.toolUseBlocks.map((tc) => ({
              id: tc.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
              name: tc.name,
              arguments: tc.input || tc.arguments || {},
            }))
          : null;
      const canonicalResp = {
        id: (codexSession && codexSession.id) || `msg_${crypto.randomUUID()}`,
        model: resolvedModel,
        content: result.content,
        // 思考内容：网关成功结果一直带着 result.thinking（aiGatewayGenerateMethod
        // 的池化/非池化两条成功路径都填），这里过去硬编码 null 把它丢了 —— 非流式
        // 的 reasoning-only 回复因此表现为空 content + 无 thinking。
        // 流式路径本来就经 onChunk({type:'thinking'}) 走 Anthropic thinking block。
        thinking: result.thinking || null,
        toolCalls,
        // 'tool_calls'（不是 'tool_use'）是 canonical stopReason 的 OpenAI 侧拼写：
        // shared protocolConverter/anthropic.js:mapStopReason 只认 tool_calls → 'tool_use'，
        // 没有 'tool_use' 键 → 回落 'end_turn'。写 'tool_use' 会让 Anthropic 入站的
        // 非流式响应把「有工具调用」报成「说完了」，Claude Code 因此不执行工具。
        // （openai/gemini 侧由 fromCanonical 的 toolCalls 分支另行覆写，同样正确。）
        stopReason: toolCalls ? 'tool_calls' : 'end_turn',
        usage: toCanonicalUsage(result.tokenUsage),
      };
      const formatted = protocolConverter.convertResponse(canonicalResp, outputProtocol);
      // Persist for previous_response_id chaining (codex/Responses, store:true).
      persistCodexTurn(
        codexSession,
        canonical.messages,
        result.content,
        toolCalls
          ? toolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments }))
          : null
      );
      recordTrainingSample(runPrompt, result.content, {
        provider: result.provider || route.adapterKey || 'proxy',
        adapter: route.adapterKey || result.adapter || null,
        model: resolvedModel,
      });
      reservoirSet(reservoirKey, formatted);
      sendJson(
        res,
        200,
        formatted,
        resolvedCorsOrigin,
        _identityHeaders({
          requestedModel: canonical.model || body.model,
          route,
          result,
        })
      );
    } catch (err) {
      sendJson(res, 500, { error: { message: err.message } }, resolvedCorsOrigin);
    }
  }
}

/**
 * Handle token-counting endpoints locally. Claude Code and Gemini clients send
 * these as sub-requests purely for context budgeting; forwarding them upstream
 * wastes a round trip and 404s on providers that lack the endpoint.
 */
async function handleCountTokens(req, res, protocol) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  try {
    const body = await parseBody(req);
    const tokens = inboundWire.estimateRequestTokens(body);
    if (protocol === PROTOCOLS.GEMINI) {
      return sendJson(res, 200, { totalTokens: tokens }, resolvedCorsOrigin);
    }
    return sendJson(res, 200, { input_tokens: tokens }, resolvedCorsOrigin);
  } catch (err) {
    const status = (err && err.statusCode) || 500;
    return sendJson(
      res,
      status,
      inboundWire.protocolErrorBody(protocol, status, err && err.message),
      resolvedCorsOrigin
    );
  }
}

// ═══════════════════════════════════════════════════════════════════
// ExpandModel Handlers — khy-expand 虚拟模型
// ═══════════════════════════════════════════════════════════════════

/**
 * Handle OpenAI chat/completions for khy-expand model.
 */
async function _handleExpandChatCompletions(req, res, ctx) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  const { stream, userText, messages, system, temperature, maxTokens, maxCompletionTokens } = ctx;
  const expandSvc = getExpandModelService();
  const responseId = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);

  const expandOpts = {
    cwd: process.cwd(),
    messages,
    system,
    temperature,
    maxTokens:
      typeof maxTokens === 'number'
        ? maxTokens
        : typeof maxCompletionTokens === 'number'
          ? maxCompletionTokens
          : undefined,
  };

  if (!stream) {
    const result = await expandSvc.handleExpandModel(userText, expandOpts);
    return sendJson(
      res,
      200,
      {
        id: responseId,
        object: 'chat.completion',
        created,
        model: 'khy-expand',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: result.content || '' },
            finish_reason: 'stop',
          },
        ],
        usage: result.tokenUsage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      },
      resolvedCorsOrigin,
      { ...KHY_EXPAND_IDENTITY_HEADERS }
    );
  }

  // Streaming SSE
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': resolvedCorsOrigin,
    ...KHY_EXPAND_IDENTITY_HEADERS,
  });

  const sendSSE = (data) => {
    try {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  // Role chunk
  sendSSE({
    id: responseId,
    object: 'chat.completion.chunk',
    created,
    model: 'khy-expand',
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  });

  await expandSvc.handleExpandModelStream(userText, {
    ...expandOpts,
    onChunk: (chunk) => {
      const text = chunk?.text || chunk?.content || '';
      if (text) {
        sendSSE({
          id: responseId,
          object: 'chat.completion.chunk',
          created,
          model: 'khy-expand',
          choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
        });
      }
    },
  });

  // Finish chunk
  sendSSE({
    id: responseId,
    object: 'chat.completion.chunk',
    created,
    model: 'khy-expand',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * Handle Anthropic/multi-protocol for khy-expand model.
 */
async function _handleExpandMultiProtocol(req, res, ctx) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  const { userText, messages, system, temperature, maxTokens, stream } = ctx;
  const expandSvc = getExpandModelService();
  const msgId = `msg_${crypto.randomUUID()}`;

  const expandOpts = { cwd: process.cwd(), messages, system, temperature, maxTokens };

  if (!stream) {
    const result = await expandSvc.handleExpandModel(userText, expandOpts);
    return sendJson(
      res,
      200,
      {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: 'khy-expand',
        content: [{ type: 'text', text: result.content || '' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: result.tokenUsage || { input_tokens: 0, output_tokens: 0 },
      },
      resolvedCorsOrigin,
      { ...KHY_EXPAND_IDENTITY_HEADERS }
    );
  }

  // Anthropic SSE streaming
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': resolvedCorsOrigin,
    ...KHY_EXPAND_IDENTITY_HEADERS,
  });

  const sendEvent = (event, data) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  // message_start
  sendEvent('message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: 'khy-expand',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  sendEvent('ping', { type: 'ping' });

  // content_block_start
  sendEvent('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  });

  let fullContent = '';
  await expandSvc.handleExpandModelStream(userText, {
    ...expandOpts,
    onChunk: (chunk) => {
      const text = chunk?.text || chunk?.content || '';
      if (text) {
        fullContent += text;
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        });
      }
    },
  });

  // content_block_stop
  sendEvent('content_block_stop', { type: 'content_block_stop', index: 0 });

  // message_delta
  sendEvent('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: fullContent.length },
  });

  // message_stop
  sendEvent('message_stop', { type: 'message_stop' });
  res.end();
}

/**
 * Handle GET /v1/models — aggregate from all public adapters
 */
async function handleListModels(req, res) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  const gw = getGateway();
  if (!gw.isInitialized()) {
    await gw.init();
  }

  const created = Math.floor(Date.now() / 1000);
  const includeRawRelayModels = shouldExposeRawRelayModels();
  const modelAllowlist = getModelAllowlist();
  const allModels = [];
  const seen = new Set();
  const pushModel = ({
    id,
    owner = 'proxy',
    name = '',
    description = '',
    isDefault = false,
  } = {}) => {
    const normalizedId = String(id || '').trim();
    if (!normalizedId || seen.has(normalizedId)) {
      return;
    }
    if (modelAllowlist && !modelAllowlist.has(normalizedId)) {
      return;
    }
    seen.add(normalizedId);
    allModels.push({
      id: normalizedId,
      object: 'model',
      created,
      owned_by: owner,
      name: name || normalizedId,
      description: description || '',
      is_default: !!isDefault,
    });
  };

  for (const key of PUBLIC_ADAPTERS) {
    try {
      const models = await gw.listModels(key);
      const prefix = ADAPTER_KEY_TO_PREFIX[key] || key;
      for (const m of models) {
        if (!m?.id) {
          continue;
        }
        pushModel({
          id: `${prefix}/${m.id}`,
          owner: key,
          name: m.name || m.id,
          description: m.description || '',
          isDefault: m.isDefault || false,
        });
        if (key === 'relay_api' && includeRawRelayModels) {
          pushModel({
            id: m.id,
            owner: key,
            name: m.name || m.id,
            description: m.description || '',
            isDefault: m.isDefault || false,
          });
        }
        // Compatibility aliases: antigravity/* and nirvana/* route to Trae adapter.
        if (key === 'trae') {
          pushModel({
            id: `antigravity/${m.id}`,
            owner: key,
            name: `Antigravity ${m.name || m.id}`,
            description: m.description || '',
            isDefault: false,
          });
          pushModel({
            id: `nirvana/${m.id}`,
            owner: key,
            name: `Nirvana ${m.name || m.id}`,
            description: m.description || '',
            isDefault: false,
          });
        }
      }
    } catch {
      /* adapter not available */
    }
  }

  // Inject khy-expand virtual model
  try {
    const expandInfo = getExpandModelService().getExpandModelInfo();
    pushModel({
      id: expandInfo.id,
      owner: 'khy',
      name: expandInfo.name || 'KHY ExpandModel',
      description: expandInfo.description || '',
    });
  } catch {
    /* expandModelService not available */
  }

  sendJson(res, 200, { object: 'list', data: allModels }, resolvedCorsOrigin);
}

/**
 * GET /models — 模型身份目录（alias → resolvedModel 完整映射）。
 * 与桌面选择器同源：每条是 ModelIdentity（alias/displayName/resolvedModel/provider/
 * tier/contextWindow/updatedAt），并额外给一份 mapping 供前端 O(1) 比对缓存。
 */
async function handleModelIdentities(req, res) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  try {
    const gw = getGateway();
    if (!gw.isInitialized()) {
      await gw.init();
    }
    const force = new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1';
    const catalog = await require('./modelIdentityCatalog').listIdentities({ gateway: gw, force });
    sendJson(
      res,
      200,
      {
        object: 'list',
        updatedAt: catalog.updatedAt,
        data: catalog.data,
        mapping: catalog.mapping,
      },
      resolvedCorsOrigin
    );
  } catch (err) {
    sendJson(res, 500, { error: { message: err.message || 'model identity catalog unavailable' } }, resolvedCorsOrigin);
  }
}

/**
 * GET /models/:alias/resolve — 返回别名当前实际路由目标；解析失败 404，不 fallback。
 * alias 可能含 `/`（`api/stealth/crux-alpha:free`）或 `:`，路径里转义与否都接受。
 */
async function handleResolveModelAlias(req, res, pathnameOrAlias) {
  const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
  try {
    const catalog = require('./modelIdentityCatalog');
    let alias = '';
    if (typeof pathnameOrAlias === 'string' && pathnameOrAlias.startsWith('/')) {
      alias = catalog.extractAliasFromPath(pathnameOrAlias);
    } else if (typeof pathnameOrAlias === 'string') {
      alias = pathnameOrAlias;
    }
    const url = new URL(req.url, 'http://localhost');
    if (!alias) alias = url.searchParams.get('alias') || '';
    if (!alias) {
      return sendJson(
        res,
        400,
        { object: 'model.resolution', available: false, error: { message: 'alias required' } },
        resolvedCorsOrigin
      );
    }
    const gw = getGateway();
    if (!gw.isInitialized()) {
      await gw.init();
    }
    const resolution = await catalog.resolveAlias({
      gateway: gw,
      alias,
      force: url.searchParams.get('refresh') === '1',
    });
    if (!resolution.available) {
      return sendJson(
        res,
        404,
        {
          object: 'model.resolution',
          alias: resolution.alias,
          available: false,
          reason: resolution.reason || 'alias_not_found',
          error: { message: `alias '${resolution.alias}' cannot be resolved`, code: 'alias_not_resolvable' },
        },
        resolvedCorsOrigin
      );
    }
    sendJson(res, 200, { object: 'model.resolution', ...resolution }, resolvedCorsOrigin);
  } catch (err) {
    sendJson(res, 500, { error: { message: err.message || 'model alias resolution failed' } }, resolvedCorsOrigin);
  }
}

/**
 * Probe an already-listening Khy proxy on host:port without starting a new one.
 * Used on EACCES: Windows returns EACCES (not EADDRINUSE) when another process
 * owns the socket, and blindly throwing makes the watchdog restart forever.
 * @returns {Promise<{ok:boolean, health?:object}>}
 */
function _probeExistingProxy(host, port, timeoutMs = 900, authToken = '') {
  return new Promise((resolve) => {
    const h = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    let settled = false;
    const done = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = http.get(
        {
          host: h,
          port,
          path: '/health',
          timeout: timeoutMs,
          headers: {
            accept: 'application/json',
            ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => {
            body += d;
          });
          res.on('end', () => {
            const unauthorized = res.statusCode === 401;
            try {
              const j = JSON.parse(body);
              done({
                ok:
                  res.statusCode === 200 &&
                  !!j &&
                  (j.status === 'ok' || j.status === 'healthy'),
                health: j,
                unauthorized,
                statusCode: res.statusCode,
                body,
              });
            } catch {
              done({ ok: false, unauthorized, statusCode: res.statusCode, body });
            }
          });
        }
      );
      req.on('timeout', () => {
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        done({ ok: false });
      });
      req.on('error', () => done({ ok: false }));
    } catch {
      done({ ok: false });
    }
  });
}

/**
 * Start the proxy server.
 */
async function startUnlocked(portOrOptions) {
  if (_server) {
    throw new Error('Proxy server already running');
  }
  _shutdownRequested = false;
  await recoverUnfinishedRequests();

  const requestedConfig = resolveStartConfig(portOrOptions);
  const primaryAuth = resolvePrimaryAuthToken({ strict: true });
  const authToken = primaryAuth.token;
  const cfg = loadAuthConfig();
  const authTokens = buildAuthTokenSet(authToken, { managedTokens: cfg.managedTokens });

  // Log token source on start for IDE/client configuration.
  if (primaryAuth.generated) {
    console.log(`[Proxy] Auto-generated auth token: ${maskToken(authToken)}`);
    console.log('[Proxy] Token has been persisted at ~/.khy/proxy_server_auth.json');
  } else if (primaryAuth.source === 'persisted') {
    console.log(`[Proxy] Using persisted auth token: ${maskToken(authToken)}`);
  } else {
    console.log('[Proxy] Using auth token from PROXY_AUTH_TOKEN');
  }

  const requestHandler = async (req, res) => {
    _gatewayStats.totalRequests += 1;
    // Resolve CORS origin once at entry (env-allowlist → loopback fallback → null).
    const resolvedCorsOrigin = resolveProxyCorsOrigin(req.headers.origin);
    const requestUrl = new URL(req.url, 'http://localhost');
    const inbound = inboundWire.protocolFromPath(requestUrl.pathname);

    // CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': resolvedCorsOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-goog-api-key',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
      });
      return res.end();
    }

    // Auth check (always enforced — token is auto-generated if not configured)
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const apiKey = String(req.headers['x-api-key'] || req.headers['x-goog-api-key'] || '').trim();
    const liveCfg = loadAuthConfig();
    const livePrimary = resolvePrimaryAuthToken();
    const liveTokens = buildAuthTokenSet(livePrimary.token, {
      managedTokens: liveCfg.managedTokens,
    });
    const queryKey = parseBoolean(process.env.KHY_ALLOW_QUERY_TOKEN, false)
      ? String(new URL(req.url, 'http://localhost').searchParams.get('key') || '').trim()
      : '';
    const presented = bearer || apiKey || queryKey;
    if (!presented || !tokenMatches(presented, liveTokens)) {
      _gatewayStats.unauthorized += 1;
      return sendJson(
        res,
        401,
        inboundWire.protocolErrorBody(
          inbound ? inbound.protocol : PROTOCOLS.OPENAI,
          401,
          'Unauthorized — use Authorization: Bearer <khy-...> (PROXY_AUTH_TOKEN or PROXY_AUTH_TOKENS)'
        ),
        resolvedCorsOrigin
      );
    }

    const internalTokens = new Set(
      parseList(process.env.PROXY_AUTH_TOKENS)
        .map((token) => normalizeAuthToken(token, { allowEmpty: true }))
        .filter(Boolean)
    );
    req._khyManagedToken = presented === livePrimary.token || internalTokens.has(presented)
      ? null
      : findManagedTokenByPresented(liveCfg.managedTokens, presented);

    // Strip real client IP from incoming request before processing
    delete req.headers['x-forwarded-for'];
    delete req.headers['x-real-ip'];
    delete req.headers['cf-connecting-ip'];
    delete req.headers['true-client-ip'];

    // 保留 Claude Code 追踪头部供下游适配器使用
    req._ccTraceHeaders = {
      'x-client-request-id': req.headers['x-client-request-id'] || '',
      'x-claude-code-session-id': req.headers['x-claude-code-session-id'] || '',
    };

    const url = requestUrl;
    const pathname = url.pathname;

    // Real-time customer quota enforcement — generation endpoints only, and
    // only for managed-token callers bound to a customer. Primary-token and
    // unbound callers pass through unchanged (backward compatible).
    const isGenerationRequest =
      req.method === 'POST' && inbound !== null && inbound.countTokens !== true;
    if (isGenerationRequest) {
      const enforcement = customerQuotaEnforcer.enforce(presented);
      if (!enforcement.allowed) {
        return sendJson(
          res,
          enforcement.status,
          {
            error: {
              message: enforcement.message,
              type:
                enforcement.details && enforcement.details.reason === 'customer_disabled'
                  ? 'customer_disabled'
                  : 'quota_exceeded',
              ...(enforcement.details ? { details: enforcement.details } : {}),
              code: enforcement.code,
              quota: enforcement.scope
                ? {
                    scope: enforcement.scope,
                    used: enforcement.used,
                    limit: enforcement.limit,
                    month: enforcement.month,
                  }
                : undefined,
            },
          },
          resolvedCorsOrigin
        );
      }
      req._khyQuotaCustomer = enforcement.customer || null;
    }

    // Per-token guard: a fixed one-minute rate window plus an in-flight cap.
    // 0 disables either half; defaults are 600 req/min and 64 concurrent.
    const inflightLimit = (() => {
      const n = Number(process.env.KHY_GATEWAY_MAX_INFLIGHT_PER_TOKEN);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 64;
    })();
    const permit = isGenerationRequest
      ? _tokenGuard.acquire(presented, {
          rateLimit: rateLimitPerMinute(),
          inflightLimit,
        })
      : { ok: true, retryAfterMs: 0 };
    if (!permit.ok) {
      _gatewayStats.rateLimited += 1;
      return sendJson(
        res,
        429,
        {
          error: {
            type: 'rate_limit_error',
            message:
              permit.reason === 'inflight'
                ? `Too many concurrent requests for this token (limit ${inflightLimit})`
                : 'Per-token request rate limit exceeded',
          },
        },
        resolvedCorsOrigin,
        { 'Retry-After': String(Math.max(1, Math.ceil(permit.retryAfterMs / 1000))) }
      );
    }

    try {
      if (req.method === 'POST' && pathname === '/v1/chat/completions') {
        await handleChatCompletions(req, res);
      } else if (req.method === 'POST' && pathname === '/v1/messages') {
        await handleMultiProtocol(req, res, PROTOCOLS.ANTHROPIC);
      } else if (req.method === 'POST' && inbound && inbound.countTokens) {
        await handleCountTokens(req, res, inbound.protocol);
      } else if (req.method === 'POST' && inbound && inbound.protocol === PROTOCOLS.GEMINI) {
        await handleMultiProtocol(req, res, PROTOCOLS.GEMINI, {
          modelFromPath: inbound.model,
          streamFromPath: inbound.stream,
        });
      } else if (req.method === 'POST' && pathname === '/v1/responses') {
        await handleMultiProtocol(req, res, PROTOCOLS.CODEX);
      } else if (req.method === 'GET' && pathname === '/v1/models') {
        await handleListModels(req, res);
      } else if (req.method === 'GET' && pathname === '/models') {
        await handleModelIdentities(req, res);
      } else if (req.method === 'GET' && /^\/models\/.+\/resolve$/.test(pathname)) {
        await handleResolveModelAlias(req, res, pathname);
      } else if (req.method === 'POST' && pathname === '/internal/shutdown') {
        if (!tokenMatches(presented, new Set([livePrimary.token]))) {
          return sendJson(res, 403, { error: { message: 'Only the primary gateway token may request shutdown' } }, resolvedCorsOrigin);
        }
        const requestedBootId = String(req.headers['x-khy-proxy-boot-id'] || '');
        if (requestedBootId !== _bootId) {
          return sendJson(res, 409, { error: { message: 'Gateway instance identity changed' } }, resolvedCorsOrigin);
        }
        sendJson(res, 202, { status: 'shutdown_requested' }, resolvedCorsOrigin);
        setImmediate(() => void stop());
      } else if (req.method === 'GET' && pathname === '/health') {
        const r = getReservoirConfig();
        sendJson(
          res,
          200,
          {
            status: 'ok',
            bootId: _bootId,
            adapters: PUBLIC_ADAPTERS,
            protocols: protocolConverter.getSupportedProtocols(),
            activeRequests: _tokenGuard.activeCount(),
            uptimeMs: Date.now() - _gatewayStats.startedAt,
            requests: {
              total: _gatewayStats.totalRequests,
              unauthorized: _gatewayStats.unauthorized,
              rateLimited: _gatewayStats.rateLimited,
              serverErrors: _gatewayStats.serverErrors,
            },
            authTokenSourceConflict: !!_authSourceConflict,
            runtime: _runtime || runtimeIdentity(buildRuntimeStatus(activeConfig, authToken)),
            reservoir: {
              enabled: r.enabled,
              size: _reservoir.size,
              ttlMs: r.ttlMs,
              maxEntries: r.maxEntries,
            },
          },
          resolvedCorsOrigin
        );
      } else if (req.method === 'GET' && pathname === '/reservoir/stats') {
        const r = getReservoirConfig();
        sendJson(
          res,
          200,
          {
            enabled: r.enabled,
            size: _reservoir.size,
            ttlMs: r.ttlMs,
            maxEntries: r.maxEntries,
          },
          resolvedCorsOrigin
        );
      } else {
        sendJson(
          res,
          404,
          inboundWire.protocolErrorBody(
            inbound ? inbound.protocol : PROTOCOLS.OPENAI,
            404,
            'Not found'
          ),
          resolvedCorsOrigin
        );
      }
    } catch (err) {
      // parseBody 超限等带 statusCode 的错误按其真实状态码返回（如 413）。
      const status = (err && err.statusCode) || 500;
      if (status >= 500) _gatewayStats.serverErrors += 1;
      sendJson(
        res,
        status,
        inboundWire.protocolErrorBody(
          inbound ? inbound.protocol : PROTOCOLS.OPENAI,
          status,
          err && err.message
        ),
        resolvedCorsOrigin
      );
    } finally {
      if (isGenerationRequest) _tokenGuard.release(presented);
    }
  };

  let activeConfig = cloneStartConfig(requestedConfig);
  let localHttpServer = null;
  let localHttpsServer = null;

  // 端口冲突（EACCES / EADDRINUSE）时先探测该端口是否已有健康 Khy 代理：
  // 有 → 收养并返回，绝不再起重复实例（历史 60 次 EACCES 的根因）。
  const tryAdoptExisting = async (bindHost, bindPort) => {
    const probeHost =
      !bindHost || bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
    const existing = await _probeExistingProxy(probeHost, bindPort, 1500, authToken);
    if (existing.unauthorized) {
      if (/khy/i.test(String(existing.body || ''))) {
        throw new Error(
          `Gateway port ${probeHost}:${bindPort} is already served by a Khy gateway that rejects this auth token. ` +
            'Refusing to start a duplicate instance: use the running gateway, stop it, or align PROXY_AUTH_TOKEN with its saved token.'
        );
      }
      return null;
    }
    if (!existing.ok) {
      return null;
    }
    const existingHome = existing.health?.runtime?.dataHome;
    if (existingHome && !sameDataHome(existingHome, KHY_DIR)) {
      throw new Error(
        `Gateway port ${probeHost}:${bindPort} belongs to another Khy data home (${existingHome}); this process uses ${KHY_DIR}. ` +
          'Refusing to start a duplicate instance.'
      );
    }
    const adoptedRuntime = runtimeIdentity(
      existing.health && existing.health.runtime
        ? existing.health.runtime
        : buildRuntimeStatus(activeConfig, authToken)
    );
    _runtime = adoptedRuntime;
    console.warn(
      `[Proxy] Port ${bindHost}:${bindPort} is already served by a live Khy proxy; adopting it instead of starting a duplicate.`
    );
    return {
      port: bindPort,
      host: bindHost,
      mode: 'http-only',
      http: { enabled: true, host: bindHost, port: bindPort, url: `http://${probeHost}:${bindPort}` },
      https: null,
      endpoint: `http://${probeHost}:${bindPort}`,
      alreadyRunning: true,
      adopted: true,
      authToken,
      authTokenMasked: maskToken(authToken),
      generatedToken: primaryAuth.generated,
      authTokenSource: primaryAuth.source,
      tokenCount: authTokens.size,
    };
  };

  for (let attempt = 0; attempt <= PORT_RETRY_LIMIT; attempt += 1) {
    localHttpServer = activeConfig.http.enabled ? http.createServer(requestHandler) : null;
    localHttpsServer = activeConfig.https.enabled
      ? https.createServer(
          { cert: activeConfig.https.cert, key: activeConfig.https.key },
          requestHandler
        )
      : null;

    try {
      if (localHttpServer) {
        await listenServer(localHttpServer, activeConfig.http.port, activeConfig.host);
      }
      if (localHttpsServer) {
        await listenServer(localHttpsServer, activeConfig.https.port, activeConfig.host);
      }
      break;
    } catch (err) {
      await closeServer(localHttpServer);
      await closeServer(localHttpsServer);
      localHttpServer = null;
      localHttpsServer = null;
      if (err?.code === 'EACCES' && err?.syscall === 'listen') {
        const bindHost = err.address || activeConfig.host;
        const bindPort = err.port || (activeConfig.http.enabled ? activeConfig.http.port : activeConfig.https.port);
        // Windows 在端口已被另一进程独占时可能返回 EACCES 而不是 EADDRINUSE。
        // 先探测该端口上是否已经有一个健康的 Khy 代理：有 → 收养它。
        const adopted = await tryAdoptExisting(bindHost, bindPort);
        if (adopted) {
          return adopted;
        }
        err.message = `Gateway bind denied (EACCES): the operating system refused ${bindHost}:${bindPort}; this does not prove the port is occupied. Check Windows excluded TCP port ranges, the configured bind address, and endpoint-security policy.`;
      }
      if (err?.code === 'EADDRINUSE' && attempt < PORT_RETRY_LIMIT) {
        // 同端口的健康 Khy 代理已存在 → 收养，不要递增到 9101 形成双实例。
        const bindHost = err.address || activeConfig.host;
        const bindPort =
          err.port || (activeConfig.http.enabled ? activeConfig.http.port : activeConfig.https.port);
        const adopted = await tryAdoptExisting(bindHost, bindPort);
        if (adopted) {
          return adopted;
        }
        const httpPort = activeConfig.http.enabled ? activeConfig.http.port : '-';
        const httpsPort = activeConfig.https.enabled ? activeConfig.https.port : '-';
        console.warn(
          '[Proxy] Listen port conflict on http=%s https=%s, retrying next port set (%d/%d)',
          httpPort,
          httpsPort,
          attempt + 1,
          PORT_RETRY_LIMIT
        );
        activeConfig = bumpStartConfigPorts(activeConfig, 1);
        continue;
      }
      throw err;
    }
  }

  _httpServer = localHttpServer;
  _httpsServer = localHttpsServer;
  _server = _httpServer || _httpsServer;
  _runtimeStartedAt = Date.now();
  _runtime = runtimeIdentity(buildRuntimeStatus(activeConfig, authToken));
  writeRuntimeStatus(_runtime);
  startRuntimeHeartbeat();

  return {
    port: getPort(),
    host: activeConfig.host,
    mode: _runtime.mode,
    http: _runtime.http,
    https: _runtime.https,
    authToken,
    authTokenMasked: maskToken(authToken),
    generatedToken: primaryAuth.generated,
    authTokenSource: primaryAuth.source,
    tokenCount: authTokens.size,
  };
}

/**
 * Start the proxy under the shared cross-process single-flight lock.
 * Callers that already hold the lock (desktop ensureProxyRunning) set
 * KHY_PROXY_START_LOCK_HELD=1 in the child/parent environment.
 */
async function start(portOrOptions) {
  if (parseBoolean(process.env.KHY_PROXY_START_LOCK_HELD, false)) {
    return startUnlocked(portOrOptions);
  }
  const { acquireProxyStartLock } = require('../../utils/proxyStartLock');
  const lock = await acquireProxyStartLock({
    dataHome: KHY_DIR,
    log: (line) => console.log(line),
  });
  try {
    return await startUnlocked(portOrOptions);
  } finally {
    lock.release();
  }
}

/**
 * Stop the proxy server.
 */
function stop() {
  return Promise.resolve().then(async () => {
    if (_shutdownRequested) return;
    _shutdownRequested = true;
    for (const requestId of REQUEST_JOURNAL.keys()) {
      journalRequest(requestId, { state: 'shutdown', outcome: 'shutdown_requested' });
    }
    await Promise.all([closeServer(_httpServer), closeServer(_httpsServer)]);
    _httpServer = null;
    _httpsServer = null;
    _server = null;
    _runtime = null;
    _runtimeStartedAt = 0;
    await _journalWriteQueue;
    clearRuntimeStatus();
  });
}

function isRunning() {
  return !!_httpServer || !!_httpsServer;
}

function getPort() {
  if (_runtime?.http?.enabled && Number.isFinite(_runtime.http.port)) {
    return _runtime.http.port;
  }
  if (_runtime?.https?.enabled && Number.isFinite(_runtime.https.port)) {
    return _runtime.https.port;
  }
  return toPort(process.env.PROXY_PORT, 9100) || 9100;
}

function getRuntimeStatus() {
  if (_runtime) {
    return { ..._runtime, http: { ..._runtime.http }, https: { ..._runtime.https } };
  }
  try {
    const fallback = resolveStartConfig({ port: getPort() });
    return runtimeIdentity(buildRuntimeStatus(fallback, resolvePrimaryAuthToken().token));
  } catch {
    return {
      mode: 'http-only',
      host: process.env.PROXY_HOST || '127.0.0.1',
      http: {
        enabled: true,
        port: toPort(process.env.PROXY_PORT, 9100) || 9100,
        host: process.env.PROXY_HOST || '127.0.0.1',
        url: `http://${process.env.PROXY_HOST || '127.0.0.1'}:${toPort(process.env.PROXY_PORT, 9100) || 9100}`,
      },
      https: {
        enabled: false,
        port: null,
        host: process.env.PROXY_HOST || '127.0.0.1',
        url: '',
        certSource: '',
        certFile: '',
        keyFile: '',
      },
      authTokenMasked: maskToken(resolvePrimaryAuthToken().token),
    };
  }
}

// SIGTERM handler for graceful shutdown (once per process even when the module
// is re-required by tests or multiple entry points).
if (!process.__khyProxySigtermHandlerInstalled) {
  process.__khyProxySigtermHandlerInstalled = true;
  process.on('SIGTERM', async () => {
  // drain: stop() closes HTTP/HTTPS servers, waiting for connections to drain
  // db: close database connections managed by aiManagementServer, no direct db access
  if (isRunning()) {
    console.log('[proxyServer] SIGTERM received, shutting down');
    await stop();
    process.exit(0);
  }
  });
}

module.exports = {
  start,
  stop,
  // Exposed for unit tests (codex/Responses streaming golden-sequence asserts).
  handleMultiProtocol,
  handleModelIdentities,
  handleResolveModelAlias,
  isRunning,
  getPort,
  getRuntimeStatus,
  getAuthStatus,
  setAuthToken,
  rotateAuthToken,
  listManagedTokens,
  createManagedToken,
  setManagedTokenEnabled,
  deleteManagedToken,
  rotateManagedToken,
  normalizeAuthToken,
  // Exposed for port-conflict adoption tests (read-only health probe).
  _probeExistingProxy,
};
