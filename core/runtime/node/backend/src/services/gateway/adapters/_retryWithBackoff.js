'use strict';

/**
 * _retryWithBackoff.js — Unified retry logic with exponential backoff.
 *
 * Replaces adapter-specific retry loops in relay/claude/codex adapters.
 * Learned from Claude Code's retry patterns and relayApiAdapter.js.
 *
 * Phase 3D of industrial-grade modularization.
 * Dependencies: _errorClassifiers (仅复用 TRANSIENT_STATUS_CODES 单一真源)。
 */

// Default transient HTTP status codes that warrant retry —— 与 sibling
// _errorClassifiers.js 逐字节相同的 9 元集,收敛到其单一真源(它已 export),
// 避免两处各自维护同一张表(改一处漏另一处 = silent drift)。
// 重试轮次硬上界的单一真源(与 services/retryWithBackoff.js 共用同一个 10)。本文件是
// 那个 helper 的适配器侧精简副本,若两处各自维护上界必然 silent drift。
const { clampRetryRounds } = require('../../../constants/retryBudget');

const { TRANSIENT_STATUS_CODES } = require('./_errorClassifiers');

// Retry-After 上限(10min):防止上游误配的天文数字把请求挂死。尊重服务端指令 ——
// 解析出的等待不被 jitter / maxDelayMs 截短。适配器侧重试的等待单一真源。
const RETRY_AFTER_MAX_MS = 600_000;

/**
 * 解析 Retry-After 头(秒数 / HTTP-date)为毫秒。绝不抛错。
 * 借鉴 sst/opencode src/session/retry.ts:22-53 的解析口径。
 * @param {number|string|null|undefined} value
 * @param {function} [nowFn] - 仅 HTTP-date 用,便于测试注入固定时钟。
 * @returns {number} [0, RETRY_AFTER_MAX_MS] 内的整数毫秒;无效值一律 0。
 */
function parseRetryAfterMs(value, nowFn = Date.now) {
  if (value == null) {
    return 0;
  }

  let seconds = null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return 0;
    }
    seconds = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return 0;
    }
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      seconds = numeric;
    } else {
      // 非数字 → 试 HTTP-date(RFC 7231 / RFC 1123)。Date.parse 对乱码返回 NaN。
      const target = Date.parse(trimmed);
      if (!Number.isFinite(target)) {
        return 0;
      }
      const now = typeof nowFn === 'function' ? nowFn() : Date.now();
      const delta = target - now;
      // 过去的时间点 → 无需等待(避免负等待);向上取整抹掉亚毫秒抖动。
      if (!(delta > 0)) {
        return 0;
      }
      return Math.min(RETRY_AFTER_MAX_MS, Math.ceil(delta));
    }
  } else {
    return 0;
  }

  if (!(seconds > 0)) {
    return 0;
  }
  return Math.min(RETRY_AFTER_MAX_MS, Math.ceil(seconds * 1000));
}

/**
 * 从错误对象里取 retry-after 头,兼容 Headers/get、plain object(任意大小写)与
 * 嵌套 .response.headers 三种形态。零副作用、绝不抛错。
 * @param {*} source
 * @returns {string|undefined}
 */
function extractRetryAfterHeader(source) {
  if (!source || typeof source !== 'object') {
    return undefined;
  }
  const candidates = [source];
  if (source.response && typeof source.response === 'object') {
    candidates.push(source.response);
  }
  for (const container of candidates) {
    const headers = container.headers;
    if (!headers) {
      continue;
    }
    let value;
    if (typeof headers.get === 'function') {
      try {
        value = headers.get('retry-after');
      } catch {
        value = undefined;
      }
    } else if (typeof headers === 'object') {
      const key = Object.keys(headers).find((k) => k.toLowerCase() === 'retry-after');
      if (key) {
        value = headers[key];
      }
    }
    if (value != null && value !== '') {
      return value;
    }
  }
  return undefined;
}

// Default transient error message patterns
const TRANSIENT_ERROR_PATTERNS = [
  /econnreset/i,
  /econnrefused/i,
  /socket hang up/i,
  /timed?\s*out/i,
  /bad gateway/i,
  /service unavailable/i,
  /network/i,
  /epipe/i,
  /enotfound/i,
  /fetch failed/i,
  /abort/i,
];

/**
 * Default retryable error classifier.
 * @param {Error|object} error
 * @returns {boolean}
 */
function isTransientError(error) {
  if (!error) {
    return false;
  }

  // HTTP status code check
  const status = error.status || error.statusCode || error.code;
  if (typeof status === 'number' && TRANSIENT_STATUS_CODES.has(status)) {
    return true;
  }

  // Error message pattern matching
  const message = String(error.message || error || '');
  return TRANSIENT_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Sleep that can be aborted via AbortSignal.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      return reject(new DOMException('Aborted', 'AbortError'));
    }

    // Leak fix: the previous version did `setTimeout(resolve, ms)` first and
    // reassigned `resolve` afterwards — the timer captured the original resolve
    // before reassignment, so the cleanup wrapper never ran and the abort
    // listener was never removed on the normal completion path. On long-lived
    // signals with frequent retries, listeners accumulated. Declare the abort
    // handler up-front so the timer callback detaches it before resolving.
    let onAbort = null;
    const timer = setTimeout(() => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Execute a function with exponential backoff retry.
 *
 * @param {function} fn - Async function to execute. Receives { attempt, maxAttempts }.
 * @param {object} [options]
 * @param {number} [options.maxAttempts=3] - Maximum number of attempts (including first),上界 MAX_RETRY_ROUNDS
 * @param {number} [options.baseDelayMs=350] - Base delay in milliseconds
 * @param {number} [options.maxDelayMs=1800] - Maximum delay cap
 * @param {number} [options.backoffFactor=1.8] - Exponential factor
 * @param {function} [options.isRetryable] - Custom error classifier
 * @param {AbortSignal} [options.signal] - Abort signal
 * @param {function} [options.onRetry] - Callback before each retry: (error, attempt, delay) => void
 * @returns {Promise<*>} Result from fn
 */
async function retryWithBackoff(fn, options = {}) {
  const {
    maxAttempts: _maxAttemptsRequested = 3,
    baseDelayMs = 350,
    maxDelayMs = 1800,
    backoffFactor = 1.8,
    isRetryable = isTransientError,
    signal = null,
    onRetry = null,
  } = options;

  // 轮次封顶(只封顶不抬升):传 3 还是 3,传 999 收成 10。fn 收到的 maxAttempts 也是
  // 收敛后的真值,adapter 侧「第 N/M 次」文案不会承诺做不到的轮数。
  const maxAttempts = clampRetryRounds(_maxAttemptsRequested, 3);

  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Check abort before each attempt
    if (signal && signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    try {
      return await fn({ attempt, maxAttempts });
    } catch (error) {
      lastError = error;

      // Don't retry AbortError
      if (error.name === 'AbortError') {
        throw error;
      }

      // Last attempt — don't retry
      if (attempt >= maxAttempts) {
        break;
      }

      // Check if error is retryable
      if (!isRetryable(error)) {
        break;
      }

      // Retry-After(服务端背压指令)优先于本地指数退避,且不被 jitter / maxDelayMs
      // 截短 —— 截短等于没尊重。解析为 0(无头/无效/过去)时才回退到本地退避,
      // 保证「每种错误不同策略」:429 带 RA 走 RA,其余走退避,401/403 根本不重试。
      const retryAfterMs = parseRetryAfterMs(extractRetryAfterHeader(error));
      let delayMs;
      if (retryAfterMs > 0) {
        delayMs = retryAfterMs;
      } else {
        const rawDelay = baseDelayMs * Math.pow(backoffFactor, attempt - 1);
        const jitter = Math.random() * baseDelayMs * 0.3;
        delayMs = Math.min(maxDelayMs, Math.round(rawDelay + jitter));
      }

      if (onRetry) {
        try {
          onRetry(error, attempt, delayMs);
        } catch {
          /* non-critical */
        }
      }

      await sleepAbortable(delayMs, signal);
    }
  }

  throw lastError;
}

module.exports = {
  retryWithBackoff,
  isTransientError,
  sleepAbortable,
  parseRetryAfterMs,
  extractRetryAfterHeader,
  RETRY_AFTER_MAX_MS,
  TRANSIENT_STATUS_CODES,
};
