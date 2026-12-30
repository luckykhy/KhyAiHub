'use strict';

/**
 * gatewayFailoverPolicy — retryable-vs-terminal failover decisions.
 *
 * Client timeouts / network / rate_limit / http_5xx / semantic failures are
 * retryable and may fail over to the next usable backend, capped at
 * MAX_FAILOVER. A user cancellation ends the turn immediately with no retry.
 * Contract: pure decision leaf, never throws, zero IO.
 */

const {
  classifyError,
  gatewayErrorTypeFor,
  isRetryableCode,
  labelFor,
} = require('./taskErrorClassifier');

const MAX_FAILOVER = 2;

function _nextUsableAdapter(input = {}) {
  const list = Array.isArray(input.orderedAdapters) ? input.orderedAdapters : [];
  const idx = Number(input.adapterIdx);
  const tried = input.triedKeys instanceof Set ? input.triedKeys : new Set(Array.isArray(input.triedKeys) ? input.triedKeys : []);
  const entryKey = String(input.entryKey || '').trim();
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a || typeof a !== 'object') continue;
    if (Number.isFinite(idx) && i <= idx) continue;
    const key = String(a.key || a.adapterKey || '').trim();
    if (!key || key === entryKey || tried.has(key)) continue;
    if (a.enabled === false) continue;
    if (a.available === false) continue;
    return a;
  }
  return null;
}

function _formatElapsed(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 10000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.round(n / 1000)}s`;
}

function _shortModel(raw) {
  let x = String(raw == null ? '' : raw).trim();
  if (!x) return '';
  const slash = x.lastIndexOf('/');
  if (slash >= 0 && slash < x.length - 1) x = x.slice(slash + 1);
  const colon = x.lastIndexOf(':');
  if (colon >= 0 && colon < x.length - 1) x = x.slice(colon + 1);
  return x.trim();
}

function buildFailoverNotice(input = {}) {
  const o = input && typeof input === 'object' ? input : {};
  const code = String(o.code || '').trim();
  const reason = labelFor(code);
  const secs = _formatElapsed(o.elapsedMs);
  const from = String(o.fromAdapter || 'backend');
  const next = String(o.nextAdapter || '下一个可用通道');
  const model = _shortModel(o.nextModel);
  const target = model ? `${next}/${model}` : next;
  return `⚠ ${from} ${reason} ${secs} → 切换到 ${target}`;
}

/**
 * Plan what to do after an adapter attempt fails.
 *
 * @param {object} input
 * @returns {{classification:object,gatewayErrorType:string,userCancelled:boolean,
 *            retryable:boolean,allowFailover:boolean,stopForLimit:boolean,
 *            nextEntry:object|null,notice:string,dropStrict:boolean}}
 */
function planRetryableFailover(input = {}) {
  try {
    const o = input && typeof input === 'object' ? input : {};
    const errorType = String(o.errorType || '').trim();
    const lowerType = errorType.toLowerCase();
    const message = String(o.message || '').trim();
    const abortInfo = o.abortInfo && typeof o.abortInfo === 'object' ? o.abortInfo : null;
    const abortReason = String(o.abortReason || (abortInfo && abortInfo.reason) || '').trim();
    const raw = [message, abortReason, errorType].filter(Boolean).join(' | ');
    const timedOut =
      o.timedOut === true ||
      /timeout|timed?\s*out|idle[\s_-]*timeout|first[-\s]*byte/i.test(`${abortReason} ${message} ${errorType}`);
    const userInitiated =
      o.externalAborted === true &&
      /interrupted by user|user[-\s]?cancel|user cancelled|esc\b|ctrl\+c/i.test(abortReason || message || '');
    const classified = classifyError(
      { message: raw, error: message, errorType, statusCode: o.statusCode || 0, name: o.errorName || '' },
      {
        statusCode: o.statusCode || 0,
        errorType,
        message,
        raw: message,
        abortReason,
        timedOut,
        userInitiated,
        userAborted: o.externalAborted === true && userInitiated,
        abortSource: userInitiated ? 'user' : timedOut ? 'timeout' : '',
      }
    );
    const userCancelled = classified.code === 'user_cancelled';
    let gatewayErrorType = errorType || 'unknown';
    if (
      lowerType === 'cancelled' ||
      lowerType === 'canceled' ||
      classified.code === 'user_cancelled' ||
      classified.code === 'client_timeout'
    ) {
      gatewayErrorType = gatewayErrorTypeFor(classified.code, gatewayErrorType);
    }
    const retryable = !userCancelled && isRetryableCode(classified.code);
    const nextEntry = _nextUsableAdapter(o);
    const failoverCount = Math.max(0, Number(o.failoverCount) || 0);
    const stopForLimit = retryable && failoverCount >= MAX_FAILOVER;
    const allowFailover = retryable && !!nextEntry && failoverCount < MAX_FAILOVER;
    const elapsedMs =
      Number(o.elapsedMs) ||
      Number(o.attemptElapsedMs) ||
      Number(o.result && (o.result.elapsedMs || o.result.durationMs)) ||
      0;
    const nextKey = nextEntry ? String(nextEntry.key || nextEntry.adapterKey || '') : '';
    const notice = allowFailover
      ? buildFailoverNotice({
          code: classified.code,
          elapsedMs,
          fromAdapter: o.entryKey || o.fromAdapter || 'backend',
          nextAdapter: nextKey,
          nextModel: o.nextModel || '',
        })
      : '';
    return {
      classification: classified,
      gatewayErrorType,
      userCancelled,
      retryable,
      allowFailover,
      stopForLimit,
      nextEntry,
      notice,
      dropStrict: allowFailover,
    };
  } catch {
    return {
      classification: { code: 'unknown', retryable: false, message: '未知错误', raw: '' },
      gatewayErrorType: 'unknown',
      userCancelled: false,
      retryable: false,
      allowFailover: false,
      stopForLimit: false,
      nextEntry: null,
      notice: '',
      dropStrict: false,
    };
  }
}

/** Re-classify a thrown attempt error with timeout/user-abort context. */
function classifyGatewayAttemptError(input = {}) {
  const o = input && typeof input === 'object' ? input : {};
  const plan = planRetryableFailover({
    errorType: o.errorType,
    statusCode: o.statusCode,
    message: o.message,
    abortReason: o.abortReason,
    abortInfo: o.abortInfo,
    externalAborted: o.externalAborted,
    entryKey: o.entryKey || 'backend',
    failoverCount: 999, // caller only wants the classification, not a notice
  });
  return { classification: plan.classification, gatewayErrorType: plan.gatewayErrorType };
}

module.exports = {
  MAX_FAILOVER,
  buildFailoverNotice,
  planRetryableFailover,
  classifyGatewayAttemptError,
};
