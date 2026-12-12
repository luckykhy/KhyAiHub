'use strict';

const HARD_DETERMINISTIC_TYPES = new Set([
  'auth', 'permission', 'model_not_found', 'bad_request', 'unsupported',
  'config', 'token_format', 'cancelled',
]);

function createRetryBudget({
  options,
  isLargeTask,
  isSmallTask,
  isKhyInteractiveRuntime,
  parsePositiveInt,
  parseMs,
  emitStatus,
  getRouteSnapshot,
  getAbortReason,
  getHardDeadline,
  finishResult,
  prependFailureReason,
}) {
  const defaultTotalAttemptsBudget = isLargeTask ? 12 : isSmallTask ? 3 : 6;
  const baseMaxTotalAttempts = parsePositiveInt(
    options.maxTotalAttempts ?? process.env.GATEWAY_MAX_TOTAL_ATTEMPTS ?? String(defaultTotalAttemptsBudget),
    defaultTotalAttemptsBudget,
    1,
    64,
  );
  const defaultRetryDelayBudgetMs = isLargeTask ? 45000 : isSmallTask ? 5000 : 15000;
  const baseMaxRetryDelayBudgetMs = parseMs(
    options.maxRetryDelayBudgetMs ?? process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS ?? String(defaultRetryDelayBudgetMs),
    defaultRetryDelayBudgetMs,
    1000,
  );
  const state = {
    baseMaxTotalAttempts,
    baseMaxRetryDelayBudgetMs,
    maxTotalAttempts: baseMaxTotalAttempts,
    maxRetryDelayBudgetMs: baseMaxRetryDelayBudgetMs,
    totalAdapterAttempts: 0,
    totalRetryDelayMs: 0,
    retryBudgetBoostApplied: false,
    rateLimitBoostApplied: false,
  };
  const retryBudgetAutoBoostEnabled = options.retryBudgetJitterAutoBoost !== undefined
    ? !!options.retryBudgetJitterAutoBoost
    : !['0', 'false', 'off', 'no'].includes(String(
      process.env.GATEWAY_RETRY_BUDGET_JITTER_AUTO_BOOST || (isKhyInteractiveRuntime ? 'true' : 'false'),
    ).trim().toLowerCase());
  const retryBudgetBoostExtraAttemptsDefault = isLargeTask ? 4 : isSmallTask ? 2 : 3;
  const retryBudgetBoostExtraAttempts = parsePositiveInt(
    options.retryBudgetJitterExtraAttempts ?? process.env.GATEWAY_RETRY_BUDGET_JITTER_EXTRA_ATTEMPTS ?? String(retryBudgetBoostExtraAttemptsDefault),
    retryBudgetBoostExtraAttemptsDefault,
    1,
    24,
  );
  const retryBudgetBoostExtraDelayMsDefault = isLargeTask ? 20000 : isSmallTask ? 6000 : 12000;
  const retryBudgetBoostExtraDelayMs = parseMs(
    options.retryBudgetJitterExtraDelayMs ?? process.env.GATEWAY_RETRY_BUDGET_JITTER_EXTRA_DELAY_MS ?? String(retryBudgetBoostExtraDelayMsDefault),
    retryBudgetBoostExtraDelayMsDefault,
    1000,
  );
  const rateLimitBudgetBoostEnabled = options.rateLimitBudgetBoost !== undefined
    ? !!options.rateLimitBudgetBoost
    : !['0', 'false', 'off', 'no'].includes(String(process.env.GATEWAY_RATE_LIMIT_BUDGET_BOOST || 'true').trim().toLowerCase());

  function isNetworkJitterLikeFailure(errorType, errorMessage, statusCode) {
    const type = String(errorType || '').trim().toLowerCase();
    const msg = String(errorMessage || '').toLowerCase();
    const statusNum = Number(statusCode || 0);
    if ([502, 503, 504, 522, 524, 525, 526].includes(statusNum)) return true;
    if (/client network socket disconnected before secure tls connection was established/.test(msg)) return true;
    if (/econnreset|socket hang up|eai_again|enotfound|tls|ssl|handshake|proxy error|upstream connect error|network .* disconnected|connection reset|temporarily unavailable/.test(msg)) return true;
    return (type === 'network' || type === 'timeout')
      && /(socket|network|connection|tls|ssl|dns|proxy|upstream|disconnect|timeout)/.test(msg);
  }

  function maybeBoostRetryBudgetForNetworkJitter(errorType, errorMessage, statusCode, adapterKey = '') {
    const route = getRouteSnapshot();
    if (!retryBudgetAutoBoostEnabled || state.retryBudgetBoostApplied) return false;
    if (route.strictPreferredOnly && route.preferredAdapter && adapterKey === route.preferredAdapter) return false;
    if (!isNetworkJitterLikeFailure(errorType, errorMessage, statusCode)) return false;
    const prevAttempts = state.maxTotalAttempts;
    const prevRetryDelay = state.maxRetryDelayBudgetMs;
    state.maxTotalAttempts = Math.max(prevAttempts, Math.min(20, prevAttempts + retryBudgetBoostExtraAttempts));
    state.maxRetryDelayBudgetMs = Math.max(prevRetryDelay, Math.min(60000, prevRetryDelay + retryBudgetBoostExtraDelayMs));
    state.retryBudgetBoostApplied = true;
    emitStatus(`检测到网络抖动，本次请求临时扩展重试预算: attempts ${prevAttempts}->${state.maxTotalAttempts}, retry-delay ${prevRetryDelay}ms->${state.maxRetryDelayBudgetMs}ms`);
    return true;
  }

  function maybeBoostRetryBudgetForRateLimit(errorType, errorMessage, statusCode, adapterKey = '') {
    const route = getRouteSnapshot();
    if (!rateLimitBudgetBoostEnabled || state.rateLimitBoostApplied) return 0;
    if (route.strictPreferredOnly && route.preferredAdapter && adapterKey === route.preferredAdapter) return 0;
    const type = String(errorType || '').trim().toLowerCase();
    const msg = String(errorMessage || '').toLowerCase();
    const statusNum = Number(statusCode || 0);
    if (type !== 'rate_limit' && statusNum !== 429 && !/rate.?limit|too.?many.?requests/i.test(msg)) return 0;
    const prevAttempts = state.maxTotalAttempts;
    const prevRetryDelay = state.maxRetryDelayBudgetMs;
    const deadlineMs = Number(getHardDeadline()?.deadlineMs || 0);
    const ceiling = deadlineMs > 0 ? Math.min(180000, Math.floor(deadlineMs * 0.6)) : 180000;
    state.maxRetryDelayBudgetMs = Math.max(prevRetryDelay, Math.min(ceiling, 120000));
    state.maxTotalAttempts = Math.max(prevAttempts, Math.min(20, prevAttempts + 4));
    state.rateLimitBoostApplied = true;
    emitStatus(`检测到限流，本次请求临时扩展重试预算: attempts ${prevAttempts}->${state.maxTotalAttempts}, retry-delay ${prevRetryDelay}ms->${state.maxRetryDelayBudgetMs}ms`);
    return 4;
  }

  function rateLimitBackoffMs(errorType, attempt, fallbackMs) {
    if (!rateLimitBudgetBoostEnabled || String(errorType || '').trim().toLowerCase() !== 'rate_limit') return fallbackMs;
    return Math.min(30000, fallbackMs * Math.pow(2, Math.max(0, Number(attempt) || 0)));
  }

  function isHardDeterministicAttempt(attempt) {
    if (!attempt || attempt.virtualSkip) return true;
    const status = Number(attempt.statusCode || 0);
    const type = String(attempt.errorType || '').trim().toLowerCase();
    return HARD_DETERMINISTIC_TYPES.has(type)
      || (status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status));
  }

  function buildCancelledResult(reasonText = getAbortReason()) {
    const route = getRouteSnapshot();
    return {
      success: false,
      content: `请求已取消: ${reasonText}`,
      provider: 'none',
      adapter: 'none',
      preferredAdapter: route.preferredAdapter,
      actualAdapter: route.firstTriedAdapter,
      fallbackReason: route.failedPreferredReason || null,
      attempts: route.allAttempts,
      errorType: 'cancelled',
      cancelled: true,
    };
  }

  function failRetryBudgetExceeded(reasonText) {
    const route = getRouteSnapshot();
    const lines = [
      `请求重试预算已用尽: ${reasonText}`,
      '',
      '建议下一步:',
      '  1) 运行 `khy gateway status` 查看各通道状态',
      '  2) 拆分任务后重试，减少单次请求跨度',
      '  3) 如确需更多预算，设置 `GATEWAY_MAX_TOTAL_ATTEMPTS` / `GATEWAY_MAX_RETRY_DELAY_BUDGET_MS`',
    ];
    if (state.retryBudgetBoostApplied) {
      lines.push(`  4) 本次已自动扩展网络抖动预算（attempts ${baseMaxTotalAttempts}->${state.maxTotalAttempts}, delay ${baseMaxRetryDelayBudgetMs}ms->${state.maxRetryDelayBudgetMs}ms）`);
    }
    return finishResult({
      success: false,
      content: prependFailureReason(lines.join('\n'), route.allAttempts, 8),
      provider: 'none',
      adapter: 'none',
      preferredAdapter: route.preferredAdapter,
      actualAdapter: route.firstTriedAdapter,
      fallbackReason: reasonText,
      attempts: route.allAttempts,
      errorType: 'retry_budget_exceeded',
    }, { error: reasonText });
  }

  function reserveAttemptBudget() {
    const nextAttemptCount = state.totalAdapterAttempts + 1;
    if (nextAttemptCount > state.maxTotalAttempts) {
      const reason = `总尝试次数超限 (${nextAttemptCount}/${state.maxTotalAttempts})`;
      emitStatus(`停止重试: ${reason}`);
      return failRetryBudgetExceeded(reason);
    }
    state.totalAdapterAttempts = nextAttemptCount;
    return null;
  }

  function releaseAttemptBudget() {
    if (state.totalAdapterAttempts > 0) state.totalAdapterAttempts -= 1;
  }

  async function waitWithRetryDelayBudget(delayMs) {
    const waitMs = Math.max(0, Math.floor(Number(delayMs) || 0));
    if (waitMs <= 0) return null;
    const nextDelay = state.totalRetryDelayMs + waitMs;
    if (nextDelay > state.maxRetryDelayBudgetMs) {
      const reason = `重试等待预算超限 (${nextDelay}ms/${state.maxRetryDelayBudgetMs}ms)`;
      emitStatus(`停止重试: ${reason}`);
      return failRetryBudgetExceeded(reason);
    }
    state.totalRetryDelayMs = nextDelay;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return null;
  }

  return {
    state,
    isNetworkJitterLikeFailure,
    maybeBoostRetryBudgetForNetworkJitter,
    maybeBoostRetryBudgetForRateLimit,
    rateLimitBackoffMs,
    isHardDeterministicAttempt,
    buildCancelledResult,
    failRetryBudgetExceeded,
    reserveAttemptBudget,
    releaseAttemptBudget,
    waitWithRetryDelayBudget,
  };
}

module.exports = { createRetryBudget };
