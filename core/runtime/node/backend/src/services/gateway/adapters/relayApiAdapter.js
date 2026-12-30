/**
 * Relay API Adapter — connect to third-party OpenAI-compatible Claude API relays.
 *
 * Supports:
 * - AWS Bedrock relay (Lambda/API Gateway)
 * - Third-party relay stations (OpenAI-SB, API2D, OhMyGPT, etc.)
 * - Self-hosted VPS reverse proxy (Nginx, Caddy)
 * - Cloudflare Workers proxy
 *
 * Config via environment variables:
 *   RELAY_API_ENDPOINT=https://your-relay.com/v1
 *   RELAY_API_KEY=sk-xxx
 *   RELAY_API_MODEL=claude-sonnet-4-6
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');

const { PRIMARY: MODELS } = require('../../../constants/models');
const { extractPrimaryApiKey } = require('../../apiKeyFormat');
const _parseMs = require('../_envParse')._parseMs;
const {
  downscaleGlmVisionImages,
  downscaleImageBlocksInMessages,
} = require('../glmVisionImageDownscale');
const { clampMaxTokensForGlmVision } = require('../glmVisionMaxTokens');
const { clampTextBudgetInMessages } = require('../glmVisionTextBudget');
const { createAdapterRuntimeDiagnosticsStore } = require('../runtimeDiagnosticsStore');

const { createAbortError, isAbortLikeError } = require('./_abortHelpers');
const { normalizeCacheUsage } = require('./_cacheUsage');
const { isOfficialAnthropicBase } = require('./_anthropicToolWire');
const { classifyAdapterError: _sharedClassify } = require('./_errorClassifiers');
const { parseOpenAISseStream } = require('./_openaiSseStream');
const { createProtocolHandler } = require('./_protocolPipeline');
const { emitReasoningChunk } = require('./_reasoningExtract');
const { connectThroughProxy: _sharedConnectProxy } = require('./_proxyTunnel');
const { buildSuccess, buildFailure } = require('./_responseBuilder');
const {
  isTransientError: _sharedIsTransient,
  sleepAbortable: _sharedSleep,
} = require('./_retryWithBackoff');
const _adaptiveParamStrip = require('./adaptiveParamStrip');
// Model-name SSOT: relay default flows from constants/models.js
// (env RELAY_API_MODEL still overrides at call sites).

const DEFAULT_MODEL = MODELS.relay;
const TIMEOUT_MS = 120_000;
const _relayKeepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 });
const _relayHttpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 });

// Standard Anthropic Messages API version. The prior hardcoded '2024-10-22'
// is not a valid Anthropic version date and risks rejection by strict relays;
// '2023-06-01' is the published stable version. Overridable for relays that
// pin a newer dated version.
const ANTHROPIC_VERSION =
  process.env.RELAY_ANTHROPIC_VERSION || process.env.ANTHROPIC_VERSION || '2023-06-01';
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_RETRY_TOTAL_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 350;
const DEFAULT_RETRY_MAX_DELAY_MS = 1800;
const _runtimeDiagnosticsStore = createAdapterRuntimeDiagnosticsStore('relay_api');
let _runtimeDiagnostics = _runtimeDiagnosticsStore.createEmptyDiagnostic();
const _openaiHandler = createProtocolHandler({ protocol: 'openai', adapterName: 'relay_api' });
const _anthropicHandler = createProtocolHandler({
  protocol: 'anthropic',
  adapterName: 'relay_api',
});
const _responsesHandler = createProtocolHandler({
  protocol: 'responses',
  adapterName: 'relay_api',
});
const _geminiHandler = createProtocolHandler({
  protocol: 'gemini',
  adapterName: 'relay_api',
});

/**
 * 给 Anthropic 请求体打 prompt 缓存断点（cache_control）。
 *
 * 断点只打两处：system 末块 + tools 末项。Anthropic 缓存的是「断点之前的前缀」，
 * 多打一个断点就多付一份 cache_creation —— 所以不是每个 block 都打。
 *
 * 默认只对官方 Anthropic 端点生效：中转商多半静默忽略未知字段，严格的会 400
 * （unknown field），默认开反而制造失败。KHY_PROMPT_CACHE=1 可对任意 anthropic
 * 协议端点强制开，=0 关闭。claudeAdapter 有自己的等价实现（stable-prefix 模式），
 * 这里补的是 relay / DeepSeek anthropic 端点这条此前完全没有断点的路径。
 * @param {object} body 已构建的 Anthropic 请求体（就地修改）
 * @param {string} baseUrl 本次实际端点
 * @returns {boolean} 是否打了断点
 */
function _applyPromptCacheBreakpoints(body, baseUrl) {
  if (!body || typeof body !== 'object') {
    return false;
  }
  const gate = String(process.env.KHY_PROMPT_CACHE || '')
    .trim()
    .toLowerCase();
  if (gate === '0' || gate === 'false') {
    return false;
  }
  const forced = gate === '1' || gate === 'true';
  if (!forced && !isOfficialAnthropicBase(baseUrl)) {
    return false;
  }

  let applied = false;
  if (typeof body.system === 'string' && body.system.length > 0) {
    body.system = [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }];
    applied = true;
  } else if (Array.isArray(body.system) && body.system.length > 0) {
    const last = body.system[body.system.length - 1];
    if (last && last.type === 'text' && !last.cache_control) {
      body.system[body.system.length - 1] = { ...last, cache_control: { type: 'ephemeral' } };
      applied = true;
    }
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const last = body.tools[body.tools.length - 1];
    if (last && !last.cache_control) {
      body.tools[body.tools.length - 1] = { ...last, cache_control: { type: 'ephemeral' } };
      applied = true;
    }
  }
  return applied;
}

/** Strip the internal `api:<pool>:` routing prefix before it reaches a URL. */
function _bareModelName(model) {
  return String(model || '').replace(/^api:[^:]+:/, '');
}

/**
 * Build a Gemini generateContent URL from whatever shape the provider preset
 * stored: bare host, /v1beta, /models, Vertex publishers/google, or a full
 * :generateContent URL.
 */
function buildGeminiUrl(endpoint, model, streaming) {
  const method = streaming ? 'streamGenerateContent' : 'generateContent';
  const suffix = streaming ? '?alt=sse' : '';
  const bare = _bareModelName(model);
  let base = String(endpoint || '').replace(/\/+$/, '');
  if (/:(?:generateContent|streamGenerateContent)$/.test(base)) {
    return base.replace(/:(?:generateContent|streamGenerateContent)$/, `:${method}`) + suffix;
  }
  if (/\/models$/.test(base) || /\/publishers\/[^/]+$/.test(base)) {
    return `${base}/${bare}:${method}${suffix}`;
  }
  if (/\/v\d+(?:beta\d*)?$/.test(base)) {
    return `${base}/models/${bare}:${method}${suffix}`;
  }
  return `${base}/v1beta/models/${bare}:${method}${suffix}`;
}

// ── Tool Calling 转换 (Anthropic ↔ OpenAI) ──
// convertToolsToOpenAI + convertMessagesWithTools eliminated — now handled by
// _protocolPipeline.buildRequestBody() internally.

// extractToolCallsFromResponse eliminated — now handled by
// _protocolPipeline.parseJsonResponse() internally.

let _available = null;
let _modelsCache = { at: 0, list: null };

function getRuntimeDiagnostics(options = {}) {
  return _runtimeDiagnosticsStore.get(_runtimeDiagnostics, options);
}

function getRequestId(options = {}) {
  return String(options.requestId || options.traceId || '').trim();
}

/**
 * 判定 relay 请求是否应剥离 tools 声明(小模型不支持 function calling)。
 * 必须在 buildRequestBody 之前判定:剥离 tools 时消息转换须以 useToolRole=false
 * 降级(工具块内联为纯文本),否则 messages 残留 role:'tool'/'tool_calls' 而顶层无
 * tools 声明 → 严格 OpenAI 兼容端点(stepfun step_plan 等)返回 HTTP 400
 * "Unrecognized chat message"(实测 step-3.7-flash 工具回合反复 400)。
 * 与 multiFreeService 同源(单一真源 modelToolingCapability),门控关 → 名字正则。
 *
 * 两个输入维度(2026-09-23 起只认正面证据,见 BUG-014):模型维 measured + 通道维
 * routeRejects。名字不再决定这里。
 * @param {string} model
 * @param {object} options
 * @param {boolean} [options._toolCapProbe] - 能力探测必须真发 tools,绝不剥离
 * @param {string} [options.__relayEndpoint] - 通道身份:本次实际请求的端点
 * @returns {boolean}
 */
function _shouldStripToolsForRelay(model, options = {}) {
  try {
    if (options._toolCapProbe) {
      return false;
    } // 探测必须保留 tools
    const _toolCap = require('../modelToolingCapability');
    if (_toolCap.isEnabled()) {
      let _measured = null;
      let _routeRejects = false;
      let _challenge = false;
      try {
        const _store = require('../toolCapabilityStore');
        // 按来源读(P4):text 只在测出它的那条适配器上生效;native 全局共享。
        _measured = _store.getVerdictFor(model, { adapter: 'relay_api' });
        const _routeParts = { adapter: 'relay_api', endpoint: options.__relayEndpoint, model };
        _routeRejects = _store.routeRejectsToolsFor(_routeParts);
        // 隔离式挑战(P3):被剥离的模型每 N 次请求放行一次原生,好让模型有机会推翻判定。
        // 通道已被记为拒收时不挑战 —— 那是通道的定论,改由它自己的 TTL 到期重试。
        if (!_routeRejects) {
          const _routeId = require('../capabilityModelKey').routeKey(_routeParts);
          _challenge = require('../toolChallengeCadence').shouldChallenge(_routeId);
        }
      } catch {
        /* best effort */
      }
      return _toolCap.shouldStripUpstreamTools(model, {
        measured: _measured,
        routeRejects: _routeRejects,
        challenge: _challenge,
      });
    }
  } catch {
    /* capability store 不可用 → 名字启发 */
  }
  return (
    /(mini|lite|flash|haiku|small|7b|8b|3b|1\.5b|nano|tiny)/i.test(String(model || '')) &&
    !/deepseek-v[3-9]/i.test(String(model || '')) &&
    !/sensenova-\d/i.test(String(model || ''))
  );
}

function mapRuntimeCategory(errorType = '', errorText = '') {
  const normalizedType = String(errorType || '')
    .trim()
    .toLowerCase();
  const normalizedText = String(errorText || '')
    .trim()
    .toLowerCase();
  if (normalizedType === 'timeout' || normalizedText.includes('timeout')) {
    return 'stall';
  }
  if (
    normalizedType === 'network' ||
    normalizedType === 'process' ||
    normalizedType === 'cancelled' ||
    /econn|socket|network|transport|aborted|cancelled|canceled/.test(normalizedText)
  ) {
    return 'transport';
  }
  return '';
}

function recordRuntimeFailure(options = {}, payload = {}) {
  _runtimeDiagnostics = _runtimeDiagnosticsStore.record(
    _runtimeDiagnostics,
    {
      requestId: getRequestId(options),
      ...payload,
    },
    {
      fallbackTrigger: 'request_failed',
    }
  );
}

function recordRuntimeRecovery(options = {}, summary = '', diagnosis = '') {
  if (Number(_runtimeDiagnostics.at || 0) <= 0 || _runtimeDiagnostics.healed) {
    return;
  }
  _runtimeDiagnostics = _runtimeDiagnosticsStore.record(
    _runtimeDiagnostics,
    {
      requestId: getRequestId(options),
      healed: true,
      trigger: 'request_recovered',
      category: 'recovery',
      phase: 'response',
      summary,
      diagnosis,
      lastError: '',
    },
    {
      fallbackTrigger: 'request_recovered',
    }
  );
}

/**
 * Extract text from an OpenAI Responses API JSON body (output[].content[].text).
 * Returns empty string if the shape doesn't match — fail-soft fallback.
 */
function _extractResponsesApiText(data) {
  if (!data || typeof data !== 'object') {
    return '';
  }
  const output = Array.isArray(data.output) ? data.output : [];
  let text = '';
  for (const item of output) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && part.type === 'output_text' && typeof part.text === 'string') {
          text += part.text;
        }
      }
    }
  }
  return text;
}

function normalizeRelayHostname(hostname) {
  const raw = String(hostname || '').trim();
  if (!raw) {
    return '127.0.0.1';
  }
  if (raw === 'localhost') {
    return '127.0.0.1';
  }
  // URL.hostname for IPv6 literals is bracketed (e.g. "[::1]"), but
  // node http/https request expects plain host without brackets.
  return raw.replace(/^\[([^\]]+)\]$/, '$1');
}

// NOTE: Byte-identical body to _adapterUtils.parsePositiveInt, but the `max`
// default diverges (local: 8, leaf: Infinity). Kept local (not merged) to
// preserve strict logic conservation: swapping in the leaf would change this
// function's default clamp behavior. All call sites below pass an explicit max.
function _parsePositiveInt(raw, fallback, min = 1, max = 8) {
  const parsed = parseInt(String(raw ?? fallback), 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    return fallback;
  }
  return Math.min(max, parsed);
}

// _parseMs 已收敛至 gateway/_envParse.js(Batch 2 纯函数原子层);保留本地
// 常量名,调用点逐字节不变。

// Delegates to shared _retryWithBackoff.isTransientError (Phase 2B)
function _isTransientRelayError(err, statusCode = 0, errorText = '') {
  // Build a synthetic error object the shared classifier can inspect
  const msg = String(errorText || err?.message || '');
  const synth = { message: msg, statusCode: Number(statusCode || 0) };
  if (_sharedIsTransient(synth)) {
    return true;
  }
  // Relay-specific extras not in shared module
  const lower = msg.toLowerCase();
  if (
    /deadline exceeded|client network socket disconnected.*tls|eai_again|ehostunreach|enetunreach|broken pipe/i.test(
      lower
    )
  ) {
    return true;
  }
  return false;
}

// Delegates to shared _errorClassifiers.classifyAdapterError (Phase 2B)
function _classifyRelayFailure(errorText = '', statusCode = 0) {
  return _sharedClassify(errorText, { statusCode: Number(statusCode || 0) });
}

// Delegates to shared _retryWithBackoff.sleepAbortable (Phase 2B)
const _sleepAbortable = _sharedSleep;

// ── Config helpers ──

function getConfig() {
  return {
    endpoint: process.env.RELAY_API_ENDPOINT || '',
    key: extractPrimaryApiKey(process.env.RELAY_API_KEY),
    model: process.env.RELAY_API_MODEL || DEFAULT_MODEL,
  };
}

// ── Endpoint failover (P1 IDE-channel stability) ──
// A misconfigured/dead RELAY_API_ENDPOINT (e.g. pointing at a host that 404s every
// request) used to loop the same dead endpoint until the retry budget burned out
// with no output. When the user supplies alternates via RELAY_API_ENDPOINT_FALLBACKS
// (comma-separated), we advance to the next candidate on *structural* failures
// (endpoint dead: 404 / DNS / refused / 5xx host-down) — never on auth/rate-limit/
// success, which are not the endpoint's fault and would just duplicate the request.
// The first candidate that succeeds is remembered (sticky) so later calls start from
// the known-good endpoint. With NO fallbacks configured, the candidate list collapses
// to the single primary and behavior is byte-for-byte identical to before.
const _RELAY_FAILOVER_ERROR_TYPES = new Set([
  'unavailable',
  'network',
  'server_error',
  'bad_request',
]);
let _stickyEndpoint = null; // last endpoint (normalized) that produced a success

function _normalizeEndpoint(e) {
  return String(e || '')
    .trim()
    .replace(/\/+$/, '');
}

/**
 * 端点候选顺序。
 *
 * `allowSticky=false` 时必须禁用 sticky：sticky 是**模块级**「上次哪个端点通了」，
 * 只对「本进程唯一的 env relay 端点」有意义。多卡片路由（ccSwitch bridge）每次带
 * 显式 apiEndpoint，若仍让 sticky 排第一，上一个请求成功的卡片端点（实测 tierflow）
 * 就会被塞进下一个毫不相干的请求（deepseek）最前面，拿到 401 并污染冷却 —— 今天
 * 真机日志里 `tierflow.cn + deepseek` 的 401 正是这条路径。
 */
function _resolveEndpointCandidates(primary, allowSticky = true) {
  const out = [];
  const seen = new Set();
  const push = (e) => {
    const v = _normalizeEndpoint(e);
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  };
  // Sticky known-good endpoint first (fast path once we've found one).
  if (allowSticky && _stickyEndpoint) {
    push(_stickyEndpoint);
  }
  push(primary);
  for (const f of String(process.env.RELAY_API_ENDPOINT_FALLBACKS || '').split(',')) {
    push(f);
  }
  return out;
}

function _isEndpointStructuralFailure(errorType) {
  return _RELAY_FAILOVER_ERROR_TYPES.has(String(errorType || '').toLowerCase());
}

// Indirection seam so tests can drive the failover orchestration deterministically
// without standing up real HTTP endpoints. Production always routes through
// _generateOnce; tests overwrite _impl.generateOnce to script per-endpoint results.
const _impl = {
  generateOnce: (...a) => _generateOnce(...a),
  makeRequest: (...a) => makeRequest(...a),
  parseOpenAiJson: (...a) => _openaiHandler.parseJsonResponse(...a),
};

// 同模型多上游：只有「换条路可能活」的失败才值得切（auth/bad_request 换上游也一样失败）。
const _UPSTREAM_SWITCHABLE_TYPES = new Set([
  'unavailable',
  'model_not_found',
  'server_error',
  'network',
  'timeout',
  'rate_limit',
]);

/** 这次请求实际在说哪种线（学到值 > serviceType > 端点后缀；与 _generateOnce 同序）。 */
function _wireOfOptions(options = {}) {
  const ep = String(options.apiEndpoint || '').trim();
  if (options._relayProtocolSource !== 'slot' && ep) {
    try {
      const learned = require('../endpointWireStore').getWire(ep);
      if (learned && learned.wire) {
        return learned.wire;
      }
    } catch {
      /* fall through */
    }
  }
  const st = String(options.serviceType || '')
    .trim()
    .toLowerCase();
  if (st === 'anthropic' || st === 'responses' || st === 'gemini' || st === 'openai') {
    return st;
  }
  if (/\/anthropic(\/|$)/i.test(ep)) {
    return 'anthropic';
  }
  if (/\/responses(\/|$)/i.test(ep)) {
    return 'responses';
  }
  if (/:generateContent|:streamGenerateContent|generativelanguage\.googleapis\.com|\/gemini(\/|$)/i.test(ep)) {
    return 'gemini';
  }
  return 'openai';
}

/**
 * 学到值优先于卡片声明（用户显式在槽位页钉的线不动）：同端点上一轮撞过 400 后换线成功，
 * 这里直接以学到的线开局，省掉同一失败往返。换线重试那一轮（_wireSwapAttempted）尊重调用方
 * 给的线，否则会被旧学到值改回去。
 */
function _withLearnedWire(options = {}) {
  if (options._relayProtocolSource === 'slot' || options._wireSwapAttempted) {
    return options;
  }
  const ep = String(options.apiEndpoint || '').trim();
  if (!ep) {
    return options;
  }
  try {
    // 与换线同一门：门关 → 既不许换线、也不许用学到值开局（回退到卡片声明）。
    if (!require('./wireSwapPlan').isEnabled(process.env)) {
      return options;
    }
    const learned = require('../endpointWireStore').getWire(ep);
    if (learned && learned.wire && learned.wire !== options.serviceType) {
      return { ...options, serviceType: learned.wire };
    }
  } catch {
    /* 学到值不可用 → 保持卡片声明 */
  }
  return options;
}

/**
 * 一次上游尝试 + 至多一次自动换线。
 *
 * 400 且报文点名内容形状 → wireSwapPlan 给出另一条线，用同一端点/密钥重建请求重试
 * 一次；成功则把学到的线记进 endpointWireStore（下次直接以它开局）。
 * 门 KHY_WIRE_SWAP 关 → planWireSwap 恒 null，行为与今天逐字节一致。
 */
async function _generateWithWireSwap(prompt, options = {}) {
  const firstOptions = _withLearnedWire(options);
  const first = await _impl.generateOnce(prompt, firstOptions);
  if (!first || first.success || options._wireSwapAttempted) {
    return first;
  }
  if (Number(first.statusCode) !== 400) {
    return first;
  }
  let plan = null;
  try {
    plan = require('./wireSwapPlan').planWireSwap({
      errorText: first.error || first.errorDetail || '',
      currentWire: _wireOfOptions(firstOptions),
      env: process.env,
    });
  } catch {
    plan = null;
  }
  if (!plan) {
    return first;
  }
  if (typeof options.onChunk === 'function') {
    try {
      options.onChunk({
        type: 'status',
        text: `换线重试：${_wireOfOptions(firstOptions)} → ${plan.wire}（${plan.reason}）`,
      });
    } catch {
      /* best effort */
    }
  }
  const second = await _impl.generateOnce(prompt, {
    ...firstOptions,
    serviceType: plan.wire,
    _wireSwapAttempted: true,
  });
  if (second && second.success) {
    try {
      require('../endpointWireStore').recordWire(firstOptions.apiEndpoint, plan.wire);
    } catch {
      /* 学到值写失败不影响本次结果 */
    }
  }
  return second;
}

/** 同模型多上游：按候选顺序尝试，只在可切换的失败上换上游。 */
async function _generateWithCandidates(prompt, options, candidates) {
  let pools = null;
  try {
    pools = require('../sameModelUpstreamPools');
  } catch {
    pools = null;
  }
  let last = null;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const startedAt = Date.now();
    const result = await _generateWithWireSwap(prompt, {
      ...options,
      apiEndpoint: cand.endpoint,
      apiKey: cand.key,
      // 候选卡没声明协议时交给端点后缀推断，绝不沿用上一张卡的 serviceType
      // （那会把 A 卡的线强加给 B 卡，正是本次要治的错配）。
      serviceType: cand.serviceType || undefined,
      _relayBridgeModel: cand.model || options._relayBridgeModel,
      _relayProtocolSource: i === 0 ? options._relayProtocolSource : 'card',
      _upstreamCandidates: null, // 防递归
    });
    if (result && result.success) {
      if (pools) {
        try {
          pools.noteUpstreamSuccess(cand.poolId, Date.now() - startedAt);
        } catch {
          /* best effort */
        }
      }
      return { ...result, upstreamPool: cand.poolId, upstreamCard: cand.cardId };
    }
    last = result;
    const type = String((result && result.errorType) || '').toLowerCase();
    if (pools) {
      try {
        pools.noteUpstreamFailure(cand.poolId, type);
      } catch {
        /* best effort */
      }
    }
    const hasMore = i < candidates.length - 1;
    if (!hasMore || !_UPSTREAM_SWITCHABLE_TYPES.has(type)) {
      return result;
    }
    if (typeof options.onChunk === 'function') {
      try {
        options.onChunk({
          type: 'status',
          text: `同模型切换上游 ${i + 2}/${candidates.length}（${cand.cardName || cand.poolId}，原因 ${type}）`,
        });
      } catch {
        /* best effort */
      }
    }
  }
  return last;
}

// Test-only: reset the sticky known-good endpoint between cases.
function _resetEndpointState() {
  _stickyEndpoint = null;
}

// ── HTTP request with optional proxy support ──

function makeRequest(
  url,
  { method = 'POST', headers = {}, body, timeout = TIMEOUT_MS, signal = null } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError(signal.reason));
      return;
    }

    let settled = false;
    const connectReq = null;
    let activeReq = null;

    const finish = (fn, value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          /* ignore */
        }
      }
      fn(value);
    };
    const finishResolve = (value) => finish(resolve, value);
    const finishReject = (err) => finish(reject, err);
    const onAbort = () => {
      const abortErr = createAbortError(signal ? signal.reason : null);
      try {
        if (connectReq && !connectReq.destroyed) {
          connectReq.destroy(abortErr);
        }
      } catch {
        /* ignore */
      }
      try {
        if (activeReq && !activeReq.destroyed) {
          activeReq.destroy(abortErr);
        }
      } catch {
        /* ignore */
      }
      finishReject(abortErr);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;

    // Resolve proxy: env vars + TLS Sidecar (shared _proxyTunnel, Phase 2B)
    const proxyUrl =
      process.env.https_proxy ||
      process.env.HTTPS_PROXY ||
      process.env.http_proxy ||
      process.env.HTTP_PROXY;
    let effectiveProxy = proxyUrl;
    try {
      const sidecar = require('../tlsSidecar');
      if (sidecar.shouldProxy(parsed.hostname)) {
        effectiveProxy = sidecar.getProxyUrl();
      }
    } catch {
      /* sidecar not available */
    }

    const keepAlive = String(process.env.KHY_RELAY_KEEPALIVE || '1').trim().toLowerCase() !== '0';
    const options = {
      hostname: normalizeRelayHostname(parsed.hostname),
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers: keepAlive ? headers : { ...headers, Connection: 'close' },
      agent: keepAlive
        ? parsed.protocol === 'https:'
          ? _relayKeepAliveAgent
          : _relayHttpKeepAliveAgent
        : false,
      timeout,
    };

    const sendDirect = () => {
      activeReq = mod.request(options, handleResponse(finishResolve, finishReject));
      activeReq.on('error', finishReject);
      activeReq.on('timeout', () => {
        activeReq.destroy();
        finishReject(new Error('request timeout'));
      });
      if (body) {
        activeReq.write(typeof body === 'string' ? body : JSON.stringify(body));
      }
      activeReq.end();
    };

    // Proxy tunnel via shared connectThroughProxy (Phase 2B — eliminates ~30 lines)
    if (effectiveProxy && parsed.protocol === 'https:') {
      _sharedConnectProxy(effectiveProxy, parsed.hostname, parsed.port || 443, timeout)
        .then((socket) => {
          activeReq = https.request(
            { ...options, socket, agent: false },
            handleResponse(finishResolve, finishReject)
          );
          activeReq.on('error', finishReject);
          activeReq.on('timeout', () => {
            activeReq.destroy();
            finishReject(new Error('request timeout'));
          });
          if (body) {
            activeReq.write(typeof body === 'string' ? body : JSON.stringify(body));
          }
          activeReq.end();
        })
        .catch((err) => {
          process.stderr.write(
            '[RELAY-PROXY-FALLBACK] proxy=' +
              effectiveProxy +
              ' target=' +
              parsed.hostname +
              ' err=' +
              (err && err.message ? err.message : String(err)) +
              ' → falling back to direct\n'
          );
          sendDirect();
        }); // proxy failed, fall through to direct
      return;
    }

    sendDirect();
  });
}

function handleResponse(resolve, reject) {
  return (res) => {
    const status = res.statusCode;
    const isEventStream = res.headers['content-type']?.includes('text/event-stream');
    // 门控 KHY_RELAY_ERROR_BODY_DIAG(默认开;显式 0/false/off/no 关 → 逐字节回退旧行为:
    // 任何 event-stream 都当流 resolve、不保留 rawBody)。开门时:仅 2xx 的 event-stream 当正常流,
    // 非 2xx 一律排干响应体读出真错误码。
    const _diagOn = (() => {
      try {
        const v = String(process.env.KHY_RELAY_ERROR_BODY_DIAG ?? 'true')
          .trim()
          .toLowerCase();
        return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
      } catch {
        return true;
      }
    })();
    // 诊断根治:仅当**成功**(2xx)的 event-stream 才当作正常流直接返回。
    // GLM / 智谱等 SSE 端点在 4xx/5xx 时也会回 `text/event-stream`,把错误原因
    // (`{ error: { code, message } }` 或 SSE `data:` 事件)写在响应体里 —— 若照旧当流
    // resolve `{ stream }`,上层 `!res.stream` 诊断分支被跳过,错误体被 SSE 解析器读成空内容,
    // 最终打印 `HTTP 4xx ... detail:`(空),真错误码(1210/1211/1002…)永远看不到。
    // 因此:非 2xx 一律排干响应体读出原始文本,交给 4xx 诊断分支,绝不当流处理。
    if (isEventStream && (!_diagOn || (status >= 200 && status < 300))) {
      resolve({ status, stream: res, headers: res.headers });
      return;
    }
    let data = '';
    res.on('data', (chunk) => {
      data += chunk;
    });
    res.on('end', () => {
      // 始终保留原始响应体文本(rawBody),即便 JSON.parse 失败或体为空 —— 诊断分支据此
      // 打印真实错误体,不再吞成空 detail。
      const rawBody = data;
      try {
        resolve({ status, data: JSON.parse(data), rawBody, headers: res.headers });
      } catch {
        resolve({ status, data, rawBody, headers: res.headers });
      }
    });
    res.on('error', reject);
  };
}

// ── SSE stream parser (replaced by shared _openaiSseStream, Phase 5B) ──

async function parseSSEStream(stream, onChunk, signal = null, staleOptions = null) {
  const result = await parseOpenAISseStream(stream, onChunk, {
    signal,
    enableToolCalls: true,
    enableThinking: true,
    enableStaleDetection: staleOptions !== false,
    staleOptions:
      staleOptions !== false
        ? {
            provider: (staleOptions && staleOptions.provider) || 'default',
            onStale: (elapsed) => {
              if (onChunk) {
                try {
                  onChunk({
                    type: 'status',
                    text: `Stream stale: no data for ${Math.round(elapsed / 1000)}s`,
                  });
                } catch {
                  /* ignore */
                }
              }
            },
          }
        : null,
  });

  // Preserve original return shape: toolUseBlocks is null when empty (not [])
  const toolUseBlocks = result.toolUseBlocks.length > 0 ? result.toolUseBlocks : null;

  return {
    content: result.content,
    thinking: result.thinking,
    reasoning: result.reasoning || result.thinking || null,
    reasoningTokens: result.reasoningTokens || 0,
    reasoningUnreturned: !!result.reasoningUnreturned,
    model: result.model,
    toolUseBlocks,
    finishReason: result.finishReason,
    usage: result.usage,
    interrupted: result.interrupted,
  };
}

// parseAnthropicSSEStream eliminated — now handled by
// _protocolPipeline.parseStreamResponse() (delegates to _anthropicSseStream).

// ── Adapter interface ──

function detect(forceRefresh = false) {
  if (_available !== null && !forceRefresh) {
    return _available;
  }
  const cfg = getConfig();
  _available = !!(cfg.endpoint && cfg.key);
  if (forceRefresh) {
    _modelsCache = { at: 0, list: null };
  }
  return _available;
}

function parseRelayModelHints() {
  const raw = String(process.env.RELAY_API_MODELS || '').trim();
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((id) => ({
      id,
      name: id,
      isDefault: false,
      provider: 'relay_api',
      description: '',
      discoverySource: 'hint',
    }));
}

async function listModels() {
  const cfg = getConfig();
  const endpoint = (cfg.endpoint || '').replace(/\/+$/, '');
  const key = cfg.key || '';

  const fallback = [
    {
      id: cfg.model || DEFAULT_MODEL,
      name: cfg.model || DEFAULT_MODEL,
      isDefault: true,
      provider: 'relay_api',
      description: '',
      discoverySource: 'config',
    },
    ...parseRelayModelHints(),
  ];

  if (!endpoint || !key) {
    return fallback;
  }

  const now = Date.now();
  if (_modelsCache.list && now - _modelsCache.at < MODELS_CACHE_TTL_MS) {
    return _modelsCache.list;
  }

  try {
    const res = await makeRequest(`${endpoint}/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
      body: null,
      timeout: 15000,
    });
    if (res.status === 200 && res.data) {
      const rows = Array.isArray(res.data.data) ? res.data.data : [];
      const models = rows
        .map((m) => ({
          id: String(m.id || '').trim(),
          name: String(m.id || '').trim(),
          isDefault: String(m.id || '').trim() === (cfg.model || DEFAULT_MODEL),
          provider: 'relay_api',
          description: '',
          discoverySource: 'remote',
        }))
        .filter((m) => !!m.id);

      if (models.length > 0) {
        _modelsCache = { at: now, list: models };
        return models;
      }
    }
  } catch {
    // fallback below
  }

  _modelsCache = { at: now, list: fallback };
  return fallback;
}

async function generate(prompt, options = {}) {
  if (process.env.KHY_DEBUG_TOOLS === '1') {
    console.error(
      `[DEBUG-ADAPTER] relayApiAdapter.generate model=${options.model} tools=${Array.isArray(options.tools) ? options.tools.length : 0}`
    );
  }
  const cfg = getConfig();
  const primary = options.apiEndpoint || cfg.endpoint;
  // 调用方给了显式端点（ccSwitch 卡片 / 候选）→ 禁 sticky；只有走 env relay
  // 端点时才允许「上次通的端点优先」。
  const explicitEndpoint = Boolean(String(options.apiEndpoint || '').trim());
  const candidates = _resolveEndpointCandidates(primary, !explicitEndpoint);

  // 同模型多上游：候选来自 cardProtocolBridge（当前卡恒第一，其余按健康/延迟排序）。
  // 有第二上游才走候选循环；否则逐字节回退今天的单上游路径。
  const upstreams = Array.isArray(options._upstreamCandidates)
    ? options._upstreamCandidates.filter((c) => c && c.endpoint && c.key)
    : [];
  if (upstreams.length > 1) {
    return _generateWithCandidates(prompt, options, upstreams);
  }

  // No alternates configured → single candidate → identical to legacy behavior.
  if (candidates.length <= 1) {
    const r = await _generateWithWireSwap(prompt, options);
    if (r && r.success && !explicitEndpoint) {
      _stickyEndpoint = candidates[0] || _stickyEndpoint;
    }
    return r;
  }

  let last = null;
  for (let i = 0; i < candidates.length; i++) {
    const ep = candidates[i];
    const hasMore = i < candidates.length - 1;
    const r = await _generateWithWireSwap(prompt, { ...options, _endpointOverride: ep });
    if (r && r.success) {
      if (!explicitEndpoint) {
        _stickyEndpoint = ep;
      }
      return r;
    }
    last = r;
    // Stop unless this is a structural endpoint failure with somewhere to go next.
    if (!hasMore || !_isEndpointStructuralFailure(r && r.errorType)) {
      return r;
    }
    if (ep === _stickyEndpoint) {
      _stickyEndpoint = null;
    } // drop a now-dead sticky pick
    if (typeof options.onChunk === 'function') {
      try {
        options.onChunk({
          type: 'status',
          text: `Relay API 端点不可用（${(r && r.errorType) || 'unavailable'}），切换到备用端点 ${i + 2}/${candidates.length} 重试`,
        });
      } catch {
        /* best effort */
      }
    }
  }
  return last;
}

async function _generateOnce(prompt, options = {}) {
  const cfg = getConfig();
  // Support external key/endpoint override (from apiKeyPool) and failover override.
  const activeKey = options.apiKey || cfg.key;
  const activeEndpoint = options._endpointOverride || options.apiEndpoint || cfg.endpoint;

  if (!activeEndpoint || !activeKey) {
    recordRuntimeFailure(options, {
      trigger: 'not_configured',
      phase: 'preflight',
      summary: 'Relay API request blocked before start',
      diagnosis:
        'relay_api adapter cannot send the request because RELAY_API_ENDPOINT or RELAY_API_KEY is missing',
      lastError: 'RELAY_API_ENDPOINT and RELAY_API_KEY not configured',
    });
    return buildFailure('RELAY_API_ENDPOINT and RELAY_API_KEY not configured', {
      adapter: 'relay_api',
      provider: 'Relay API',
      attempts: [{ provider: 'Relay API', success: false, error: 'not_configured' }],
    });
  }

  const model = options._relayBridgeModel || options.model || cfg.model;
  // GLM 视觉合并预算修复:过大图片(实测单图 18287 token > 16384 上限)必然 400 code 1210。
  // 在协议分支之前统一等比降采样,让下游三个 buildRequestBody 都收到预算内的图片。
  // 仅 GLM 视觉模型 + 门控开 + 估算超预算才重编码,其它情况原样透传(fail-soft)。
  if (Array.isArray(options.images) && options.images.length > 0) {
    options = { ...options, images: downscaleGlmVisionImages(model, options.images) };
  }
  let endpoint = activeEndpoint.replace(/\/+$/, '');
  let serviceType = String(
    options.serviceType || cfg.serviceType || process.env.RELAY_API_SERVICE_TYPE || ''
  ).toLowerCase();
  // 学到值优先于卡片声明（用户显式在槽位页钉的线不动）：同端点上一轮撞过 400 后
  // 换线成功，这里直接以学到的线开局，省掉同一失败往返。门关/无记录 → 原样。
  // 换线重试那一轮（_wireSwapAttempted）必须尊重调用方给的线，否则会被旧学到值改回去。
  if (options._relayProtocolSource !== 'slot' && !options._wireSwapAttempted) {
    try {
      const _swap = require('./wireSwapPlan');
      if (_swap.isEnabled(process.env)) {
        const learned = require('../endpointWireStore').getWire(endpoint);
        if (learned && learned.wire && learned.wire !== serviceType) {
          serviceType = learned.wire;
        }
      }
    } catch {
      /* 学到值不可用 → 保持卡片声明 */
    }
  }
  // Anthropic Messages wire: URL suffix (/anthropic) or an explicit serviceType
  // (ccSwitch card with protocol=anthropic whose base URL has no such suffix).
  const isAnthropicNative = endpoint.endsWith('/anthropic') || endpoint.includes('/anthropic/');
  const isAnthropic = isAnthropicNative || serviceType === 'anthropic';
  // 检测是否为 OpenAI Responses API 端点（/v1/responses）。
  // serviceType 显式声明优先，其次 URL 后缀 /responses。
  const isResponses =
    !isAnthropic &&
    (serviceType === 'responses' ||
      endpoint.endsWith('/responses') ||
      endpoint.includes('/responses/'));
  // Gemini native wire (generativelanguage / Vertex). serviceType or apiFormat
  // is explicit; host / :method suffix is the fallback for hand-written presets.
  const _apiFormat = String(options.apiFormat || cfg.apiFormat || '').toLowerCase();
  const isGemini =
    !isAnthropic &&
    !isResponses &&
    (serviceType === 'gemini' ||
      _apiFormat === 'gemini' ||
      /generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|:generateContent|:streamGenerateContent/.test(
        endpoint
      ));
  // OpenAI 兼容端点：如果路径不含 /v1，自动补全（防止 https://your-relay/chat/completions 404）
  if (!isAnthropic && !isResponses && !isGemini && !endpoint.match(/\/v\d+$/)) {
    endpoint = `${endpoint}/v1`;
  }
  // Responses 端点：若用户只给了基址，自动补 /v1/responses。
  if (isResponses && !endpoint.endsWith('/responses')) {
    endpoint = endpoint.match(/\/v\d+$/) ? `${endpoint}/responses` : `${endpoint}/v1/responses`;
  }
  const url = isAnthropic
    ? endpoint.match(/\/v\d+$/)
      ? `${endpoint}/messages`
      : `${endpoint}/v1/messages`
    : isResponses
      ? endpoint
      : isGemini
        ? buildGeminiUrl(endpoint, model, !!options.onChunk)
        : `${endpoint}/chat/completions`;

  // ── 跨厂商错配守卫(relayVendorMismatchGuard,门控 KHY_RELAY_VENDOR_GUARD 默认开)──
  // relay_api 用自有 RELAY_API_ENDPOINT + 透传 model,不经 `api` 通道的池解析(wildcardPoolGuard
  // 罩不到);relayModelGuard 又是端点无关的静态家族表。若端点是某已知厂商官方 host、而 model 属
  // 另一厂商 → 上游必回「模型不存在」(实测 open.bigmodel.cn + agnes-2.0-flash → 400 code 1211)。
  // 此处发请求前以清晰可执行提示短路,而不是把含糊的 1211 甩给用户。门关/异常/探测(_probe)→
  // 逐字节回退(不拦截,原样发送=今日行为)。
  if (!options._probe) {
    try {
      const vguard = require('../relayVendorMismatchGuard');
      if (vguard.isEnabled(process.env)) {
        const presets = require('../providerPresets').getProviderPresets();
        const verdict = vguard.evaluateRelayRequest({ endpoint, model, presets });
        if (verdict && verdict.mismatch) {
          const hint = vguard.buildMismatchHint(
            {
              endpoint,
              model,
              endpointVendor: verdict.endpointVendor,
              modelVendor: verdict.modelVendor,
              presets,
            },
            process.env
          );
          recordRuntimeFailure(options, {
            trigger: 'vendor_mismatch',
            phase: 'preflight',
            summary: 'Relay API request blocked before start (endpoint/model vendor mismatch)',
            diagnosis: hint,
            lastError: hint,
          });
          return buildFailure(hint || 'relay endpoint/model vendor mismatch', {
            adapter: 'relay_api',
            provider: 'Relay API',
            errorType: 'model_not_found',
            attempts: [{ provider: 'Relay API', success: false, error: 'vendor_mismatch' }],
          });
        }
      }
    } catch {
      /* 守卫不可用 → 原样发送(今日行为) */
    }
  }

  const useStream = !!options.onChunk;
  const signal = options.abortSignal || options.signal || null;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs))
    ? Math.max(1000, Number(options.timeoutMs))
    : TIMEOUT_MS;
  const envRetryAttempts = process.env.RELAY_API_RETRY_ATTEMPTS;
  const envRetryTotalAttempts = process.env.RELAY_API_RETRY_TOTAL_ATTEMPTS;
  const totalAttempts = (() => {
    if (options.retryTotalAttempts !== undefined) {
      return _parsePositiveInt(options.retryTotalAttempts, DEFAULT_RETRY_TOTAL_ATTEMPTS, 1, 8);
    }
    if (envRetryTotalAttempts !== undefined) {
      return _parsePositiveInt(envRetryTotalAttempts, DEFAULT_RETRY_TOTAL_ATTEMPTS, 1, 8);
    }
    if (envRetryAttempts !== undefined) {
      const retryOnly = _parsePositiveInt(envRetryAttempts, DEFAULT_RETRY_TOTAL_ATTEMPTS - 1, 0, 7);
      return Math.min(8, retryOnly + 1);
    }
    return DEFAULT_RETRY_TOTAL_ATTEMPTS;
  })();
  const retryBaseDelayMs = _parseMs(
    options.retryBaseDelayMs ??
      process.env.RELAY_API_RETRY_BASE_DELAY_MS ??
      String(DEFAULT_RETRY_BASE_DELAY_MS),
    DEFAULT_RETRY_BASE_DELAY_MS,
    50
  );
  const retryMaxDelayMs = _parseMs(
    options.retryMaxDelayMs ??
      process.env.RELAY_API_RETRY_MAX_DELAY_MS ??
      String(DEFAULT_RETRY_MAX_DELAY_MS),
    DEFAULT_RETRY_MAX_DELAY_MS,
    retryBaseDelayMs
  );

  // Build request body via protocol pipeline (messages + tools + images handled internally)
  const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
  // 判定是否将剥离 tools 声明(小模型不支持 function calling)。必须在构建 body
  // 之前判定:剥离 tools 时消息转换须以 useToolRole=false 降级(工具块内联为文本),
  // 否则 messages 残留 role:'tool'/'tool_calls' 而顶层无 tools 声明 → 严格 OpenAI
  // 兼容端点(stepfun step_plan 等)返回 HTTP 400 "Unrecognized chat message"。
  // 通道身份(本次实际 endpoint)一并传入:判定要看「这条端点收不收 tools」。
  const _willStripTools =
    hasTools &&
    _shouldStripToolsForRelay(model, { ...options, __relayEndpoint: endpoint });

  let _toolsStripped = false;
  // 与 _toolsStripped 区分开:那个还包含「发请求前就按判定剥掉」的情形,不能拿来当
  // 「端点拒收 tools」的证据。只有 400 分支置起的这个才是那次对照。
  let _toolsStrippedFor400 = false;
  let _recordedRouteStrip = false;
  const _strippedParams = new Set();

  let body;
  if (isAnthropic) {
    // ─── Anthropic 原生协议（DeepSeek /anthropic 端点）───
    // Delegate message building + image injection to protocol pipeline
    const pipelineResult = _anthropicHandler.buildRequestBody(prompt, {
      ...options,
      model,
      stream: useStream,
      max_tokens: clampMaxTokensForGlmVision(model, options.maxTokens ?? 4096),
      temperature: options.temperature,
    });
    body = pipelineResult.body;
    try {
      _applyPromptCacheBreakpoints(body, endpoint);
    } catch {
      /* 打点失败绝不影响请求 */
    }
  } else if (isResponses) {
    // ─── OpenAI Responses API（/v1/responses）───
    // Delegate to the responses handler: messages/tools/system resolved via the
    // OpenAI handler, then converted to the Responses input[]+instructions shape.
    const pipelineResult = _responsesHandler.buildRequestBody(prompt, {
      ...options,
      model,
      stream: useStream,
      max_tokens: clampMaxTokensForGlmVision(model, options.maxTokens ?? 8192),
      temperature: options.temperature,
    });
    body = pipelineResult.body;
  } else if (isGemini) {
    // ─── Gemini GenerateContent（generativelanguage / Vertex）───
    // Messages/tools are resolved by the OpenAI handler, then converted by the
    // shared converter; tool_choice → toolConfig is handled by the handler.
    const pipelineResult = _geminiHandler.buildRequestBody(prompt, {
      ...options,
      model: _bareModelName(model),
      stream: useStream,
      max_tokens: options.maxTokens ?? 8192,
      temperature: options.temperature,
    });
    body = pipelineResult.body;
  } else {
    // Delegate message building + tool conversion to protocol pipeline
    // 默认值走 samplingDefaults 叶（懒加载 + fail-soft，理由见叶头注）。
    let _sd;
    try {
      _sd = require('../samplingDefaults').getDefaults('toolCall', 'relayApi');
    } catch {
      _sd = null;
    }
    const pipelineResult = _openaiHandler.buildRequestBody(prompt, {
      ...options,
      model,
      stream: useStream,
      max_tokens: clampMaxTokensForGlmVision(model, options.maxTokens ?? 8192),
      temperature: options.temperature ?? (_sd ? _sd.temperature : 0.3),
      // 剥离 tools 时以 useToolRole=false 降级:消息中的 tool_use/tool_result 块
      // 内联为纯文本,绝不产出 role:'tool'/'tool_calls'(否则上游 400)。
      useToolRole: _willStripTools ? false : options.useToolRole,
    });
    body = pipelineResult.body;

    // 小模型（flash-lite/mini/7b 等）不支持 function calling → 剥离 tools 声明。
    // 判定已提前到 _willStripTools(构建 body 之前),且消息已按 useToolRole=false
    // 内联为文本,不会残留 role:'tool'/'tool_calls' 导致 400 "Unrecognized chat message"。
    if (_willStripTools) {
      _toolsStripped = true;
      delete body.tools;
      delete body.tool_choice;
      if (typeof options.onChunk === 'function') {
        try {
          options.onChunk({
            type: 'notice',
            text: require('../modelToolingCapability').stripToolsNotice(model),
          });
        } catch {
          /* best effort */
        }
      }
    }
  }

  // GLM 视觉合并预算修复(真正命中路径):图片经 rawMessages/messages 内联到达时
  // (_messageBuilder 以 rawMessages 为最高保真源、options.images 为空),上面基于
  // options.images 的降采样看不到图。此处走**已构建好的 body**,就地把内联 image_url/
  // image 块降采样到预算内。仅 GLM 视觉模型 + 门控开才动;fail-soft,绝不抛。
  try {
    if (body && Array.isArray(body.messages)) {
      downscaleImageBlocksInMessages(model, body.messages, process.env);
    }
    // Responses API 用 input[] 承载消息内容。
    if (body && Array.isArray(body.input)) {
      downscaleImageBlocksInMessages(model, body.input, process.env);
    }
  } catch {
    /* fail-soft:降采样失败不影响原请求 */
  }

  // GLM 视觉超大文本预算截断(glmVisionTextBudget;排障「为什么会出现剪贴板中转模式」):
  // 无图的大文本工具结果(如磁盘扫描 25304 token)会撞 GLM 视觉端 16384 合并预算 → 400 code 1210
  // → 级联耗尽落剪贴板兜底。图片降采样管不了纯文本,此处对已构建好的 body 做文本侧预算截断。
  // 输出保留取「实际会发送的 max_tokens」(已由 clampMaxTokensForGlmVision 钳到 ≤1024)。
  // 仅 GLM 视觉模型 + 门控开 + 估算超预算才截断;fail-soft,绝不抛。
  try {
    const outReserve = clampMaxTokensForGlmVision(model, options.maxTokens ?? 1024);
    if (body && Array.isArray(body.messages)) {
      clampTextBudgetInMessages(model, body.messages, { maxTokens: outReserve }, process.env);
    }
    if (body && Array.isArray(body.input)) {
      clampTextBudgetInMessages(model, body.input, { maxTokens: outReserve }, process.env);
    }
  } catch {
    /* fail-soft:文本截断失败不影响原请求 */
  }

  let streamedChars = 0;
  const trackedOnChunk = (chunk) => {
    if (chunk && chunk.type === 'text' && chunk.text) {
      streamedChars += String(chunk.text).length;
    }
    if (typeof options.onChunk === 'function') {
      try {
        options.onChunk(chunk);
      } catch {
        /* best effort */
      }
    }
  };

  for (let attemptNo = 1; attemptNo <= totalAttempts; attemptNo++) {
    const isRetryAttempt = attemptNo > 1;
    try {
      if (isRetryAttempt && typeof options.onChunk === 'function') {
        try {
          options.onChunk({
            type: 'status',
            text: `Relay API 网络重试 ${attemptNo}/${totalAttempts}（目标: ${model}）`,
          });
        } catch {
          /* best effort */
        }
      }
      if (process.env.KHY_GATEWAY_DEBUG === '1') {
        process.stderr.write(
          '[RELAY-REQ] url=' + url + ' model=' + model + ' streaming=' + useStream + '\n'
        );
      }
      const res = await _impl.makeRequest(url, {
        method: 'POST',
        headers: isAnthropic
          ? {
              'Content-Type': 'application/json',
              'x-api-key': activeKey,
              'anthropic-version': ANTHROPIC_VERSION,
              Accept: useStream ? 'text/event-stream' : 'application/json',
            }
          : isGemini
            ? {
                'Content-Type': 'application/json',
                // Vertex authenticates with OAuth Bearer; the public
                // generativelanguage API uses x-goog-api-key.
                ...(/aiplatform\.googleapis\.com/.test(url)
                  ? { Authorization: `Bearer ${activeKey}` }
                  : { 'x-goog-api-key': activeKey }),
                Accept: useStream ? 'text/event-stream' : 'application/json',
              }
            : {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${activeKey}`,
                Accept: useStream ? 'text/event-stream' : 'application/json',
              },
        body,
        timeout: timeoutMs,
        signal,
      });
      if (process.env.KHY_GATEWAY_DEBUG === '1') {
        process.stderr.write(
          '[RELAY-RES] status=' +
            (res.status || 'stream') +
            ' hasStream=' +
            !!res.stream +
            ' contentLen=' +
            (res.stream ? 'SSE' : String(res.rawBody || '').length) +
            '\n'
        );
      }

      // 「带 tools 被拒 → 去掉 tools 重试 → 本次成功」= 这条端点拒收 tools 的**对照证据**。
      // 按通道记(不是按模型):收不收 tools 是端点的属性,记到模型头上就是 BUG-014 里
      // 「一条严格端点的拒绝变成该模型的永久属性」的成因。记下之后下一轮剥离门直接剥,
      // 不再重复付这个 400 往返。
      if (res.status === 200 && _toolsStrippedFor400 && !_recordedRouteStrip) {
        _recordedRouteStrip = true;
        try {
          require('../toolCapabilityStore').recordRouteRejectsFrom({
            adapter: 'relay_api',
            endpoint: url,
            model,
            source: 'http-400',
          });
        } catch {
          /* best effort —— 记忆失败绝不影响本次请求 */
        }
      }

      if (res.status !== 200 && !res.stream) {
        // 诊断根治:GLM/智谱把真错误码藏在结构化体里(`{ error: { code, message } }` 或顶层
        // `{ code, message }`)。errMsg 从解析后的 data 里逐层取;若 data 解析为空/非对象,回退到
        // rawBody 原始文本 —— 绝不再吞成空 detail。
        const _rawBody = typeof res.rawBody === 'string' ? res.rawBody : '';
        const _upstream =
          res.data && typeof res.data === 'object' ? res.data.error || res.data : null;
        const _upstreamCode = _upstream && (_upstream.code != null ? String(_upstream.code) : '');
        const _upstreamMsg = _upstream && (_upstream.message || _upstream.msg || '');
        const errMsg =
          _upstreamMsg ||
          res.data?.error?.message ||
          res.data?.message ||
          (_rawBody ? _rawBody.slice(0, 300) : `HTTP ${res.status}`);
        const errorType = _classifyRelayFailure(errMsg, res.status);
        // 记录 4xx 错误详情，帮助排查请求格式问题。
        // 连通性探测（options._probe）时静默：探测结果已通过 testAdapter 返回，
        // 避免配置错误的端点（如 RELAY_API_ENDPOINT 指向非 OpenAI 兼容主机）
        // 在每次模型探测时反复刷屏。
        if (res.status >= 400 && res.status < 500 && !options._probe) {
          // detail 优先原始体(含真错误码),其次结构化 JSON，最后回退状态码 —— 三级兜底不留空。
          let errDetail = '';
          if (_rawBody) {
            errDetail = _rawBody.slice(0, 500);
          } else if (res.data && typeof res.data === 'object') {
            errDetail = JSON.stringify(res.data).slice(0, 500);
          } else if (typeof res.data === 'string') {
            errDetail = res.data.slice(0, 500);
          }
          const codeTag = _upstreamCode ? ` | code=${_upstreamCode}` : '';
          console.warn(
            `[relay_api] HTTP ${res.status} from ${url} | model=${model}${codeTag} | detail: ${errDetail || '(empty body)'}`
          );
        }
        // 400 + tools present → likely tool payload rejected; strip tools and retry immediately
        if (res.status === 400 && body.tools && !_toolsStripped) {
          _toolsStripped = true;
          _toolsStrippedFor400 = true;
          delete body.tools;
          delete body.tool_choice;
          if (typeof options.onChunk === 'function') {
            try {
              options.onChunk({
                type: 'notice',
                text: `模型 ${model} 拒绝了工具调用请求 (HTTP 400)，已自动去除工具定义重试`,
              });
            } catch {
              /* best effort */
            }
          }
          continue; // retry this attempt with tools stripped
        }
        // 400 + 上游点名某可选采样参数「参数不对」→ 自适应剥离被拒参数后重试。
        // 承 tools-strip 同一先例(门 KHY_ADAPTIVE_PARAM_STRIP·关则 plan.enabled=false
        // 逐字节回退不剥离)。只剥可选采样参数白名单,绝不触碰 messages/model/max_tokens。
        if (res.status === 400) {
          const _stripPlan = _adaptiveParamStrip.planParamStrip(errMsg, body, {
            alreadyStripped: _strippedParams,
            env: process.env,
          });
          if (_stripPlan.strip.length) {
            for (const _k of _stripPlan.strip) {
              delete body[_k];
              _strippedParams.add(_k);
            }
            if (typeof options.onChunk === 'function') {
              try {
                options.onChunk({
                  type: 'notice',
                  text: `模型 ${model} 不支持参数 ${_stripPlan.strip.join(', ')} (HTTP 400)，已自动去除并重试`,
                });
              } catch {
                /* best effort */
              }
            }
            continue; // retry this attempt with the offending param(s) stripped
          }
        }
        const canRetry =
          attemptNo < totalAttempts && _isTransientRelayError(null, res.status, errMsg);
        if (canRetry) {
          const delayMs = Math.min(
            retryMaxDelayMs,
            Math.round(retryBaseDelayMs * Math.pow(1.8, Math.max(0, attemptNo - 1)))
          );
          if (typeof options.onChunk === 'function') {
            try {
              options.onChunk({
                type: 'status',
                text: `Relay API 请求失败（HTTP ${res.status}），等待 ${delayMs}ms 后继续重试 ${attemptNo + 1}/${totalAttempts}`,
              });
            } catch {
              /* best effort */
            }
          }
          try {
            await _sleepAbortable(delayMs, signal);
          } catch (sleepErr) {
            if (isAbortLikeError(sleepErr)) {
              return buildFailure(sleepErr.message, {
                adapter: 'relay_api',
                provider: 'Relay API',
                errorType: 'cancelled',
                attempts: [
                  {
                    provider: `Relay API (${model})`,
                    success: false,
                    error: sleepErr.message,
                    errorType: 'cancelled',
                  },
                ],
              });
            }
            throw sleepErr;
          }
          continue;
        }
        recordRuntimeFailure(options, {
          trigger: res.status ? `http_${res.status}` : 'request_failed',
          category: mapRuntimeCategory(errorType, errMsg),
          phase: 'response',
          summary: `Relay API request failed with HTTP ${res.status || 'unknown'} (${model})`,
          diagnosis: `relay_api request returned HTTP ${res.status || 'unknown'} from ${url}`,
          lastError: errMsg,
        });
        return buildFailure(errMsg, {
          adapter: 'relay_api',
          provider: 'Relay API',
          errorType,
          statusCode: res.status,
          errorDetail: typeof res.data === 'object' ? res.data : undefined,
          attempts: [
            {
              provider: `Relay API (${model})`,
              success: false,
              error: errMsg,
              statusCode: res.status,
              errorType,
            },
          ],
        });
      }

      // Streaming response
      if (res.stream) {
        // 根据协议类型选择对应的 SSE 解析器
        // Stale detection on for the anthropic-native / responses paths too — these
        // previously passed NO stale options, so a silently stalled stream hung
        // until the 120s socket timeout. With a provider-aware detector + the
        // streamStallPolicy teardown (gate KHY_STREAM_STALL_ABORT default on), a
        // stalled stream is torn down at the 45–90s threshold → retry/failover.
        const _staleProvider = isAnthropic
          ? 'anthropic'
          : isResponses
            ? 'openai'
            : isGemini
              ? 'gemini'
              : 'default';
        const streamOpts = {
          signal,
          enableToolCalls: true,
          enableThinking: true,
          enableStaleDetection: true,
          staleOptions: {
            provider: _staleProvider,
            onStale: (elapsed) => {
              try {
                if (trackedOnChunk) {
                  trackedOnChunk({
                    type: 'status',
                    text: `Stream stale: no data for ${Math.round(elapsed / 1000)}s`,
                  });
                }
              } catch {
                /* ignore */
              }
            },
          },
        };
        let parseResult;
        if (isAnthropic) {
          parseResult = await _anthropicHandler.parseStreamResponse(
            res.stream,
            trackedOnChunk,
            streamOpts
          );
        } else if (isResponses) {
          parseResult = await _responsesHandler.parseStreamResponse(
            res.stream,
            trackedOnChunk,
            streamOpts
          );
        } else if (isGemini) {
          parseResult = await _geminiHandler.parseStreamResponse(
            res.stream,
            trackedOnChunk,
            streamOpts
          );
        } else {
          parseResult = await parseSSEStream(res.stream, trackedOnChunk, signal);
        }
        const {
          content,
          thinking,
          model: usedModel,
          toolUseBlocks,
          finishReason,
          usage,
          reasoningTokens,
          reasoningUnreturned,
        } = parseResult;
        const displayModel = usedModel || model;
        const hasTools = !!(toolUseBlocks && toolUseBlocks.length > 0);
        // Reasoning-only turn: the model streamed reasoning_content but produced
        // no final text and no tool call (common with deepseek-v4 reasoning
        // models). Returning this as a clean end_turn yields an empty reply →
        // the user-facing "未返回有效回复". Instead surface it as length so the
        // tool-use loop's continuation/empty-reply recovery asks the model to
        // write the answer from its reasoning, rather than dead-ending.
        const reasoningOnly =
          !hasTools && !String(content || '').trim() && !!String(thinking || '').trim();
        const effectiveStopReason = hasTools
          ? 'tool_use'
          : reasoningOnly
            ? 'length'
            : finishReason === 'stop'
              ? 'end_turn'
              : finishReason || 'end_turn';
        recordRuntimeRecovery(
          options,
          `Relay API streaming request succeeded (${displayModel})`,
          `relay_api streaming response completed from ${url}`
        );
        return buildSuccess(content.trim(), {
          adapter: 'relay_api',
          provider: `Relay (${displayModel})`,
          model: displayModel,
          toolUseBlocks: toolUseBlocks || [],
          stopReason: effectiveStopReason,
          thinking: thinking || null,
          reasoning: thinking || null,
          reasoningTokens: reasoningTokens || 0,
          reasoningUnreturned: !!reasoningUnreturned,
          // Streaming usage was previously dropped — surface it (含缓存计费字段) so the
          // cache-economy probe can see streamed Anthropic/relay responses too.
          tokenUsage: usage
            ? {
                inputTokens: usage.input_tokens || 0,
                outputTokens: usage.output_tokens || 0,
                totalTokens: (usage.input_tokens || 0) + (usage.output_tokens || 0),
                ...normalizeCacheUsage(usage),
              }
            : null,
          attempts: [{ provider: `Relay API (${displayModel})`, success: true }],
        });
      }

      // Non-streaming response
      const data = res.data;

      // Anthropic 原生协议：delegate to protocol pipeline
      if (isAnthropic) {
        const parsed = _anthropicHandler.parseJsonResponse(data);
        const usedModel = parsed.model || model;
        const textContent = parsed.content || '';
        const nativeToolUseBlocks = parsed.toolUseBlocks;
        if (parsed.thinking && typeof options.onChunk === 'function') {
          emitReasoningChunk(options.onChunk, parsed.thinking);
        }
        if (textContent && typeof options.onChunk === 'function') {
          try {
            options.onChunk({ type: 'text', text: textContent });
          } catch {
            /* best effort */
          }
        }
        for (const tb of nativeToolUseBlocks) {
          if (typeof options.onChunk === 'function') {
            try {
              options.onChunk({ type: 'tool_use', id: tb.id, name: tb.name, input: tb.input });
            } catch {
              /* best effort */
            }
          }
        }
        const result = buildSuccess(textContent.trim(), {
          adapter: 'relay_api',
          provider: `Relay (${usedModel})`,
          model: usedModel,
          stopReason: parsed.stopReason || 'end_turn',
          thinking: parsed.thinking || null,
          reasoning: parsed.thinking || null,
          reasoningTokens: parsed.reasoningTokens || 0,
          reasoningUnreturned: !!parsed.reasoningUnreturned,
          tokenUsage: parsed.usage
            ? {
                inputTokens: parsed.usage.input_tokens,
                outputTokens: parsed.usage.output_tokens,
                totalTokens: (parsed.usage.input_tokens || 0) + (parsed.usage.output_tokens || 0),
                ...normalizeCacheUsage(parsed.usage),
              }
            : null,
          toolUseBlocks: nativeToolUseBlocks,
          attempts: [{ provider: `Relay API (${usedModel})`, success: true }],
        });
        recordRuntimeRecovery(
          options,
          `Relay API request succeeded (${usedModel})`,
          `relay_api response completed from ${url}`
        );
        return result;
      }

      // OpenAI Responses API 非流式响应 — delegate to responses handler
      if (isResponses) {
        const parsed = _responsesHandler.parseJsonResponse(data);
        const usedModel = parsed.model || model;
        const textContent = parsed.content || '';
        const respToolUseBlocks = parsed.toolUseBlocks || [];
        if (parsed.thinking && typeof options.onChunk === 'function') {
          emitReasoningChunk(options.onChunk, parsed.thinking);
        }
        if (textContent && typeof options.onChunk === 'function') {
          try {
            options.onChunk({ type: 'text', text: textContent });
          } catch {
            /* best effort */
          }
        }
        for (const tb of respToolUseBlocks) {
          if (typeof options.onChunk === 'function') {
            try {
              options.onChunk({ type: 'tool_use', id: tb.id, name: tb.name, input: tb.input });
            } catch {
              /* best effort */
            }
          }
        }
        if (!textContent && respToolUseBlocks.length === 0) {
          const rawSnippet =
            typeof data === 'string' ? data.slice(0, 200) : JSON.stringify(data).slice(0, 200);
          recordRuntimeFailure(options, {
            trigger: 'empty_response',
            phase: 'response',
            summary: `Relay API (Responses) returned an empty body (${usedModel})`,
            diagnosis: `relay_api responses output[] contained no text/function_call from ${url}`,
            lastError: `Empty response (HTTP ${res.status}, body: ${rawSnippet})`,
          });
          // errorType 'empty' (not 'unknown'): an HTTP-200 body with no model
          // text is a healthy channel that produced no content — a model-behavior
          // blip (frequent for weak models after a tool call), NOT a dead channel.
          // Classifying it 'empty' keeps it OUT of the cross-request cooldown that
          // 'unknown' carries, so the user's re-ask is never fast-failed. Empty
          // recovery is owned by the tool loop (forced-summary + salvage).
          return buildFailure(`Empty response (HTTP ${res.status}, body: ${rawSnippet})`, {
            adapter: 'relay_api',
            provider: 'Relay API',
            errorType: 'empty',
            attempts: [
              {
                provider: `Relay API (${usedModel})`,
                success: false,
                error: 'empty_response',
                errorType: 'empty',
              },
            ],
          });
        }
        const result = buildSuccess(textContent.trim(), {
          adapter: 'relay_api',
          provider: `Relay (${usedModel})`,
          model: usedModel,
          stopReason: parsed.stopReason || (respToolUseBlocks.length > 0 ? 'tool_use' : 'end_turn'),
          thinking: parsed.thinking || null,
          reasoning: parsed.thinking || null,
          reasoningTokens: parsed.reasoningTokens || 0,
          reasoningUnreturned: !!parsed.reasoningUnreturned,
          tokenUsage: parsed.usage
            ? {
                inputTokens: parsed.usage.input_tokens,
                outputTokens: parsed.usage.output_tokens,
                totalTokens:
                  parsed.usage.total_tokens ||
                  (parsed.usage.input_tokens || 0) + (parsed.usage.output_tokens || 0),
                ...normalizeCacheUsage(parsed.usage),
              }
            : null,
          toolUseBlocks: respToolUseBlocks,
          attempts: [{ provider: `Relay API (${usedModel})`, success: true }],
        });
        recordRuntimeRecovery(
          options,
          `Relay API request succeeded (${usedModel})`,
          `relay_api responses response completed from ${url}`
        );
        return result;
      }

      // Gemini GenerateContent 非流式响应 — delegate to gemini handler
      if (isGemini) {
        const parsed = _geminiHandler.parseJsonResponse(data);
        const usedModel = parsed.model || _bareModelName(model);
        const textContent = parsed.content || '';
        const geminiToolUseBlocks = parsed.toolUseBlocks || [];
        if (parsed.thinking && typeof options.onChunk === 'function') {
          emitReasoningChunk(options.onChunk, parsed.thinking);
        }
        if (textContent && typeof options.onChunk === 'function') {
          try {
            options.onChunk({ type: 'text', text: textContent });
          } catch {
            /* best effort */
          }
        }
        for (const tb of geminiToolUseBlocks) {
          if (typeof options.onChunk === 'function') {
            try {
              options.onChunk({ type: 'tool_use', id: tb.id, name: tb.name, input: tb.input });
            } catch {
              /* best effort */
            }
          }
        }
        if (!textContent && geminiToolUseBlocks.length === 0) {
          const rawSnippet =
            typeof data === 'string' ? data.slice(0, 200) : JSON.stringify(data).slice(0, 200);
          recordRuntimeFailure(options, {
            trigger: 'empty_response',
            phase: 'response',
            summary: `Relay API (Gemini) returned an empty body (${usedModel})`,
            diagnosis: `relay_api candidates[0].content.parts contained no text/functionCall from ${url}`,
            lastError: `Empty response (HTTP ${res.status}, body: ${rawSnippet})`,
          });
          return buildFailure(`Empty response (HTTP ${res.status}, body: ${rawSnippet})`, {
            adapter: 'relay_api',
            provider: 'Relay API',
            errorType: 'empty',
            attempts: [
              {
                provider: `Relay API (${usedModel})`,
                success: false,
                error: 'empty_response',
                errorType: 'empty',
              },
            ],
          });
        }
        const result = buildSuccess(textContent.trim(), {
          adapter: 'relay_api',
          provider: `Relay (${usedModel})`,
          model: usedModel,
          stopReason: parsed.stopReason || (geminiToolUseBlocks.length > 0 ? 'tool_use' : 'end_turn'),
          thinking: parsed.thinking || null,
          reasoning: parsed.thinking || null,
          reasoningTokens: parsed.reasoningTokens || 0,
          reasoningUnreturned: !!parsed.reasoningUnreturned,
          tokenUsage: parsed.usage
            ? {
                inputTokens: parsed.usage.input_tokens,
                outputTokens: parsed.usage.output_tokens,
                totalTokens:
                  parsed.usage.total_tokens ||
                  (parsed.usage.input_tokens || 0) + (parsed.usage.output_tokens || 0),
                ...normalizeCacheUsage(parsed.usage),
              }
            : null,
          toolUseBlocks: geminiToolUseBlocks,
          attempts: [{ provider: `Relay API (${usedModel})`, success: true }],
        });
        recordRuntimeRecovery(
          options,
          `Relay API request succeeded (${usedModel})`,
          `relay_api gemini response completed from ${url}`
        );
        return result;
      }

      // OpenAI 协议非流式响应 — delegate to protocol pipeline
      const parsed = _impl.parseOpenAiJson(data);
      const usedModel = parsed.model || model;
      const toolUseBlocks = parsed.toolUseBlocks;
      // A reasoning-only completion must enter the existing continuation path, not
      // be reported as a successful empty end_turn.
      const reasoningOnly = !String(parsed.content || '').trim() && !!String(parsed.thinking || '').trim();
      // Pipeline content, with fallback for non-standard providers
      const content =
        parsed.content ||
        data?.content?.[0]?.text || // some relays return Anthropic-like shape
        data?.output?.text || // some providers use output.text
        _extractResponsesApiText(data) || // Responses API JSON shape (output[].content[].text)
        '';

      // Non-streaming responses never came through the SSE parser, so the
      // reasoning channel has to be surfaced explicitly here — otherwise the
      // TUI sees answer text with zero thinking entries and claims the model
      // does not output a chain of thought.
      if (parsed.thinking && typeof options.onChunk === 'function') {
        emitReasoningChunk(options.onChunk, parsed.thinking);
      }

      if (reasoningOnly && !toolUseBlocks?.length) {
        recordRuntimeRecovery(
          options,
          `Relay API returned reasoning without final text (${usedModel})`,
          `relay_api response contained reasoning-only output from ${url}`
        );
        return buildSuccess('', {
          adapter: 'relay_api',
          provider: `Relay (${usedModel})`,
          model: usedModel,
          thinking: parsed.thinking,
          reasoning: parsed.thinking,
          reasoningTokens: parsed.reasoningTokens || 0,
          reasoningUnreturned: !!parsed.reasoningUnreturned,
          stopReason: 'length',
          tokenUsage: parsed.usage
            ? {
                inputTokens: parsed.usage.prompt_tokens,
                outputTokens: parsed.usage.completion_tokens,
                totalTokens: parsed.usage.total_tokens,
              }
            : null,
          attempts: [{ provider: `Relay API (${usedModel})`, success: true }],
        });
      }

      if (toolUseBlocks && toolUseBlocks.length > 0) {
        // 通知 onChunk
        if (content && typeof options.onChunk === 'function') {
          try {
            options.onChunk({ type: 'text', text: content });
          } catch {
            /* best effort */
          }
        }
        for (const tb of toolUseBlocks) {
          if (typeof options.onChunk === 'function') {
            try {
              options.onChunk({ type: 'tool_use', id: tb.id, name: tb.name, input: tb.input });
            } catch {
              /* best effort */
            }
          }
        }
        recordRuntimeRecovery(
          options,
          `Relay API request succeeded (${usedModel})`,
          `relay_api response completed from ${url}`
        );
        return buildSuccess(content, {
          adapter: 'relay_api',
          provider: `Relay (${usedModel})`,
          model: usedModel,
          toolUseBlocks,
          stopReason: 'tool_use',
          thinking: parsed.thinking,
          reasoning: parsed.thinking,
          reasoningTokens: parsed.reasoningTokens || 0,
          reasoningUnreturned: !!parsed.reasoningUnreturned,
          tokenUsage: parsed.usage
            ? {
                inputTokens: parsed.usage.prompt_tokens,
                outputTokens: parsed.usage.completion_tokens,
                totalTokens: parsed.usage.total_tokens,
              }
            : null,
          attempts: [{ provider: `Relay API (${usedModel})`, success: true }],
        });
      }

      if (!content) {
        // Build a diagnostic snippet so the user can see what the API actually returned
        const rawSnippet =
          typeof data === 'string' ? data.slice(0, 200) : JSON.stringify(data).slice(0, 200);
        recordRuntimeFailure(options, {
          trigger: 'empty_response',
          phase: 'response',
          summary: `Relay API returned an empty body (${usedModel})`,
          diagnosis: `relay_api response body did not contain model text from ${url}`,
          lastError: `Empty response (HTTP ${res.status}, body: ${rawSnippet})`,
        });
        // errorType 'empty' (not 'unknown'): healthy channel, no model text — a
        // model-behavior blip, not a dead channel. Keeps it out of the 'unknown'
        // cross-request cooldown so the user's re-ask is never fast-failed; empty
        // recovery is owned by the tool loop (forced-summary + salvage).
        return buildFailure(`Empty response (HTTP ${res.status}, body: ${rawSnippet})`, {
          adapter: 'relay_api',
          provider: 'Relay API',
          errorType: 'empty',
          attempts: [
            {
              provider: `Relay API (${usedModel})`,
              success: false,
              error: 'empty_response',
              errorType: 'empty',
            },
          ],
        });
      }

      recordRuntimeRecovery(
        options,
        `Relay API request succeeded (${usedModel})`,
        `relay_api response completed from ${url}`
      );
      return buildSuccess(content.trim(), {
        adapter: 'relay_api',
        provider: `Relay (${usedModel})`,
        model: usedModel,
        thinking: parsed.thinking || null,
        reasoning: parsed.thinking || null,
        reasoningTokens: parsed.reasoningTokens || 0,
        reasoningUnreturned: !!parsed.reasoningUnreturned,
        tokenUsage: parsed.usage
          ? {
              inputTokens: parsed.usage.prompt_tokens,
              outputTokens: parsed.usage.completion_tokens,
              totalTokens: parsed.usage.total_tokens,
              ...normalizeCacheUsage(parsed.usage),
            }
          : null,
        attempts: [{ provider: `Relay API (${usedModel})`, success: true }],
      });
    } catch (err) {
      if (isAbortLikeError(err)) {
        recordRuntimeFailure(options, {
          trigger: 'request_aborted',
          category: 'transport',
          phase: 'request',
          summary: `Relay API request was aborted (${model})`,
          diagnosis: `relay_api request was aborted before completion for ${url}`,
          lastError: err.message,
        });
        return buildFailure(err.message, {
          adapter: 'relay_api',
          provider: 'Relay API',
          errorType: 'cancelled',
          attempts: [
            {
              provider: `Relay API (${model})`,
              success: false,
              error: err.message,
              errorType: 'cancelled',
            },
          ],
        });
      }
      const errMsg = String(err?.message || 'unknown error');
      const errorType = _classifyRelayFailure(errMsg, err?.status || err?.statusCode || 0);
      const canRetry =
        attemptNo < totalAttempts &&
        _isTransientRelayError(err, err?.status || err?.statusCode || 0, errMsg) &&
        !(useStream && streamedChars > 0);
      if (canRetry) {
        const delayMs = Math.min(
          retryMaxDelayMs,
          Math.round(retryBaseDelayMs * Math.pow(1.8, Math.max(0, attemptNo - 1)))
        );
        if (typeof options.onChunk === 'function') {
          try {
            options.onChunk({
              type: 'status',
              text: `Relay API 网络抖动（${errMsg.slice(0, 80)}），等待 ${delayMs}ms 后继续重试 ${attemptNo + 1}/${totalAttempts}`,
            });
          } catch {
            /* best effort */
          }
        }
        try {
          await _sleepAbortable(delayMs, signal);
        } catch (sleepErr) {
          if (isAbortLikeError(sleepErr)) {
            return buildFailure(sleepErr.message, {
              adapter: 'relay_api',
              provider: 'Relay API',
              errorType: 'cancelled',
              attempts: [
                {
                  provider: `Relay API (${model})`,
                  success: false,
                  error: sleepErr.message,
                  errorType: 'cancelled',
                },
              ],
            });
          }
          throw sleepErr;
        }
        continue;
      }
      recordRuntimeFailure(options, {
        trigger: errorType === 'timeout' ? 'request_timeout' : 'request_exception',
        category: mapRuntimeCategory(errorType, errMsg),
        phase: 'request',
        summary: `Relay API request failed before completion (${model})`,
        diagnosis: `relay_api request raised an exception for ${url}`,
        lastError: errMsg,
      });
      return buildFailure(errMsg, {
        adapter: 'relay_api',
        provider: 'Relay API',
        errorType,
        attempts: [{ provider: `Relay API (${model})`, success: false, error: errMsg, errorType }],
      });
    }
  }

  recordRuntimeFailure(options, {
    trigger: 'retries_exhausted',
    category: 'transport',
    phase: 'retry',
    summary: `Relay API retries exhausted (${model})`,
    diagnosis: `relay_api request exhausted all retry attempts for ${url}`,
    lastError: 'Relay API retries exhausted',
  });
  return buildFailure('Relay API retries exhausted', {
    adapter: 'relay_api',
    provider: 'Relay API',
    errorType: 'network',
    attempts: [
      {
        provider: `Relay API (${model})`,
        success: false,
        error: 'retries exhausted',
        errorType: 'network',
      },
    ],
  });
}

function getStatus() {
  detect();
  const cfg = getConfig();
  let detail;
  if (_available) {
    const endpoint = cfg.endpoint.replace(/\/+$/, '');
    const host = (() => {
      try {
        return new URL(endpoint).hostname;
      } catch {
        return endpoint;
      }
    })();
    detail = `已配置 → ${host} (${cfg.model})`;
  } else {
    detail = '未配置 — 运行 khy gateway config 设置中转地址和密钥';
  }
  return { name: 'API 中转', type: 'relay_api', available: _available, detail };
}

function destroy() {
  _available = null;
  _modelsCache = { at: 0, list: null };
  _runtimeDiagnostics = _runtimeDiagnosticsStore.createEmptyDiagnostic();
}

module.exports = {
  detect,
  listModels,
  generate,
  getStatus,
  destroy,
  getRuntimeDiagnostics,
  // Test seam + pure helpers for the P1 endpoint-failover logic.
  _resolveEndpointCandidates,
  _isEndpointStructuralFailure,
  _resetEndpointState,
  _impl,
  // Test seam: response-body diagnostic (empty-detail root-cause fix).
  _handleResponse: handleResponse,
  // Test seam: prompt cache breakpoints (system/tools tail).
  _applyPromptCacheBreakpoints,
};
