"use strict";
async function runEmptyReplyPath(ctx) {
  // ── Empty-reply auto-recovery (DESIGN-ARCH-046) ───────────────────
  // A genuinely empty / no-text terminal response is a degraded dead-end.
  // Instead of pushing the canned "未能生成有效回复" fallback onto the user
  // (which forces a manual re-ask — the reported "僵化" symptom), attempt a
  // bounded auto-retry FIRST and surface a "正在重试" status so the user is
  // informed rather than left waiting.
  //
  // Honors the hard constraints:
  //   • zero latency on the normal path — this block only runs when the
  //     reply is already empty;
  //   • no repetition / logic confusion — an empty reply carries no content
  //     to repeat, and the empty turn is never committed to history
  //     (chatStateIsolation), so the retry regenerates from a clean state;
  //   • not retried when the request was aborted (tool-use turns are already
  //     excluded by the `!hasToolBlocks` guard on the outer condition).
  const aborted = !!(ctx.externalSignal && ctx.externalSignal.aborted);

  // Grace turn came back empty (or with only tool blocks): there is no
  // further round to recover in — burning forced-summary / empty-recovery
  // budgets would silently fall out of the while-loop. Return the honest
  // end-of-loop fallback right away (same builder as the other exits).
  if (ctx._graceTurnUsed) {
    ctx._loopBreadcrumb('grace-empty-fallback', {
      iteration: ctx.iteration,
      totalToolCalls: ctx.totalToolCalls
    });
    return {
      __loopControl: "return",
      value: ctx._finalExit('grace-empty-fallback', false, {
        finalResponse: ctx._buildLoopEndFallbackReply(ctx.toolCallLog, {
          iterations: ctx.iteration,
          userMessage: ctx.originalUserMessage,
          strayMalformedToolCall: ctx._strayMalformedCallDropped
        }),
        toolCallLog: ctx.toolCallLog,
        iterations: ctx.iteration,
        provider: ctx.aiResult?.provider,
        tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult?.tokenUsage),
        conversationMessages: ctx.conversationMessages,
        harnessProfile: ctx._harnessProfile,
        graceFallback: true
      })
    };
  }

  // ── Forced-summarization turn (Fix #3) — runs BEFORE generic recovery ──
  // The model finished its tool calls but wrote no closing text. Before any
  // generic retry (which leaves tools on offer and lets weak models just
  // re-call the same tool — the observed "✓ news again, no output" loop) or
  // the raw-data salvage floor, ask ONE more time with tools DISABLED and an
  // explicit instruction to write the final answer from the gathered data.
  // 成品优先：模型自己写的总结 > 原料兜底：_salvageToolResults 的工具原文。
  const _haveToolData = Array.isArray(ctx.toolCallLog) && ctx.toolCallLog.some(t => t && t.result && t.result.success === true);
  if (!aborted && ctx.forcedSummaryUsed < ctx.forcedSummaryMax && _haveToolData) {
    ctx.forcedSummaryUsed++;
    ctx._forceNoToolsNext = true;
    if (ctx.onToolResult) {
      try {
        ctx.onToolResult('_system_summarize', {}, {
          success: true
        }, ctx.iteration, 0, '工具已完成，正在生成总结…');
      } catch {
        /* non-critical projection */
      }
    }
    ctx.currentMessage += '\n\n[SYSTEM: 你已经获取到所需数据（见上方工具结果）。' + '本轮禁止再调用任何工具，请直接用中文写出完整的最终回答 / 总结，' + '必须基于已检索到的内容作答，不要返回空白。]';
    // eslint-disable-next-line no-await-in-loop
    await new Promise(r => setTimeout(r, ctx._recoveryDelayMs(0)));
    return {
      __loopControl: "continue"
    };
  }
  if (!aborted && ctx.emptyRecoveryUsed < ctx.emptyRecoveryMax) {
    const attemptIdx = ctx.emptyRecoveryUsed;
    ctx.emptyRecoveryUsed++;
    const delayMs = ctx._recoveryDelayMs(attemptIdx);
    try {
      if (ctx.traceAudit) {
        ctx.traceAudit.logEvent('agent.loop.resume', {
          reason: 'empty_reply',
          attempt: ctx.emptyRecoveryUsed,
          maxAttempts: ctx.emptyRecoveryMax,
          delayMs,
          iteration: ctx.iteration
        }, {
          sessionId: ctx.traceSessionId,
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId,
          source: 'tool-loop',
          visibility: 'summary'
        });
      }
    } catch {
      /* non-critical */
    }
    if (ctx.onToolResult) {
      try {
        ctx.onToolResult('_system_retry', {}, {
          success: true
        }, ctx.iteration, 0, `生成被中断或为空，正在重试（${ctx.emptyRecoveryUsed}/${ctx.emptyRecoveryMax}）…`);
      } catch {
        /* non-critical projection */
      }
    }
    // 惯性接续（显式规则）：classify 单源裁定。R1 由本 seam 的 !aborted 门已成立，
    // 这里仍把 aborted 一并喂入做防御纵深；空响应无 errorType。resumable→续接，
    // 退化前缀→carryover 置空，buildContinuationDirective 回落逐字一致的旧 empty_reply 指令。
    const _verdict = ctx._inertialContinuation.classify({
      aborted,
      prior: ctx._inertialCarryover,
      streamed: ctx._inertialStreamed
    });
    if (_verdict.resumable) {
      ctx._inertialCarryover = _verdict.carryover;
    }
    ctx.currentMessage += ctx._inertialContinuation.buildContinuationDirective({
      carryover: _verdict.resumable ? ctx._inertialCarryover : '',
      reason: 'empty_reply'
    });
    // eslint-disable-next-line no-await-in-loop
    await new Promise(r => setTimeout(r, delayMs));
    return {
      __loopControl: "continue"
    };
  }

  // Salvage FIRST: if the model wrote no closing text but tool calls this
  // run succeeded, surface the gathered data instead of discarding it.
  // This is a real answer (data the user asked for), so it returns cleanly
  // and is KEPT in history — not flagged as an empty-reply failure.
  const _salvaged = !ctx.aiResult?.reply ? ctx._salvageToolResults(ctx.toolCallLog, ctx.originalUserMessage) : null;
  if (_salvaged) {
    return {
      __loopControl: "return",
      value: ctx._finalExit('salvaged-results', true, {
        finalResponse: _salvaged,
        toolCallLog: ctx.toolCallLog,
        iterations: ctx.iteration,
        provider: ctx.aiResult?.provider,
        tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult?.tokenUsage),
        salvaged: true
      })
    };
  }

  // ── 无感衔接保底轻推（Goal：无感顺滑）────────────────────────────────
  // 走到这里 = 空回复、无可兜底数据、即将报错。若本轮各重试预算都被配成 0
  // （KHY_TOOL_LOOP_EMPTY_RECOVERIES=0 等），forcedSummary / emptyRecovery 都没
  // 触发，就会「一次轻推都没有就报错」。目标要求卡壳前先轻推 1-2 次。
  //
  // 「无感顺滑」是首要体感目标：第一次轻推必须**静默 + 近乎零延迟**——在用户察觉到
  // 卡顿之前就已续接成功，不弹任何状态行。只有第一次轻推也失败（确实卡住了）才升级
  // 为**可见**状态告知用户正在重试，并加一点退避给通道喘息。计数器 + 上限确保至多
  // 2 次，绝不死循环——推满仍空即落入下方报错路径。
  if (!aborted && ctx._stallNudgeUsed < ctx._stallNudgeMax && ctx.emptyRecoveryUsed === 0 && ctx.forcedSummaryUsed === 0) {
    const attemptIdx = ctx._stallNudgeUsed;
    ctx._stallNudgeUsed++;
    const silent = attemptIdx === 0; // 首次静默无感；后续才可见
    if (!silent && ctx.onToolResult) {
      try {
        const label = ctx._stallNudgeMax > 1 ? `生成似乎中断,正在续接(${ctx._stallNudgeUsed}/${ctx._stallNudgeMax})…` : '生成似乎中断,正在续接(第 1 次)…';
        ctx.onToolResult('_system_nudge', {}, {
          success: true
        }, ctx.iteration, 0, label);
      } catch {
        /* non-critical projection */
      }
    }
    // 惯性接续（显式规则）：轻推同样经 classify 单源裁定，能续则续、退化则回落
    // 逐字一致的旧 stall 指令。R1 由本 seam 的 !aborted 门已成立。
    const _verdict = ctx._inertialContinuation.classify({
      aborted,
      prior: ctx._inertialCarryover,
      streamed: ctx._inertialStreamed
    });
    if (_verdict.resumable) {
      ctx._inertialCarryover = _verdict.carryover;
    }
    ctx.currentMessage += ctx._inertialContinuation.buildContinuationDirective({
      carryover: _verdict.resumable ? ctx._inertialCarryover : '',
      reason: 'stall'
    });
    // 首次：近乎零延迟（无感）；后续：正常退避给通道喘息。
    const delayMs = silent ? ctx._stallNudgeSilentDelayMs() : ctx._recoveryDelayMs(attemptIdx);
    // eslint-disable-next-line no-await-in-loop
    await new Promise(r => setTimeout(r, delayMs));
    return {
      __loopControl: "continue"
    };
  }

  // 惯性接续兜底：自动续接预算耗尽时，若仍握有连接中断前已产出的前缀，就把它
  // 作为回答返回（前缀 + 任何本轮残文），而不是丢进死板的「未能生成有效回复」。
  // 已展示给用户的内容不该在最后一刻被一句套话覆盖。
  if (ctx._inertialCarryover && !ctx.aiResult?.reply) {
    const _mergedInertial = ctx._inertialContinuation.mergePrefix(ctx._inertialCarryover, ctx.aiResult?.reply || '');
    ctx._inertialCarryover = '';
    if (_mergedInertial.trim()) {
      return {
        __loopControl: "return",
        value: ctx._finalExit('inertial-merged', true, {
          finalResponse: _mergedInertial,
          toolCallLog: ctx.toolCallLog,
          iterations: ctx.iteration,
          provider: ctx.aiResult?.provider,
          tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult?.tokenUsage),
          salvaged: true,
          inertialContinued: true
        })
      };
    }
  }
  let finalResponse = ctx.aiResult?.reply || '抱歉，AI 未能生成有效回复。这可能是模型暂时不可用，请稍后重试。';
  // Transparency: when we already burned the retry budget on this empty path,
  // tell the user it was auto-retried — "重试失败后再报真实错误". This makes the
  // dead-end explicit (network fluctuation / channel degraded) rather than
  // looking like a first-try giveup.
  if (!ctx.aiResult?.reply && ctx.emptyRecoveryUsed > 0) {
    // Don't speculate "疑似网络波动" when a concrete cause is about to be
    // appended below (用户要求不要用网络不好掩盖真相). State the retry count as
    // fact; only when we genuinely have no detail do we say so honestly —
    // rather than guessing the network. Gate off → byte-identical old line.
    if (ctx.isHonestFailureEnabled(process.env)) {
      finalResponse += ctx.aiResult?.failureDetails ? `（已自动重试 ${ctx.emptyRecoveryUsed} 次仍为空回复。具体原因见下。）` : `（已自动重试 ${ctx.emptyRecoveryUsed} 次仍为空回复，未能从模型通道获取具体错误信息。）`;
    } else {
      finalResponse += `（已自动重试 ${ctx.emptyRecoveryUsed} 次仍为空回复，疑似网络波动或模型通道暂时降级。）`;
    }
  }
  // Attach diagnostics: prefer adapter failure details, else infer from a
  // degraded tool subsystem that a tool call just hit this turn.
  if (ctx.aiResult?.failureDetails) {
    finalResponse += `\n\n${ctx.aiResult.failureDetails}`;
  } else if (Array.isArray(ctx.toolCallLog)) {
    const degraded = ctx.toolCallLog.some(t => {
      if (!t || t.success !== false) {
        return false;
      }
      const err = String(t.error || t.content || '');
      return /cheerio|unavailable|未安装|未配置|NO_BACKEND/i.test(err);
    });
    if (degraded) {
      finalResponse += '\n\n提示：本轮某个工具因依赖缺失或未配置而失败' + '（如搜索需 cheerio、绘图需 KHY_IMAGE_GEN_* 后端）。请检查上方工具错误并补齐配置。';
    }
  }
  // Precise attribution (DESIGN-ARCH-028): an empty reply is never a silent
  // failure. Classify it to E01 so the SSE layer / frontend can render a
  // precise prompt instead of a vague "未返回有效回复". fail-soft: never let
  // attribution throw on this already-degraded path.
  let attribution;
  try {
    attribution = require('../failsafe').classify({
      errorType: 'empty_reply',
      model: ctx.aiResult?.model,
      finish_reason: ctx.aiResult?.finishReason
    }, {
      kind: 'llm',
      model: ctx.aiResult?.model,
      promptTokens: ctx.aiResult?.tokenUsage?.prompt_tokens
    });
  } catch {
    attribution = null;
  }
  // 续接收口：空响应（E01）可恢复——附「继续」提示让用户一句话推进；若归因
  // 落到 E02（内容安全）则 continueHintFor 返回 null，不诱导无意义重试。
  const _emptyHint = ctx._continuation.continueHintFor(attribution) || (attribution ? null : ctx._continuation.CONTINUE_HINT);
  if (_emptyHint && !/继续/.test(finalResponse)) {
    finalResponse += `\n\n${_emptyHint}`;
  }
  return {
    __loopControl: "return",
    value: ctx._finalExit('empty-reply', false, {
      finalResponse,
      toolCallLog: ctx.toolCallLog,
      iterations: ctx.iteration,
      provider: ctx.aiResult?.provider,
      tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult?.tokenUsage),
      errorType: attribution?.error_code === 'E02' ? 'content_filter' : 'empty_reply',
      error_code: attribution?.error_code || 'E01',
      attribution: attribution || undefined,
      resumable: attribution ? !!attribution.resumable : true,
      continueHint: _emptyHint
    })
  };
  return {
    __loopControl: null
  };
}

module.exports = { runEmptyReplyPath };
