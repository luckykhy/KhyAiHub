'use strict';

/**
 * taskErrorClassifier — one classification for every failed turn/attempt.
 *
 * Codes: user_cancelled | client_timeout | network | rate_limit | http_4xx |
 *        http_5xx | semantic | unknown
 * Each classification is { code, retryable, message, raw }.
 *
 * Contract: pure decision leaf. Reads only its arguments, never IO, never throws.
 */

const CODES = Object.freeze({
  USER_CANCELLED: 'user_cancelled',
  CLIENT_TIMEOUT: 'client_timeout',
  NETWORK: 'network',
  RATE_LIMIT: 'rate_limit',
  HTTP_4XX: 'http_4xx',
  HTTP_5XX: 'http_5xx',
  SEMANTIC: 'semantic',
  UNKNOWN: 'unknown',
});

const RETRYABLE_CODES = Object.freeze(new Set([
  CODES.CLIENT_TIMEOUT,
  CODES.NETWORK,
  CODES.RATE_LIMIT,
  CODES.HTTP_5XX,
  CODES.SEMANTIC,
]));

const CODE_LABELS = Object.freeze({
  user_cancelled: '已取消',
  client_timeout: '超时',
  network: '网络异常',
  rate_limit: '限流',
  http_4xx: '请求被拒',
  http_5xx: '服务端错误',
  semantic: '内容异常',
  unknown: '未知错误',
});

const CODE_MESSAGES = Object.freeze({
  user_cancelled: '已取消（用户中断）',
  client_timeout: '请求超时',
  network: '网络异常',
  rate_limit: '触发限流',
  http_4xx: '通道拒绝了请求',
  http_5xx: '上游服务异常',
  semantic: '上游返回内容异常',
  unknown: '未知错误',
});

const CODE_SUGGESTIONS = Object.freeze({
  user_cancelled: '已取消，无需重试；需要时重新发送请求',
  client_timeout: 'khy gateway status 查看通道 / 换模型 / 检查代理',
  network: '检查网络或代理设置 / khy gateway status 查看通道',
  rate_limit: '稍后重试或切换通道 / khy gateway status 查看通道',
  http_4xx: 'khy gateway status 查看凭证与通道 / 换模型',
  http_5xx: '稍后重试或自动切换通道 / khy gateway status 查看通道',
  semantic: '重试或换模型（khy gateway model）',
  unknown: 'khy gateway status 查看通道 / 换模型 / 检查代理',
});

const GATEWAY_ERROR_TYPE_BY_CODE = Object.freeze({
  user_cancelled: 'cancelled',
  client_timeout: 'timeout',
  network: 'network',
  rate_limit: 'rate_limit',
  http_4xx: 'bad_request',
  http_5xx: 'server_error',
  semantic: 'semantic_failure',
  unknown: 'unknown',
});

const _USER_CANCEL_RE =
  /interrupted by user|user[-\s]?cancel|cancel(?:l)?ed by user|用户取消|用户中断|ctrl\+c|\besc\b|manual cancel/i;
const _TIMEOUT_RE =
  /idle[\s_-]*timeout|first[-\s]*byte[\s_-]*timeout|hard[\s_-]*timeout|gateway[\s_-]*idle[\s_-]*timeout|timed?[\s_-]*out|timeout|deadline exceeded|etimedout/i;
const _ABORT_RE =
  /aborterror|abort_err|\baborted\b|\brequest aborted\b|\babort(?:ed)? by\b|signal aborted|user[-\s]?cancel|^cancelled$|^canceled$|\bcancelled\b|\bcanceled\b/i;
const _NETWORK_RE =
  /econnreset|econnrefused|econnaborted|enotfound|ehostunreach|enetunreach|eai_again|epipe|broken pipe|connection reset|fetch failed|socket hang up|getaddrinfo|network error|network connection|tls|ssl|handshake|proxy error|upstream connect error/i;
const _RATE_LIMIT_RE =
  /rate[\s_-]*limit|throttl|too many requests|quota exceeded|usage limit/i;
const _SEMANTIC_RE =
  /semantic[\s_-]*fail|language[_\s-]*mismatch|empty[\s_-]*response|empty reply|invalid response|malformed response|unexpected content|内容异常|语义失败/i;

function _safeStr(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    const m = v.message || v.error || v.errorType || v.reason || '';
    return typeof m === 'string' ? m : '';
  }
  try {
    return String(v);
  } catch {
    return '';
  }
}

function _statusOf(err, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const e = err && typeof err === 'object' ? err : {};
  const candidates = [
    o.statusCode,
    e.statusCode,
    e.status,
    e.response && typeof e.response === 'object' ? e.response.status : 0,
    o.result && typeof o.result === 'object' ? o.result.statusCode : 0,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n >= 100 && n <= 599) return n;
  }
  return 0;
}

function _rawOf(err, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const e = err && typeof err === 'object' ? err : {};
  const parts = [];
  for (const c of [o.raw, o.message, o.abortReason, e.message, typeof err === 'string' ? err : '', e.error, e.errorType, e.reason, e.name, e.code]) {
    const s = _safeStr(c).trim();
    if (s && !parts.includes(s)) parts.push(s);
  }
  return parts.join(' | ');
}

function _make(code, raw) {
  const normalized = Object.values(CODES).includes(code) ? code : CODES.UNKNOWN;
  return {
    code: normalized,
    retryable: RETRYABLE_CODES.has(normalized),
    message: CODE_MESSAGES[normalized],
    raw: raw || '',
  };
}

function _isUserAbort(err, opts, raw, lower) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.userInitiated === true || o.abortSource === 'user' || o.cancelledByUser === true) return true;
  const e = err && typeof err === 'object' ? err : {};
  if (e.userInitiated === true || e.cancelledByUser === true || e.abortSource === 'user') return true;
  if (_USER_CANCEL_RE.test(String(raw || '')) || _USER_CANCEL_RE.test(String(lower || ''))) return true;
  return false;
}

function _isTimeoutAbort(err, opts, raw, lower) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.timedOut === true || o.abortSource === 'timeout') return true;
  const e = err && typeof err === 'object' ? err : {};
  if (e.timedOut === true || e.abortSource === 'timeout') return true;
  const et = String(o.errorType || e.errorType || '').toLowerCase();
  if (et === 'timeout' || et === 'first_byte_timeout') return true;
  return _TIMEOUT_RE.test(String(raw || '')) || _TIMEOUT_RE.test(String(lower || ''));
}

function _isAbortLike(err, raw, lower) {
  const e = err && typeof err === 'object' ? err : {};
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
  return _ABORT_RE.test(String(raw || '')) || _ABORT_RE.test(String(lower || ''));
}

/**
 * Classify any error/result-like value into the unified task error taxonomy.
 *
 * @param {*} err
 * @param {{statusCode?:number,errorType?:string,message?:string,raw?:string,timedOut?:boolean,
 *          userInitiated?:boolean,abortSource?:'user'|'timeout'|'client',upstreamCancelled?:boolean,
 *          result?:object}} [opts]
 * @returns {{code:string,retryable:boolean,message:string,raw:string}}
 */
function classifyError(err, opts = {}) {
  try {
    const o = opts && typeof opts === 'object' ? opts : {};
    const e = err && typeof err === 'object' ? err : {};
    const raw = _rawOf(err, o);
    const lower = raw.toLowerCase();
    const errorType = String(o.errorType || e.errorType || '').trim().toLowerCase();
    const status = _statusOf(err, o);

    // 1) Explicit user cancellation always wins: no retry, no failover.
    if (_isUserAbort(err, o, raw, lower)) {
      return _make(CODES.USER_CANCELLED, raw);
    }

    // 2) A timeout-driven abort is a retryable client_timeout, never "cancelled".
    if (_isTimeoutAbort(err, o, raw, lower) || status === 408 || status === 504) {
      return _make(CODES.CLIENT_TIMEOUT, raw);
    }

    // 3) Bare abort/cancel without user or timeout evidence is an upstream drop,
    //    not a user cancellation: retryable network so cascade can fail over.
    if (_isAbortLike(err, raw, lower)) {
      return _make(CODES.NETWORK, raw);
    }

    // 4) HTTP status is harder evidence than free-text.
    if (status === 429 || _RATE_LIMIT_RE.test(lower) || errorType === 'rate_limit') {
      return _make(CODES.RATE_LIMIT, raw);
    }
    if (status >= 500 && status < 600) {
      return _make(CODES.HTTP_5XX, raw);
    }
    if (status >= 400 && status < 500) {
      return _make(CODES.HTTP_4XX, raw);
    }
    if (errorType === 'server_error' || errorType === 'overloaded' || errorType === 'unavailable') {
      return _make(CODES.HTTP_5XX, raw);
    }
    if (
      errorType === 'auth' ||
      errorType === 'permission' ||
      errorType === 'model_not_found' ||
      errorType === 'bad_request' ||
      errorType === 'unsupported' ||
      errorType === 'config' ||
      errorType === 'token_format'
    ) {
      return _make(CODES.HTTP_4XX, raw);
    }

    if (_SEMANTIC_RE.test(lower) || errorType === 'semantic_failure' || errorType === 'language_mismatch' || errorType === 'empty') {
      return _make(CODES.SEMANTIC, raw);
    }
    if (_NETWORK_RE.test(lower) || errorType === 'network') {
      return _make(CODES.NETWORK, raw);
    }

    return _make(CODES.UNKNOWN, raw);
  } catch {
    return { code: CODES.UNKNOWN, retryable: false, message: CODE_MESSAGES[CODES.UNKNOWN], raw: '' };
  }
}

function isRetryableCode(code) {
  return RETRYABLE_CODES.has(String(code || '').trim());
}

function labelFor(code) {
  return CODE_LABELS[String(code || '').trim()] || CODE_LABELS.unknown;
}

function suggestionFor(code) {
  return CODE_SUGGESTIONS[String(code || '').trim()] || CODE_SUGGESTIONS.unknown;
}

function messageFor(code) {
  return CODE_MESSAGES[String(code || '').trim()] || CODE_MESSAGES.unknown;
}

function gatewayErrorTypeFor(code, fallback = 'unknown') {
  const mapped = GATEWAY_ERROR_TYPE_BY_CODE[String(code || '').trim()];
  return mapped || fallback || 'unknown';
}

/**
 * Classify a finished failure result (gateway result or chat reply).
 * Single source used by failure block, TaskStatus, notification and sidebar.
 */
function classifyFailureResult(result, opts = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const o = opts && typeof opts === 'object' ? opts : {};
  const attempts = Array.isArray(r.attempts) ? r.attempts : [];
  const failed = attempts.filter((a) => a && a.success === false && a.virtualSkip !== true);
  const sample = failed.find((a) => a.statusCode) || failed[0] || attempts[0] || {};
  const abortReason = String(o.abortReason || r.abortReason || '').trim();
  const message = [r.error, r.content, sample.error, r.failureReason, abortReason]
    .map((x) => (typeof x === 'string' ? x : ''))
    .filter(Boolean)
    .join(' | ');
  return classifyError(
    { error: message, message, statusCode: r.statusCode || sample.statusCode || 0, errorType: r.errorType || '', name: r.errorName || '' },
    {
      statusCode: o.statusCode || r.statusCode || sample.statusCode || 0,
      errorType: o.errorType || r.errorType || sample.errorType || '',
      raw: message,
      abortReason,
      timedOut: o.timedOut === true || r.timedOut === true,
      userInitiated: o.userInitiated === true || r.userInitiated === true,
      abortSource: o.abortSource || r.abortSource || '',
      result: r,
    }
  );
}

module.exports = {
  CODES,
  RETRYABLE_CODES,
  CODE_LABELS,
  CODE_MESSAGES,
  CODE_SUGGESTIONS,
  GATEWAY_ERROR_TYPE_BY_CODE,
  classifyError,
  classifyFailureResult,
  isRetryableCode,
  labelFor,
  messageFor,
  suggestionFor,
  gatewayErrorTypeFor,
};
