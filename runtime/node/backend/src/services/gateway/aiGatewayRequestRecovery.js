'use strict';

const { isFlagEnabled: _isFlagEnabled, resolveNumeric: _resolveNumeric } = require('../flagRegistry');

function createRequestRecovery({ host, options, emitStatus, scopedAdapterKey }) {
  const state = {
    contextOverflowAdjusted: false,
    maxTokensShrunkTo: 0,
  };
  const rawRequestSource = String(options.requestSource || '').trim().toLowerCase();
  const requestSource = ['background', 'internal'].includes(rawRequestSource) ? rawRequestSource : 'foreground';
  const bgFastFailEnabled = requestSource === 'background' && _isFlagEnabled('KHY_BG_FAST_FAIL', process.env);
  const contextOverflowAutoAdjust = _isFlagEnabled('KHY_CONTEXT_OVERFLOW_AUTO_ADJUST', process.env);
  const credentialRefreshAttempted = new Set();

  function cacheProbedContextWindow(modelId, limitTokens) {
    if (!modelId || !limitTokens || limitTokens <= 0) return;
    try {
      if (typeof host._setContextWindowCache === 'function') {
        host._setContextWindowCache(modelId, limitTokens, 24 * 60 * 60 * 1000, 'error-extract');
      } else {
        host._contextWindowCache.set(modelId, limitTokens);
      }
    } catch {
      /* fail-soft */
    }
  }

  function tryContextOverflowAdjust(adapterOpts, message, attemptIndex, totalAttempts) {
    if (!contextOverflowAutoAdjust || state.contextOverflowAdjusted) {
      return { adjusted: false, tokenInfo: null };
    }
    let tokenInfo = null;
    try {
      tokenInfo = require('../errorClassifier').parseContextOverflowTokens(message);
    } catch {
      tokenInfo = null;
    }
    if (!tokenInfo) return { adjusted: false, tokenInfo: null };
    // A limit-only sentinel must not be treated as a consumed prompt window.
    if (tokenInfo.promptTokens <= 0) return { adjusted: false, tokenInfo };
    const buffer = _resolveNumeric('KHY_CONTEXT_SAFETY_BUFFER_TOKENS', process.env);
    const minCompletion = _resolveNumeric('KHY_CONTEXT_MIN_COMPLETION_TOKENS', process.env);
    const available = tokenInfo.limitTokens - tokenInfo.promptTokens - buffer;
    if (available < minCompletion) return { adjusted: false, tokenInfo };
    const prevMax = Number(adapterOpts.maxTokens) || 0;
    const newMax = prevMax > 0 ? Math.min(prevMax, available) : available;
    if (prevMax > 0 && newMax >= prevMax) return { adjusted: false, tokenInfo };
    adapterOpts.maxTokens = newMax;
    state.contextOverflowAdjusted = true;
    state.maxTokensShrunkTo = newMax;
    if (adapterOpts._maxTokensPolicy) adapterOpts._maxTokensPolicy.shrunk = true;
    emitStatus(
      `上下文超长: 已将 max_tokens 从 ${prevMax > 0 ? prevMax : '未设置'} 调整为 ${newMax}，正在重试 ${Math.min(attemptIndex + 2, totalAttempts)}/${totalAttempts}`
    );
    return { adjusted: true, tokenInfo };
  }

  async function tryCredentialRefresh(adapterEntry, adapterName) {
    if (!_isFlagEnabled('KHY_AUTO_CREDENTIAL_REFRESH', process.env)) return false;
    if (credentialRefreshAttempted.has(adapterEntry.key)) return false;
    if (!adapterEntry.adapter || typeof adapterEntry.adapter.refreshCredential !== 'function') return false;
    credentialRefreshAttempted.add(adapterEntry.key);
    emitStatus(`凭证已失效: 正在自动刷新 ${adapterName} 凭证并重试`);
    try {
      const coordinator = require('./credentialRefreshCoordinator');
      const refreshed = await coordinator.refreshCredential(adapterEntry.key, () => adapterEntry.adapter.refreshCredential());
      if (refreshed && refreshed.ok) {
        try {
          await host._clearAdapterFailure(scopedAdapterKey(adapterEntry.key));
        } catch {
          /* fail-soft: retry may still hit cooldown */
        }
        emitStatus(`凭证刷新成功: ${adapterName} 正在原通道重试`);
        return true;
      }
      require('../../utils/logger').warn(
        `[gateway] credential refresh failed for ${adapterEntry.key}: ${(refreshed && refreshed.error) || 'refresh returned falsy'}`
      );
    } catch (refreshErr) {
      try {
        require('../../utils/logger').warn(
          `[gateway] credential refresh error for ${adapterEntry.key}: ${refreshErr.message || refreshErr}`
        );
      } catch {
        /* best effort */
      }
    }
    emitStatus(`凭证刷新失败: ${adapterName} 回落账号池轮转`);
    return false;
  }

  return {
    state,
    _cacheProbedContextWindow: cacheProbedContextWindow,
    tryContextOverflowAdjust,
    tryCredentialRefresh,
    requestSource,
    bgFastFailEnabled,
  };
}

module.exports = { createRequestRecovery };
