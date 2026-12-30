"use strict";
async function finalizeSuccessfulAttempt(ctx) {
  ctx.emitStatus(`${ctx.adapterDisplayName} 已连接并响应`);
  await ctx.self._clearAdapterFailure(ctx.scopedAdapterKey(ctx.entry.key));
  if (ctx._advDiag) {
    ctx._advDiag.recordLatency(`adapter:${ctx.entry.key}`, Date.now() - ctx.startTime);
  }
  try {
    require('./routeLatencyStore').record(`adapter:${ctx.entry.key}`, Date.now() - ctx.startTime);
  } catch {
    /* 延迟遥测 fail-soft */
  }
  try {
    await ctx.pluginChain.executeAfterResponse({
      prompt: ctx.prompt,
      options: ctx.options,
      response: ctx.result,
      adapter: ctx.entry.key
    });
  } catch (hookErr) {
    ctx.emitStatus(`Gateway plugin warning: ${hookErr.message || 'afterResponse failed'}`);
  }
  let usageTrackErr = null;
  try {
    // Track usage and emit diagnostic
    const reqDuration = Date.now() - ctx.startTime;
    ctx.usageTracker.record({
      sessionId: ctx.options.sessionId || 'default',
      model: ctx.result.model || 'unknown',
      provider: ctx.result.provider || ctx.entry.key,
      inputTokens: ctx.result.tokenUsage?.inputTokens || 0,
      outputTokens: ctx.result.tokenUsage?.outputTokens || 0,
      durationMs: reqDuration,
      cached: !!ctx.result.tokenUsage?.cached,
      success: true
    });
    // [DESIGN-ARCH-185] §6.1 本轮收尾。成本走 modelPricing 的**带状态**估算：
    // 价格不可知时写 null，绝不写那个会把路由带偏的编造 default。
    try {
      const _amr = require('./autoModelRouting');
      if (ctx.options.__khyTurnId && _amr.isEnabled()) {
        const mp = require('../modelPricing');
        const _mid = ctx.result.model || '';
        const _pr = mp.resolvePrice(_mid);
        const _c = mp.estimateCostDetailed(ctx.result.tokenUsage?.inputTokens || 0, ctx.result.tokenUsage?.outputTokens || 0, _mid);
        _amr.observeOutcome({
          turnId: ctx.options.__khyTurnId,
          ok: true,
          mode: ctx.options.__khyRoutingMode || null,
          picked: {
            adapter: ctx.entry.key,
            model: _mid || null,
            provider: ctx.result.provider || null
          },
          priceState: _pr.state,
          costUSD: _c.costUSD,
          tokens: {
            i: ctx.result.tokenUsage?.inputTokens || 0,
            o: ctx.result.tokenUsage?.outputTokens || 0,
            cached: !!ctx.result.tokenUsage?.cached
          },
          latencyMs: reqDuration
        });
      }
    } catch {
      /* 记账尽力而为，绝不影响成功返回 */
    }
    ctx.diagnostics.emitModelResponse(ctx.result.model || 'unknown', ctx.result.provider || ctx.entry.key, ctx.result.tokenUsage, reqDuration, {
      traceId: ctx.options._diagTraceId,
      requestId: ctx.options.requestId
    });
    // Cache-economy probe (DESIGN-ARCH-047): record per-adapter cache
    // hit rate + whether this adapter discloses cache-billing fields,
    // so the default route can softly down-weight opaque relays that
    // never expose caching. Telemetry only — never affects this result.
    try {
      require('./cacheEconomyStore').record(ctx.entry.key, {
        tokenUsage: ctx.result.tokenUsage,
        family: `${ctx.result.provider || ''} ${ctx.entry.key || ''}`
      });
    } catch {
      /* probe is best-effort, must never break the request */
    }
  } catch (diagErr) {
    usageTrackErr = diagErr;
  }
  const successResult = {
    success: true,
    content: ctx.result.content,
    thinking: ctx.result.thinking || null,
    ...require('./adapters/_reasoningExtract').reasoningResultFields(ctx.result),
    provider: ctx.result.provider,
    adapter: ctx.result.adapter,
    preferredAdapter: ctx.preferredAdapter,
    actualAdapter: ctx.entry.key,
    fallbackReason: ctx.preferredAdapter && ctx.entry.key !== ctx.preferredAdapter ? ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed` : null,
    model: ctx.result.model || null,
    tokenUsage: ctx.result.tokenUsage || null,
    toolUseBlocks: Array.isArray(ctx.result.toolUseBlocks) && ctx.result.toolUseBlocks.length > 0 ? ctx.result.toolUseBlocks : undefined,
    toolSummary: ctx.result.toolSummary || null,
    toolCallLog: ctx.result.toolCallLog || null,
    // `finishReason` is the canonical field SSE/streaming adapters set
    // (e.g. 'length' when the model is cut off at max_tokens). Without it
    // in this fallback chain a streamed truncation surfaces as a null stop
    // reason, so toolUseLoop's max-tokens auto-continue never fires and the
    // answer is silently left half-finished. Keep it last so explicit
    // stop_reason/stopReason still win.
    stopReason: ctx.result.stopReason || ctx.result.stop_reason || ctx.result.finishReason || null,
    attempts: ctx.allAttempts
  };
  await ctx.maybeRecoverFromRefusal(successResult);
  // 模型身份单一真源：实际 serving 模型与请求不同 → 记录「已从 X 切换到 Y」，
  // 供消息流/状态帧展示与 x-khy-failover-from 同源（阶段 3）。
  let failoverNotice = '';
  try {
    failoverNotice = require('./modelIdentity').buildFailoverNotice({
      requestedModel: ctx.options.model,
      servedModel: successResult.model || ctx.result.model,
      adapterType: ctx.entry.key,
    });
    if (failoverNotice) successResult.failoverNotice = failoverNotice;
  } catch {
    failoverNotice = '';
  }
  const finalized = ctx.finishResult(successResult, {
    response: {
      // FIX 3 — trace/billing 元数据从恢复后的 successResult 取数,与实际
      // 回复一致;未发生恢复时它逐字节等于原始值。
      content: successResult.content,
      model: successResult.model || ctx.result.model,
      provider: successResult.provider || ctx.result.provider,
      tokens: successResult.tokenUsage || null
    }
  });
  if (usageTrackErr) {
    ctx.emitStatus(`Gateway telemetry warning: ${usageTrackErr.message || 'usage tracking failed'}`);
  }
  // 状态透明:实际响应的模型 ≠ 用户所选模型时,明确告知(所选通道不可用自动回退)。
  // 仅发一个 status 帧;buildSubstitutionNotice 纯叶子、fail-soft,绝不抛。
  try {
    const substituteNotice = require('./modelSubstitutionNotice').buildSubstitutionNotice({
      requestedModel: ctx.options.model,
      servingModel: successResult.model || ctx.result.model,
      servingProvider: ctx.result.provider || ctx.entry.key,
      env: process.env
    });
    // 阶段 3：故障转移导致模型变化时优先用「已从 X 切换到 Y」这句统一文案。
    const notice = failoverNotice || substituteNotice;
    if (notice) {
      ctx.emitStatus(notice);
    }
  } catch {
    /* fail-soft:替代模型披露是尽力而为,绝不阻断请求 */
  }
  return finalized;
}

module.exports = { finalizeSuccessfulAttempt };
