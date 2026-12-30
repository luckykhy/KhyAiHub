"use strict";
async function processToolUseResponse(ctx) {
  if (ctx.aiResult && ctx.aiResult.errorType) {
    const _errorResult = await require('./toolUseLoopError').runErrorPath({
      URGENT_STEER_MAX: ctx.URGENT_STEER_MAX,
      _adaptiveExec: ctx._adaptiveExec,
      _appLaunchInterruptPrecedenceEnabled: ctx._appLaunchInterruptPrecedenceEnabled,
      _bugSentinel: ctx._bugSentinel,
      _buildLoopEndFallbackReply: ctx._buildLoopEndFallbackReply,
      _continuation: ctx._continuation,
      _courseMonitor: ctx._courseMonitor,
      _courseState: ctx._courseState,
      _cumulativeUsage: ctx._cumulativeUsage,
      _escalationState: ctx._escalationState,
      _finalExit: ctx._finalExit,
      _fpfGuard: ctx._fpfGuard,
      _fpfState: ctx._fpfState,
      _graceTurnUsed: ctx._graceTurnUsed,
      _harnessProfile: ctx._harnessProfile,
      _inertia: ctx._inertia,
      _inertiaEvents: ctx._inertiaEvents,
      get _inertialCarryover() {
        return ctx._inertialCarryover;
      },
      set _inertialCarryover(value) {
        ctx._inertialCarryover = value;
      },
      _inertialContinuation: ctx._inertialContinuation,
      _inertialStreamed: ctx._inertialStreamed,
      _injectSteerIfPresent: ctx._injectSteerIfPresent,
      _isCooldownFailure: ctx._isCooldownFailure,
      _isTransientLoopErrorType: ctx._isTransientLoopErrorType,
      _loopBreadcrumb: ctx._loopBreadcrumb,
      _loopFsm: ctx._loopFsm,
      _maybeEscalateNow: ctx._maybeEscalateNow,
      _promptRound: ctx._promptRound,
      _recoverOpenAppAfterAiInterruption: ctx._recoverOpenAppAfterAiInterruption,
      _recoveryDelayMs: ctx._recoveryDelayMs,
      _reflectState: ctx._reflectState,
      _salvageToolResults: ctx._salvageToolResults,
      _strayMalformedCallDropped: ctx._strayMalformedCallDropped,
      _tryOr: ctx._tryOr,
      _usageTotals: ctx._usageTotals,
      aiResult: ctx.aiResult,
      buildKeyConfigInvite: ctx.buildKeyConfigInvite,
      consumeUrgentSteer: ctx.consumeUrgentSteer,
      conversationMessages: ctx.conversationMessages,
      get currentMessage() {
        return ctx.currentMessage;
      },
      set currentMessage(value) {
        ctx.currentMessage = value;
      },
      diagTraceId: ctx.diagTraceId,
      emptyRecoveryMax: ctx.emptyRecoveryMax,
      get emptyRecoveryUsed() {
        return ctx.emptyRecoveryUsed;
      },
      set emptyRecoveryUsed(value) {
        ctx.emptyRecoveryUsed = value;
      },
      externalSignal: ctx.externalSignal,
      getSteerMessages: ctx.getSteerMessages,
      iteration: ctx.iteration,
      onToolResult: ctx.onToolResult,
      originalUserMessage: ctx.originalUserMessage,
      replyGuard: ctx.replyGuard,
      requestId: ctx.requestId,
      resolveFriendlyFailureMessage: ctx.resolveFriendlyFailureMessage,
      toolCallLog: ctx.toolCallLog,
      totalToolCalls: ctx.totalToolCalls,
      traceAudit: ctx.traceAudit,
      traceSessionId: ctx.traceSessionId,
      transientRecoveryMax: ctx.transientRecoveryMax,
      get transientRecoveryUsed() {
        return ctx.transientRecoveryUsed;
      },
      set transientRecoveryUsed(value) {
        ctx.transientRecoveryUsed = value;
      },
      get urgentSteerReissues() {
        return ctx.urgentSteerReissues;
      },
      set urgentSteerReissues(value) {
        ctx.urgentSteerReissues = value;
      },
      userMessage: ctx.userMessage
    });
    if (_errorResult.__loopControl === 'return') return {
      __loopControl: "return",
      value: _errorResult.value
    };
    if (_errorResult.__loopControl === 'break') return {
      __loopControl: "break"
    };
    if (_errorResult.__loopControl === 'continue') return {
      __loopControl: "continue"
    };
  }

  // A tool-use turn legitimately carries no assistant text (many non-Claude
  // models — e.g. minimax — return ONLY tool_use blocks with an empty reply).
  // Such a turn is NOT an empty/dead-end response: it must fall through to the
  // tool-dispatch path below (hasStructuredToolUse @ ~L1875). Guarding the
  // empty-reply block on `!hasToolBlocks` here is the single fix for the
  // intermittent "只显示工具调用后就截断 / 抱歉，AI 未能生成有效回复" symptom —
  // previously an empty-text tool-use turn skipped auto-retry AND fell through
  // to the terminal failure return, so the tool was never executed.
  const hasToolBlocks = Array.isArray(ctx.aiResult?.toolUseBlocks) && ctx.aiResult.toolUseBlocks.length > 0;
  // Track the "empty text + tool block, repeatedly" streak (see declaration of
  // emptyTextWithToolsStreak). A non-empty reply breaks the streak.
  const _replyEmpty = !ctx.aiResult || !ctx.aiResult.reply;
  if (_replyEmpty && hasToolBlocks) {
    ctx.emptyTextWithToolsStreak++;
  } else {
    ctx.emptyTextWithToolsStreak = 0;
  }
  // Break the empty+tool loop once the streak crosses the threshold AND we have
  // already gathered usable tool data — route into the recovery block below
  // (forced-summary disables tools, else salvage surfaces the data) instead of
  // re-dispatching the same tool a third/fourth time into silence.
  const _emptyToolLoop = _replyEmpty && hasToolBlocks && ctx.emptyTextWithToolsStreak >= ctx.emptyTextWithToolsMax && Array.isArray(ctx.toolCallLog) && ctx.toolCallLog.some(t => t && t.result && t.result.success === true);
  if (_replyEmpty && (!hasToolBlocks || _emptyToolLoop)) {
    const _emptyReplyResult = await require('./toolUseLoopEmptyReply').runEmptyReplyPath({
      _buildLoopEndFallbackReply: ctx._buildLoopEndFallbackReply,
      _continuation: ctx._continuation,
      _cumulativeUsage: ctx._cumulativeUsage,
      _emptyToolLoop,
      _finalExit: ctx._finalExit,
      _graceTurnUsed: ctx._graceTurnUsed,
      _harnessProfile: ctx._harnessProfile,
      get _inertialCarryover() {
        return ctx._inertialCarryover;
      },
      set _inertialCarryover(value) {
        ctx._inertialCarryover = value;
      },
      _inertialContinuation: ctx._inertialContinuation,
      _inertialStreamed: ctx._inertialStreamed,
      _loopBreadcrumb: ctx._loopBreadcrumb,
      _recoveryDelayMs: ctx._recoveryDelayMs,
      _replyEmpty,
      _salvageToolResults: ctx._salvageToolResults,
      _stallNudgeMax: ctx._stallNudgeMax,
      _stallNudgeSilentDelayMs: ctx._stallNudgeSilentDelayMs,
      get _stallNudgeUsed() {
        return ctx._stallNudgeUsed;
      },
      set _stallNudgeUsed(value) {
        ctx._stallNudgeUsed = value;
      },
      _strayMalformedCallDropped: ctx._strayMalformedCallDropped,
      _usageTotals: ctx._usageTotals,
      aiResult: ctx.aiResult,
      conversationMessages: ctx.conversationMessages,
      diagTraceId: ctx.diagTraceId,
      emptyRecoveryMax: ctx.emptyRecoveryMax,
      get emptyRecoveryUsed() {
        return ctx.emptyRecoveryUsed;
      },
      set emptyRecoveryUsed(value) {
        ctx.emptyRecoveryUsed = value;
      },
      externalSignal: ctx.externalSignal,
      forcedSummaryMax: ctx.forcedSummaryMax,
      get forcedSummaryUsed() {
        return ctx.forcedSummaryUsed;
      },
      set forcedSummaryUsed(value) {
        ctx.forcedSummaryUsed = value;
      },
      hasToolBlocks,
      isHonestFailureEnabled: ctx.isHonestFailureEnabled,
      iteration: ctx.iteration,
      onToolResult: ctx.onToolResult,
      originalUserMessage: ctx.originalUserMessage,
      requestId: ctx.requestId,
      toolCallLog: ctx.toolCallLog,
      totalToolCalls: ctx.totalToolCalls,
      traceAudit: ctx.traceAudit,
      traceSessionId: ctx.traceSessionId
    });
    if (_emptyReplyResult.__loopControl === 'return') return {
      __loopControl: "return",
      value: _emptyReplyResult.value
    };
    if (_emptyReplyResult.__loopControl === 'break') return {
      __loopControl: "break"
    };
    if (_emptyReplyResult.__loopControl === 'continue') return {
      __loopControl: "continue"
    };
  }
  ctx.lastResult = ctx.aiResult;
  const normalizedStopReason = ctx._normalizeStopReason(ctx.aiResult.stopReason);
  if (normalizedStopReason) {
    ctx.aiResult.stopReason = normalizedStopReason;
  }

  // ── 重复退化矫正（及时矫正，绝不断命） ─────────────────────────────
  // 模型本轮陷入 chanting（同一短片段反复输出）：流式洪水已在上面被吞掉。这里把
  // 回复裁回干净前缀并重发一次纠偏指令让模型干净重写（优雅矫正）。仅当重写**仍**
  // 退化（或重试已用尽）才回落抢救的干净前缀 + 透明提示——绝不报错/断连。
  // 必须在截断恢复之前处理：退化回合通常以 stopReason=length 收尾，若放任会触发
  // 续写恢复反而帮模型把循环续下去。
  let _repetitionHandled = false;
  if (!ctx.aiResult.errorType && ctx.aiResult.reply && (ctx._streamRepetitionTripped || ctx._streamRepetitionGuard.findRepetition(ctx.aiResult.reply).tripped)) {
    const _det = ctx._streamRepetitionGuard.findRepetition(ctx.aiResult.reply);
    const _cleanPrefix = _det.tripped ? ctx.aiResult.reply.slice(0, _det.cleanPrefixLength) : ctx.aiResult.reply;
    const _repSig = ctx._streamRepetitionGuard.repetitionSignature(_det) || 'rep:stream';
    const _sameAgain = ctx._lastRepetitionSig !== null && _repSig === ctx._lastRepetitionSig;
    if (ctx._repetitionRetries < ctx._repetitionRetryMax && !_sameAgain) {
      ctx._lastRepetitionSig = _repSig;
      ctx._repetitionRetries++;
      if (ctx._loopFsm) {
        ctx._loopFsm.fire('error', {
          iteration: ctx.iteration,
          reason: 'repetition',
          attempt: ctx._repetitionRetries
        });
      }
      // 丢弃这段已流出的退化废稿，纠偏后的干净回答将替换而非追加其后。
      ctx._emitStreamReset('repetition-retry');
      ctx._loopBreadcrumb('nudge-continue', {
        iteration: ctx.iteration,
        nudge: 'repetition',
        attempt: ctx._repetitionRetries,
        max: ctx._repetitionRetryMax,
        unit: _det.unit,
        repeats: _det.repeats
      });
      if (ctx.onToolResult) {
        try {
          ctx.onToolResult('_system_retry', {}, {
            success: true
          }, ctx.iteration, 0, `检测到回复陷入重复，正在重新生成（${ctx._repetitionRetries}/${ctx._repetitionRetryMax}）…`);
        } catch {
          /* non-critical */
        }
      }
      // 退化回合不贡献任何有效文本：清空截断累积，避免把废稿拼进最终回复。
      ctx._truncationAccumulator = '';
      ctx._truncationContinuations = 0;
      ctx.currentMessage = '[SYSTEM] 重复退化检测：你上一轮的回复陷入了无意义的重复' + '（同一词语/片段被反复输出很多次），这是错误的。请重新、简洁完整地回答' + '用户的原始问题，正常收尾，绝不重复任何词语或片段。\n\n用户原始请求: ' + String(ctx.userMessage || '').slice(0, 300);
      ctx.lastActivityTime = Date.now();
      return {
        __loopControl: "continue"
      };
    }

    // 重试用尽 / 又同样退化 → 优雅抢救（不是错误）：保留干净前缀 + 透明提示。
    const _trimmed = String(_cleanPrefix || '').trimEnd();
    ctx.aiResult.reply = _trimmed ? `${_trimmed}\n\n[⚠ 后续输出出现异常重复，已自动截断。可让我“继续”或换个说法重试。]` : '抱歉，刚才的回复出现了异常重复。请再说一次或换个说法，我重新作答。';
    ctx.lastResult = ctx.aiResult;
    ctx._truncationAccumulator = '';
    ctx._truncationContinuations = 0;
    _repetitionHandled = true; // 阻止下方截断恢复在抢救文本上续写
  }

  // ── Truncation Recovery (s11, single source: maxTokensRecovery) ───
  // If the model hit max_tokens (stopReason=length), the response is
  // incomplete. Accumulate the partial text, inject a continuation prompt,
  // and retry — up to MAX_OUTPUT_RECOVERY_ATTEMPTS times. Two safeguards
  // beyond a naive retry loop:
  //   • Phase 1 escalation: when an explicit small output cap is in effect
  //     (≤8K), widen it for the continuation rounds so each chunk is larger
  //     and fewer rounds are needed. We never invent a cap — escalation is a
  //     no-op when the caller did not set a numeric maxTokens.
  //   • Diminishing-returns guard: if consecutive continuations each add
  //     almost nothing, the model is stuck — stop early instead of burning
  //     every attempt. The decision is surfaced via onToolResult.
  if (normalizedStopReason === 'length' && !ctx.aiResult.errorType && !_repetitionHandled) {
    const _lengthRecoveryResult = await require('./toolUseLoopLengthRecovery').runLengthRecoveryPath({
      _maxNegligibleContinuations: ctx._maxNegligibleContinuations,
      _maxTokensRecovery: ctx._maxTokensRecovery,
      get _negligibleContinuations() {
        return ctx._negligibleContinuations;
      },
      set _negligibleContinuations(value) {
        ctx._negligibleContinuations = value;
      },
      _repetitionHandled,
      get _truncationAccumulator() {
        return ctx._truncationAccumulator;
      },
      set _truncationAccumulator(value) {
        ctx._truncationAccumulator = value;
      },
      get _truncationContinuations() {
        return ctx._truncationContinuations;
      },
      set _truncationContinuations(value) {
        ctx._truncationContinuations = value;
      },
      _truncationMinChars: ctx._truncationMinChars,
      aiResult: ctx.aiResult,
      get currentMessage() {
        return ctx.currentMessage;
      },
      set currentMessage(value) {
        ctx.currentMessage = value;
      },
      effectiveChatOpts: ctx.effectiveChatOpts,
      iteration: ctx.iteration,
      normalizedStopReason,
      onToolResult: ctx.onToolResult
    });
    if (_lengthRecoveryResult.__loopControl === 'return') return {
      __loopControl: "return",
      value: _lengthRecoveryResult.value
    };
    if (_lengthRecoveryResult.__loopControl === 'break') return {
      __loopControl: "break"
    };
    if (_lengthRecoveryResult.__loopControl === 'continue') return {
      __loopControl: "continue"
    };
  }

  // If we had earlier truncation continuations but now got a normal response,
  // merge the accumulated text
  if (ctx._truncationAccumulator && normalizedStopReason !== 'length') {
    ctx.aiResult.reply = ctx._truncationAccumulator + (ctx.aiResult.reply || '');
    ctx.lastResult = ctx.aiResult;
    // 输出不全已被续写恢复完整收尾(简单修复成功)→ 仅记 snapshot,不刷错误日志。
    try {
      require('../outputIntegrityMonitor').noteTruncation({
        recovered: true,
        continuations: ctx._truncationContinuations,
        chars: ctx.aiResult.reply.length,
        source: 'truncation-recovered'
      });
    } catch {
      /* fail-soft */
    }
    ctx._truncationAccumulator = '';
    ctx._truncationContinuations = 0;
  }

  // 惯性接续合并：上一轮连接不稳定接缝（transient / empty / stall）捕获了已产出
  // 前缀，本轮若产出了可用回复，则把「前缀 + 续写」缝合（重叠去重），让最终回答
  // 包含中断前已写的部分而非从零重生。镜像上面的截断累积器合并。
  if (ctx._inertialCarryover && ctx.aiResult && ctx.aiResult.reply && normalizedStopReason !== 'length') {
    ctx.aiResult.reply = ctx._inertialContinuation.mergePrefix(ctx._inertialCarryover, ctx.aiResult.reply);
    ctx.lastResult = ctx.aiResult;
    ctx._inertialCarryover = '';
  }

  // Hook: PostResponse — notify hooks after AI response
  if (ctx.hookSys) {
    try {
      await ctx.hookSys.trigger('PostResponse', {
        reply: ctx.aiResult.reply,
        iteration: ctx.iteration
      });
    } catch {
      /* non-critical */
    }
  }

  // Feed AI text to loop detector for chanting detection
  if (ctx.loopDetector && ctx.aiResult.reply) {
    ctx.loopDetector.feedContent(ctx.aiResult.reply);
  }

  // 2. Parse tool calls from AI response
  // s20: the primary continuation signal is the PRESENCE of structured
  // toolUseBlocks, NOT stop_reason. Claude Code does not trust
  // stop_reason === 'tool_use'; the actual tool_use blocks in the response
  // are authoritative (see `hasStructuredToolUse` gate below). stop_reason
  // is only consulted as a secondary hint for the degraded text-parse path.
  // Text-based <tool_call> parsing is a fallback for non-native adapters.
  // [DESIGN-ARCH-191] L1 — record what THIS round spent, for the next round's
  // verdict (the decision block at the top of the loop reads it back).
  // Deliberately reads aiResult, NOT the loop-local `toolCalls`: that array is
  // rewritten later by shell rewrites and tool auto-injection (web_search /
  // scaffold / collaboration), so it is not a stable snapshot of what the MODEL
  // did. aiResult.toolUseBlocks is the model's own structured calls — final at
  // this point and semantically the right signal for "is it making progress".
  if (ctx._cotL1Cfg && ctx._cotL1Cfg.enabled && ctx.aiResult) {
    try {
      const _cotArbiter = require('../reasoning/cotArbiter');
      ctx._cotL1History.push(ctx._cotArbiter.observeRound({
        thinking: ctx.aiResult.thinking,
        thinkingBlocks: ctx.aiResult.thinkingBlocks,
        stopReason: ctx.aiResult.stopReason,
        toolCount: Array.isArray(ctx.aiResult.toolUseBlocks) ? ctx.aiResult.toolUseBlocks.length : 0
      }));
    } catch {
      /* best-effort observation */
    }
  }

  // 2. Parse tool calls from AI response — decision chain extracted to
  // services/toolUseLoop/resolveToolCalls.js (T-021 C3-P7 first slice).
  // Behavior-preserving: s20 signal semantics + breadcrumbs byte-identical.
  let toolCalls = ctx.resolveToolCalls({
    aiResult: ctx.aiResult,
    normalizedStopReason,
    isTextProtocol: ctx._isTextProtocol,
    activeAdapter: ctx._activeAdapter,
    modelLacksNativeTools: ctx._modelLacksNativeTools,
    iteration: ctx.iteration,
    parseToolCalls: ctx._parseToolCalls,
    canonicalizeToolCall: ctx._canonicalizeToolCall,
    loopBreadcrumb: ctx._loopBreadcrumb,
    forceNoTools: ctx._turnForceNoTools,
    onStrayToolCallWhenNoTools: () => {
      ctx._strayMalformedCallDropped = true;
    }
  });

  // Text-protocol calls can execute with parsed params while the adapter's
  // native history blocks remain empty placeholders. Restore those params
  // before the next chat() echoes assistant(tool_use) back to the model.
  ctx.enrichToolUseBlocksFromCalls(ctx.aiResult, toolCalls);

  // 跨轮「答案回声」断路器(重复输出统一缺口:无跨轮答案文本比对)。在工具执行 + 门级联**之前**,
  // 判断本轮答案是否复现了此前已流式过的某个答案 → 结论前早返,阻止「下一次」重复流(封顶到已流式的
  // 那一份;append-only REPL 无法回收已打印文本,故只能阻止下一次并对缓冲端发 reset)。IO-only 接线,
  // 包一层 try/catch fail-soft;门关(KHY_ANSWER_ECHO_GUARD)→ 整段跳过,逐字节回退旧多轮行为。
  try {
    if (ctx._answerEchoGuard.isEnabled(process.env) && ctx.aiResult && typeof ctx.aiResult.reply === 'string' && ctx.aiResult.reply) {
      const _echoFp = ctx._answerEchoGuard.normalize(ctx.aiResult.reply);
      // redriveCount = answers already delivered this turn. On the 2nd+ re-drive
      // the guard relaxes its Jaccard threshold so a re-worded lead-in cannot slip
      // a near-identical answer past the breaker (see answerEchoGuard.isEcho).
      if (!ctx._stopHookActive && ctx._answerEchoGuard.isSubstantive(ctx.aiResult.reply) && ctx._answerEchoGuard.isEcho(_echoFp, ctx._streamedAnswerFps, {
        redriveCount: ctx._streamedAnswerFps.length,
        // 重复输出修复:auto-web-search 复述会附加搜索引用使回答变长,基础长度比护栏
        // (1.7)会放过它;本轮曾注入 auto-web-search 时放宽到 2.5,让复述仍进入 Jaccard 判定。
        ...(ctx._autoWebSearchInjectedThisTurn ? {
          lenRatioMax: 2.5
        } : {})
      })) {
        try {
          ctx._emitStreamReset('answer-echo');
        } catch {
          /* 缓冲端回收;REPL 无害 no-op */
        }
        ctx._answerEchoFinalizing = true;
        toolCalls = [];
        ctx.aiResult.toolUseBlocks = [];
        ctx.aiResult.commands = [];
      }
      // 记录本轮 substantive 且已流式过的答案指纹,供后续轮次比对(仅在真流式过时入历史)。
      if (ctx._sawStreamedText && ctx._answerEchoGuard.isSubstantive(ctx.aiResult.reply)) {
        ctx._streamedAnswerFps.push(_echoFp);
      }
    }
  } catch {
    /* fail-soft:回声断路器绝不反噬主循环 */
  }

  // Shared finalization inputs also serve the answer-echo path, which skips all
  // tool injection, validation and nudge control flow below.
  let strippedReply = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply));
  try {
    strippedReply = ctx._replyDedup.collapseDuplicatedReply(strippedReply, process.env);
  } catch {
    /* fail-soft */
  }
  let placeholder = ctx._looksLikeProgressOnlyReply(strippedReply);
  const sanitizedUser = ctx._sanitizeSearchSourceMessage(ctx.userMessage);
  const actionTask = ctx._looksLikeActionRequest(sanitizedUser) && !ctx.userToolConstraints.disallowAllTools;
  let autoWebSearchInjected = false;
  let autoScaffoldInjected = false;
  let autoCollaborationInjected = false;
  let removedConstraintCalls = [];
  let _uphInfoRequestActive = false;
  let concludeNow = false;
  const _capMatrix = ctx.getCapabilityMatrix();
  const _capCtx = () => ({
    iteration: ctx.iteration,
    toolCallsLen: toolCalls.length,
    isSubagent: !!ctx.effectiveChatOpts._isSubagent
  });
  if (!ctx._answerEchoFinalizing) {
    const _observabilityResult = await require('./toolUseLoopObservability').runObservabilityPath({
      CAP_SEAMS: ctx.CAP_SEAMS,
      _activatedModes: ctx._activatedModes,
      _allModifiedFiles: ctx._allModifiedFiles,
      _answerEchoFinalizing: ctx._answerEchoFinalizing,
      _answerEchoGuard: ctx._answerEchoGuard,
      get _auditFixDone() {
        return ctx._auditFixDone;
      },
      set _auditFixDone(value) {
        ctx._auditFixDone = value;
      },
      _buildConstraintRespectNudge: ctx._buildConstraintRespectNudge,
      _buildLoopEndFallbackReply: ctx._buildLoopEndFallbackReply,
      _buildNoToolCallNudge: ctx._buildNoToolCallNudge,
      _buildPlannedToolList: ctx._buildPlannedToolList,
      _buildSearchQueryCandidates: ctx._buildSearchQueryCandidates,
      _callerOnChunk: ctx._callerOnChunk,
      _capCtx,
      _capMatrix,
      get _coherenceGateRounds() {
        return ctx._coherenceGateRounds;
      },
      set _coherenceGateRounds(value) {
        ctx._coherenceGateRounds = value;
      },
      _cumulativeUsage: ctx._cumulativeUsage,
      _degenerateShellEcho: ctx._degenerateShellEcho,
      _emittedPreambleFps: ctx._emittedPreambleFps,
      _envFlagEnabled: ctx._envFlagEnabled,
      _extractDecisionPreview: ctx._extractDecisionPreview,
      _extractScaffoldSpecFromMessage: ctx._extractScaffoldSpecFromMessage,
      _filterToolCallsByIntent: ctx._filterToolCallsByIntent,
      _finalExit: ctx._finalExit,
      _formatCapRoute: ctx._formatCapRoute,
      get _goalDriftNudgeUsed() {
        return ctx._goalDriftNudgeUsed;
      },
      set _goalDriftNudgeUsed(value) {
        ctx._goalDriftNudgeUsed = value;
      },
      _harnessProfile: ctx._harnessProfile,
      _isTextProtocol: ctx._isTextProtocol,
      _keyFindings: ctx._keyFindings,
      _looksLikeActionRequest: ctx._looksLikeActionRequest,
      _looksLikeInfoSearchRequest: ctx._looksLikeInfoSearchRequest,
      _looksLikeProgressOnlyReply: ctx._looksLikeProgressOnlyReply,
      _looksLikeProjectScaffoldRequest: ctx._looksLikeProjectScaffoldRequest,
      _loopBreadcrumb: ctx._loopBreadcrumb,
      _loopFsm: ctx._loopFsm,
      _loopRunId: ctx._loopRunId,
      get _nonEditVerifyRounds() {
        return ctx._nonEditVerifyRounds;
      },
      set _nonEditVerifyRounds(value) {
        ctx._nonEditVerifyRounds = value;
      },
      _parseExecutionPlan: ctx._parseExecutionPlan,
      _parsePositiveInt: ctx._parsePositiveInt,
      _patchEmptyLocalSearchKeyword: ctx._patchEmptyLocalSearchKeyword,
      _patchEmptySearchQuery: ctx._patchEmptySearchQuery,
      _patchEmptyShellCommand: ctx._patchEmptyShellCommand,
      _pipelineConfig: ctx._pipelineConfig,
      _pipelineState: ctx._pipelineState,
      _probeChatOpts: ctx._probeChatOpts,
      _resolveAutoWebSearchMode: ctx._resolveAutoWebSearchMode,
      _rewriteShellCallsForAppLaunch: ctx._rewriteShellCallsForAppLaunch,
      _sanitizeSearchSourceMessage: ctx._sanitizeSearchSourceMessage,
      _sawStreamedText: ctx._sawStreamedText,
      _searchNecessity: ctx._searchNecessity,
      _shouldTrustStopReason: ctx._shouldTrustStopReason,
      get _stopReasonRecoveryUsed() {
        return ctx._stopReasonRecoveryUsed;
      },
      set _stopReasonRecoveryUsed(value) {
        ctx._stopReasonRecoveryUsed = value;
      },
      _stripExecutionPlan: ctx._stripExecutionPlan,
      _stripToolCalls: ctx._stripToolCalls,
      get _uphSanitizeUsed() {
        return ctx._uphSanitizeUsed;
      },
      set _uphSanitizeUsed(value) {
        ctx._uphSanitizeUsed = value;
      },
      _usageTotals: ctx._usageTotals,
      get _verificationNudgeUsed() {
        return ctx._verificationNudgeUsed;
      },
      set _verificationNudgeUsed(value) {
        ctx._verificationNudgeUsed = value;
      },
      get _verifyGateRounds() {
        return ctx._verifyGateRounds;
      },
      set _verifyGateRounds(value) {
        ctx._verifyGateRounds = value;
      },
      aiResult: ctx.aiResult,
      get autoCollaborationInjected() {
        return autoCollaborationInjected;
      },
      set autoCollaborationInjected(value) {
        autoCollaborationInjected = value;
      },
      get autoScaffoldInjected() {
        return autoScaffoldInjected;
      },
      set autoScaffoldInjected(value) {
        autoScaffoldInjected = value;
      },
      get autoWebSearchInjected() {
        return autoWebSearchInjected;
      },
      set autoWebSearchInjected(value) {
        autoWebSearchInjected = value;
      },
      chat: ctx.chat,
      conversationMessages: ctx.conversationMessages,
      currentPlanStep: ctx.currentPlanStep,
      effectiveChatOpts: ctx.effectiveChatOpts,
      emitDecision: ctx.emitDecision,
      get executionPlan() {
        return ctx.executionPlan;
      },
      set executionPlan(value) {
        ctx.executionPlan = value;
      },
      gatedInput: ctx.gatedInput,
      isComplex: ctx.isComplex,
      iteration: ctx.iteration,
      get noToolNudgeUsed() {
        return ctx.noToolNudgeUsed;
      },
      set noToolNudgeUsed(value) {
        ctx.noToolNudgeUsed = value;
      },
      normalizedStopReason,
      onControlRequest: ctx.onControlRequest,
      onExitPlanMode: ctx.onExitPlanMode,
      onKeyFinding: ctx.onKeyFinding,
      onNoToolCall: ctx.onNoToolCall,
      onPhase: ctx.onPhase,
      onPlanReady: ctx.onPlanReady,
      onToolResult: ctx.onToolResult,
      options: ctx.options,
      originalUserMessage: ctx.originalUserMessage,
      planMode: ctx.planMode,
      get removedConstraintCalls() {
        return removedConstraintCalls;
      },
      set removedConstraintCalls(value) {
        removedConstraintCalls = value;
      },
      toolCallLog: ctx.toolCallLog,
      get toolCalls() {
        return toolCalls;
      },
      set toolCalls(value) {
        toolCalls = value;
      },
      userMessage: ctx.userMessage,
      userToolConstraints: ctx.userToolConstraints
    });
    if (_observabilityResult.__loopControl === 'return') return {
      __loopControl: "return",
      value: _observabilityResult.value
    };
    if (_observabilityResult.__loopControl === 'break') return {
      __loopControl: "break"
    };
    if (_observabilityResult.__loopControl === 'continue') return {
      __loopControl: "continue"
    };
  }

  // Nudge 精简 (对标 Claude Code/DeepSeek-TUI: 无 nudge，模型不调工具即视为完成)
  // 仅保留 2 种一次性 nudge: choiceResponse + earlyEndTurn
  // 零工作且无终态结论必须先于 soft-redrive 抑制判定：长道歉也是 substantive
  // 文本，若先按「零工具=已交付」封住软门，它会同时绕过 closure 仲裁与 no-work nudge。
  // 复用 taskClosure 的终态信号，并把挑战面收窄到拒绝/虚构阻碍类零工作回复；
  // 普通创作、解释等纯文本任务即便没有完成词，也不能被当成道歉重新驱动。
  let _noWorkBlocker = null;
  try {
    _noWorkBlocker = ctx.assessFollowThrough({
      reply: strippedReply,
      toolCallCount: ctx.totalToolCalls,
      isActionTask: actionTask,
      substantiveDelivery: false
    });
  } catch {
    /* fail-soft: completion detection must not block delivery */
  }
  const _noWorkNoConclusion = ctx.totalToolCalls === 0 && actionTask && !ctx._looksConcluded(strippedReply) && (ctx._looksLikeCannedRefusal(strippedReply) || _noWorkBlocker?.pattern === 'fabricated-blocker');
  let _softRedriveSuppressed = false;
  try {
    _softRedriveSuppressed = ctx._answerEchoGuard.shouldSuppressSoftRedrive({
      streamed: ctx._sawStreamedText,
      delivered: ctx._sawStreamedText || toolCalls.length === 0 && !_noWorkNoConclusion,
      iterationToolCalls: toolCalls.length,
      reply: strippedReply,
      placeholder
    }, process.env);
    // Streaming text is not evidence of completed work. Only this no-work
    // shape may re-enter the bounded closure/no-work recovery path.
    if (_noWorkNoConclusion) _softRedriveSuppressed = false;
  } catch {
    _softRedriveSuppressed = false;
  }
  if (toolCalls.length === 0) {
    const _noToolsResult = await require('./toolUseLoopNoTools').runNoToolsPath({
      CAP_SEAMS: ctx.CAP_SEAMS,
      _DELIVERY_NUDGE_STOPWORDS: ctx._DELIVERY_NUDGE_STOPWORDS,
      _LENGTH_AUTO_CONTINUE_MAX: ctx._LENGTH_AUTO_CONTINUE_MAX,
      _UNFULFILLED_INTENT_NUDGE_MAX: ctx._UNFULFILLED_INTENT_NUDGE_MAX,
      _activatedModes: ctx._activatedModes,
      _activeAssist: ctx._activeAssist,
      _adaptiveExec: ctx._adaptiveExec,
      _allModifiedFiles: ctx._allModifiedFiles,
      _answerEchoFinalizing: ctx._answerEchoFinalizing,
      _answerEchoGuard: ctx._answerEchoGuard,
      _auditFixAnnotation: ctx._auditFixAnnotation,
      get _bareRefusalRetries() {
        return ctx._bareRefusalRetries;
      },
      set _bareRefusalRetries(value) {
        ctx._bareRefusalRetries = value;
      },
      _bareRefusalRetryMax: ctx._bareRefusalRetryMax,
      _bugSentinel: ctx._bugSentinel,
      _buildChoiceResponseNudge: ctx._buildChoiceResponseNudge,
      _buildConstraintFallbackReply: ctx._buildConstraintFallbackReply,
      _buildDeliverySummary: ctx._buildDeliverySummary,
      _buildLoopEndFallbackReply: ctx._buildLoopEndFallbackReply,
      _callerOnChunk: ctx._callerOnChunk,
      _capCtx,
      _capMatrix,
      _circuitBrokenHandled: ctx._circuitBrokenHandled,
      get _closureGuardCount() {
        return ctx._closureGuardCount;
      },
      set _closureGuardCount(value) {
        ctx._closureGuardCount = value;
      },
      get _codingVerifyNudgeUsed() {
        return ctx._codingVerifyNudgeUsed;
      },
      set _codingVerifyNudgeUsed(value) {
        ctx._codingVerifyNudgeUsed = value;
      },
      _coherenceGateExhausted: ctx._coherenceGateExhausted,
      _cotArbiter: ctx._cotArbiter,
      _cotL1Cfg: ctx._cotL1Cfg,
      _cotL1History: ctx._cotL1History,
      _cotL2Cfg: ctx._cotL2Cfg,
      _cotL3Cfg: ctx._cotL3Cfg,
      _courseMonitor: ctx._courseMonitor,
      _courseState: ctx._courseState,
      _cumulativeUsage: ctx._cumulativeUsage,
      get _deliveryConclusionNudgeUsed() {
        return ctx._deliveryConclusionNudgeUsed;
      },
      set _deliveryConclusionNudgeUsed(value) {
        ctx._deliveryConclusionNudgeUsed = value;
      },
      _emitDeliveryFinalEvent: ctx._emitDeliveryFinalEvent,
      _emitStreamReset: ctx._emitStreamReset,
      _envIntOr: ctx._envIntOr,
      get _errorCoverageNudgeUsed() {
        return ctx._errorCoverageNudgeUsed;
      },
      set _errorCoverageNudgeUsed(value) {
        ctx._errorCoverageNudgeUsed = value;
      },
      _errorEnumEnabled: ctx._errorEnumEnabled,
      _errorSignals: ctx._errorSignals,
      get _failureRecoveryNudgeUsed() {
        return ctx._failureRecoveryNudgeUsed;
      },
      set _failureRecoveryNudgeUsed(value) {
        ctx._failureRecoveryNudgeUsed = value;
      },
      _followThroughEnabled: ctx._followThroughEnabled,
      get _followThroughNudgeUsed() {
        return ctx._followThroughNudgeUsed;
      },
      set _followThroughNudgeUsed(value) {
        ctx._followThroughNudgeUsed = value;
      },
      get _forceNoToolsNext() {
        return ctx._forceNoToolsNext;
      },
      set _forceNoToolsNext(value) {
        ctx._forceNoToolsNext = value;
      },
      _fpfGuard: ctx._fpfGuard,
      _fpfState: ctx._fpfState,
      get _goalStopRedrives() {
        return ctx._goalStopRedrives;
      },
      set _goalStopRedrives(value) {
        ctx._goalStopRedrives = value;
      },
      _harnessProfile: ctx._harnessProfile,
      _inertia: ctx._inertia,
      _inertiaEvents: ctx._inertiaEvents,
      _intentCoverageEnabled: ctx._intentCoverageEnabled,
      get _intentCoverageNudgeUsed() {
        return ctx._intentCoverageNudgeUsed;
      },
      set _intentCoverageNudgeUsed(value) {
        ctx._intentCoverageNudgeUsed = value;
      },
      _intentFrame: ctx._intentFrame,
      _intentPathRedosGuard: ctx._intentPathRedosGuard,
      _jEnd: ctx._jEnd,
      get _kickoffGuardCount() {
        return ctx._kickoffGuardCount;
      },
      set _kickoffGuardCount(value) {
        ctx._kickoffGuardCount = value;
      },
      _lastCapabilityRoute: ctx._lastCapabilityRoute,
      get _lastClosureSig() {
        return ctx._lastClosureSig;
      },
      set _lastClosureSig(value) {
        ctx._lastClosureSig = value;
      },
      get _lastGoalStopSig() {
        return ctx._lastGoalStopSig;
      },
      set _lastGoalStopSig(value) {
        ctx._lastGoalStopSig = value;
      },
      get _lastKickoffSig() {
        return ctx._lastKickoffSig;
      },
      set _lastKickoffSig(value) {
        ctx._lastKickoffSig = value;
      },
      get _lastRefusalSig() {
        return ctx._lastRefusalSig;
      },
      set _lastRefusalSig(value) {
        ctx._lastRefusalSig = value;
      },
      _lengthAutoContinueEnabled: ctx._lengthAutoContinueEnabled,
      get _lengthAutoContinueUsed() {
        return ctx._lengthAutoContinueUsed;
      },
      set _lengthAutoContinueUsed(value) {
        ctx._lengthAutoContinueUsed = value;
      },
      _lengthRecoveryExhausted: ctx._lengthRecoveryExhausted,
      _looksConcluded: ctx._looksConcluded,
      _looksLikeCannedRefusal: ctx._looksLikeCannedRefusal,
      _looksLikeChoiceResponse: ctx._looksLikeChoiceResponse,
      _looksLikeDeliveryConclusion: ctx._looksLikeDeliveryConclusion,
      _looksLikeProgressOnlyReply: ctx._looksLikeProgressOnlyReply,
      _looksLikeToolOutputEcho: ctx._looksLikeToolOutputEcho,
      _loopBreadcrumb: ctx._loopBreadcrumb,
      _loopFsm: ctx._loopFsm,
      _mergeAntiHallucinationNote: ctx._mergeAntiHallucinationNote,
      _noWorkNoConclusion,
      _promptRound: ctx._promptRound,
      get _pseudoRefusalNudgeUsed() {
        return ctx._pseudoRefusalNudgeUsed;
      },
      set _pseudoRefusalNudgeUsed(value) {
        ctx._pseudoRefusalNudgeUsed = value;
      },
      _recoveryDelayMs: ctx._recoveryDelayMs,
      _reflectState: ctx._reflectState,
      _refusalStatesConcreteReason: ctx._refusalStatesConcreteReason,
      _repetitionHandled,
      _replyDedup: ctx._replyDedup,
      _replyIsUnsynthesizedListing: ctx._replyIsUnsynthesizedListing,
      _responseDebounce: ctx._responseDebounce,
      _resultGuard: ctx._resultGuard,
      get _resultGuardNoticeUsed() {
        return ctx._resultGuardNoticeUsed;
      },
      set _resultGuardNoticeUsed(value) {
        ctx._resultGuardNoticeUsed = value;
      },
      _sawStreamedText: ctx._sawStreamedText,
      _serializeCapRoute: ctx._serializeCapRoute,
      _shortStopContinuation: ctx._shortStopContinuation,
      get _shortStopContinuationUsed() {
        return ctx._shortStopContinuationUsed;
      },
      set _shortStopContinuationUsed(value) {
        ctx._shortStopContinuationUsed = value;
      },
      _softRedriveSuppressed,
      get _stopHookActive() {
        return ctx._stopHookActive;
      },
      set _stopHookActive(value) {
        ctx._stopHookActive = value;
      },
      _streamedAnswerFps: ctx._streamedAnswerFps,
      _stripExecutionPlan: ctx._stripExecutionPlan,
      _stripToolCalls: ctx._stripToolCalls,
      get _summaryAssistUsed() {
        return ctx._summaryAssistUsed;
      },
      set _summaryAssistUsed(value) {
        ctx._summaryAssistUsed = value;
      },
      get _summaryFallbackUsed() {
        return ctx._summaryFallbackUsed;
      },
      set _summaryFallbackUsed(value) {
        ctx._summaryFallbackUsed = value;
      },
      _syntheticLayer: ctx._syntheticLayer,
      _taskClosureGate: ctx._taskClosureGate,
      get _taskClosurePartialNote() {
        return ctx._taskClosurePartialNote;
      },
      set _taskClosurePartialNote(value) {
        ctx._taskClosurePartialNote = value;
      },
      get _unfulfilledIntentNudges() {
        return ctx._unfulfilledIntentNudges;
      },
      set _unfulfilledIntentNudges(value) {
        ctx._unfulfilledIntentNudges = value;
      },
      _uphInfoRequestActive,
      _usageTotals: ctx._usageTotals,
      _verifyGateExhausted: ctx._verifyGateExhausted,
      actionTask,
      aiResult: ctx.aiResult,
      assessErrorCoverage: ctx.assessErrorCoverage,
      assessFollowThrough: ctx.assessFollowThrough,
      assessIntentCoverage: ctx.assessIntentCoverage,
      buildErrorCoverageNudge: ctx.buildErrorCoverageNudge,
      buildFollowThroughNudge: ctx.buildFollowThroughNudge,
      buildIntentCoverageNudge: ctx.buildIntentCoverageNudge,
      get concludeNow() {
        return concludeNow;
      },
      set concludeNow(value) {
        concludeNow = value;
      },
      conversationMessages: ctx.conversationMessages,
      currentPlanStep: ctx.currentPlanStep,
      diagTraceId: ctx.diagTraceId,
      diagnostics: ctx.diagnostics,
      effectiveChatOpts: ctx.effectiveChatOpts,
      endsWithUnfulfilledIntent: ctx.endsWithUnfulfilledIntent,
      executionPlan: ctx.executionPlan,
      extractToolFailureReason: ctx.extractToolFailureReason,
      hookSys: ctx.hookSys,
      iteration: ctx.iteration,
      get noToolNudgeUsed() {
        return ctx.noToolNudgeUsed;
      },
      set noToolNudgeUsed(value) {
        ctx.noToolNudgeUsed = value;
      },
      normalizedStopReason,
      onNoToolCall: ctx.onNoToolCall,
      onPlanProgress: ctx.onPlanProgress,
      onToolResult: ctx.onToolResult,
      options: ctx.options,
      originalUserMessage: ctx.originalUserMessage,
      get placeholder() {
        return placeholder;
      },
      set placeholder(value) {
        placeholder = value;
      },
      removedConstraintCalls,
      requestId: ctx.requestId,
      sanitizedUser,
      get strippedReply() {
        return strippedReply;
      },
      set strippedReply(value) {
        strippedReply = value;
      },
      toolCallLog: ctx.toolCallLog,
      toolCalls,
      totalToolCalls: ctx.totalToolCalls,
      traceAudit: ctx.traceAudit,
      traceSessionId: ctx.traceSessionId,
      userMessage: ctx.userMessage,
      userToolConstraints: ctx.userToolConstraints
    });
    if (_noToolsResult.__loopControl === 'return') return {
      __loopControl: "return",
      value: _noToolsResult.value
    };
    if (_noToolsResult.__loopControl === 'break') return {
      __loopControl: "break"
    };
    if (_noToolsResult.__loopControl === 'continue') return {
      __loopControl: "continue"
    };
  }

  // 3a. Preflight permission batch check (first iteration, 2+ tools)
  ctx._loopBreadcrumb('tool-exec-preflight', {
    iteration: ctx.iteration,
    tools: toolCalls.length
  });
  if ((!ctx.preflightApproved || ctx.options?.collaboration?.enabled) && toolCalls.length >= 2 && process.env.KHY_PREFLIGHT !== 'false' && !ctx.preflightApproved) {
    try {
      const {
        runPreflight
      } = require('../preflightPermission');
      // Pass the host channel: under the Ink TUI (onControlRequest present) the
      // classic raw-mode batch dialog is skipped and approval is handled per-tool
      // via the Ink PermissionsPrompt, avoiding cooked-mode terminal corruption.
      const pfResult = await runPreflight(toolCalls, {
        onControlRequest: ctx.onControlRequest,
        collaboration: ctx.options?.collaboration,
        broker: ctx.options?.approvalBroker,
        onCollaborationEvent: ctx.options?.onCollaborationEvent
      });
      ctx.preflightApproved = pfResult.approved;

      // Set preflight context in toolCalling so individual requestPermission() checks it
      try {
        const toolCalling = require('./toolCalling');
        if (!ctx.options?.collaboration?.enabled) toolCalling.setPreflightContext(ctx.preflightApproved);
      } catch {
        /* non-critical */
      }

      // All-denied is fatal only for the model's own calls: self-injected ones (auto-web-search / scaffold / collaboration) failing approval is not the user's request failing, and headless runs have no approver at all — fall through and let the model answer, the per-tool denial still lands in the log.
      if (pfResult.denied.size > 0 && pfResult.approved.size === 0 && !(autoWebSearchInjected || autoScaffoldInjected || autoCollaborationInjected)) {
        return {
          __loopControl: "return",
          value: ctx._finalExit('preflight-all-denied', false, {
            finalResponse: ctx._stripToolCalls(ctx.aiResult.reply) + `\n\n${ctx.chalk.yellow('⚠ All tools denied in preflight check, stopping.')}`,
            toolCallLog: ctx.toolCallLog,
            iterations: ctx.iteration,
            provider: ctx.aiResult.provider,
            stopped: true
          })
        };
      }
    } catch {
      /* preflight not available — continue with individual approval */
    }
  }

  // 4. Execute tool calls — parallel for concurrency-safe, sequential for rest
  if (ctx._loopFsm) {
    ctx._loopFsm.fire('tools_found', {
      iteration: ctx.iteration,
      count: toolCalls.length
    });
  }
  ctx._loopBreadcrumb('tool-exec-start', {
    iteration: ctx.iteration,
    count: toolCalls.length
  });

  // ── Feature-gated ToolExecutionEngine (Phase 4B) ──
  // When KHY_USE_EXEC_ENGINE=true, delegate to the unified engine.
  // The engine handles: classification, dedup, hooks, loop detection,
  // shell safety, platform rewrite, recovery, diagnostics — all 13 stages.
  const {
    isEngineEnabled,
    ToolExecutionEngine
  } = require('./toolExecutionEngine');
  if (isEngineEnabled()) {
    const _engineResult = await require('./toolUseLoopEngine').runEnginePath({
      DEDUP_READ_ONLY_TOOLS: ctx.DEDUP_READ_ONLY_TOOLS,
      ToolExecutionEngine,
      _agentParentConversation: ctx._agentParentConversation,
      _annotateInterruptTimeout: ctx._annotateInterruptTimeout,
      _buildToolInterruptPlan: ctx._buildToolInterruptPlan,
      _captureWriteFileDiffContext: ctx._captureWriteFileDiffContext,
      get _circuitBroken() {
        return ctx._circuitBroken;
      },
      set _circuitBroken(value) {
        ctx._circuitBroken = value;
      },
      _crossTurnSteer: ctx._crossTurnSteer,
      _execApproval: ctx._execApproval,
      _executionParams: ctx._executionParams,
      _fileContentHash: ctx._fileContentHash,
      _finalExit: ctx._finalExit,
      _finalizeWriteDiff: ctx._finalizeWriteDiff,
      _getLinuxCommandHint: ctx._getLinuxCommandHint,
      _getWindowsCommandHint: ctx._getWindowsCommandHint,
      _handleDenyFallback: ctx._handleDenyFallback,
      _harnessProfile: ctx._harnessProfile,
      get _hookStopReason() {
        return ctx._hookStopReason;
      },
      set _hookStopReason(value) {
        ctx._hookStopReason = value;
      },
      get _hookStopRequested() {
        return ctx._hookStopRequested;
      },
      set _hookStopRequested(value) {
        ctx._hookStopRequested = value;
      },
      _isFailedToolResult: ctx._isFailedToolResult,
      _isObservationCall: ctx._isObservationCall,
      _loopBreadcrumb: ctx._loopBreadcrumb,
      _matchToolCallToStep: ctx._matchToolCallToStep,
      _matchesShellDispatchName: ctx._matchesShellDispatchName,
      _onToolCallOnce: ctx._onToolCallOnce,
      _proactivePlatformRewrite: ctx._proactivePlatformRewrite,
      _recentToolSigs: ctx._recentToolSigs,
      _recoverOpenAppAfterShellFailure: ctx._recoverOpenAppAfterShellFailure,
      _recoverWebSearchAfterShellFailure: ctx._recoverWebSearchAfterShellFailure,
      _resolveExecApproval: ctx._resolveExecApproval,
      _streamingExec: ctx._streamingExec,
      _stripToolCalls: ctx._stripToolCalls,
      _toolAbortSig: ctx._toolAbortSig,
      _turn: ctx._turn,
      _turnId: ctx._turnId,
      aiResult: ctx.aiResult,
      analyzeCommand: ctx.analyzeCommand,
      chalk: ctx.chalk,
      chatOpts: ctx.chatOpts,
      conversationMessages: ctx.conversationMessages,
      crossTurnRepeatDecision: ctx.crossTurnRepeatDecision,
      get currentPlanStep() {
        return ctx.currentPlanStep;
      },
      set currentPlanStep(value) {
        ctx.currentPlanStep = value;
      },
      diagTraceId: ctx.diagTraceId,
      diagnostics: ctx.diagnostics,
      effectiveChatOpts: ctx.effectiveChatOpts,
      executedCallKeys: ctx.executedCallKeys,
      executionPlan: ctx.executionPlan,
      fileReadHashes: ctx.fileReadHashes,
      fs: ctx.fs,
      hookSys: ctx.hookSys,
      interruptSignal: ctx.interruptSignal,
      isEngineEnabled,
      iteration: ctx.iteration,
      get lastActivityTime() {
        return ctx.lastActivityTime;
      },
      set lastActivityTime(value) {
        ctx.lastActivityTime = value;
      },
      loopDetector: ctx.loopDetector,
      onControlRequest: ctx.onControlRequest,
      onIteration: ctx.onIteration,
      onParallelBatch: ctx.onParallelBatch,
      onPlanProgress: ctx.onPlanProgress,
      onToolCall: ctx.onToolCall,
      onToolResult: ctx.onToolResult,
      options: ctx.options,
      originalUserMessage: ctx.originalUserMessage,
      parentAbort: ctx.parentAbort,
      path: ctx.path,
      requestId: ctx.requestId,
      toolCallLog: ctx.toolCallLog,
      toolCalls,
      toolResults: ctx.toolResults,
      get totalToolCalls() {
        return ctx.totalToolCalls;
      },
      set totalToolCalls(value) {
        ctx.totalToolCalls = value;
      },
      traceAudit: ctx.traceAudit,
      traceSessionId: ctx.traceSessionId,
      userMessage: ctx.userMessage
    });
    if (_engineResult.__loopControl === 'return') return {
      __loopControl: "return",
      value: _engineResult.value
    };
    if (_engineResult.__loopControl === 'break') return {
      __loopControl: "break"
    };
    if (_engineResult.__loopControl === 'continue') return {
      __loopControl: "continue"
    };
  } else {
    const _inlineResult = await require('./toolUseLoopInline').runInlineToolPath({
  get DEDUP_READ_ONLY_TOOLS() {
    return ctx.DEDUP_READ_ONLY_TOOLS;
  },
  get _agentParentConversation() {
    return ctx._agentParentConversation;
  },
  get _annotateInterruptTimeout() {
    return ctx._annotateInterruptTimeout;
  },
  get _buildToolInterruptPlan() {
    return ctx._buildToolInterruptPlan;
  },
  get _captureWriteFileDiffContext() {
    return ctx._captureWriteFileDiffContext;
  },
  get _circuitBroken() {
    return ctx._circuitBroken;
  },
  set _circuitBroken(value) {
    ctx._circuitBroken = value;
  },
  get _crossTurnSteer() {
    return ctx._crossTurnSteer;
  },
  get _execApproval() {
    return ctx._execApproval;
  },
  get _executionParams() {
    return ctx._executionParams;
  },
  get _fileContentHash() {
    return ctx._fileContentHash;
  },
  get _finalExit() {
    return ctx._finalExit;
  },
  get _finalizeWriteDiff() {
    return ctx._finalizeWriteDiff;
  },
  get _getLinuxCommandHint() {
    return ctx._getLinuxCommandHint;
  },
  get _getWindowsCommandHint() {
    return ctx._getWindowsCommandHint;
  },
  get _handleDenyFallback() {
    return ctx._handleDenyFallback;
  },
  get _harnessProfile() {
    return ctx._harnessProfile;
  },
  get _hookStopReason() {
    return ctx._hookStopReason;
  },
  set _hookStopReason(value) {
    ctx._hookStopReason = value;
  },
  get _hookStopRequested() {
    return ctx._hookStopRequested;
  },
  set _hookStopRequested(value) {
    ctx._hookStopRequested = value;
  },
  get _isFailedToolResult() {
    return ctx._isFailedToolResult;
  },
  get _isObservationCall() {
    return ctx._isObservationCall;
  },
  get _loopBreadcrumb() {
    return ctx._loopBreadcrumb;
  },
  get _matchToolCallToStep() {
    return ctx._matchToolCallToStep;
  },
  get _matchesShellDispatchName() {
    return ctx._matchesShellDispatchName;
  },
  get _onToolCallOnce() {
    return ctx._onToolCallOnce;
  },
  get _proactivePlatformRewrite() {
    return ctx._proactivePlatformRewrite;
  },
  get _recentToolSigs() {
    return ctx._recentToolSigs;
  },
  get _recoverOpenAppAfterShellFailure() {
    return ctx._recoverOpenAppAfterShellFailure;
  },
  get _recoverWebSearchAfterShellFailure() {
    return ctx._recoverWebSearchAfterShellFailure;
  },
  get _resolveExecApproval() {
    return ctx._resolveExecApproval;
  },
  get _streamingExec() {
    return ctx._streamingExec;
  },
  get _stripToolCalls() {
    return ctx._stripToolCalls;
  },
  get _toolAbortSig() {
    return ctx._toolAbortSig;
  },
  get _turn() {
    return ctx._turn;
  },
  get _turnId() {
    return ctx._turnId;
  },
  get aiResult() {
    return ctx.aiResult;
  },
  get analyzeCommand() {
    return ctx.analyzeCommand;
  },
  get chalk() {
    return ctx.chalk;
  },
  get chatOpts() {
    return ctx.chatOpts;
  },
  get conversationMessages() {
    return ctx.conversationMessages;
  },
  get crossTurnRepeatDecision() {
    return ctx.crossTurnRepeatDecision;
  },
  get currentMessage() {
    return ctx.currentMessage;
  },
  set currentMessage(value) {
    ctx.currentMessage = value;
  },
  get currentPlanStep() {
    return ctx.currentPlanStep;
  },
  set currentPlanStep(value) {
    ctx.currentPlanStep = value;
  },
  get diagTraceId() {
    return ctx.diagTraceId;
  },
  get diagnostics() {
    return ctx.diagnostics;
  },
  get effectiveChatOpts() {
    return ctx.effectiveChatOpts;
  },
  get executedCallKeys() {
    return ctx.executedCallKeys;
  },
  get executionPlan() {
    return ctx.executionPlan;
  },
  get fileReadHashes() {
    return ctx.fileReadHashes;
  },
  get fs() {
    return ctx.fs;
  },
  get hookSys() {
    return ctx.hookSys;
  },
  get interruptSignal() {
    return ctx.interruptSignal;
  },
  get iteration() {
    return ctx.iteration;
  },
  get lastActivityTime() {
    return ctx.lastActivityTime;
  },
  set lastActivityTime(value) {
    ctx.lastActivityTime = value;
  },
  get loopDetector() {
    return ctx.loopDetector;
  },
  get onControlRequest() {
    return ctx.onControlRequest;
  },
  get onIteration() {
    return ctx.onIteration;
  },
  get onParallelBatch() {
    return ctx.onParallelBatch;
  },
  get onPlanProgress() {
    return ctx.onPlanProgress;
  },
  get onToolCall() {
    return ctx.onToolCall;
  },
  get onToolResult() {
    return ctx.onToolResult;
  },
  get options() {
    return ctx.options;
  },
  get originalUserMessage() {
    return ctx.originalUserMessage;
  },
  get parentAbort() {
    return ctx.parentAbort;
  },
  get path() {
    return ctx.path;
  },
  get requestId() {
    return ctx.requestId;
  },
  get toolCallLog() {
    return ctx.toolCallLog;
  },
  get toolCalls() {
    return toolCalls;
  },
  get toolResults() {
    return ctx.toolResults;
  },
  get totalToolCalls() {
    return ctx.totalToolCalls;
  },
  set totalToolCalls(value) {
    ctx.totalToolCalls = value;
  },
  get traceAudit() {
    return ctx.traceAudit;
  },
  get traceSessionId() {
    return ctx.traceSessionId;
  },
  get userMessage() {
    return ctx.userMessage;
  }
});
    if (_inlineResult.__loopControl === 'return') return {
      __loopControl: 'return',
      value: _inlineResult.value,
    };
    if (_inlineResult.__loopControl === 'break') return { __loopControl: 'break' };
    if (_inlineResult.__loopControl === 'continue') return { __loopControl: 'continue' };
  } // end else (original inline execution)
  ctx._loopBreadcrumb('tool-exec-done', {
    iteration: ctx.iteration,
    results: ctx.toolResults.length
  });
  await require('./loop/interaction').resolveInteractiveQuestions(ctx.toolResults, {
    onControlRequest: ctx.onControlRequest,
    env: process.env,
    originalUserMessage: ctx.originalUserMessage,
    intentFrame: ctx._intentFrame,
    parentAbort: ctx.parentAbort,
    collaboration: ctx.options?.collaboration,
    onSettled: () => {
      ctx.lastActivityTime = Date.now();
    }
  });

  // 5. Build follow-up message with tool results.
  // Text protocol (weak-local): feed results back as a PLAIN-TEXT turn the
  // model can read; no structured Anthropic blocks (the local adapter does not
  // consume them), so the synthetic tool_use pairing below is naturally
  // skipped. Native protocol: the existing structured builder, unchanged.
  const toolResultMsg = ctx._isTextProtocol ? ctx._activeAdapter.formatToolResults(ctx.toolResults, {
    maxLen: 2000
  }) : ctx._buildToolResultMessage(ctx.toolResults);
  ctx.currentMessage = toolResultMsg.text;
  // Consecutive identical-call reminder (loop-level, complements per-call
  // dedup): after N rounds of the same tool + same params, append a system
  // reminder with the previous result so the model answers instead of
  // re-calling. fail-soft — the reminder must never break the result feed.
  try {
    const _repeatReminder = ctx._trackRepeatedCallStreak(ctx._repeatCallStreak, ctx.toolResults);
    if (_repeatReminder) {
      ctx.currentMessage += '\n\n' + _repeatReminder;
    }
  } catch {
    /* fail-soft */
  }
  // ── Auto-escalation counters (task #6): fold this round's tool outcomes
  // into the per-tool consecutive-failure / param-correction counters (tool
  // activity also breaks any empty-reply streak). Recording only — the
  // evaluation runs after the failure-pattern analysis below. Placed beside
  // checkpoint B without touching its injection logic. No-op when null.
  if (ctx._escalationState) {
    try {
      for (const _escTr of ctx.toolResults) {
        ctx._escalationState.recordToolResult(_escTr && _escTr.tool, _escTr && _escTr.result);
      }
    } catch {
      /* fail-soft */
    }
  }
  // ── Small-model pipeline checkpoint B: post-step self-check injection ──
  // All three execution paths (engine / parallel / sequential) update
  // executionPlan step status above and converge here where the next-turn
  // message is rebuilt — append AFTER the base rebuild so the checkpoint
  // survives. Per-step dedup via the tracker (same step + same phase injects
  // once); flag off / config disabled → zero behavior change.
  if (ctx._pipelineConfig && ctx._pipelineConfig.enabled && ctx.executionPlan && Array.isArray(ctx.executionPlan.steps) && ctx.executionPlan.steps.length > 0) {
    try {
      const _po = require('../pipelineOrchestrator');
      // Self-check failure signal for the escalation hook (task #6 reads
      // _pipelineState.selfCheckFailures): count of plan steps marked failed.
      ctx._pipelineState.selfCheckFailures = ctx.executionPlan.steps.filter(s => s && s.status === 'failed').length;
      const _doneStep = ctx.currentPlanStep - 1; // 0-based index of last completed step
      if (_doneStep >= 0 && ctx._pipelineState.tracker && !ctx._pipelineState.tracker.wasInjected('PHASE_SELF_CHECK', _doneStep) && _po.shouldInjectCheckpoint(ctx._pipelineConfig, 'PHASE_SELF_CHECK', _doneStep, ctx.iteration)) {
        const _ckMsg = _po.buildCheckpointMessage('PHASE_SELF_CHECK', {
          steps: ctx.executionPlan.steps,
          currentStep: _doneStep
        }, {
          tier: ctx._pipelineConfig.tier
        });
        if (_ckMsg) {
          ctx._pipelineState.tracker.markInjected('PHASE_SELF_CHECK', _doneStep);
          ctx.currentMessage += '\n\n' + _ckMsg;
          ctx._loopBreadcrumb('small-model-pipeline', {
            checkpoint: 'PHASE_SELF_CHECK',
            step: _doneStep + 1,
            total: ctx.executionPlan.steps.length,
            iteration: ctx.iteration
          });
        }
      }
    } catch {
      /* fail-soft: checkpoint injection never blocks the result feed */
    }
  }
  // 自我动作认领:若本批(或粘性窗口内的近批)含 khyos 亲自执行的删除/覆盖/写入动作,
  // 在结果回灌下一轮**之前**附加一段 [SYSTEM:] 指令,要求模型认领自己刚做的动作、不要把
  // 结果甩给「可能之前已经被清理过」这类模糊外因(因果自相矛盾)。display 路径会剥掉
  // [SYSTEM:](见 systemPromptLeak)故对用户不可见。fail-soft、零假阳性(纯只读批次无指令)。
  if (ctx._actionAttribution && ctx._attributionState) {
    try {
      const _attr = ctx._actionAttribution.recordToolBatch(ctx._attributionState, ctx.toolResults, {
        options: ctx.effectiveChatOpts
      });
      if (_attr && _attr.directive) {
        ctx.currentMessage += '\n\n' + _attr.directive;
      }
    } catch {
      /* fail-soft:认领引导异常不影响主回灌 */
    }
  }
  // Pass structured tool_result data for native API adapters (Claude/OpenAI)
  ctx.effectiveChatOpts._pendingToolResults = toolResultMsg.structuredToolResults || null;
  // Batch payload for the NEXT chat() call only — held on the turn state (see
  // loop/turnState.js) rather than on effectiveChatOpts, which every
  // iteration spreads into chat() and nothing ever cleared.
  ctx._turn.structuredBlocks = toolResultMsg.structuredBlocks || null;
  ctx._turn.followUpKind = 'tool_result';
  // Pass assistant's tool_use blocks so ai.js can build proper structured assistant message.
  // When tools were auto-injected (no native tool_use from model), synthesize matching
  // tool_use blocks so the API sees proper assistant(tool_use) → user(tool_result) pairing.
  // Echo back the model's signed thinking blocks so extended thinking stays
  // continuous across tool rounds (Anthropic requires them in the assistant turn).
  // Empty/absent for non-thinking models → no change downstream.
  if (Array.isArray(ctx.aiResult.thinkingBlocks) && ctx.aiResult.thinkingBlocks.length > 0) {
    ctx._turn.assistantThinkingBlocks = ctx.aiResult.thinkingBlocks;
  }
  if (Array.isArray(ctx.aiResult.toolUseBlocks) && ctx.aiResult.toolUseBlocks.length > 0) {
    ctx._turn.assistantToolUseBlocks = ctx.aiResult.toolUseBlocks;
  } else if (toolResultMsg.structuredToolResults && toolResultMsg.structuredToolResults.length > 0) {
    // Auto-injected tools (web_search, scaffold, etc.) — no native tool_use blocks from model.
    // Synthesize tool_use blocks to satisfy API pairing requirements.
    ctx._turn.assistantToolUseBlocks = toolResultMsg.structuredToolResults.map(tr => ({
      type: 'tool_use',
      id: tr.tool_use_id,
      name: tr.tool,
      input: {}
    }));
  }

  // ── Circuit breaker tripped: force a tools-free closing turn ──────────
  // The hard backstop fired. Instead of re-inviting the model with tools on
  // offer (a weak model just emits filler + more doomed calls — "绕圈子"),
  // arm a one-shot tools-free turn and replace the "call the next tool"
  // continuation with a terminal instruction. If it already fired once this
  // loop and tripped again, the model never converges → bail with salvage.
  // (T-012 第二步:判定与文案构造抽至 loop/circuitBreaker.js;此处只留状态
  // 翻转、message 装配与 continue 控制流。)
  if (ctx._circuitBroken) {
    if (ctx._circuitBrokenHandled) {
      return {
        __loopControl: "return",
        value: ctx._buildCircuitBreakerBailResult({
          lastResult: ctx.lastResult,
          toolCallLog: ctx.toolCallLog,
          iteration: ctx.iteration
        })
      };
    }
    ctx._circuitBrokenHandled = true;
    ctx._circuitBroken = false;
    ctx._forceNoToolsNext = true; // next chat() turn suppresses function-calling
    ctx.currentMessage += ctx._buildCircuitBreakerArmText();
    ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);
    if (ctx.aiResult.reply) {
      ctx.conversationMessages.push({
        role: 'assistant',
        content: ctx.aiResult.reply
      });
    }
    ctx.conversationMessages.push({
      role: 'user',
      content: ctx.currentMessage
    });
    return {
      __loopControl: "continue"
    };
  }

  // ── 关键节点主动汇报（确定性半）：测试结果 ─────────────────────────
  // 工具结果里若包含测试运行器输出（jest/vitest/pytest/go/cargo/mocha/
  // node:test），解析出通过/失败数与失败用例并发给消费者渲染。独立于续接信号，
  // 故放在 KHY_LOOP_CONTINUATION 块之外；子 agent 抑制。
  // 测试发现解析一次,既喂关键节点汇报(onKeyFinding),又喂开发过程在途纠偏的回归基线。
  const _testFindings = [];
  // T-012:三个执行中提示收敛进 _turn(LoopTurnState),每轮重置(对应旧块级三行声明)。
  ctx._turn.resetRoundHints();
  if (ctx._keyFindings && !ctx.effectiveChatOpts._isSubagent) {
    try {
      for (const tr of ctx.toolResults) {
        const finding = ctx._keyFindings.detectTestOutcome(tr.tool, tr.params, tr.result, process.env);
        if (finding) {
          _testFindings.push(finding);
          if (typeof ctx.onKeyFinding === 'function') {
            ctx.onKeyFinding(finding);
          }
        }
      }
    } catch (e) {
      ctx._tripwire(e, 'loop.keyFindings.detectTest'); /* best-effort, never blocks */
    }
  }

  // ── 开发过程在途纠偏：主动监听开发轨迹,跑偏酿成大错前及早提示修正航向 ──────────
  // 把本轮工具结果与测试发现折叠进轨迹状态,评估是否跑偏;命中则在工具边界注入一段
  // 「航向提示」上下文参考(可采用/改写/忽略),避免任务收尾才发现方向错被迫大改。
  if (ctx._courseState && ctx._courseMonitor) {
    try {
      ctx._courseMonitor.recordIteration(ctx._courseState, {
        toolResults: ctx.toolResults,
        testFindings: _testFindings
      }, process.env);
      const _course = ctx._courseMonitor.assess(ctx._courseState, process.env);
      if (_course.drift && _course.directive) {
        if (typeof ctx.onKeyFinding === 'function') {
          ctx.onKeyFinding({
            kind: 'course_correction',
            signals: _course.signals,
            message: _course.directive
          });
        }
        // 注入待下方续接块统一发出(仅原生协议;文本协议弱模型不依赖主动取用)。
        if (!ctx._isTextProtocol) {
          ctx._turn.courseHint = _course.directive;
        }
      }
    } catch (e) {
      ctx._tripwire(e, 'loop.courseMonitor'); /* 纠偏 fail-soft,绝不阻断循环 */
    }
  }

  // ── 边做边想:执行中拿新过程/结果对照最初设想,偏离则提示就地修订(而非按原计划硬推)──
  // 把本轮模型文本(捕计划/判反思)与工具结果折叠进反思状态;命中则在工具边界注入一段
  // 「边做边想」上下文参考(可采用/改写/忽略),与开发纠偏同一非侵入哲学。
  if (ctx._reflectState && ctx._adaptiveExec) {
    try {
      ctx._adaptiveExec.recordStep(ctx._reflectState, {
        assistantText: ctx.aiResult && ctx.aiResult.reply,
        toolResults: ctx.toolResults
      }, process.env);
      const _reflect = ctx._adaptiveExec.assess(ctx._reflectState, process.env);
      if (_reflect.adjust && _reflect.directive) {
        if (typeof ctx.onKeyFinding === 'function') {
          ctx.onKeyFinding({
            kind: 'adaptive_reflection',
            signals: _reflect.signals,
            message: _reflect.directive
          });
        }
        if (!ctx._isTextProtocol) {
          ctx._turn.reflectHint = _reflect.directive;
        }
      }
    } catch (e) {
      ctx._tripwire(e, 'loop.adaptiveExec'); /* 反思 fail-soft,绝不阻断循环 */
    }
  }

  // ── 防 bug 误判:复现先行守卫(强档非绑定提示;弱档硬拦在 harness 收口)──────────
  // bugfix 意图下监听是否有"红色复现":改了源码"修 bug"却从无任何失败(红)测试,很可能
  // 在修一个并不存在的 bug、把正确代码改坏。命中则注入一段「复现先行提示」上下文参考。
  if (ctx._fpfState && ctx._fpfGuard) {
    try {
      ctx._fpfGuard.recordIteration(ctx._fpfState, {
        toolResults: ctx.toolResults,
        testFindings: _testFindings
      }, process.env);
      const _fpf = ctx._fpfGuard.assess(ctx._fpfState, process.env);
      if (_fpf.caution && _fpf.directive) {
        if (typeof ctx.onKeyFinding === 'function') {
          ctx.onKeyFinding({
            kind: 'false_positive_fix_caution',
            signals: _fpf.signals,
            message: _fpf.directive
          });
        }
        // 仅原生协议注入(文本协议弱模型不依赖主动取用);弱档真正的硬拦在 harness finalize。
        if (!ctx._isTextProtocol) {
          ctx._turn.fpfHint = _fpf.directive;
        }
      }
    } catch (e) {
      ctx._tripwire(e, 'loop.fpfGuard'); /* 守卫 fail-soft,绝不阻断循环 */
    }
  }

  // ── 续接信号：驱动模型继续执行而非停下 ──────────────────────────
  // 对标 CC: 工具结果后附加明确的续接指令，防止模型误认为任务已完成。
  // 开关 KHY_LOOP_CONTINUATION（默认开）：置 0/false/off 可关闭该注入，
  // 避免在用户看来像“凭空冒出的系统继续指令”。
  if (!ctx.budget.depleted && ctx._envFlagEnabled(process.env.KHY_LOOP_CONTINUATION, true)) {
    const remaining = ctx.budget.max - ctx.budget.used;
    // Inject platform reminder if any shell command failed (model may have used wrong-OS commands)
    const _hadShellFailure = ctx.toolResults.some(tr => /^(shell_command|shellcommand|shellCommand|bash|powershell|cmd|pwsh)$/i.test(tr.tool) && tr.result && !tr.result.success);
    const _platformReminder = _hadShellFailure ? process.platform === 'win32' ? ' 注意：当前系统是 Windows (cmd.exe)，请使用 Windows 命令语法（dir/type/copy/move/del/findstr/where），不要使用 bash 语法。' : ' 注意：当前系统是 Linux/macOS (bash)，请使用 Unix 命令语法（ls/cat/cp/mv/rm/grep/which），不要使用 Windows 语法。' : '';
    const continuationSignal = `[SYSTEM: Tool results above. Continue the task: if done, give final summary; if not, call the next tool. Remaining iterations: ${remaining}${_platformReminder}]`;
    // 重复输出修复(P2):上一轮已有流式文本时,提醒模型搜索结果若与已有回答一致则无需重复,
    // 只补充新增信息——防止模型把已流式答案基于搜索结果复述一遍。
    const _dedupHint = ctx._sawStreamedText ? ' If the tool results merely confirm your already-given answer, do NOT repeat it — only add genuinely new information.' : '';
    const continuationSignalWithHint = _dedupHint ? continuationSignal.slice(0, -1) + _dedupHint + ']' : continuationSignal;
    ctx.currentMessage += '\n\n' + continuationSignalWithHint;
    // Also inject continuation signal into structured blocks so both paths see it
    if (Array.isArray(ctx._turn.structuredBlocks)) {
      ctx._turn.structuredBlocks.push({
        type: 'text',
        text: continuationSignalWithHint
      });
    }

    // ── 执行中复杂度升级：措辞判简单、事实判复杂 → 一次性补计划 ────────
    // 复杂度此前只在开工前按用户措辞打一次分(taskComplexity/taskScale),简短表述的
    // 真实重构会被判成 simple/small,拿不到规划注入,跑几十轮后失焦。这里改按**执行
    // 证据**复核规模(已改文件/跨目录/已用轮次/连续失败),越线则要求模型摆
    // <execution_plan> 并把剩余步骤登记到任务板(任务记忆按轮回灌,登记后不再丢)。
    // 模型已自行给出计划(executionPlan)→ 无需重复;一次性(_execComplexityEscalated);
    // fail-soft——复核本身绝不阻断循环。
    if (!ctx._execComplexityEscalated && !ctx.executionPlan) {
      try {
        const _ecs = require('../executionComplexitySignals');
        const _escDirective = _ecs.buildEscalationDirective(_ecs.assessExecutionComplexity(_ecs.collectExecutionSignals(ctx.toolCallLog, {
          iterationsUsed: ctx.iteration
        }), process.env), process.env);
        if (_escDirective) {
          ctx._execComplexityEscalated = true;
          ctx.currentMessage += '\n\n' + _escDirective;
          if (Array.isArray(ctx._turn.structuredBlocks)) {
            ctx._turn.structuredBlocks.push({
              type: 'text',
              text: _escDirective
            });
          }
          ctx._loopBreadcrumb('exec-complexity-escalation', {
            iteration: ctx.iteration
          });
        }
      } catch (e) {
        ctx._tripwire(e, 'loop.execComplexityEscalation');
      }
    }

    // 非侵入式结果反思：把单源旁白作为“上下文参考”交给模型自行取用（采用/改写/
    // 忽略），而非强制渲染固定文本。仅原生协议路径注入——弱本地模型走文本协议时
    // 不依赖模型主动取用，由 ink-TUI 的 flushPendingOutcome 合成兜底，更可靠。
    if (!ctx._isTextProtocol) {
      const _outcomeHint = ctx._buildOutcomeReflectionHint(ctx.toolResults, process.env);
      if (_outcomeHint) {
        ctx.currentMessage += '\n\n' + _outcomeHint;
        if (Array.isArray(ctx._turn.structuredBlocks)) {
          ctx._turn.structuredBlocks.push({
            type: 'text',
            text: _outcomeHint
          });
        }
      }
      // 开发过程在途纠偏提示:与结果反思同样作为上下文参考注入,让模型及早修正航向。
      if (ctx._turn.courseHint) {
        ctx.currentMessage += '\n\n' + ctx._turn.courseHint;
        if (Array.isArray(ctx._turn.structuredBlocks)) {
          ctx._turn.structuredBlocks.push({
            type: 'text',
            text: ctx._turn.courseHint
          });
        }
      }
      // 复现先行提示:同样作为上下文参考注入,提醒模型先复现再修、别改坏正确代码。
      if (ctx._turn.fpfHint) {
        ctx.currentMessage += '\n\n' + ctx._turn.fpfHint;
        if (Array.isArray(ctx._turn.structuredBlocks)) {
          ctx._turn.structuredBlocks.push({
            type: 'text',
            text: ctx._turn.fpfHint
          });
        }
      }
      // 边做边想提示:同样作为上下文参考注入,促模型对照最初设想、必要时就地修订计划。
      if (ctx._turn.reflectHint) {
        ctx.currentMessage += '\n\n' + ctx._turn.reflectHint;
        if (Array.isArray(ctx._turn.structuredBlocks)) {
          ctx._turn.structuredBlocks.push({
            type: 'text',
            text: ctx._turn.reflectHint
          });
        }
      }
    }
  }
  ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);

  // Flush pending LSP diagnostics into the follow-up message
  const _lspDiagnosticsText = ctx._turn.takeLspDiagnostics();
  if (_lspDiagnosticsText) {
    ctx.currentMessage += '\n\n[LSP Diagnostics — compiler/linter errors detected after your edits:]\n' + _lspDiagnosticsText;
  }

  // ── Post-edit syntax verification ─────────────────────────────────
  // After each iteration where files were modified, run quickSyntaxCheck
  // and inject any errors so the AI can self-correct immediately.
  try {
    const editToolPattern = /^(editFile|edit_file|edit|MultiEdit|multiEdit|multi_edit|write_file|writeFile|scaffoldFiles|apply_patch)$/i;
    const modifiedFiles = ctx.toolResults.filter(tr => editToolPattern.test(tr.tool) && tr.result?.success).map(tr => tr.params?.file_path || tr.params?.path || tr.params?.filePath).filter(Boolean);
    // Accumulate into the session-level set so the conclude-time
    // verification gate can see every file edited across all iterations.
    for (const f of modifiedFiles) {
      ctx._allModifiedFiles.add(f);
    }
    if (modifiedFiles.length > 0) {
      const {
        quickSyntaxCheck
      } = require('../../agents/built-in/verificationAgent');
      const syntaxResult = quickSyntaxCheck(modifiedFiles, ctx.effectiveChatOpts?.cwd || process.cwd());
      if (!syntaxResult.pass && syntaxResult.errors.length > 0) {
        ctx.currentMessage += '\n\n[SYNTAX ERRORS — files you just modified have compilation errors. Fix them before proceeding:]\n' + syntaxResult.errors.map(e => `  - ${e}`).join('\n');
      }
    }

    // ── CC-parity 用户可见「新增诊断」摘要(加法式,门控 KHY_POST_EDIT_DIAGNOSTICS)──
    // 上面的 [SYNTAX ERRORS] 块是**模型面**自纠(报全部当前错误),原样不动;这里额外产出
    // 一行**用户面**摘要,只报编辑「后有前无」的**新增**诊断(before/after diff,基线由三编辑
    // 工具在写盘前 captureBaseline 打好),对齐 CC DiagnosticsDisplay「Found N new … in M files」。
    // 门控关 → 服务 no-op、这里短路,不发通知(逐字节回退今日行为)。
    try {
      const _ped = require('../postEditDiagnosticsSummary');
      if (modifiedFiles.length > 0 && ctx.onToolResult && _ped.postEditDiagnosticsEnabled(process.env)) {
        const _diag = require('../postEditDiagnostics').collectNewDiagnostics(modifiedFiles, ctx.effectiveChatOpts?.cwd || process.cwd());
        if (_diag && _diag.issueCount > 0) {
          const _line = _ped.buildPostEditDiagnosticsSummary({
            issueCount: _diag.issueCount,
            fileCount: _diag.fileCount
          }, process.env);
          if (_line) {
            ctx.onToolResult('_post_edit_diagnostics', {}, {
              success: true
            }, ctx.iteration, 0, _line);
          }
        }
      }
    } catch {
      /* new-diagnostics summary is best-effort; never blocks the loop */
    }

    // ── 自维护顾问(AI 正改动 khy 自身源码时,主动双面反馈)──────────────
    // 用户诉求:「khy 在被修改时主动向修改它的 ai 与人反馈,辅助修改而非静默干等」。
    // 只在改动落在 khy monorepo 镜像源根下时出现(emitForPath 严格标记探根,非 khy 工程
    // 静默零反馈)。AI 面 = aiNote 前置进 currentMessage(同 [SYNTAX ERRORS] 手法,随本轮
    // 注入);人面 = onSelfEditAdvisory 回调(消费者投递到 TUI notice / REPL console —— 与
    // 外部监视器路径 §3 共用同一 onAdvisory 汇聚点,单一投递路径)。每文件每轮去重。
    // recordToolEdit 供外部监视器路径(§4)跳过 khy 工具刚写过的文件,避免双重提示。
    // 门控关 KHY_SELF_EDIT_ADVISORY → emitForPath 返 null,整块 no-op 逐字节回退。
    try {
      if (modifiedFiles.length > 0) {
        const _sea = require('../selfEditAdvisoryService');
        const _cwd = ctx.effectiveChatOpts?.cwd || process.cwd();
        for (const _f of modifiedFiles) {
          const _abs = require('path').resolve(_cwd, _f);
          _sea.recordToolEdit(_abs); // §4 去重:标记本文件由工具写过
          if (ctx._selfEditAdvised.has(_abs)) {
            continue;
          } // 每文件每轮只提示一次
          const _adv = _sea.emitForPath(_abs, {
            cwd: _cwd
          });
          if (!_adv) {
            continue;
          }
          ctx._selfEditAdvised.add(_abs);
          // AI 面:随本轮注入(收尾前照做镜像 + 守卫)
          ctx.currentMessage += '\n\n' + _adv.aiNote;
          // 人面:交消费者投递(TUI notice / REPL 清行 console.log)
          if (typeof ctx.onSelfEditAdvisory === 'function') {
            ctx.onSelfEditAdvisory(_adv);
          }
        }
      }
    } catch {
      /* self-edit advisory is best-effort; never blocks the loop */
    }

    // ── 弱模型改红线/敏感文件顾问(加法式,门控 KHY_WEAK_MODEL_EDIT_GUARD)──────
    // 用户诉求:「避免小模型乱改把 khy 改坏」。上面的 selfEditAdvisory 只在改动落在 khy
    // 自身镜像源根下才出现;这里正交——只看**谁在改**(能力档)与**改了什么**(红线/敏感)。
    // 复用同一双面投递(aiNote 前置进 currentMessage · humanLine 交 onSelfEditAdvisory)。
    // buildWeakModelAdvisory 只在「弱档(T2/T3)碰红线/敏感」时返非 null——khy 常态跑 T0/T1
    // 或改普通文件 → 返 null → 整块静默、零增量(逐字节回退)。事后顾问不硬拦(编辑已发生),
    // 与 selfEditAdvisory 一致的 best-effort 姿态。门控关 → assess 返 null → build 返 null → no-op。
    try {
      if (modifiedFiles.length > 0) {
        const _wmg = require('../weakModelChangeGuard');
        const _wmModel = String(ctx.chatOpts && ctx.chatOpts.model || ctx.options?.model || process.env.GATEWAY_PREFERRED_MODEL || '');
        const _wmTier = ctx._harnessProfile && ctx._harnessProfile.tier;
        const _wmCwd = ctx.effectiveChatOpts?.cwd || process.cwd();
        for (const _f of modifiedFiles) {
          const _wmAbs = require('path').resolve(_wmCwd, _f);
          if (ctx._weakModelAdvised.has(_wmAbs)) {
            continue;
          } // 每文件每轮只提示一次
          const _wmAdv = _wmg.buildWeakModelAdvisory({
            modelId: _wmModel,
            tier: _wmTier,
            filePath: _f,
            changeKind: 'edit',
            env: process.env
          });
          if (!_wmAdv) {
            continue;
          } // 强档/普通文件/门关 → 静默
          ctx._weakModelAdvised.add(_wmAbs);
          ctx.currentMessage += '\n\n' + _wmAdv.aiNote; // AI 面
          if (typeof ctx.onSelfEditAdvisory === 'function') {
            ctx.onSelfEditAdvisory(_wmAdv);
          } // 人面(同汇聚点)
        }
      }
    } catch {
      /* weak-model edit guard is best-effort; never blocks the loop */
    }
  } catch {
    /* syntax check is best-effort */
  }

  // A failed test with no edit attempt is a deterministic "diagnosed but not
  // acting" state. Force the next model turn to make the smallest change
  // instead of rereading the same files until the loop guard fires.
  if (!ctx._editAfterFailureNudgeUsed) {
    const _editNudge = ctx.buildEditAfterFailureNudge({
      toolCallLog: ctx.toolCallLog,
      actionTask,
      alreadyUsed: ctx._editAfterFailureNudgeUsed
    });
    if (_editNudge) {
      ctx._editAfterFailureNudgeUsed = true;
      ctx.currentMessage += _editNudge;
      ctx._loopBreadcrumb('nudge-continue', {
        iteration: ctx.iteration,
        nudge: 'editAfterFailure'
      });
    }
  }

  // Track conversation for capacity flow token estimation
  // Use structured assistant content (text + tool_use blocks) when available
  if (ctx.aiResult.reply) {
    let assistantContent = ctx.aiResult.reply;
    const _hasToolUse = Array.isArray(ctx.aiResult.toolUseBlocks) && ctx.aiResult.toolUseBlocks.length > 0;
    const _hasThinking = Array.isArray(ctx.aiResult.thinkingBlocks) && ctx.aiResult.thinkingBlocks.length > 0;
    if (_hasToolUse || _hasThinking) {
      try {
        const {
          buildAssistantContent
        } = require('../contentBlockUtils');
        assistantContent = buildAssistantContent(ctx.aiResult.reply, ctx.aiResult.toolUseBlocks, ctx.aiResult.thinkingBlocks);
      } catch {
        /* fallback to plain text */
      }
    }
    ctx.conversationMessages.push({
      role: 'assistant',
      content: assistantContent
    });
  }
  ctx.conversationMessages.push({
    role: 'user',
    content: ctx.currentMessage
  });

  // 工具执行成功后重置 nudge 标志，让下一轮有机会继续
  ctx.noToolNudgeUsed = false;

  // ── Capacity Checkpoint 2: Post-Tool ─────────────────────────────
  // After tool execution, check if context expanded dangerously.
  try {
    const _capacityFlow2 = require('../capacityFlow');
    let _estimateTokensFn2;
    try {
      _estimateTokensFn2 = require('../tokenUsageService').estimateTokens;
    } catch {
      /* fallback */
    }
    if (typeof _estimateTokensFn2 !== 'function') {
      _estimateTokensFn2 = text => ctx._simpleTokenEstimate(text || '');
    }
    // Per-message memo (see site above); + currentMessage (not yet in the array) estimated separately.
    let _usedTokens2;
    try {
      _usedTokens2 = require('../messageTokenTally').sumMessageTokens(ctx.conversationMessages, _estimateTokensFn2, process.env) + _estimateTokensFn2(ctx.currentMessage);
    } catch {
      _usedTokens2 = ctx.conversationMessages.reduce((sum, m) => sum + _estimateTokensFn2(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')), 0) + _estimateTokensFn2(ctx.currentMessage);
    }
    const _contextWindow2 = ctx.effectiveChatOpts?.contextWindowTokens || ctx.parseInt(process.env.KHY_CONTEXT_WINDOW, 10) || 128000;
    const _failedCount = ctx.toolResults.filter(tr => tr.result && !tr.result.success).length;
    const postCheck = _capacityFlow2.postToolCheckpoint({
      toolResults: ctx.toolResults,
      usedTokens: _usedTokens2,
      contextWindow: _contextWindow2,
      iterationErrors: _failedCount,
      totalIterations: ctx.iteration
    });
    if (postCheck.decision !== _capacityFlow2.CapacityDecision.None) {
      ctx.conversationMessages = _capacityFlow2.applyDecision(postCheck.decision, ctx.conversationMessages, {
        estimateTokens: _estimateTokensFn2,
        contextWindow: _contextWindow2
      });
    }
    // Drive coherence state from post-tool checkpoint
    try {
      const {
        getCoherenceState
      } = require('../coherenceState');
      const csm2 = getCoherenceState();
      csm2.transition(postCheck);
      if (postCheck.decision !== _capacityFlow2.CapacityDecision.None) {
        csm2.completeOperation();
      }
    } catch {
      /* coherence tracking is optional */
    }
  } catch {
    /* best-effort */
  }

  // Activity: tools executed successfully, reset idle timer
  if (ctx.toolResults.length > 0) {
    ctx.lastActivityTime = Date.now();
  }

  // 6. Track read-only iterations (AI only reading without acting)
  // IDLE_READ_ONLY_TOOLS / READ_ONLY_SHELL_CMDS 为模块常量(见文件顶部),避免每迭代重建。
  const allReadOnly = ctx.toolResults.length > 0 && ctx.toolResults.every(tr => {
    // For shell commands, check if the command is read-only (ls, cat, grep, find, etc.)
    if (/^(shell_command|shellcommand|shellCommand|bash|powershell|cmd|pwsh)$/i.test(tr.tool)) {
      const cmd = (tr.params?.command || '').trim().split(/\s+/)[0];
      return ctx.READ_ONLY_SHELL_CMDS.has(cmd);
    }
    return ctx.IDLE_READ_ONLY_TOOLS.has(tr.tool);
  });
  if (allReadOnly) {
    ctx.consecutiveReadOnlyIterations++;
  } else {
    ctx.consecutiveReadOnlyIterations = 0;
  }

  // ── 搜索循环主动收敛(goal 2026-06-25)──────────────────────────────────
  // 「换词搜索、成功却不收口」是现有所有防线都漏接的循环(circuitBreaker 阈值 50 太高、
  // genericRepeat 含 query 永不计数、forced-summary 要模型回空但它一直吐旁白)。这里把
  // 「连续 N 轮纯外部搜索且未综合」纳入主动协助:成功纯搜索轮累加,达 KHY_SEARCH_ROUND_CAP
  // 即强制下一轮禁用工具、基于已检索结果综合作答,而非放任绕圈子到超时。与下方 :5662 的
  // allWebLookupFailed(失败侧重试上限)互斥;复用同一 _forceNoToolsNext 管线。一次性,
  // fail-soft:任何异常即跳过,回落今天行为。currentMessage 此时已是上方 :5324 的 toolResultMsg.text。
  try {
    const _allSearchSucceeded = ctx.toolResults.length > 0 && ctx.toolResults.every(tr => ctx._isWebLookupToolName(tr?.tool) && tr?.result?.success);
    if (_allSearchSucceeded) {
      ctx._searchOnlyRounds++;
    } else if (ctx.toolResults.length > 0) {
      ctx._searchOnlyRounds = 0;
    }
    if (_allSearchSucceeded) {
      const _gathered = ctx.toolCallLog.filter(t => ctx._isWebLookupToolName(t?.tool) && t?.result?.success).length;
      const _verdict = ctx._searchConvergence.classifySearchLoop({
        searchRounds: ctx._searchOnlyRounds,
        resultsGathered: _gathered,
        alreadyForced: ctx._searchConvergenceForced > 0
      });
      if (_verdict.converge) {
        ctx._searchConvergenceForced++;
        ctx._searchOnlyRounds = 0;
        ctx._forceNoToolsNext = true;
        ctx.currentMessage += ctx._searchConvergence.buildConvergenceDirective({
          searchRounds: _verdict.detail,
          resultsGathered: _gathered
        });
        ctx._loopBreadcrumb('search-convergence', {
          iteration: ctx.iteration,
          gathered: _gathered
        });
      }
    }
  } catch (e) {
    ctx._tripwire(e, 'loop.searchConvergence');
  }
  if (ctx.toolResults.length > 0) {
    // Prune old tool outputs to keep memory lean
    ctx._pruneOldToolOutputs(ctx.toolCallLog, ctx.iteration);
    const succeeded = ctx.toolResults.filter(tr => !!tr?.result?.success).length;
    const denied = ctx.toolResults.filter(tr => !!tr?.result?.denied).length;
    const deduped = ctx.toolResults.filter(tr => !!tr?.result?._deduped).length;
    const failed = Math.max(0, ctx.toolResults.length - succeeded - denied);
    // ── Build per-iteration breakdown for rich UI ──
    // ── domain/catalog/toolUseLoop/iterationSummary.js (T-021 in-body slice #6) ──
    // Pure per-round tool-outcome summary builder relocated to ./iterationSummary.js;
    // reads a flat deps bag, returns a fresh object the callers below still annotate
    // (`.advance`) and emit — byte-identical downstream.
    const _iterSummary = ctx._buildIterationSummary({
      toolResults: ctx.toolResults,
      iteration: ctx.iteration,
      succeeded,
      failed,
      denied,
      deduped,
      allReadOnly
    }); // [AI-弱模型·照抄] 每轮推进判决(判定在 roundAdvanceAssessor 纯叶子,这里只做赋值/记录 IO)。
    //   /goal「khy 以每轮对话后任务是否向前推动了一步,来衡量该轮对话的必要性与价值」:吃上面刚算好
    //   的分项,确定性判「推进/停滞/空转」+ 价值档位,附到小结 payload(消费者渲染标签)+ breadcrumb。
    //   门关返 null → 不附字段(逐字节回退到无判决的旧小结);纯观测,不改循环控制流。
    try {
      const _advance = require('../roundAdvanceAssessor').assessRoundAdvance(_iterSummary, process.env);
      if (_advance) {
        _iterSummary.advance = _advance;
        ctx._loopBreadcrumb('round-advance', {
          iteration: ctx.iteration,
          verdict: _advance.verdict,
          value: _advance.value
        });
      }
    } catch {
      /* fail-soft:推进判决绝不反噬主循环 */
    }
    if (ctx._loopFsm) {
      ctx._loopFsm.fire('tools_done', {
        iteration: ctx.iteration,
        succeeded,
        failed,
        denied,
        deduped
      });
    }
    ctx.emitIterationSummary(_iterSummary);

    // ── onCheckpoint: emit every 3 iterations or 45s ──
    ctx._checkpointThrottle.maybeCheckpoint({
      onCheckpoint: ctx.onCheckpoint,
      iteration: ctx.iteration,
      totalToolCalls: ctx.totalToolCalls,
      toolCallLog: ctx.toolCallLog,
      fileReadHashes: ctx.fileReadHashes
    });
    // All calls deduped → model is stuck repeating the same tool calls.
    // Exit gracefully instead of burning remaining iterations.
    if (deduped > 0 && deduped === ctx.toolResults.length) {
      ctx.consecutiveDedupIterations++;
      if (ctx.consecutiveDedupIterations >= 2) {
        // Find the best result from previous executions to return
        const prevResult = [...ctx.executedCallKeys.values()].find(e => e.result?.success);
        const exitMsg = prevResult ? prevResult.result.output || prevResult.result.content || prevResult.result.text || 'Task completed successfully.' : 'All tool calls were duplicates of previous successful calls. Task is complete.';
        const _exitStr = typeof exitMsg === 'string' ? exitMsg : JSON.stringify(exitMsg);
        return {
          __loopControl: "return",
          value: ctx._finalExit('all-dedup', true, {
            // Whitespace-only previous output would end the session in silence —
            // fall back to the honest end-of-loop summary in that case.
            finalResponse: _exitStr.trim() ? _exitStr : ctx._buildLoopEndFallbackReply(ctx.toolCallLog, {
              iterations: ctx.iteration,
              userMessage: ctx.originalUserMessage
            }),
            toolCallLog: ctx.toolCallLog,
            iterations: ctx.iteration,
            provider: ctx.aiResult?.provider,
            tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult?.tokenUsage),
            conversationMessages: ctx.conversationMessages,
            executedCallKeys: ctx.executedCallKeys
          })
        };
      }
    } else {
      ctx.consecutiveDedupIterations = 0;
    }
  }

  // ── Auto-escalation evaluation (stage 4, task #6, KHY_AUTO_ESCALATION) ──
  // Runs after this round's counters were recorded (result-feed hook above)
  // and BEFORE the consecutive-failure bailout, so a qualifying semantic
  // failure streak hands the session to a stronger model instead of giving
  // up. On a hit: carry-forward context is appended to the already-rebuilt
  // next-turn message and the loop simply continues under the new model.
  // No target / switch failure → breadcrumb only, original path continues.
  if (ctx._escalationState) {
    const _escMain = ctx._maybeEscalateNow(ctx.iteration);
    if (_escMain) {
      ctx.currentMessage += '\n\n' + _escMain.carryForwardText;
      ctx.consecutiveFailureIterations = 0;
      ctx.consecutiveWebLookupFailureIterations = 0;
      ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);
      return {
        __loopControl: "continue"
      };
    }
  }

  // Consecutive failure guardrail — adaptive error handling
  // Instead of a blanket "stop retrying", analyze failure patterns:
  //   - Permission denied → tell AI to skip that tool or ask user
  //   - Unknown tool → tell AI to use a different tool name
  //   - Network error → tell AI the network may be restricted
  //   - Other → only bail out after threshold
  const allFailed = ctx.toolResults.length > 0 && ctx.toolResults.every(tr => tr.result && !tr.result.success)
  // 纯跨轮转向轮不记失败：护栏说的是「换个方法」，若记失败则简单任务满 3 次即硬停机
  // ——实测 42 次真实护栏拦停里 42.5% 恰好落在该 run 的最后一轮。
  && ctx.toolResults.some(tr => !ctx.isSteerResult(tr && tr.result));
  // ── 网络检索无可用数据 → 强制兜底决策 ────────────────────────────────
  // allFailed 只覆盖「本轮每个工具都失败」,漏掉三种最常见的空手而归:
  //   (a) 200 OK 但零条结果   (b) 抓到了页面但正文提取为空(JS 渲染页/空壳页)
  //   (c) 检索失败 + 本轮另一个工具成功
  // 这三种原本全部落进「模型自己看着办」,表现为拿着一句「没搜到」继续往下走、甚至凭
  // 记忆编造。这里改用纯叶子 hasUsableWebData() 直接判「本轮到底有没有真的拿到网络
  // 数据」,与失败计数解耦——判定零假阳性:只认显式证据(条目数 / 正文字符数 / 叶子
  // 自己打的失败信号),其余工具一律按「可用」放行,绝不误触。
  const _fsl = ctx._searchFailureSignalLeaf && ctx._searchFailureSignalLeaf.isEnabled() ? ctx._searchFailureSignalLeaf : null;
  // 两个口径刻意分开:
  //   loose  = 既有 _isWebLookupToolName(还包含裸 `search` —— 那是**本地行情目录**
  //            检索工具,不是网络检索),供既有 allFailed 分支逐字节保持原行为;
  //   strict = 叶子口径(仅 webSearch / WebFetch 族)。新增的「成功却空手而归」判定
  //            必须走 strict,否则行情查无此标的会被误报成「联网失败」并注入错误的
  //            兜底指令——那是比不注入更糟的误导。
  const _allWebRound = ctx.toolResults.length > 0 && ctx.toolResults.every(tr => ctx._isWebLookupToolName(tr?.tool));
  const _allWebRoundStrict = !!_fsl && ctx.toolResults.length > 0 && ctx.toolResults.every(tr => _fsl.isWebLookupTool(tr?.tool));
  const _noUsableWebData = _allWebRoundStrict && ctx.toolResults.every(tr => !_fsl.hasUsableWebData(tr?.result));
  if (allFailed || _noUsableWebData) {
    const _allFailedResult = await require('./toolUseLoopAllFailed').runAllFailedPath({
      MAX_CONSECUTIVE_FAILURES: ctx.MAX_CONSECUTIVE_FAILURES,
      MAX_WEB_LOOKUP_FAILURES: ctx.MAX_WEB_LOOKUP_FAILURES,
      _accumUsage: ctx._accumUsage,
      _allWebRound,
      _buildToolResultMessage: ctx._buildToolResultMessage,
      _cumulativeUsage: ctx._cumulativeUsage,
      _envFlagEnabled: ctx._envFlagEnabled,
      _finalExit: ctx._finalExit,
      _fsl,
      _injectSteerIfPresent: ctx._injectSteerIfPresent,
      _loopBreadcrumb: ctx._loopBreadcrumb,
      _noUsableWebData,
      _simpleTokenEstimate: ctx._simpleTokenEstimate,
      _stripExecutionPlan: ctx._stripExecutionPlan,
      _stripToolCalls: ctx._stripToolCalls,
      _tripwire: ctx._tripwire,
      _turn: ctx._turn,
      get _unknownProbesUsed() {
        return ctx._unknownProbesUsed;
      },
      set _unknownProbesUsed(value) {
        ctx._unknownProbesUsed = value;
      },
      _usageTotals: ctx._usageTotals,
      allFailed,
      chat: ctx.chat,
      get consecutiveFailureIterations() {
        return ctx.consecutiveFailureIterations;
      },
      set consecutiveFailureIterations(value) {
        ctx.consecutiveFailureIterations = value;
      },
      get consecutiveWebLookupFailureIterations() {
        return ctx.consecutiveWebLookupFailureIterations;
      },
      set consecutiveWebLookupFailureIterations(value) {
        ctx.consecutiveWebLookupFailureIterations = value;
      },
      get conversationMessages() {
        return ctx.conversationMessages;
      },
      set conversationMessages(value) {
        ctx.conversationMessages = value;
      },
      get currentMessage() {
        return ctx.currentMessage;
      },
      set currentMessage(value) {
        ctx.currentMessage = value;
      },
      effectiveChatOpts: ctx.effectiveChatOpts,
      executedCallKeys: ctx.executedCallKeys,
      getSteerMessages: ctx.getSteerMessages,
      iteration: ctx.iteration,
      lastResult: ctx.lastResult,
      toolCallLog: ctx.toolCallLog,
      toolResults: ctx.toolResults
    });
    if (_allFailedResult.__loopControl === 'return') return {
      __loopControl: "return",
      value: _allFailedResult.value
    };
    if (_allFailedResult.__loopControl === 'break') return {
      __loopControl: "break"
    };
    if (_allFailedResult.__loopControl === 'continue') return {
      __loopControl: "continue"
    };
  }

  // ── Grace Call: budget depleted → allow one final summarization turn ──
  if (ctx.budget.depleted && ctx.budget.graceAvailable && !ctx._gracePending) {
    // Arm only — do NOT call useGrace() here: that would flip graceAvailable
    // to false and make the while-condition exit BEFORE the grace round ever
    // runs (the original "no final reply after tool loop" bug). The pending
    // flag is consumed at the top of the loop. Also force a tools-free turn
    // so the model can only write the closing summary.
    ctx._gracePending = true;
    ctx._forceNoToolsNext = true;
    ctx.currentMessage = ctx._buildToolResultMessage(ctx.toolResults).text + '\n\n[SYSTEM: 迭代预算已用完（' + ctx.budget.max + ' 轮）。这是你的最后一轮。' + '请总结目前为止完成了什么、还有什么未完成、给出最终回复。不要再调用工具。]';
    ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);
    return {
      __loopControl: "continue"
    };
  }
  return {
    __loopControl: null,
    state: {
      sanitizedUser: sanitizedUser
    }
  };
}

module.exports = { processToolUseResponse };
