"use strict";
async function runLengthRecoveryPath(ctx) {
  // Dynamic escalation bounds: pass the known context window when the
  // caller provided one (contextWindowTokens); unknown → omit and the
  // recovery module falls back to its static named constants. The model
  // output limit is looked up fail-soft from the gateway singleton's
  // metadata cache (lazy require at call time — no load-order coupling);
  // any error or unknown model silently keeps the legacy behavior.
  const _recoveryBounds = {};
  const _recoveryCw = Number(ctx.effectiveChatOpts?.contextWindowTokens);
  if (Number.isFinite(_recoveryCw) && _recoveryCw > 0) {
    _recoveryBounds.contextWindow = _recoveryCw;
  }
  try {
    const _recoveryModelId = String(ctx.effectiveChatOpts?.preferredModel || ctx.effectiveChatOpts?.model || '');
    if (_recoveryModelId) {
      const _gw = require('../gateway/aiGateway');
      const _mo = typeof _gw.getModelMaxOutputTokens === 'function' ? Number(_gw.getModelMaxOutputTokens(_recoveryModelId)) : 0;
      if (Number.isFinite(_mo) && _mo > 0) {
        _recoveryBounds.maxOutputTokens = _mo;
      }
    }
  } catch {
    /* fail-soft: unknown output limit → static ceiling applies */
  }
  const recovery = ctx._maxTokensRecovery.shouldRecover(ctx.normalizedStopReason, ctx._truncationContinuations, ctx.effectiveChatOpts.maxTokens, _recoveryBounds);
  if (recovery) {
    const chunk = ctx.aiResult.reply || '';
    // Only continuations (not the first truncation) count toward the guard.
    // A repetition-laden continuation is non-productive too — treat it as
    // negligible so recovery stops instead of helping the model loop on.
    if (ctx._truncationContinuations > 0 && (ctx._maxTokensRecovery.isNegligibleContinuation(chunk, ctx._truncationMinChars) || ctx._maxTokensRecovery.isRepetitiveContinuation(chunk))) {
      ctx._negligibleContinuations++;
    } else {
      ctx._negligibleContinuations = 0;
    }
    if (ctx._negligibleContinuations >= ctx._maxNegligibleContinuations) {
      // Diminishing returns — give up continuing and finalize what we have.
      ctx._lengthRecoveryExhausted = true; // block the P0 auto-continue from re-fighting this
      ctx._truncationAccumulator += chunk;
      if (ctx.onToolResult) {
        ctx.onToolResult('_system_truncation', {}, {
          success: true
        }, ctx.iteration, 0, `Truncation recovery stopped: diminishing returns (${ctx._negligibleContinuations} negligible continuations).`);
      }
      if (ctx._truncationAccumulator) {
        // Surface the truncation explicitly — never finalize a silent
        // half-sentence (the reported "半截话" symptom).
        ctx.aiResult.reply = ctx._truncationAccumulator + ctx._maxTokensRecovery.buildTruncationNotice(ctx._truncationContinuations);
        ctx.lastResult = ctx.aiResult;
      }
      // 输出层软 bug 监听(goal 2026-06-25):输出不全在权威信号(截断恢复收益递减)
      // 处落错误日志 —— loop 已贴可见截断提示(简单修复),此处补不可修复的可观测。
      try {
        require('../outputIntegrityMonitor').noteTruncation({
          recovered: false,
          continuations: ctx._truncationContinuations,
          chars: ctx._truncationAccumulator.length,
          source: 'truncation-diminishing-returns'
        });
      } catch {
        /* fail-soft */
      }
      // Reset so the merge-on-normal block below does not double-append.
      ctx._truncationAccumulator = '';
      ctx._truncationContinuations = 0;
      ctx._negligibleContinuations = 0;
      // fall through to normal finalization
    } else {
      ctx._truncationAccumulator += chunk;
      ctx._truncationContinuations++;
      // Phase 1: widen the per-round cap for the continuation rounds.
      // recovery.shouldEscalate is computed from `currentMax ||
      // CAPPED_DEFAULT_MAX_TOKENS`, so it already accounts for an unset
      // (undefined) cap. The previous guard required maxTokens to be an
      // explicit number, which made escalation a no-op in the common case
      // where the caller never passed maxTokens — the continuation then
      // re-ran under the adapter's small default (e.g. trae 2048 / local
      // 1024) and got truncated again immediately. Escalate whenever the
      // recovery ceiling raises the current cap — even when the current cap
      // is already at the 8K adapter default (the old `<= CAPPED_DEFAULT`
      // gate froze a 8192 cap in place, so truncation at 8192 kept resuming
      // at 8192). nextMax is clamped to the dynamic ceiling by shouldRecover,
      // so it can never exceed the model's legal output budget.
      if (recovery.shouldEscalate) {
        ctx.effectiveChatOpts.maxTokens = recovery.nextMax;
      }
      if (ctx.onToolResult) {
        ctx.onToolResult('_system_truncation', {}, {
          success: true
        }, ctx.iteration, 0, `Truncated (${ctx._truncationContinuations}/${ctx._maxTokensRecovery.resolveMaxRecoveryAttempts()}), continuing...`);
      }
      ctx.currentMessage = ctx._maxTokensRecovery.buildContinuationPrompt(ctx._truncationAccumulator);
      // Unknown-Problem Handler (DESIGN-ARCH-050): if the truncated text was
      // mid-execution-step, instruct the continuation to lead with the
      // 生成中断预警 marker so the user sees an explicit active-retry of the
      // current step rather than a silent half-checkpoint. Flag-gated,
      // fail-open, additive to the existing continuation prompt.
      try {
        const _uph = require('../unknownProblemHandler');
        if (_uph.isEnabled() && _uph.isExecutionStep(ctx._truncationAccumulator)) {
          ctx.currentMessage = `${ctx.currentMessage}\n\n[System] 续写时请以 “${_uph.MARKERS.TRUNCATION}” 开头，主动重试当前被截断的执行步骤，并补全其 ✓ 校验点。`;
        }
      } catch {
        /* fail-open */
      }
      ctx.lastActivityTime = Date.now();
      return {
        __loopControl: "continue"
      };
    }
  } else if (ctx._truncationAccumulator) {
    // Exhausted attempts — merge accumulated text, mark it as still
    // truncated, and fall through (output remains incomplete here).
    ctx._lengthRecoveryExhausted = true; // block the P0 auto-continue from re-fighting this
    ctx.aiResult.reply = ctx._truncationAccumulator + (ctx.aiResult.reply || '') + ctx._maxTokensRecovery.buildTruncationNotice(ctx._truncationContinuations);
    ctx.lastResult = ctx.aiResult;
    // 输出不全权威信号:续写恢复尝试耗尽仍未补全 → 落错误日志(可观测)。
    try {
      require('../outputIntegrityMonitor').noteTruncation({
        recovered: false,
        continuations: ctx._truncationContinuations,
        chars: ctx._truncationAccumulator.length,
        source: 'truncation-attempts-exhausted'
      });
    } catch {
      /* fail-soft */
    }
    ctx._truncationAccumulator = '';
    ctx._truncationContinuations = 0;
  }
  return {
    __loopControl: null
  };
}

module.exports = { runLengthRecoveryPath };
