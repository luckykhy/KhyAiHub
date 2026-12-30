'use strict';

/**
 * amooInvokeContract.js — pure contract helpers for the unified Amoo capability call.
 *
 * Mirrors guide §12.2 (request / response / error codes), §12.11 (error code
 * table) and §16.3–§16.4 (approval ticket + audit). Nothing here performs IO:
 * transport lives in the caller (AgentBus / 8899 facade / local bridge), and the
 * broker is an in-memory reference implementation of the host-side approval gate.
 *
 * Three hard rules from §12.2 are encoded here:
 *   1. idempotency — the request id doubles as the idempotency key; retries MUST
 *      reuse the same id;
 *   2. confirmation separation — side-effecting calls answer CONFIRM_REQUIRED
 *      first; the caller re-sends the SAME id with confirmed:true plus a ticket;
 *   3. result normalization — every provider returns the same response shape.
 *
 * Approval tickets (§16.3): HMAC-SHA256 over
 *   requestId | capability | paramsHash | expiresAt | tokenId
 * one-time use, bound to the canonical params hash, short TTL (default 120s).
 * The params hash uses canonical JSON so key order never changes the digest.
 *
 * @module services/domain/network/amoo/amooInvokeContract
 */

const crypto = require('node:crypto');

const CAPABILITY_ID_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;

const ERROR_CODES = Object.freeze({
  INVALID_REQUEST: Object.freeze({ meaning: '参数缺失或类型错', retryable: false }),
  CAPABILITY_NOT_FOUND: Object.freeze({ meaning: '能力标识不存在', retryable: false }),
  PERMISSION_DENIED: Object.freeze({ meaning: '权限未授予', retryable: false }),
  CONFIRM_REQUIRED: Object.freeze({ meaning: '需用户确认', retryable: false }),
  BUSY: Object.freeze({ meaning: '同一资源被占用', retryable: true }),
  TIMEOUT: Object.freeze({ meaning: '超时', retryable: true }),
  UPSTREAM_ERROR: Object.freeze({ meaning: '上游服务异常', retryable: true }),
  RATE_LIMITED: Object.freeze({ meaning: '触发限流', retryable: true }),
  UNAVAILABLE: Object.freeze({ meaning: 'Amoo 不可用，应走降级链', retryable: true }),
  POLICY_DENIED: Object.freeze({ meaning: '被宿主能力白名单拒绝', retryable: false }),
  TOKEN_INVALID: Object.freeze({ meaning: '确认票据无效', retryable: false }),
  TOKEN_REPLAYED: Object.freeze({ meaning: '确认票据已被使用', retryable: false }),
  TOKEN_EXPIRED: Object.freeze({ meaning: '确认票据已过期', retryable: false }),
  PARAMS_MISMATCH: Object.freeze({ meaning: '确认后参数被改动', retryable: false }),
  CAPABILITY_MISMATCH: Object.freeze({ meaning: '票据与能力不匹配', retryable: false }),
  REQUEST_MISMATCH: Object.freeze({ meaning: '票据与请求 id 不匹配', retryable: false }),
});

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_TICKET_TTL_MS = 120000;

class ContractError extends Error {
  constructor(code, message) {
    super(message || (ERROR_CODES[code] ? ERROR_CODES[code].meaning : code));
    this.name = 'ContractError';
    this.code = ERROR_CODES[code] ? code : 'INVALID_REQUEST';
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function newRequestId(prefix = 'req') {
  const p = typeof prefix === 'string' && /^[a-z][a-z0-9_-]*$/i.test(prefix) ? prefix : 'req';
  return `${p}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function validateCapabilityId(id) {
  return typeof id === 'string' && CAPABILITY_ID_RE.test(id);
}

/**
 * Deterministic JSON: object keys sorted recursively, arrays left in order.
 * Rejects non-JSON values (undefined, functions, symbols, cycles) so two
 * "same" parameter objects can never hash differently by accident.
 * @param {*} value
 * @returns {string}
 */
function canonicalJson(value) {
  const seen = new WeakSet();
  const walk = (node) => {
    if (node === null) return 'null';
    const t = typeof node;
    if (t === 'string' || t === 'boolean') return JSON.stringify(node);
    if (t === 'number') {
      if (!Number.isFinite(node)) throw new ContractError('INVALID_REQUEST', '参数包含非有限数字');
      return JSON.stringify(node);
    }
    if (t !== 'object') throw new ContractError('INVALID_REQUEST', `参数包含不可序列化的类型：${t}`);
    if (seen.has(node)) throw new ContractError('INVALID_REQUEST', '参数包含循环引用');
    seen.add(node);
    if (Array.isArray(node)) {
      const out = `[${node.map(walk).join(',')}]`;
      seen.delete(node);
      return out;
    }
    const keys = Object.keys(node).sort();
    const parts = [];
    for (const key of keys) {
      if (node[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${walk(node[key])}`);
    }
    seen.delete(node);
    return `{${parts.join(',')}}`;
  };
  return walk(value);
}

function paramsHash(params) {
  const value = params === undefined || params === null ? {} : params;
  if (!isPlainObject(value)) throw new ContractError('INVALID_REQUEST', 'params 必须是对象');
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * Build a validated invoke request per guide §12.2.
 * @param {{id?:string, capability:string, params?:object, context?:object, options?:object}} input
 * @returns {object} frozen request
 */
function buildInvokeRequest(input = {}) {
  const src = isPlainObject(input) ? input : {};
  if (!validateCapabilityId(src.capability)) {
    throw new ContractError('INVALID_REQUEST', `capability 必须是点分能力标识（收到 ${String(src.capability)}）`);
  }
  const params = src.params === undefined ? {} : src.params;
  if (!isPlainObject(params)) throw new ContractError('INVALID_REQUEST', 'params 必须是对象');
  const context = src.context === undefined ? {} : src.context;
  if (!isPlainObject(context)) throw new ContractError('INVALID_REQUEST', 'context 必须是对象');
  const rawOptions = src.options === undefined ? {} : src.options;
  if (!isPlainObject(rawOptions)) throw new ContractError('INVALID_REQUEST', 'options 必须是对象');
  const timeout = rawOptions.timeout_ms === undefined ? DEFAULT_TIMEOUT_MS : rawOptions.timeout_ms;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new ContractError('INVALID_REQUEST', 'options.timeout_ms 必须是正数');
  }
  const options = {
    timeout_ms: timeout,
    dry_run: rawOptions.dry_run === true,
    require_confirm: rawOptions.require_confirm === true,
    confirmed: rawOptions.confirmed === true,
    stream: rawOptions.stream === true,
  };
  return Object.freeze({
    id: typeof src.id === 'string' && src.id.trim() ? src.id.trim() : newRequestId(),
    capability: src.capability,
    params: Object.freeze({ ...params }),
    context: Object.freeze({ ...context }),
    options: Object.freeze(options),
  });
}

function normalizeError(error) {
  const e = isPlainObject(error) ? error : {};
  const rawCode = typeof e.code === 'string' && e.code.trim() ? e.code.trim() : 'UPSTREAM_ERROR';
  const known = Object.prototype.hasOwnProperty.call(ERROR_CODES, rawCode);
  const code = known ? rawCode : 'UPSTREAM_ERROR';
  const retryable = typeof e.retryable === 'boolean'
    ? e.retryable
    : (ERROR_CODES[code] ? ERROR_CODES[code].retryable : false);
  const out = {
    code,
    message: typeof e.message === 'string' && e.message.trim()
      ? e.message.trim()
      : (ERROR_CODES[code] ? ERROR_CODES[code].meaning : '未知错误'),
    retryable,
  };
  if (typeof e.hint === 'string' && e.hint.trim()) out.hint = e.hint.trim();
  if (!known && rawCode !== 'UPSTREAM_ERROR') out.upstreamCode = rawCode;
  return out;
}

/**
 * Normalize any provider response into the unified shape.
 * @param {*} raw
 * @returns {{id:string, ok:boolean, result:*, error:object|null, meta:object}}
 */
function normalizeResponse(raw) {
  if (!isPlainObject(raw)) {
    return {
      id: '',
      ok: false,
      result: null,
      error: normalizeError({ code: 'UPSTREAM_ERROR', message: '无效响应' }),
      meta: {},
    };
  }
  const id = typeof raw.id === 'string' ? raw.id : '';
  const meta = isPlainObject(raw.meta) ? { ...raw.meta } : {};
  if (raw.ok === true) {
    return { id, ok: true, result: raw.result === undefined ? null : raw.result, error: null, meta };
  }
  return { id, ok: false, result: null, error: normalizeError(raw.error), meta };
}

/**
 * Map an HTTP status (when a transport is HTTP) onto the unified response.
 * @param {number} status
 * @param {*} body parsed JSON body if any
 * @returns {{id:string, ok:boolean, result:*, error:object|null, meta:object}}
 */
function mapHttpStatus(status, body) {
  const code = Number(status);
  if (code >= 200 && code < 300) {
    if (isPlainObject(body) && typeof body.ok === 'boolean') return normalizeResponse(body);
    return { id: '', ok: true, result: body === undefined ? null : body, error: null, meta: {} };
  }
  const bodyErr = isPlainObject(body) && isPlainObject(body.error) ? body.error : null;
  const byStatus = {
    400: 'INVALID_REQUEST',
    401: 'PERMISSION_DENIED',
    403: 'PERMISSION_DENIED',
    404: 'CAPABILITY_NOT_FOUND',
    409: 'CONFIRM_REQUIRED',
    429: 'RATE_LIMITED',
    503: 'UNAVAILABLE',
  };
  const mapped = byStatus[code] || (code >= 500 ? 'UPSTREAM_ERROR' : 'INVALID_REQUEST');
  return {
    id: isPlainObject(body) && typeof body.id === 'string' ? body.id : '',
    ok: false,
    result: null,
    error: normalizeError({
      ...(bodyErr || {}),
      code: bodyErr && ERROR_CODES[bodyErr.code] ? bodyErr.code : mapped,
    }),
    meta: isPlainObject(body) && isPlainObject(body.meta) ? { ...body.meta } : {},
  };
}

function _approvalPayload(requestId, capability, paramsDigest, expiresAt, tokenId) {
  return `${requestId}|${capability}|${paramsDigest}|${expiresAt}|${tokenId}`;
}

function _sign(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function _asSecret(secret) {
  if (typeof secret === 'string' && secret.length > 0) return secret;
  if (Buffer.isBuffer(secret) && secret.length > 0) return secret;
  throw new ContractError('INVALID_REQUEST', '审批票据需要非空 secret');
}

function _shapeTicket(input) {
  const src = isPlainObject(input) ? input : {};
  const secret = _asSecret(src.secret);
  const requestId = typeof src.requestId === 'string' ? src.requestId.trim() : '';
  if (!requestId) throw new ContractError('INVALID_REQUEST', 'requestId 不能为空');
  if (!validateCapabilityId(src.capability)) {
    throw new ContractError('INVALID_REQUEST', 'capability 必须是点分能力标识');
  }
  const paramsDigest = src.paramsHash
    ? String(src.paramsHash)
    : paramsHash(src.params);
  const now = Number.isFinite(src.now) ? src.now : Date.now();
  const ttlMs = Number.isFinite(src.ttlMs) && src.ttlMs > 0 ? src.ttlMs : DEFAULT_TICKET_TTL_MS;
  const expiresAt = Number.isFinite(src.expiresAt) ? src.expiresAt : now + ttlMs;
  const tokenId = typeof src.tokenId === 'string' && src.tokenId.trim()
    ? src.tokenId.trim()
    : crypto.randomUUID();
  const payload = _approvalPayload(requestId, src.capability, paramsDigest, expiresAt, tokenId);
  const signature = _sign(secret, payload);
  return {
    requestId,
    capability: src.capability,
    paramsHash: paramsDigest,
    issuedAt: now,
    expiresAt,
    tokenId,
    token: `${tokenId}.${signature}`,
  };
}

/**
 * Issue an approval ticket bound to requestId + capability + params hash + TTL.
 * @param {object} input
 * @returns {{requestId:string, capability:string, paramsHash:string, issuedAt:number, expiresAt:number, tokenId:string, token:string}}
 */
function createApprovalTicket(input = {}) {
  return Object.freeze(_shapeTicket(input));
}

/**
 * Verify a ticket against the request it is meant to approve.
 * Never throws on malformed input — returns {ok:false, code}.
 * @param {object} ticket
 * @param {{secret:string|Buffer, requestId:string, capability:string, params:object, now?:number}} expected
 * @returns {{ok:boolean, code:string, tokenId?:string}}
 */
function verifyApprovalTicket(ticket, expected = {}) {
  try {
    if (!isPlainObject(ticket) || !isPlainObject(expected)) {
      return { ok: false, code: 'TOKEN_INVALID' };
    }
    const secret = _asSecret(expected.secret);
    const token = typeof ticket.token === 'string' ? ticket.token : '';
    const dot = token.lastIndexOf('.');
    if (dot <= 0 || dot === token.length - 1) return { ok: false, code: 'TOKEN_INVALID' };
    const tokenId = token.slice(0, dot);
    const signature = token.slice(dot + 1);
    if (ticket.tokenId && ticket.tokenId !== tokenId) return { ok: false, code: 'TOKEN_INVALID' };
    if (ticket.requestId !== expected.requestId) return { ok: false, code: 'REQUEST_MISMATCH' };
    if (ticket.capability !== expected.capability) return { ok: false, code: 'CAPABILITY_MISMATCH' };
    const digest = paramsHash(expected.params === undefined ? {} : expected.params);
    if (ticket.paramsHash !== digest) return { ok: false, code: 'PARAMS_MISMATCH' };
    const now = Number.isFinite(expected.now) ? expected.now : Date.now();
    if (!Number.isFinite(ticket.expiresAt) || now > ticket.expiresAt) {
      return { ok: false, code: 'TOKEN_EXPIRED', tokenId };
    }
    const payload = _approvalPayload(
      ticket.requestId,
      ticket.capability,
      ticket.paramsHash,
      ticket.expiresAt,
      tokenId,
    );
    const expect = Buffer.from(_sign(secret, payload), 'utf8');
    const actual = Buffer.from(signature, 'utf8');
    if (expect.length !== actual.length || !crypto.timingSafeEqual(expect, actual)) {
      return { ok: false, code: 'TOKEN_INVALID' };
    }
    return { ok: true, code: 'OK', tokenId };
  } catch {
    return { ok: false, code: 'TOKEN_INVALID' };
  }
}

/**
 * In-memory reference implementation of the host-side approval gate
 * (guide §16.3–§16.4): pending → approved → consumed, with deny/expire/audit.
 * State is per-instance; a real host persists this in its own database.
 *
 * @param {{secret:string|Buffer, ttlMs?:number, now?:()=>number, tokenIdFactory?:()=>string}} [options]
 */
function createApprovalBroker(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const secret = _asSecret(opts.secret);
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_TICKET_TTL_MS;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const tokenIdFactory = typeof opts.tokenIdFactory === 'function'
    ? opts.tokenIdFactory
    : () => crypto.randomUUID();

  const records = new Map();
  const audit = [];

  function _view(rec) {
    return {
      requestId: rec.requestId,
      capability: rec.capability,
      paramsHash: rec.paramsHash,
      preview: rec.preview,
      risk: rec.risk,
      state: rec.state,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
    };
  }

  function _audit(rec, decision, tokenId) {
    audit.push({
      requestId: rec.requestId,
      capability: rec.capability,
      paramsHash: rec.paramsHash,
      decision,
      actor: 'device_user',
      at: now(),
      tokenId: tokenId || null,
    });
  }

  function _expireIfNeeded(rec) {
    if (rec.state === 'pending' || rec.state === 'approved') {
      if (now() > rec.expiresAt) {
        rec.state = 'expired';
        return true;
      }
    }
    return false;
  }

  function request(input = {}) {
    const src = isPlainObject(input) ? input : {};
    const requestId = typeof src.requestId === 'string' ? src.requestId.trim() : '';
    if (!requestId) return { ok: false, code: 'INVALID_REQUEST', message: 'requestId 不能为空' };
    if (!validateCapabilityId(src.capability)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'capability 必须是点分能力标识' };
    }
    if (records.has(requestId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'requestId 已存在' };
    }
    const params = src.params === undefined ? {} : src.params;
    if (!isPlainObject(params)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'params 必须是对象' };
    }
    const at = now();
    const rec = {
      requestId,
      capability: src.capability,
      params: { ...params },
      paramsHash: paramsHash(params),
      preview: typeof src.preview === 'string' ? src.preview : '',
      risk: src.risk === 'high' ? 'high' : 'low',
      state: 'pending',
      createdAt: at,
      expiresAt: at + ttlMs,
      token: null,
    };
    records.set(requestId, rec);
    return { ok: true, record: _view(rec) };
  }

  function approve(requestId) {
    const rec = records.get(String(requestId || ''));
    if (!rec) return { ok: false, code: 'INVALID_REQUEST', message: '没有待批准的请求' };
    if (rec.state === 'consumed') return { ok: false, code: 'TOKEN_REPLAYED' };
    if (_expireIfNeeded(rec)) {
      _audit(rec, 'expired', null);
      return { ok: false, code: 'TOKEN_EXPIRED' };
    }
    if (rec.state !== 'pending') return { ok: false, code: 'TOKEN_INVALID' };
    const ticket = _shapeTicket({
      secret,
      requestId: rec.requestId,
      capability: rec.capability,
      paramsHash: rec.paramsHash,
      now: now(),
      expiresAt: rec.expiresAt,
      tokenId: tokenIdFactory(),
    });
    rec.state = 'approved';
    rec.token = ticket.token;
    rec.tokenId = ticket.tokenId;
    _audit(rec, 'approved', ticket.tokenId);
    return { ok: true, token: ticket.token, tokenId: ticket.tokenId, expiresAt: rec.expiresAt };
  }

  function consume(input = {}) {
    const src = isPlainObject(input) ? input : {};
    const rec = records.get(String(src.requestId || ''));
    if (!rec) return { ok: false, code: 'TOKEN_INVALID' };
    if (rec.state === 'consumed') return { ok: false, code: 'TOKEN_REPLAYED' };
    if (_expireIfNeeded(rec)) {
      if (rec.state === 'expired') _audit(rec, 'expired', null);
      return { ok: false, code: 'TOKEN_EXPIRED' };
    }
    if (rec.state !== 'approved') return { ok: false, code: 'TOKEN_INVALID' };
    if (rec.token !== src.token) return { ok: false, code: 'TOKEN_INVALID' };
    const verify = verifyApprovalTicket(
      {
        requestId: rec.requestId,
        capability: rec.capability,
        paramsHash: rec.paramsHash,
        expiresAt: rec.expiresAt,
        tokenId: rec.tokenId,
        token: rec.token,
      },
      {
        secret,
        requestId: rec.requestId,
        capability: src.capability !== undefined ? src.capability : rec.capability,
        params: src.params !== undefined ? src.params : rec.params,
        now: now(),
      },
    );
    if (!verify.ok) return { ok: false, code: verify.code, tokenId: rec.tokenId };
    rec.state = 'consumed';
    _audit(rec, 'consumed', rec.tokenId);
    return { ok: true, tokenId: rec.tokenId };
  }

  function deny(requestId, actor = 'device_user') {
    const rec = records.get(String(requestId || ''));
    if (!rec) return { ok: false, code: 'INVALID_REQUEST' };
    if (rec.state !== 'pending') return { ok: false, code: rec.state === 'consumed' ? 'TOKEN_REPLAYED' : 'TOKEN_INVALID' };
    rec.state = 'denied';
    _audit(rec, 'denied', null);
    return { ok: true };
  }

  function get(requestId) {
    const rec = records.get(String(requestId || ''));
    if (!rec) return null;
    _expireIfNeeded(rec);
    return _view(rec);
  }

  function listAudit() {
    return audit.map((entry) => ({ ...entry }));
  }

  return { request, approve, consume, deny, get, listAudit };
}

module.exports = {
  CAPABILITY_ID_RE,
  ERROR_CODES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TICKET_TTL_MS,
  ContractError,
  newRequestId,
  validateCapabilityId,
  canonicalJson,
  paramsHash,
  buildInvokeRequest,
  normalizeError,
  normalizeResponse,
  mapHttpStatus,
  createApprovalTicket,
  verifyApprovalTicket,
  createApprovalBroker,
};
