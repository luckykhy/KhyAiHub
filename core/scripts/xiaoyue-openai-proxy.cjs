'use strict';

/**
 * Xiaoyue OpenAI-compatible adapter for the StepX phone OpenClaw gateway.
 *
 * PC OpenAI client
 *   -> http://127.0.0.1:8899/v1
 *   -> adb forward tcp:<dynamic> tcp:18789
 *   -> phone OpenClaw Gateway (WebSocket JSON-RPC v3)
 *   -> agent main / task-bot
 *
 * Every chat request uses a fresh session key. Prompts, responses, tokens and
 * private keys are never logged.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DEFAULT_PORT = 8899;
const DEFAULT_GATEWAY_PORT = 18789;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const TEXT_CAP = 8000;
const MODELS = ['openclaw/default', 'openclaw/main', 'openclaw/proactive', 'openclaw/task-bot', 'xiaoyue'];
const MODEL_AGENTS = new Map([
  ['openclaw/default', 'main'],
  ['openclaw/main', 'main'],
  ['openclaw/proactive', 'main'],
  ['openclaw/task-bot', 'task-bot'],
  ['xiaoyue', 'main'],
]);
const DEFAULT_SCOPES = [
  'operator.admin',
  'operator.read',
  'operator.write',
  'operator.approvals',
  'operator.pairing',
  'operator.talk.secrets',
];

function parseAdbDevices(stdout) {
  const rows = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^List of devices attached/i.test(line)) continue;
    if (/^\*|^adb server|^start daemon/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    rows.push({ serial: parts[0], state: parts[1], details: parts.slice(2).join(' ') });
  }
  return rows;
}

function selectAdbSerial(rows, preferred = '') {
  const ready = rows.filter((row) => row.state === 'device');
  if (preferred) {
    const exact = ready.find((row) => row.serial === preferred);
    if (!exact) throw new Error(`指定的 Android 设备不在线：${preferred}`);
    return exact.serial;
  }
  if (ready.length === 0) throw new Error('没有在线的 Android 设备');
  if (ready.length === 1) return ready[0].serial;
  const stepx = ready.find((row) => /PZ261A|pandora/i.test(`${row.serial} ${row.details}`));
  if (!stepx) throw new Error('检测到多台设备，请设置 XIAOYUE_ANDROID_SERIAL');
  return stepx.serial;
}

function resolveAdbPath(env = process.env) {
  const candidates = [];
  if (env.XIAOYUE_ADB_PATH) candidates.push(env.XIAOYUE_ADB_PATH);
  if (env.ANDROID_HOME) candidates.push(path.join(env.ANDROID_HOME, 'platform-tools', 'adb.exe'));
  if (env.ANDROID_SDK_ROOT) candidates.push(path.join(env.ANDROID_SDK_ROOT, 'platform-tools', 'adb.exe'));
  if (env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
    candidates.push(path.join(env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'platform-tools', 'adb.exe'));
  }
  candidates.push('adb');
  for (const candidate of candidates) {
    if (candidate === 'adb' || fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 adb，请设置 XIAOYUE_ADB_PATH');
}

function runAdb(args, options = {}) {
  const env = options.env || process.env;
  const adbPath = options.adbPath || resolveAdbPath(env);
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = Number(options.timeoutMs || 10000);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(adbPath, args, {
        windowsHide: true,
        env: { ...env, ADB_MDNS_OPENSCREEN: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      finish(new Error(`adb 命令超时（${timeoutMs}ms）`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > TEXT_CAP) stdout = stdout.slice(-TEXT_CAP);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > TEXT_CAP) stderr = stderr.slice(-TEXT_CAP);
    });
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (code === 0) finish(null, { stdout, stderr });
      else finish(new Error(`adb 退出码 ${code}: ${stderr.trim() || stdout.trim() || 'unknown error'}`));
    });
  });
}

async function ensureGatewayForward(options = {}) {
  const env = options.env || process.env;
  const adbPath = resolveAdbPath(env);
  const gatewayPort = Number(options.gatewayPort || env.XIAOYUE_GATEWAY_PORT || DEFAULT_GATEWAY_PORT);
  let serial = options.serial || env.XIAOYUE_ANDROID_SERIAL || env.ANDROID_SERIAL || '';
  if (!serial) {
    const devices = await runAdb(['devices'], { adbPath, env, spawnImpl: options.spawnImpl });
    serial = selectAdbSerial(parseAdbDevices(devices.stdout), '');
  }
  const result = await runAdb(['-s', serial, 'forward', 'tcp:0', `tcp:${gatewayPort}`], {
    adbPath,
    env,
    spawnImpl: options.spawnImpl,
  });
  const text = result.stdout.trim();
  const port = Number(text);
  if (!/^\d{1,5}$/.test(text) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('adb 没有返回可用的转发端口');
  }
  return { adbPath, serial, gatewayPort, forwardPort: port };
}

async function removeGatewayForward(options = {}) {
  if (!options.serial || !options.forwardPort) return;
  const adbPath = options.adbPath || resolveAdbPath(options.env || process.env);
  try {
    await runAdb(['-s', options.serial, 'forward', '--remove', `tcp:${options.forwardPort}`], {
      adbPath,
      env: options.env || process.env,
      spawnImpl: options.spawnImpl,
      timeoutMs: 5000,
    });
  } catch {
    // Best-effort cleanup; stopping the proxy must not be blocked by adb.
  }
}

function runtimePaths(env = process.env) {
  const base = env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, 'KhyAIHub', 'xiaoyue-openai-proxy')
    : path.join(os.homedir(), '.khyaihub', 'xiaoyue-openai-proxy');
  return {
    dir: base,
    file: path.join(base, 'runtime.json'),
    log: path.join(base, 'proxy.log'),
    tokenFile: path.join(base, 'gateway-token.txt'),
    identityFile: path.join(base, 'gateway-identity.json'),
  };
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

function readRuntime(env = process.env) {
  try { return JSON.parse(fs.readFileSync(runtimePaths(env).file, 'utf8')); }
  catch { return null; }
}

function removeRuntime(env = process.env) {
  try { fs.unlinkSync(runtimePaths(env).file); } catch { /* already gone */ }
}

function loadToken(env = process.env) {
  const explicit = String(env.XIAOYUE_GATEWAY_TOKEN || '').trim();
  if (explicit) return explicit;
  const file = env.XIAOYUE_GATEWAY_TOKEN_FILE || runtimePaths(env).tokenFile;
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) throw new Error('OpenClaw gateway token 为空');
  try {
    const parsed = JSON.parse(raw);
    return String(parsed.token || parsed.gatewayToken || '').trim();
  } catch {
    return raw;
  }
}

function loadIdentity(env = process.env) {
  const file = env.XIAOYUE_GATEWAY_IDENTITY_FILE || runtimePaths(env).identityFile;
  let identity;
  if (fs.existsSync(file)) {
    identity = JSON.parse(fs.readFileSync(file, 'utf8'));
  } else {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    identity = { deviceId: crypto.createHash('sha256').update(raw).digest('hex'), publicKeyPem, privateKeyPem };
    writeJsonAtomic(file, identity);
  }
  if (!identity.deviceId || !identity.publicKeyPem || !identity.privateKeyPem) {
    throw new Error('OpenClaw 设备身份文件格式无效');
  }
  return identity;
}

function loadWebSocket() {
  try { return require('ws'); } catch { /* try pnpm layout */ }
  const pnpm = path.join(__dirname, '..', 'node_modules', '.pnpm');
  if (fs.existsSync(pnpm)) {
    for (const name of fs.readdirSync(pnpm)) {
      if (!name.startsWith('ws@')) continue;
      const candidate = path.join(pnpm, name, 'node_modules', 'ws');
      if (fs.existsSync(candidate)) return require(candidate);
    }
  }
  throw new Error('找不到 ws 模块，请在 Khyaihub 安装依赖');
}

class GatewaySession {
  constructor(ws, token, identity, scopes = DEFAULT_SCOPES) {
    this.ws = ws;
    this.token = token;
    this.identity = identity;
    this.scopes = scopes;
    this.pending = new Map();
    this.eventHandlers = new Set();
    this.connected = false;
    this.closed = false;
    this.connectPromise = new Promise((resolve, reject) => {
      this._resolveConnect = resolve;
      this._rejectConnect = reject;
    });
    ws.on('message', (data) => this._onMessage(data));
    ws.on('close', () => this._failAll(new Error('gateway_closed')));
    ws.on('error', (error) => this._failAll(error));
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === 'event' && msg.event === 'connect.challenge') {
      this._connect(msg.payload || {});
      return;
    }
    if (msg.type === 'res') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.id === 'connect') {
        if (!msg.ok) {
          const error = this._error(msg.error);
          this._rejectConnect(error);
          pending.reject(error);
        } else {
          this.connected = true;
          const payload = msg.payload || {};
          this._resolveConnect(payload);
          pending.resolve(payload);
        }
      } else if (msg.ok) pending.resolve(msg.payload || {});
      else pending.reject(this._error(msg.error));
      return;
    }
    if (msg.type === 'event') {
      for (const handler of this.eventHandlers) {
        try { handler(msg.event, msg.payload || {}); } catch { /* isolate handlers */ }
      }
    }
  }

  _connect(challenge) {
    const nonce = String(challenge.nonce || '');
    const signedAt = Date.now();
    const clientId = 'cli';
    const clientMode = 'cli';
    const role = 'operator';
    const platform = 'windows';
    const deviceFamily = '';
    const rawPublicKey = crypto.createPublicKey(this.identity.publicKeyPem)
      .export({ type: 'spki', format: 'der' }).subarray(-32);
    const publicKey = rawPublicKey.toString('base64url');
    const payload = [
      'v3', this.identity.deviceId, clientId, clientMode, role, this.scopes.join(','),
      String(signedAt), this.token, nonce, platform, deviceFamily,
    ].join('|');
    const signature = crypto.sign(null, Buffer.from(payload, 'utf8'), crypto.createPrivateKey(this.identity.privateKeyPem))
      .toString('base64url');
    this.request('connect', {
      minProtocol: 3,
      maxProtocol: 3,
      client: { id: clientId, displayName: 'Xiaoyue', version: '1.0.0', platform, mode: clientMode },
      caps: [],
      role,
      scopes: this.scopes,
      auth: { token: this.token },
      device: { id: this.identity.deviceId, publicKey, signature, signedAt, nonce },
    }, 10000).catch((error) => this._rejectConnect(error));
  }

  _error(error) {
    const err = new Error(error && error.message || 'gateway_error');
    err.code = error && error.code || 'gateway_error';
    return err;
  }

  _failAll(error) {
    if (this.closed) return;
    this.closed = true;
    this._rejectConnect(error);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method, params = {}, timeoutMs = 60000) {
    if (this.closed) return Promise.reject(new Error('gateway_closed'));
    const id = method === 'connect' ? 'connect' : `${method}-${crypto.randomBytes(8).toString('hex')}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`gateway_timeout:${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  }

  onEvent(handler) {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  close() {
    this.closed = true;
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    try { this.ws.close(); } catch { /* already gone */ }
  }
}

async function connectGateway(options = {}) {
  const WebSocket = loadWebSocket();
  const env = options.env || process.env;
  const token = options.token || loadToken(env);
  const identity = options.identity || loadIdentity(env);
  const url = options.url || env.XIAOYUE_GATEWAY_URL || `ws://127.0.0.1:${options.forwardPort || DEFAULT_GATEWAY_PORT}/`;
  const ws = new WebSocket(url, { handshakeTimeout: 10000 });
  const session = new GatewaySession(ws, token, identity, options.scopes || DEFAULT_SCOPES);
  const timer = setTimeout(() => {
    session.close();
    session._rejectConnect(new Error('gateway_connect_timeout'));
  }, 15000);
  try {
    const hello = await session.connectPromise;
    clearTimeout(timer);
    return { session, hello };
  } catch (error) {
    clearTimeout(timer);
    session.close();
    throw error;
  }
}

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => typeof part === 'string' ? part : (part && part.text) || '').join('\n');
  }
  return String(message.text || '');
}

function buildPrompt(messages) {
  const lines = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message && message.role === 'assistant' ? 'Assistant'
      : message && message.role === 'system' ? 'System' : 'User';
    const text = messageText(message).trim();
    if (text) lines.push(`${role}: ${text}`);
  }
  return lines.join('\n\n').trim() || '你好';
}

function mapModelToAgent(model) {
  return MODEL_AGENTS.get(String(model || 'openclaw/main')) || null;
}

function extractAgentText(payload, previous = '') {
  const data = payload && payload.data && typeof payload.data === 'object' ? payload.data : {};
  let next = previous;
  let delta = '';
  if (typeof data.delta === 'string') {
    delta = data.delta;
    next += delta;
  }
  if (typeof data.text === 'string') {
    if (data.replace === true || !data.text.startsWith(previous)) {
      delta = data.text;
      next = data.text;
    } else {
      delta = data.text.slice(previous.length);
      next = data.text;
    }
  }
  if (!delta && typeof payload.text === 'string') {
    if (payload.replace === true || !payload.text.startsWith(previous)) {
      delta = payload.text;
      next = payload.text;
    } else {
      delta = payload.text.slice(previous.length);
      next = payload.text;
    }
  }
  return { text: next, delta };
}

function isTerminalAgentPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const status = String(payload.status || payload.state || '').toLowerCase();
  return ['ok', 'error', 'completed', 'done', 'failed', 'aborted', 'cancelled', 'final'].includes(status);
}

async function runAgent(options = {}) {
  const env = options.env || process.env;
  const model = options.model || 'openclaw/main';
  const agentId = mapModelToAgent(model);
  if (!agentId) throw new Error(`不支持的模型：${model}`);
  const forward = options.forward || await ensureGatewayForward({ env });
  const connected = await (options.connectGateway || connectGateway)({
    env,
    url: `ws://127.0.0.1:${forward.forwardPort}/`,
    token: options.token,
    identity: options.identity,
  });
  const session = connected.session;
  const sessionKey = `agent:${agentId}:desktop-${crypto.randomBytes(16).toString('hex')}`;
  const idempotencyKey = `xiaoyue-${crypto.randomBytes(16).toString('hex')}`;
  let text = '';
  let terminalError = null;
  let resolveTerminal;
  let rejectTerminal;
  const terminal = new Promise((resolve, reject) => { resolveTerminal = resolve; rejectTerminal = reject; });
  const off = session.onEvent((event, payload) => {
    if (event !== 'agent') return;
    if (payload && payload.runId && options.runId && payload.runId !== options.runId) return;
    const extracted = extractAgentText(payload, text);
    text = extracted.text;
    if (extracted.delta && typeof options.onDelta === 'function') options.onDelta(extracted.delta);
    if (isTerminalAgentPayload(payload)) {
      const status = String(payload.status || payload.state || '').toLowerCase();
      if (['error', 'failed', 'aborted', 'cancelled'].includes(status)) {
        const errorMessage = typeof payload.error === 'string' ? payload.error
          : (payload.error && payload.error.message) || payload.message || `agent_${status}`;
        terminalError = new Error(errorMessage);
        terminalError.code = (payload.error && payload.error.code) || status;
      }
      resolveTerminal({ text, payload });
    }
  });
  try {
    const accepted = await session.request('agent', {
      message: buildPrompt(options.messages),
      agentId,
      sessionKey,
      idempotencyKey,
    }, 20000);
    const runId = accepted && (accepted.runId || accepted.id);
    if (runId) options.runId = runId;
    if (accepted && accepted.text) {
      text = accepted.text;
      if (typeof options.onDelta === 'function') options.onDelta(text);
    }
    if (accepted && isTerminalAgentPayload(accepted)) {
      const status = String(accepted.status || accepted.state || '').toLowerCase();
      if (['error', 'failed', 'aborted', 'cancelled'].includes(status) || accepted.error) {
        const errorMessage = typeof accepted.error === 'string' ? accepted.error
          : (accepted.error && accepted.error.message) || accepted.message || `agent_${status}`;
        const error = new Error(errorMessage);
        error.code = (accepted.error && accepted.error.code) || status;
        throw error;
      }
      return { text, model, agentId, sessionKey, runId, payload: accepted };
    }
    const waitPromise = runId ? session.request('agent.wait', { runId }, options.timeoutMs || 180000) : new Promise(() => {});
    let timeoutTimer;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutTimer = setTimeout(() => reject(new Error(`agent_timeout:${runId || 'unknown'}`)), options.timeoutMs || 180000);
    });
    let result;
    try {
      result = await Promise.race([
        terminal,
        waitPromise,
        timeoutPromise,
      ]);
    } finally {
      clearTimeout(timeoutTimer);
    }
    if (terminalError) throw terminalError;
    if (result && (result.error || ['error', 'failed', 'aborted', 'cancelled'].includes(String(result.status || result.state || '').toLowerCase()))) {
      const errorMessage = typeof result.error === 'string' ? result.error
        : (result.error && result.error.message) || result.message || 'agent_failed';
      const error = new Error(errorMessage);
      error.code = (result.error && result.error.code) || result.status || 'agent_failed';
      throw error;
    }
    return {
      text: text || (result && result.text) || '',
      model,
      agentId,
      sessionKey,
      runId,
      payload: result,
    };
  } finally {
    off();
    session.close();
  }
}

function json(res, statusCode, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function upstreamErrorCode(error) {
  const message = String(error && error.message || '');
  if (/403/.test(message)) return 'upstream_forbidden';
  if (/404/.test(message)) return 'upstream_not_found';
  return (error && error.code) || 'agent_failed';
}

function openAiError(res, statusCode, message, code = 'upstream_error', headers = {}) {
  json(res, statusCode, { error: { message, type: 'upstream_error', code } }, headers);
}

function authorized(req, apiKey) {
  if (!apiKey) return true;
  return String(req.headers.authorization || '') === `Bearer ${apiKey}`;
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { code: 'body_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createProxyServer(options = {}) {
  const env = options.env || process.env;
  const apiKey = String(options.apiKey ?? env.XIAOYUE_API_KEY ?? '').trim();
  const shutdownToken = String(options.shutdownToken || crypto.randomBytes(24).toString('hex'));
  const logger = options.logger || (() => {});
  const startedAt = Date.now();
  const server = http.createServer(async (req, res) => {
    let requestUrl;
    try { requestUrl = new URL(req.url || '/', 'http://127.0.0.1'); }
    catch { openAiError(res, 400, '无效的请求路径', 'invalid_request'); return; }
    const pathname = requestUrl.pathname;

    if (pathname === '/health' && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        service: 'xiaoyue-openai-proxy',
        models: MODELS,
        adbSerial: options.adbSerial || null,
        forwardPort: options.forwardPort || null,
        gatewayPort: options.gatewayPort || DEFAULT_GATEWAY_PORT,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      });
      return;
    }

    if (pathname === '/__shutdown' && req.method === 'POST') {
      if (String(req.headers['x-shutdown-token'] || '') !== shutdownToken) {
        json(res, 404, { ok: false, code: 'not_found' });
        return;
      }
      json(res, 200, { ok: true, shuttingDown: true });
      setImmediate(() => {
        if (typeof options.onShutdown === 'function') options.onShutdown();
        else server.close();
      });
      return;
    }

    if (pathname === '/v1/models' && req.method === 'GET') {
      if (!authorized(req, apiKey)) { openAiError(res, 401, '无效的 API key', 'invalid_api_key'); return; }
      json(res, 200, {
        object: 'list',
        data: MODELS.map((id) => ({ id, object: 'model', created: Math.floor(startedAt / 1000), owned_by: 'stepclaw' })),
      });
      return;
    }

    if (pathname !== '/v1/chat/completions') {
      json(res, 404, { ok: false, code: 'not_found' });
      return;
    }
    if (req.method !== 'POST') { openAiError(res, 405, '仅支持 POST', 'method_not_allowed'); return; }
    if (!authorized(req, apiKey)) { openAiError(res, 401, '无效的 API key', 'invalid_api_key'); return; }

    let payload;
    try {
      const raw = await readBody(req);
      payload = JSON.parse(raw.toString('utf8') || '{}');
    } catch (error) {
      if (error.code === 'body_too_large') openAiError(res, 413, '请求体超过 8 MiB', 'body_too_large');
      else openAiError(res, 400, '请求体不是有效 JSON', 'invalid_json');
      return;
    }
    const model = String(payload.model || 'openclaw/main');
    if (!mapModelToAgent(model)) { openAiError(res, 400, `不支持的模型：${model}`, 'invalid_model'); return; }
    const stream = payload.stream === true;
    const created = Math.floor(Date.now() / 1000);
    const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;

    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const writeChunk = (delta, finishReason = null) => {
        const chunk = {
          id, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta: delta ? { content: delta } : {}, finish_reason: finishReason }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      };
      let emitted = '';
      writeChunk('', null);
      try {
        const result = await (options.runAgent || runAgent)({
          env,
          forward: options.forward,
          model,
          messages: payload.messages || [],
          timeoutMs: 180000,
          onDelta: (delta) => {
            emitted += delta;
            if (!res.destroyed) writeChunk(delta);
          },
        });
        if (result.text && !res.destroyed) {
          const remaining = result.text.startsWith(emitted)
            ? result.text.slice(emitted.length)
            : (!emitted ? result.text : '');
          if (remaining) writeChunk(remaining);
        }
        writeChunk('', 'stop');
        res.end('data: [DONE]\n\n');
      } catch (error) {
        logger(`[xiaoyue] agent error: ${error.code || error.message}`);
        if (!res.headersSent) openAiError(res, 502, error.message, upstreamErrorCode(error));
        else {
          const chunk = { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'error', error: { message: error.message, code: upstreamErrorCode(error) } }] };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.end('data: [DONE]\n\n');
        }
      }
      return;
    }

    try {
      const result = await (options.runAgent || runAgent)({
        env,
        forward: options.forward,
        model,
        messages: payload.messages || [],
        timeoutMs: 180000,
      });
      json(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (error) {
      logger(`[xiaoyue] agent error: ${error.code || error.message}`);
      openAiError(res, 502, error.message, upstreamErrorCode(error));
    }
  });
  server.shutdownToken = shutdownToken;
  return server;
}

function requestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      timeout: options.timeout || 3000,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* keep null */ }
        resolve({ status: res.statusCode, body, parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function publicRuntime(runtime) {
  if (!runtime) return runtime;
  const { shutdownToken, ...safe } = runtime;
  return safe;
}

async function waitForDaemon(pid, env = process.env, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runtime = readRuntime(env);
    if (runtime && runtime.pid === pid) {
      try {
        const health = await requestJson(`http://127.0.0.1:${runtime.port}/health`, { timeout: 1000 });
        if (health.status === 200 && health.parsed?.ok) return runtime;
      } catch { /* not ready */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('小跃代理启动超时，请检查日志');
}

async function startDaemon(env = process.env) {
  const existing = readRuntime(env);
  if (existing) {
    try {
      const health = await requestJson(`http://127.0.0.1:${existing.port}/health`, { timeout: 1000 });
      if (health.status === 200 && health.parsed?.ok) {
        return { alreadyRunning: true, ...publicRuntime(existing), baseUrl: `http://127.0.0.1:${existing.port}/v1` };
      }
    } catch { /* stale runtime */ }
    removeRuntime(env);
  }
  const paths = runtimePaths(env);
  fs.mkdirSync(paths.dir, { recursive: true });
  const logFd = fs.openSync(paths.log, 'a');
  let child;
  try {
    child = spawn(process.execPath, [__filename, 'run'], {
      detached: true,
      windowsHide: true,
      env,
      stdio: ['ignore', logFd, logFd],
    });
  } finally {
    fs.closeSync(logFd);
  }
  child.unref();
  const runtime = await waitForDaemon(child.pid, env);
  return { alreadyRunning: false, ...publicRuntime(runtime), baseUrl: `http://127.0.0.1:${runtime.port}/v1` };
}

async function stopDaemon(env = process.env) {
  const runtime = readRuntime(env);
  if (!runtime) return { ok: true, wasRunning: false };
  try {
    await requestJson(`http://127.0.0.1:${runtime.port}/__shutdown`, {
      method: 'POST',
      headers: { 'x-shutdown-token': runtime.shutdownToken },
      timeout: 3000,
    });
  } catch {
    try { process.kill(runtime.pid); } catch { /* already gone */ }
    await removeGatewayForward({ ...runtime, env });
    removeRuntime(env);
    return { ok: true, wasRunning: true, forced: true };
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!readRuntime(env)) return { ok: true, wasRunning: true, forced: false };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try { process.kill(runtime.pid); } catch { /* already gone */ }
  await removeGatewayForward({ ...runtime, env });
  removeRuntime(env);
  return { ok: true, wasRunning: true, forced: true };
}

async function statusDaemon(env = process.env) {
  const runtime = readRuntime(env);
  if (!runtime) return { ok: false, running: false, code: 'not_running' };
  try {
    const health = await requestJson(`http://127.0.0.1:${runtime.port}/health`, { timeout: 1000 });
    if (health.status !== 200 || !health.parsed?.ok) throw new Error('health check failed');
    return { ok: true, running: true, ...publicRuntime(runtime), health: health.parsed, baseUrl: `http://127.0.0.1:${runtime.port}/v1` };
  } catch {
    return { ok: false, running: false, code: 'unreachable', ...publicRuntime(runtime) };
  }
}

async function doctor(env = process.env) {
  const forward = await ensureGatewayForward({ env });
  const token = loadToken(env);
  const identity = loadIdentity(env);
  const connected = await connectGateway({ env, url: `ws://127.0.0.1:${forward.forwardPort}/`, token, identity });
  const session = connected.session;
  try {
    const health = await session.request('health', {}, 10000);
    return { ok: true, adbSerial: forward.serial, forwardPort: forward.forwardPort, gatewayPort: forward.gatewayPort, health };
  } finally {
    session.close();
    await removeGatewayForward({ ...forward, env });
  }
}

async function runServer(env = process.env) {
  const port = Number(env.XIAOYUE_PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('XIAOYUE_PORT 无效');
  const forward = await ensureGatewayForward({ env });
  // Validate credentials before opening the public listener.
  loadToken(env);
  loadIdentity(env);
  const shutdownToken = crypto.randomBytes(24).toString('hex');
  let server;
  let cleaning = false;
  const cleanup = async () => {
    if (cleaning) return;
    cleaning = true;
    await new Promise((resolve) => server.close(resolve));
    await removeGatewayForward({ ...forward, env });
    removeRuntime(env);
  };
  server = createProxyServer({
    env,
    apiKey: env.XIAOYUE_API_KEY,
    shutdownToken,
    adbSerial: forward.serial,
    forwardPort: forward.forwardPort,
    gatewayPort: forward.gatewayPort,
    forward,
    logger: (line) => console.error(line),
    onShutdown: cleanup,
  });
  server.listen(port, '127.0.0.1', () => {
    writeJsonAtomic(runtimePaths(env).file, {
      pid: process.pid,
      port,
      adbSerial: forward.serial,
      adbPath: forward.adbPath,
      gatewayPort: forward.gatewayPort,
      forwardPort: forward.forwardPort,
      shutdownToken,
      startedAt: new Date().toISOString(),
    });
    console.log(`[xiaoyue] listening on http://127.0.0.1:${port}/v1`);
    console.log(`[xiaoyue] models=${MODELS.join(',')}`);
  });
  server.on('error', (error) => {
    console.error(`[xiaoyue] ${error.code || error.message}`);
    process.exitCode = 1;
  });
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const command = String(argv[0] || 'run').toLowerCase();
  if (command === 'run') return runServer(env);
  if (command === 'start') return startDaemon(env);
  if (command === 'stop') return stopDaemon(env);
  if (command === 'status') return statusDaemon(env);
  if (command === 'doctor') return doctor(env);
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log('Usage: node core/scripts/xiaoyue-openai-proxy.cjs [run|start|stop|status|doctor]');
    return;
  }
  throw new Error(`未知命令：${command}`);
}

if (require.main === module) {
  main().then((result) => {
    if (result) console.log(JSON.stringify(result, null, 2));
  }).catch((error) => {
    console.error(`[xiaoyue] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_PORT,
  DEFAULT_GATEWAY_PORT,
  MODELS,
  MODEL_AGENTS,
  parseAdbDevices,
  selectAdbSerial,
  resolveAdbPath,
  ensureGatewayForward,
  removeGatewayForward,
  runtimePaths,
  loadToken,
  loadIdentity,
  connectGateway,
  buildPrompt,
  mapModelToAgent,
  extractAgentText,
  runAgent,
  createProxyServer,
  startDaemon,
  stopDaemon,
  statusDaemon,
  doctor,
};
