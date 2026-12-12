"use strict";
async function runErrorPath(ctx) {
  // /s! 紧急 steer 抢占：用户用 /s! 取消了在飞模型回合以即时矫正航向。此 cancel 不是
  // 故障，也不应整体 bail——注入用户修正后原地重发当前回合，保留全部循环上下文与进度。
  // 正确性：ai().chat 在 cancel 失败路径已 _uncommitOrphanTurn(DESIGN-ARCH-046)，把刚提交的
  // orphan user turn 从权威 _messages 弹出，故重发从干净历史再生，无悬挂 assistant/重复 user turn；
  // toolCallLog 与 conversationMessages 本轮尚未追加（仅在工具执行后 push），故先前进度完好。
  // 须先于 cooldown/transient 判断，避免被瞬态预算吃掉或附加"瞬态中断"提示噪音。
  // 真实网络 cancel / /i 中断都不置此信号 → consumeUrgentSteer 返回 false → 落入下方原逻辑，行为不变。
  if (ctx.aiResult.errorType === 'cancelled' && typeof ctx.consumeUrgentSteer === 'function' && ctx.consumeUrgentSteer() && ctx.urgentSteerReissues < ctx.URGENT_STEER_MAX) {
    ctx.urgentSteerReissues++;
    ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);
    try {
      if (ctx.traceAudit) {
        ctx.traceAudit.logEvent('agent.loop.urgent_steer', {
          reissue: ctx.urgentSteerReissues,
          maxReissues: ctx.URGENT_STEER_MAX,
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
    return {
      __loopControl: "continue"
    }; // 重入 while → 重发 chat(currentMessage + 方向修正块)，原地续跑
  }
  // ── App-launch 中断回退优先(门控 KHY_APP_LAUNCH_INTERRUPT_PRECEDENCE 默认开)──────────
  // AI 通道在 app-launch 任务中被硬中断(process/cancelled/timeout…)时,确定性的 open_app
  // 回退已完全满足「打开应用」意图,应优先它,而非先花数秒投机重试 AI 通道(seamlessResume
  // 给小任务的 transient 地板会引入这段无谓延迟)。_recoverOpenAppAfterAiInterruption 对
  // 非 app-launch / 无可回退线索恒返回 null → 落回下方 transient 原序(下方 2533 的同一调用
  // 此时也返 null,不会二次执行 open_app);门控关 → 整块短路,逐字节回退今日顺序。
  if (ctx._appLaunchInterruptPrecedenceEnabled(process.env)) {
    // eslint-disable-next-line no-await-in-loop
    const _earlyAppLaunch = await ctx._recoverOpenAppAfterAiInterruption(ctx.aiResult, ctx.userMessage, ctx.toolCallLog, {
      sessionId: ctx.traceSessionId,
      traceId: ctx.diagTraceId,
      requestId: ctx.requestId
    });
    if (_earlyAppLaunch) {
      return {
        __loopControl: "return",
        value: ctx._finalExit('app-launch-recovered', true, {
          finalResponse: _earlyAppLaunch,
          toolCallLog: ctx.toolCallLog,
          iterations: ctx.iteration,
          provider: ctx.aiResult.provider,
          tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult.tokenUsage),
          effort: ctx.aiResult.effort,
          errorType: ctx.aiResult.errorType,
          stopped: true,
          recoveredFromInterruptedChannel: true
        })
      };
    }
  }
  // Cooldown failures are deterministic — retrying immediately will hit
  // the same cached error.  Skip transient recovery and fail fast.
  const cooldown = ctx._isCooldownFailure(ctx.aiResult);
  // 续接策略红线（单一真源）：内容安全 / 权限拦截等不可恢复类绝不自动续接，
  // 即便 _isTransientLoopErrorType 将来放宽也由此守住——防御纵深。
  const resumablePolicy = ctx._continuation.isResumableError(ctx.aiResult.errorType);
  const transient = !cooldown && resumablePolicy && ctx._isTransientLoopErrorType(ctx.aiResult.errorType);
  if (transient && ctx.transientRecoveryUsed < ctx.transientRecoveryMax) {
    const attemptIdx = ctx.transientRecoveryUsed;
    ctx.transientRecoveryUsed++;
    if (ctx._loopFsm) {
      ctx._loopFsm.fire('retry', {
        iteration: ctx.iteration,
        errorType: ctx.aiResult && ctx.aiResult.errorType || undefined,
        attempt: ctx.transientRecoveryUsed
      });
    }
    const delayMs = ctx._recoveryDelayMs(attemptIdx);
    try {
      if (ctx.traceAudit) {
        ctx.traceAudit.logEvent('agent.loop.resume', {
          reason: ctx.aiResult.errorType,
          attempt: ctx.transientRecoveryUsed,
          maxAttempts: ctx.transientRecoveryMax,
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
    // 惯性接续（显式规则）：classify 单源裁定「能接续/不能接续」。R2/R3 在上面的
    // transient 门已先行成立，这里把 cooldown/errorType 一并喂入做防御纵深，并由
    // R4 判退化前缀。resumable→carryover 持久化并续接；否则丢弃废前缀，
    // buildContinuationDirective 自动回落逐字一致的旧 transient 指令，行为不变。
    const _verdict = ctx._inertialContinuation.classify({
      errorType: ctx.aiResult.errorType,
      cooldown,
      aborted: false,
      prior: ctx._inertialCarryover,
      streamed: ctx._inertialStreamed
    });
    if (_verdict.resumable) {
      ctx._inertialCarryover = _verdict.carryover;
    }
    ctx.currentMessage += ctx._inertialContinuation.buildContinuationDirective({
      carryover: _verdict.resumable ? ctx._inertialCarryover : '',
      reason: 'transient'
    });
    await new Promise(r => setTimeout(r, delayMs));
    return {
      __loopControl: "continue"
    };
  }
  // ── 空回复守卫:主动丢弃 + 要求重发（KHY_REPLY_GUARD,默认开)──────────────
  // cli/ai.js 对真正空的模型回合会塞入非空诊断占位串 + errorType:'empty_reply',它非
  // transient(_isTransientLoopErrorType 只认裸 'empty'),旧路径直接把占位串当 stopped:true
  // 失败抛出——既没丢弃也没要求重发。守卫在此把这类空回复主动丢弃(占位 aiResult 既不返回也
  // 不入历史:continue 重入 while → 干净重发),在有界预算内要求模型重发一条完整的新消息。
  // NON_RESUMABLE(内容安全/拒答/权限)由 shouldDiscardAndRerequest 内 isResumableError 挡住
  // 绝不重发;预算复用 emptyRecoveryUsed/Max(与真正空路径同一计数,杜绝双重消费),耗尽后本块
  // 不再触发,自然落回下方终端返回报真因。门控关 → should* 恒 false,本块 no-op,逐字节回退。
  const _rgAborted = !!(ctx.externalSignal && ctx.externalSignal.aborted);
  // Grace turn: no further model rounds are available, so "discard and
  // re-request" would only end the session in silence. Return the honest
  // end-of-loop fallback instead of re-requesting (replyGuard grace seam).
  if (ctx._graceTurnUsed && ctx.replyGuard.isEmptyReply(ctx.aiResult)) {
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
  if (ctx.replyGuard.shouldDiscardAndRerequest({
    aiResult: ctx.aiResult,
    attemptsUsed: ctx.emptyRecoveryUsed,
    maxAttempts: ctx.emptyRecoveryMax,
    aborted: _rgAborted
  })) {
    const _rgAttemptIdx = ctx.emptyRecoveryUsed;
    ctx.emptyRecoveryUsed++;
    if (ctx._loopFsm) {
      ctx._loopFsm.fire('error', {
        iteration: ctx.iteration,
        reason: 'reply_guard_empty',
        attempt: ctx.emptyRecoveryUsed
      });
    }
    const _rgDelayMs = ctx._recoveryDelayMs(_rgAttemptIdx);
    try {
      if (ctx.traceAudit) {
        ctx.traceAudit.logEvent('agent.loop.resume', {
          reason: 'reply_guard_empty',
          attempt: ctx.emptyRecoveryUsed,
          maxAttempts: ctx.emptyRecoveryMax,
          delayMs: _rgDelayMs,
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
        }, ctx.iteration, 0, ctx.replyGuard.buildRetryStatusLabel({
          attempt: ctx.emptyRecoveryUsed,
          maxAttempts: ctx.emptyRecoveryMax
        }));
      } catch {
        /* non-critical projection */
      }
    }
    // 丢弃占位串,沿用惯性续接真源做「从头重写」指令,再附明确的「已丢弃,请重发」指令。
    const _rgVerdict = ctx._inertialContinuation.classify({
      aborted: _rgAborted,
      prior: ctx._inertialCarryover,
      streamed: ctx._inertialStreamed
    });
    if (_rgVerdict.resumable) {
      ctx._inertialCarryover = _rgVerdict.carryover;
    }
    ctx.currentMessage += ctx._inertialContinuation.buildContinuationDirective({
      carryover: _rgVerdict.resumable ? ctx._inertialCarryover : '',
      reason: 'empty_reply'
    }) + ctx.replyGuard.buildResendDirective({
      attempt: ctx.emptyRecoveryUsed,
      maxAttempts: ctx.emptyRecoveryMax
    });
    // ── Auto-escalation (task #6): count the empty-reply streak; on a hit
    // the session switches to a stronger model BEFORE the re-request, and
    // the carry-forward handover rides along with the resend directive.
    if (ctx._escalationState) {
      try {
        ctx._escalationState.recordEmptyReply();
        const _escEmpty = ctx._maybeEscalateNow(ctx.iteration);
        if (_escEmpty) {
          ctx.currentMessage += '\n\n' + _escEmpty.carryForwardText;
        }
      } catch {
        /* fail-soft */
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise(r => setTimeout(r, _rgDelayMs));
    return {
      __loopControl: "continue"
    }; // 重入 while → 丢弃空占位、要求模型重发新消息
  }
  const appLaunchFallback = await ctx._recoverOpenAppAfterAiInterruption(ctx.aiResult, ctx.userMessage, ctx.toolCallLog, {
    sessionId: ctx.traceSessionId,
    traceId: ctx.diagTraceId,
    requestId: ctx.requestId
  });
  if (appLaunchFallback) {
    return {
      __loopControl: "return",
      value: ctx._finalExit('app-launch-fallback', true, {
        finalResponse: appLaunchFallback,
        toolCallLog: ctx.toolCallLog,
        iterations: ctx.iteration,
        provider: ctx.aiResult.provider,
        tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult.tokenUsage),
        effort: ctx.aiResult.effort,
        errorType: ctx.aiResult.errorType,
        stopped: true,
        recoveredFromInterruptedChannel: true
      })
    };
  }
  const totalExecuted = ctx.toolCallLog.length;
  const succeededExecuted = ctx.toolCallLog.filter(item => item && item.result && item.result.success).length;
  const progressSummary = totalExecuted > 0 ? `已完成 ${succeededExecuted}/${totalExecuted} 个工具步骤。` : '本轮尚未完成可确认的执行步骤。';
  const errorMessages = {
    timeout: `抱歉，AI 在执行过程中超时，当前任务未完成，已停止本次请求。${progressSummary}你可以稍后重试，或将任务拆分后继续。`,
    network: '抱歉，网络连接出现问题，无法完成请求。请检查网络连接后重试。',
    rate_limit: '当前请求过于频繁，AI 服务暂时限流。请稍等片刻后重试。',
    auth: 'AI 服务认证失败，请检查 API Key 配置。',
    cancelled: '请求已取消。',
    process: 'AI 服务进程异常中断，正在尝试恢复。如持续出现请重启服务。'
  };
  const _legacyFriendly = errorMessages[ctx.aiResult.errorType] || ctx.aiResult.reply || `抱歉，遇到了未预期的问题（${ctx.aiResult.errorType}），我暂时无法处理这个请求。`;
  // Honesty (用户要求「出错原因要具体真实，不要用网络不好之类的理由掩盖真相」):
  // when the gateway carried a real concrete cause (proxy refused / DNS /
  // HTTP 5xx / model_not_found), lead with it instead of the generic excuse.
  // Gate off or no real cause → byte-identical to the legacy friendly message.
  //
  // ── [DESIGN-ARCH-198] W1：上游已渲染的 CLI 失败信封**必须被沿用** ──────────
  // 断桥(2026-11-01 实测):RUNTIME-005 要求「CLI/TUI 失败展示必须由结构化失败信封
  // 渲染」,信封叶子也早已实现(门默认开、渲染正确)。aiChatCore.chat() 在网关失败时
  // **已经把信封渲染好**并随 reply + failureCode 返回(failureCode **仅**信封分支才有
  // → 可当「上游已渲染信封」的判别信号)。但此处历史上**弃之不用**,改从
  // failureDetails 重新拼散文墙 → 用户看到的是「具体原因：真实失败原因: …」压扁的
  // 一行,信封首屏的机器码/通道名/可执行 hint 全丢。
  // 修法:上游已渲染信封 → 直接沿用其首屏(机器码 + 通道 + hint),旧诊断墙降级为
  // 展开层(信息不丢);上游没给信封(老散文路径)/门关 → 逐字节回退今日路径。
  const _envelope = ctx._tryOr(() => {
    const _upstreamEnv = require('../gateway/upstreamFailureEnvelope');
    return _upstreamEnv.splitRenderedEnvelope(ctx.aiResult, process.env);
  }, null);
  const friendlyMsg = _envelope ? _envelope.rest ? `${_envelope.head}\n\n${_envelope.rest}` : _envelope.head : ctx.resolveFriendlyFailureMessage({
    errorType: ctx.aiResult.errorType,
    cause: ctx.aiResult.failureDetails || ctx.aiResult.error,
    legacyFriendly: _legacyFriendly
  });
  // 诊断锚定捕获侧:登记这次真实的 gateway 失败(errorType + 具体真因),供下一轮用户追问
  // 「为什么报这个错」时把它 pin 回上下文(见首轮注入点)。fail-soft,登记失败绝不影响本路径。
  try {
    require('../diagnosticGrounding').recordFailure({
      errorType: ctx.aiResult.errorType,
      cause: ctx.aiResult.failureDetails || ctx.aiResult.error
    });
  } catch {
    /* diagnostic-grounding record best-effort */
  }
  // Salvage on the error path: when the FINAL summarization turn errors out
  // (e.g. every model channel 404s / the retry budget is exhausted) but tools
  // ALREADY succeeded earlier in the loop, surfacing the gathered data beats
  // discarding it for a bare error string. This is the live "web_search ✓ ×3
  // then 404 → no output" failure: the results existed but were thrown away.
  // succeededExecuted === 0 (e.g. first-call total outage) → null → bare error,
  // preserving today's behavior.
  // 错误路径的 salvage 走紧凑形态（P1）：工具结果在上方工具卡片里已完整展示过，
  // 最终答复只留确定性摘要 / 有限预览，不再把 4KB 原文（如 WebFetch 整页 markdown）
  // 贴成 assistant 正文。empty-reply 路径不传 opts，行为不变。
  const _salvagedOnError = succeededExecuted > 0
    ? ctx._salvageToolResults(ctx.toolCallLog, ctx.originalUserMessage, {
        includeRaw: false,
        rawPreviewChars: 600
      })
    : null;
  // [DESIGN-ARCH-198] W1：信封首屏**不塞进括号注解里** —— 括号里的多行信封既读不懂
  // 也抢不到首屏。老路径(无信封)逐字节保持「（注：…）」原形态。
  let finalOnError = _salvagedOnError ? _envelope ? `${_salvagedOnError}\n\n（注：模型在汇总阶段中断）\n\n${String(friendlyMsg)}` : `${_salvagedOnError}\n\n（注：模型在汇总阶段中断：${String(friendlyMsg)}）` : String(friendlyMsg);
  // 断线惯性 · 重连失败收口：此前曾用惯性完成已下达的步骤,但通道未能恢复 → 给用户
  // 一句明确交代「已用惯性完成 N 步,以上为已完成结果」,而非让这次断线悄无声息。
  const _inertiaSummaryErr = ctx._inertia && ctx._inertia.summarizeInertia(ctx._inertiaEvents);
  if (_inertiaSummaryErr && _salvagedOnError) {
    const _notice = ctx._inertia.buildUserInertiaNotice({
      executedCount: _inertiaSummaryErr.executed,
      droppedCount: _inertiaSummaryErr.dropped,
      reconnected: false
    });
    if (_notice) {
      finalOnError = `${_notice}\n\n${finalOnError}`;
    }
  }
  // 续接收口：自动重试已耗尽。可恢复类（网络/超时等）明确告知用户可说「继续」
  // 从断点推进，而不是留下一句死板的失败文案。安全/权限类不提示。
  const _errResumable = ctx._continuation.isResumableError(ctx.aiResult.errorType);
  if (_errResumable && !/继续/.test(finalOnError)) {
    finalOnError += `\n\n${ctx._continuation.CONTINUE_HINT}`;
  }
  // 认证失败 / 无可用 key(auth·no_key)→ 主动邀请用户配置该模型的 API Key,而不是只甩
  // 底层 401 报错(用户诉求:识图/任何模型因缺密钥失败时应主动询问配 key,配好即可使用)。
  // 认出 provider 时点名(如智谱 GLM)。门控 KHY_FAILURE_KEY_INVITE(默认开)/ fail-soft:
  // 空邀请(门关 / 非 auth·no_key 类)→ finalOnError 逐字节不变。
  try {
    const _keyInvite = ctx.buildKeyConfigInvite({
      errorType: ctx.aiResult.errorType,
      cause: ctx.aiResult.failureDetails || ctx.aiResult.error
    });
    if (_keyInvite && !finalOnError.includes(_keyInvite)) {
      finalOnError += `\n\n${_keyInvite}`;
    }
  } catch {
    /* fail-soft: 保持 finalOnError 原样 */
  }
  return {
    __loopControl: "return",
    value: ctx._finalExit('ai-error', false, {
      finalResponse: finalOnError,
      toolCallLog: ctx.toolCallLog,
      iterations: ctx.iteration,
      provider: ctx.aiResult.provider,
      tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult.tokenUsage),
      effort: ctx.aiResult.effort,
      errorType: ctx.aiResult.errorType,
      stopped: true,
      resumable: _errResumable,
      continueHint: _errResumable ? ctx._continuation.CONTINUE_HINT : null,
      inertia: _inertiaSummaryErr || undefined,
      ...(ctx._bugSentinel && ctx._bugSentinel.hasSignal() ? {
        sentinel: ctx._bugSentinel.snapshot()
      } : {}),
      ...(ctx._courseMonitor && ctx._courseMonitor.hasCorrections(ctx._courseState) ? {
        courseCorrections: ctx._courseMonitor.summarize(ctx._courseState)
      } : {}),
      ...(ctx._adaptiveExec && ctx._adaptiveExec.hasNudges(ctx._reflectState) ? {
        adaptiveReflection: ctx._adaptiveExec.summarize(ctx._reflectState)
      } : {}),
      ...(ctx._fpfGuard && ctx._fpfState && ctx._fpfGuard.hasFindings(ctx._fpfState) ? {
        falsePositiveFix: ctx._fpfGuard.summarize(ctx._fpfState)
      } : {}),
      ...(ctx._fpfState ? {
        _fpfState: ctx._fpfState
      } : {}),
      ...(ctx._promptRound > 1 ? {
        promptRound: ctx._promptRound
      } : {}),
      // [T-054 收尾] 失败 return 补挂 routeFact：aiResult 由 aiChatCore.chat() 的
      // 失败 return 带出（finishResult 挂载的路由事实单一真源经它传播进来），此处
      // 只透传不解析，与上方自然收尾 return 的 routeFact 同字段同形状；replSession
      // 回合末「实际应答」补充据此在失败轮也拿得到事实源（此前只有成功轮带）。
      ...(ctx.aiResult.routeFact ? {
        routeFact: ctx.aiResult.routeFact
      } : {})
    })
  };
  return {
    __loopControl: null
  };
}

module.exports = { runErrorPath };
