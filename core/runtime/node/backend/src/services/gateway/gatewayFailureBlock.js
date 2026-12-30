'use strict';

/**
 * gatewayFailureBlock — fixed-shape "本轮未成功" block.
 *
 *   本轮未成功 · <分类>：<一句话原因>（耗时 Xs）
 *   已尝试：<adapter>  <model>  <status>  <耗时>
 *   建议：<分类对应的下一步>
 *   可用后端：仅 1 个（<name>）；未启用 N 个；熔断中 N 个   (only when usable <= 1)
 *   ▸ 另有 N 个通道未启用（Enter 查看）                    (only when noise > 0)
 *
 * User cancellation is rendered as 已取消, never as 未成功/连接失败.
 * Contract: pure formatter leaf; require is limited to the sibling pure
 * classifier, never IO, never throws.
 */

const {
  classifyFailureResult,
  labelFor,
  suggestionFor,
  messageFor,
} = require('./taskErrorClassifier');

function formatSecs(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n <= 0) return '0s';
  if (n < 10000) return `${(n / 1000).toFixed(1)}s`;
  if (n < 60000) return `${Math.round(n / 1000)}s`;
  return `${(n / 60000).toFixed(1)}m`;
}

function shortModel(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.toLowerCase() === 'auto') return s;
  let x = s;
  // strip route prefix forms: api:<pool>:<model>, adapter:<model>, pool:<model>
  const parts = x.split(':');
  if (parts.length >= 2 && /^(api|adapter|pool|commandcode|cli)$/i.test(parts[0])) {
    x = parts.slice(2).join(':') || parts[parts.length - 1];
  } else if (/^[a-z0-9_-]+[:/]/i.test(x) && !x.includes('//')) {
    const slash = x.indexOf('/');
    if (slash > 0 && slash < x.length - 1) x = x.slice(slash + 1);
  }
  const lastSlash = x.lastIndexOf('/');
  if (lastSlash >= 0 && lastSlash < x.length - 1) x = x.slice(lastSlash + 1);
  return x.trim() || s;
}

function _attemptElapsedMs(a, fallback) {
  const n = Number(a && (a.elapsedMs || a.durationMs || a.ms));
  return Number.isFinite(n) && n > 0 ? n : Number(fallback) || 0;
}

function _realAttempts(result) {
  const tries = [];
  for (const src of [result && result.attempts, result && result.failureEnvelope && result.failureEnvelope.attempts]) {
    if (!Array.isArray(src)) continue;
    for (const a of src) {
      if (!a || typeof a !== 'object' || a.success === true) continue;
      if (a.virtualSkip === true) continue;
      tries.push(a);
    }
    if (tries.length > 0) break;
  }
  // Gateway attempt records carry adapterKey; adapter-internal attempts may not.
  // Prefer the gateway records when present to avoid duplicate 已尝试 lines.
  const keyed = tries.filter((a) => String(a.adapterKey || '').trim());
  return keyed.length > 0 ? keyed : tries;
}

function _noiseCount(result, availability) {
  const seen = new Set();
  for (const a of (result && Array.isArray(result.attempts) ? result.attempts : [])) {
    if (!a || typeof a !== 'object' || a.virtualSkip !== true) continue;
    const type = String(a.errorType || '').toLowerCase();
    if (type === 'strict_pinned_skip' || type === 'delegation_denied_skip') continue;
    const key = String(a.adapterKey || a.provider || a.adapter || '').trim();
    if (key) seen.add(key);
  }
  if (seen.size > 0) return seen.size;
  return Number(availability && availability.disabledCount) || 0;
}

/**
 * Build the fixed failure block lines from a gateway/chat failure result.
 *
 * @param {object} input
 * @param {object} [input.result]
 * @param {object} [input.classification] {code,retryable,message,raw}
 * @param {number} [input.elapsedMs]
 * @param {object} [input.backendAvailability]
 * @returns {string[]}
 */
function buildFailureBlockLines(input = {}) {
  try {
    const o = input && typeof input === 'object' ? input : {};
    const result = o.result && typeof o.result === 'object' ? o.result : {};
    const classification =
      o.classification && o.classification.code
        ? o.classification
        : classifyFailureResult(result, { abortReason: o.abortReason, timedOut: o.timedOut, userInitiated: o.userInitiated });
    const code = classification.code || 'unknown';
    const availability =
      o.backendAvailability ||
      (result.backendAvailability && typeof result.backendAvailability === 'object'
        ? result.backendAvailability
        : null);
    const attempts = _realAttempts(result);
    let elapsedMs = Number(o.elapsedMs) || Number(result.durationMs) || Number(result.elapsedMs) || 0;
    if (!elapsedMs) {
      elapsedMs = attempts.reduce((sum, a) => sum + _attemptElapsedMs(a, 0), 0);
    }

    const lines = [];
    const reason = classification.message || messageFor(code);
    if (code === 'user_cancelled') {
      lines.push(`本轮已取消 · ${labelFor(code)}：${reason}（耗时 ${formatSecs(elapsedMs)}）`);
    } else {
      lines.push(`本轮未成功 · ${labelFor(code)}：${reason}（耗时 ${formatSecs(elapsedMs)}）`);
    }

    if (attempts.length > 0) {
      const indent = ' '.repeat('已尝试：'.length);
      attempts.slice(0, 6).forEach((a, i) => {
        const adapter = String(a.adapterKey || a.adapter || a.provider || 'unknown').trim();
        const model = shortModel(a.model || result.model || '') || '默认模型';
        const status = String(a.errorType || a.errorClass || code || 'unknown').trim();
        const dur = _attemptElapsedMs(a, attempts.length === 1 ? elapsedMs : 0);
        lines.push(`${i === 0 ? '已尝试：' : indent}${adapter}  ${model}  ${status}  ${formatSecs(dur)}`);
      });
    }

    lines.push(`建议：${suggestionFor(code)}`);
    if (availability && availability.line) {
      lines.push(availability.line);
    }
    const noise = _noiseCount(result, availability);
    if (noise > 0) {
      lines.push(`▸ 另有 ${noise} 个通道未启用（Enter 查看）`);
    }
    return lines;
  } catch {
    return [];
  }
}

module.exports = {
  buildFailureBlockLines,
  formatSecs,
  shortModel,
};
