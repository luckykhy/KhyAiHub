"use strict";
async function prepareToolUseTurn(ctx) {
  ctx.budget.consume();
  // Grace turn activation: consume the pending grace armed at the bottom of
  // the previous round. Marking it used here (not at the arm site) is what
  // lets the while-condition actually admit this final summarization round.
  if (ctx._gracePending) {
    ctx._gracePending = false;
    ctx._graceTurnUsed = true;
    ctx.budget.useGrace();
  }
  const iteration = ctx.budget.used;
  const toolResults = []; // hoisted to loop-top: :2013/:2060 exits read it before tool-exec populates it (avoids TDZ when no tool ran, e.g. PrePrompt block on iteration 1)
  // ── G-B: external-cancel phase-boundary settle (gate KHY_TURN_CANCEL_PHASE_BOUNDARY, on) ──
  // Remaining in-batch tools already release via parentAbort break; this closes the last gap
  // before the outer while re-enters: an external abortSignal/ESC no longer re-issues a model
  // round and instead settles cleanly with the existing cancelled shape. Predicate is
  // externalSignal.aborted (pure external cancel) — NOT parentAbort, which the /i pause cascade
  // also lights up — so the pause/resume flow below is untouched (avoids ZCode #174).
  if (ctx._turnCancelEnabled && ctx.externalSignal && ctx.externalSignal.aborted) {
    ctx._loopBreadcrumb('turn-cancelled', {
      iteration,
      reason: String(ctx.externalSignal.reason || 'external abort')
    });
    ctx._jEnd('turn-cancelled', true, iteration);
    return {
      __loopControl: "return",
      value: {
        finalResponse: ctx.lastResult?.reply || '请求已取消。',
        toolCallLog: ctx.toolCallLog,
        iterations: iteration,
        provider: ctx.lastResult?.provider,
        conversationMessages: ctx.conversationMessages,
        harnessProfile: ctx._harnessProfile,
        stopped: true,
        cancelled: true
      }
    };
  }
  ctx._iterationRef.current = iteration; // 供 onPhase 观察者读取当前轮次
  ctx._sawStreamedText = false; // 问题 #1: 每轮重置，用于检测非流式适配器并补发说明

  // ── journal: 记录上一轮的成果 ────────────────────────────────────────
  // 放在轮首而非轮尾:轮尾有十几条 return 分支,逐个挂既易漏又易错;轮首只有
  // 这一处。此时 toolCallLog 已含上一轮全部结果,按游标切片即得本轮工具。
  // 崩溃时最后一条 iteration 记录 = "死在第 N 轮" 的精确答案。
  if (ctx._loopRunId) {
    ctx._iterationJournal.recordIteration(ctx._loopRunId, iteration, ctx.toolCallLog);
  }
  // ── 执行漂移观察（S1 只记录，executionDriftPolicy）─────────────────
  // 与 doc-grounding 同一落盘通道（既有 toolLoopJournal，默认开）：只写样本，
  // 不 nudge / 不 continue / 不改输出。判「这一轮的动作还在不在本轮请求的锚点上」，
  // 与 ToolLoopDetector 的「原地打转」不重叠。
  if (ctx._loopRunId) {
    try {
      const _drift = require('./executionDriftPolicy').observeRound({
        userMessage: ctx.userMessage,
        toolCallLog: ctx.toolCallLog,
        iteration
      });
      if (_drift.observed) {
        require('./toolLoopJournal').appendJournal(ctx._loopRunId, {
          event: 'exec-drift',
          phase: 'round',
          iteration,
          findings: _drift.findings,
          at: new Date().toISOString()
        });
      }
    } catch {
      /* S1 observer is best-effort; never break the loop */
    }
  }
  if (ctx.interruptSignal) {
    ctx.interruptSignal._currentIteration = iteration;
  }
  if (ctx.onIteration) {
    ctx.onIteration(iteration, ctx.totalToolCalls);
  }
  if (typeof ctx.onThinking === 'function') {
    try {
      ctx.onThinking(`Agent loop progressing: round ${iteration}/${ctx.effectiveMaxIterations}`);
    } catch {
      /* non-critical projection */
    }
  }

  // ── s04: PostToolUse 优雅停机 ─────────────────────────────────────
  // 上一轮某个 PostToolUse hook 请求了 preventContinuation：在新一轮真正发起
  // chat() 之前干净收尾。区别于 break 走到 max-iter fallback（会误标触顶）。
  if (ctx._hookStopRequested) {
    const stoppedText = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.lastResult?.reply || '')) || (toolResults.length ? ctx._buildToolResultMessage(toolResults).text : '') || ctx._hookStopReason;
    ctx._loopBreadcrumb('posttool-hook-stop', {
      iteration,
      reason: ctx._hookStopReason
    });
    ctx._jEnd('posttool-hook-stop', true, iteration);
    ctx._emitDeliveryFinalEvent(ctx.traceAudit, ctx.traceSessionId, ctx.diagTraceId, ctx.requestId, {
      requestId: ctx.requestId,
      success: true,
      totalToolCalls: ctx.totalToolCalls,
      finalReplyLength: String(stoppedText || '').trim().length,
      hasConclusion: ctx._looksLikeDeliveryConclusion(stoppedText),
      hookStopped: true
    });
    return {
      __loopControl: "return",
      value: {
        finalResponse: stoppedText,
        toolCallLog: ctx.toolCallLog,
        iterations: iteration,
        provider: ctx.lastResult?.provider,
        conversationMessages: ctx.conversationMessages,
        harnessProfile: ctx._harnessProfile,
        hookStopped: true
      }
    };
  }

  // ── 系统层 D2: token-budget hard stop ────────────────────────────
  // Before issuing the next chat() round, halt cleanly if cumulative spend has
  // reached the ceiling — synthesizing a final reply from work already done,
  // with NO extra model call (mirrors the PostToolUse hook-stop above). Disabled
  // (ceiling 0) ⇒ assessBudget always 'ok' ⇒ this branch is never taken ⇒
  // byte-identical legacy behavior. The amount dimension joins here: same
  // "cumulative spend over the ceiling" rule, checked at the same seam, so an
  // ACTIVE round is never killed mid-flight — only the NEXT chat() is withheld
  // (RUNTIME-003 精神：超限是花费事实，不是任务时钟).
  if (ctx._tokenBudget && (ctx._tokenBudgetCfg.ceiling > 0 || ctx._tokenBudgetCfg.costCeilingCNY > 0)) {
    const _verdict = ctx._tokenBudget.assessBudget({
      spent: ctx._tokensSpent,
      ceiling: ctx._tokenBudgetCfg.ceiling,
      warnRatio: ctx._tokenBudgetCfg.warnRatio
    });
    // 计价不可达时 _costSpentCNY 恒 0 ⇒ 恒 'ok' ⇒ 金额维度自动失效（降级），
    // 是否降级由 buildBudgetStopNotice 据 costPricingAvailable 如实写进收尾文案。
    const _costVerdict = ctx._tokenBudget.assessCostBudget({
      spentCNY: ctx._costSpentCNY,
      ceilingCNY: ctx._tokenBudgetCfg.costCeilingCNY,
      warnRatio: ctx._tokenBudgetCfg.warnRatio
    });
    if (_verdict.state === 'stop' || _costVerdict.state === 'stop') {
      const stoppedText = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.lastResult?.reply || '')) || ctx._buildToolResultMessage(toolResults).text;
      const notice = ctx._tokenBudget.buildBudgetStopNotice({
        spent: ctx._tokensSpent,
        ceiling: ctx._tokenBudgetCfg.ceiling,
        costSpentCNY: ctx._costSpentCNY,
        costCeilingCNY: ctx._tokenBudgetCfg.costCeilingCNY,
        costPricingAvailable: ctx._costPricing != null,
        env: process.env
      });
      const finalResponse = (stoppedText ? String(stoppedText).trimEnd() + '\n\n' : '') + notice;
      ctx._loopBreadcrumb('token-budget-stop', {
        iteration,
        spent: ctx._tokensSpent,
        ceiling: ctx._tokenBudgetCfg.ceiling,
        // S1 观察者要攒的正是「真实累计花费分布」——停没停都记，阈值日后由它定。
        costSpentCNY: ctx._costSpentCNY,
        costCeilingCNY: ctx._tokenBudgetCfg.costCeilingCNY,
        costPricingAvailable: ctx._costPricing != null
      });
      ctx._jEnd('token-budget-stop', true, iteration);
      ctx._emitDeliveryFinalEvent(ctx.traceAudit, ctx.traceSessionId, ctx.diagTraceId, ctx.requestId, {
        requestId: ctx.requestId,
        success: true,
        totalToolCalls: ctx.totalToolCalls,
        finalReplyLength: String(finalResponse || '').trim().length,
        hasConclusion: ctx._looksLikeDeliveryConclusion(stoppedText),
        budgetStopped: true
      });
      return {
        __loopControl: "return",
        value: {
          finalResponse,
          toolCallLog: ctx.toolCallLog,
          iterations: iteration,
          provider: ctx.lastResult?.provider,
          conversationMessages: ctx.conversationMessages,
          harnessProfile: ctx._harnessProfile,
          budgetStopped: true
        }
      };
    }
  }

  // ── Phase 2: Interrupt check ─────────────────────────────────────
  if (ctx.interruptSignal && ctx.interruptSignal.interrupted) {
    // Update iteration tracking on the signal
    ctx.interruptSignal._currentIteration = iteration;

    // 1. Save checkpoint
    if (typeof ctx.onCheckpoint === 'function') {
      try {
        ctx.onCheckpoint({
          iteration,
          totalToolCalls: ctx.totalToolCalls,
          toolCallLog: ctx.toolCallLog.slice(-20),
          messages: ctx.conversationMessages,
          currentMessage: ctx.currentMessage,
          fileReadHashes: ctx.fileReadHashes,
          _interrupted: true
        });
      } catch {
        /* best-effort */
      }
    }

    // 2. Emit onInterrupt callback
    const interruptEvt = ctx.interruptSignal._event || {
      type: 'pause',
      reason: 'user_request',
      iteration,
      timestamp: Date.now(),
      resumeRequired: true,
      metadata: null
    };
    if (typeof ctx.onInterrupt === 'function') {
      try {
        ctx.onInterrupt(interruptEvt);
      } catch {
        /* non-critical */
      }
    }

    // 3. If resumeRequired: await the resume promise
    if (interruptEvt.resumeRequired && ctx.interruptSignal._resumePromise) {
      try {
        const resumeData = await ctx.interruptSignal._resumePromise;
        // Reset interrupt state after resume
        ctx.interruptSignal.interrupted = false;
        ctx.interruptSignal._event = null;
        ctx.interruptSignal._resumePromise = null;
        // Inject resume context if provided
        if (resumeData && resumeData.additionalContext) {
          ctx.currentMessage += `\n\n[SYSTEM: User resumed execution. Additional context: ${String(resumeData.additionalContext).slice(0, 500)}]`;
        }
        ctx.lastActivityTime = Date.now();
        // Continue the loop normally from this iteration
      } catch (resumeErr) {
        // Resume rejected (cancelled) — exit the loop
        ctx._jEnd('interrupt-cancelled', true, iteration);
        return {
          __loopControl: "return",
          value: {
            finalResponse: ctx.lastResult?.reply || 'Workflow cancelled during pause.',
            toolCallLog: ctx.toolCallLog,
            iterations: iteration,
            stopped: true,
            cancelled: true
          }
        };
      }
    } else {
      // Not resumeRequired — permanent stop
      if (ctx._loopFsm) {
        ctx._loopFsm.fire('interrupt', {
          iteration
        });
      }
      ctx._jEnd('interrupt-stop', true, iteration);
      return {
        __loopControl: "return",
        value: {
          finalResponse: ctx.lastResult?.reply || 'Workflow interrupted.',
          toolCallLog: ctx.toolCallLog,
          iterations: iteration,
          stopped: true,
          interrupted: true
        }
      };
    }
  }

  // B2: 绝对时间超时检查（防止 160 轮迭代耗时数十分钟无回复）
  // Activity-aware: only fire when the loop is also idle past the grace window,
  // so a task that is actively producing (tool just finished / AI just replied)
  // is never cut off mid-stride. TOOL_LOOP_ABSOLUTE_TIMEOUT_MS=0 disables the cap.
  const loopElapsed = Date.now() - ctx._loopStartTime;
  const _absoluteIdleMs = Date.now() - ctx.lastActivityTime;
  if (ctx.TOOL_LOOP_ABSOLUTE_TIMEOUT_MS > 0 && loopElapsed > ctx.TOOL_LOOP_ABSOLUTE_TIMEOUT_MS && _absoluteIdleMs > ctx.ABSOLUTE_GRACE_IDLE_MS) {
    const limitText = ctx._formatDurationMs(loopElapsed);
    const collected = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.lastResult?.reply || ''));
    const hasContent = collected.length > 80;
    const _doneIterations = iteration - 1;
    const _doneToolCalls = ctx.toolCallLog.length;
    ctx._jEnd('absolute-timeout', false, _doneIterations);
    return {
      __loopControl: "return",
      value: {
        finalResponse: (hasContent ? collected : '处理时间过长，已返回当前进度。') + `\n\n${ctx.chalk.yellow(`⚠ 工具循环已运行 ${limitText}，已达到绝对时间上限（完成 ${_doneIterations} 轮迭代 / ${_doneToolCalls} 次工具调用）。`)}`,
        toolCallLog: ctx.toolCallLog,
        iterations: iteration - 1,
        provider: ctx.lastResult?.provider,
        timeLimitReached: true,
        maxIterationsReached: true,
        // 触发 Ralph Loop 自动续接
        truncated: true,
        // partial result: the loop was cut before finishing
        absoluteLimit: true,
        // 区分「绝对时间上限」与「空闲无进展」两类超时
        maxElapsedMs: loopElapsed,
        tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.lastResult?.tokenUsage),
        conversationMessages: ctx.conversationMessages,
        executedCallKeys: ctx.executedCallKeys // cross-turn dedup: let the next continuation round inherit executed keys
      }
    };
  }

  // Idle guardrail: only timeout when no productive activity for IDLE_TIMEOUT_MS.
  // Active tool execution resets the timer, so long-running tasks don't get killed.
  const idleMs = Date.now() - ctx.lastActivityTime;
  if (idleMs > ctx.IDLE_TIMEOUT_MS) {
    const limitText = ctx._formatDurationMs(ctx.IDLE_TIMEOUT_MS);
    const collected = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.lastResult?.reply || ''));
    const hasSubstantiveContent = collected.length > 80;
    // ── A3 主动协助：空闲超时但无实质内容 → 先续接一次再认输 [被动响应→主动协助+被动兜底] ──
    // 旧行为：一旦空闲超时且无内容，直接返回套话认输。改为先走一次 inertialContinuation
    // 续接（单一真源），给上游一轮恢复机会；仍无果再回落下方 timeWarning。一次性防死循环。
    let _idleAssist = false;
    try {
      _idleAssist = ctx._activeAssist.shouldAttemptIdleContinuation({
        substantive: hasSubstantiveContent,
        used: ctx._idleAssistUsed > 0
      });
    } catch {
      /* fail-soft */
    }
    if (_idleAssist) {
      ctx._idleAssistUsed += 1;
      ctx.lastActivityTime = Date.now(); // 重置空闲计时，给续接一轮机会
      ctx.currentMessage += ctx._inertialContinuation.buildContinuationDirective({
        reason: 'stall',
        carryover: ctx._inertialCarryover
      });
      ctx._loopBreadcrumb('idle-continuation', {
        iteration,
        idleMs
      });
      return {
        __loopControl: "continue"
      };
    }
    const timeWarning = hasSubstantiveContent ? `\n\n${ctx.chalk.yellow(`⚠ AI 已 ${limitText} 无新进展，返回已收集到的信息。如需继续请重新发送请求。`)}` : `\n\n${ctx.chalk.yellow(`⚠ 抱歉，AI 在 ${limitText} 内未能取得进展。`)}` + `\n${ctx.chalk.dim('建议：1) 将问题拆分为更小的步骤  2) 提供更具体的上下文  3) 尝试换一种问法')}`;
    return {
      __loopControl: "return",
      value: ctx._finalExit('idle-timeout', false, {
        finalResponse: (hasSubstantiveContent ? collected : '很抱歉，处理过程中未能取得进展。') + timeWarning,
        toolCallLog: ctx.toolCallLog,
        iterations: iteration - 1,
        provider: ctx.lastResult?.provider,
        timeLimitReached: true,
        maxElapsedMs: ctx.IDLE_TIMEOUT_MS
      })
    };
  }

  // Read-only guardrail: if AI keeps reading without acting, nudge it forward
  // Use a gentler, more context-aware prompt instead of demanding immediate stop
  if (ctx.consecutiveReadOnlyIterations >= ctx.MAX_READ_ONLY_ITERATIONS) {
    ctx.currentMessage += '\n\n[SYSTEM: You have read quite a few files now. You likely have enough context. Time to act — start making changes, running commands, or give your answer. If you genuinely need to read more, explain why in one sentence first.]';
    ctx.consecutiveReadOnlyIterations = 0;
  }

  // ── Capacity Checkpoint 1: Pre-Request ────────────────────────────
  // Evaluate context pressure before API call. If crowded, trim.
  // Also run seam manager to archive old context if thresholds are hit.
  try {
    const _capacityFlow = require('../capacityFlow');
    let _estimateTokensFn;
    try {
      _estimateTokensFn = require('../tokenUsageService').estimateTokens;
    } catch {
      /* fallback */
    }
    if (typeof _estimateTokensFn !== 'function') {
      _estimateTokensFn = text => ctx._simpleTokenEstimate(text || '');
    }
    // Per-message memo (messageTokenTally, gate KHY_MSG_TOKEN_MEMO default on): surviving
    // messages keep their token estimate; only new ones compute → O(N²)→O(N)/turn on the
    // blocking task path. Fail-soft to the original inline reduce (byte-identical) on any error.
    let _usedTokens;
    try {
      _usedTokens = require('../messageTokenTally').sumMessageTokens(ctx.conversationMessages, _estimateTokensFn, process.env);
    } catch {
      _usedTokens = ctx.conversationMessages.reduce((sum, m) => sum + _estimateTokensFn(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')), 0);
    }
    const _contextWindow = ctx.effectiveChatOpts?.contextWindowTokens || require('../../constants/contextWindowDefaults').resolveFallbackWindow(process.env);

    // cognitiveSnapshot observe-mode：用本轮真实 token 估算驱动溢出前置闸门（best-effort）。
    if (ctx._cogObserver) {
      ctx._cogObserver.observe({
        iteration,
        usedTokens: _usedTokens,
        contextWindow: _contextWindow
      });
    }

    // Seam manager: append-only archiving at graduated thresholds
    try {
      const _seamMgr = require('../seamManager');
      const seamResult = await _seamMgr.checkAndApply(ctx.conversationMessages, _usedTokens);
      if (seamResult.applied) {
        ctx.conversationMessages = seamResult.messages;
      }
    } catch {
      /* seam is best-effort */
    }
    const preCheck = _capacityFlow.preRequestCheckpoint({
      usedTokens: _usedTokens,
      contextWindow: _contextWindow,
      messages: ctx.conversationMessages
    });
    if (preCheck.decision !== _capacityFlow.CapacityDecision.None) {
      ctx.conversationMessages = _capacityFlow.applyDecision(preCheck.decision, ctx.conversationMessages, {
        estimateTokens: _estimateTokensFn,
        contextWindow: _contextWindow
      });
    }
    // Drive coherence state machine from checkpoint result
    try {
      const {
        getCoherenceState
      } = require('../coherenceState');
      const csm = getCoherenceState();
      csm.transition(preCheck);
      if (preCheck.decision !== _capacityFlow.CapacityDecision.None) {
        csm.completeOperation(); // refresh was applied inline
      }
    } catch {
      /* coherence tracking is optional */
    }
  } catch {
    /* capacity flow is best-effort, never blocks the loop */
  }

  // 1. Send to AI
  // Hook: PrePrompt — allow hooks to modify prompt or block
  const hookSys = ctx._getHookSystem();
  if (hookSys) {
    try {
      const promptHr = await hookSys.trigger('PrePrompt', {
        prompt: ctx.currentMessage,
        iteration
      });
      if (promptHr.blocked) {
        ctx._hookStopRequested = true;
        ctx._hookStopReason = promptHr.reason || promptHr.context?.stopReason || 'PrePrompt';
        return {
          __loopControl: "continue"
        }; // route through the :2010 graceful hook-stop exit (hookStopped:true); a bare break falls to :10411 and mislabels the stop as max-iterations
      }
      if (promptHr.context?.prompt) {
        ctx.currentMessage = promptHr.context.prompt;
      }
      // additionalContext: clean append semantics (CC HookResult parity).
      // Lets a hook inject context without re-reading and re-assembling the
      // whole prompt — the equivalent of CC's UserPromptSubmit context inject.
      if (promptHr.context?.additionalContext) {
        const extra = String(promptHr.context.additionalContext).trim();
        if (extra) {
          ctx.currentMessage = `${ctx.currentMessage}\n\n${extra}`;
        }
      }
    } catch {
      /* hook failure should not block AI pipeline */
    }
  }

  // Auto-reasoning: resolve effort tier from user message keywords
  // Only on first iteration (the original user message); follow-ups keep same tier.
  if (iteration === 1 && ctx.effectiveChatOpts.reasoning_effort === 'auto') {
    try {
      const _autoReasoning = require('../autoReasoning');
      let tier = _autoReasoning.resolveEffort(ctx.currentMessage, {
        isSubagent: !!ctx.effectiveChatOpts._isSubagent
      });
      // T0 thinking floor: never drop below the configured minimum effort.
      const _floor = ctx._harnessProfile.thinkingFloor;
      if (_floor) {
        const _order = {
          low: 0,
          high: 1,
          max: 2
        };
        if ((_order[tier] ?? 1) < (_order[_floor] ?? 1)) {
          tier = _floor;
        }
      }
      const provider = ctx.effectiveChatOpts.provider || ctx.effectiveChatOpts.adapter || 'anthropic';
      // [DESIGN-ARCH-191] L1 adjusts FROM this tier. Gate-guarded: _cotL1Cfg null
      // ⇒ no-op ⇒ the tier flow above is untouched in the disabled path.
      if (ctx._cotL1Cfg) {
        ctx._cotL1BaseTier = tier;
      }
      const reasoningParams = _autoReasoning.effortToParams(tier, provider);
      Object.assign(ctx.effectiveChatOpts, reasoningParams);
    } catch {
      /* auto-reasoning is best-effort */
    }
  }

  // [DESIGN-ARCH-191] L1 — closed-loop reasoning budget, rounds 2..N.
  // Round 1's tier is auto-reasoning's alone (block above). This block only
  // re-reads what the rounds ALREADY cost and re-decides the tier for this one.
  // Budget only: thinking content is never modified here — content rewriting is
  // L3 and separately gated (DESIGN-ARCH-191 §6).
  if (ctx._cotL1Cfg && ctx._cotL1Cfg.enabled && iteration > 1 && ctx._cotL1History.length > 0) {
    try {
      const _cotArbiter = require('../reasoning/cotArbiter');
      const _verdict = _cotArbiter.nextTier({
        baseTier: ctx._cotL1BaseTier || 'high',
        history: ctx._cotL1History,
        cfg: ctx._cotL1Cfg,
        adjustUsed: ctx._cotL1Adjusted
      });
      if (_verdict.action !== 'hold') {
        const _provider = ctx.effectiveChatOpts.provider || ctx.effectiveChatOpts.adapter || 'anthropic';
        const _autoReasoning = require('../autoReasoning');
        Object.assign(ctx.effectiveChatOpts, _autoReasoning.effortToParams(_verdict.tier, _provider));
        ctx._cotL1Adjusted++;
      }
      ctx._loopBreadcrumb('cot-l1-arbitration', {
        iteration,
        tier: _verdict.tier,
        action: _verdict.action,
        reason: _verdict.reason
      });
    } catch {
      /* L1 is best-effort: any failure holds the current tier */
    }
  }

  // Phase 7: Create StreamingToolExecutor for pre-execution during streaming
  let _streamingExec = null;
  let _toolCallHash = null;
  // 流式阶段已经播报过「开始」的调用不再由主循环重复播报（同一张卡片闪两次）。
  const _onToolCallOnce = (name, params, iter, toolUseId) => {
    if (_streamingExec) {
      let key = '';
      try {
        key = _toolCallHash ? _toolCallHash(name, params) : '';
      } catch {
        key = '';
      }
      if (_streamingExec.wasAnnounced(toolUseId, key)) {
        return undefined;
      }
    }
    if (typeof ctx.onToolCall !== 'function') {
      return undefined;
    }
    return ctx.onToolCall(name, params, iter, toolUseId);
  };
  if (ctx.isStreamingExecEnabled(process.env)) {
    try {
      const _streamingExecModule = require('../domain/query/query/streamingToolExecutor');
      const {
        StreamingToolExecutor
      } = _streamingExecModule;
      _toolCallHash = _streamingExecModule.toolCallHash;
      const toolCalling = require('./toolCalling');
      let toolRegistry;
      try {
        toolRegistry = require('../../tools');
      } catch {
        toolRegistry = null;
      }
      _streamingExec = new StreamingToolExecutor({
        executeTools: (name, params, ctx) => toolCalling.executeTool(name, params, {
          sessionId: ctx.traceSessionId,
          callId: ctx?.callId || ctx?.id,
          ...ctx.options?.collaborationTraceContext,
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId,
          ...ctx
        }),
        // 预执行一开跑就把「开始」发出去：主循环的 onToolCall 要等 chat() 结束
        // 且 awaitAll() 归零才发，那时工具早跑完了 —— 三端都表现为「空白很久，
        // 然后突然一大段答案」，中间看不到任何工具过程。
        // 名字按主循环同一套规则规范化，保证「开始」和「结果」用同一个名字
        // 配对（宿主按同名 FIFO 收敛卡片），否则结果永远配不上、卡片卡在运行中。
        onToolCall: call => {
          if (!call) {
            return;
          }
          const canonical = ctx._canonicalizeToolCall({
            name: call.name,
            params: call.params
          });
          _streamingExec.markAnnounced(call.id || null, _toolCallHash(canonical.name, canonical.params));
          if (typeof ctx.onToolCall !== 'function') {
            return;
          }
          try {
            ctx.onToolCall(canonical.name, canonical.params, iteration, call.id || null);
          } catch {
            /* display channel is best-effort */
          }
        },
        isConcurrencySafe: name => {
          if (toolRegistry) {
            const rt = toolRegistry.get(name);
            if (rt && typeof rt.isConcurrencySafe === 'function') {
              return rt.isConcurrencySafe({});
            }
          }
          // DEPRECATED fallback: the declarative isConcurrencySafe() on the tool
          // definition (checked above) is the single source of truth. This
          // hardcoded name regex only covers tools not yet resolvable through
          // the registry and will be removed once declarative coverage is
          // complete. Do NOT add new tool names here — declare
          // isConcurrencySafe on the tool definition instead.
          return /^(read_file|readFile|grep|glob|search|web_search|webSearch|ls|quote|data_fetch|git_status|git_diff|git_log)$/i.test(name);
        }
      });
    } catch {
      /* StreamingToolExecutor not available */
    }
  }

  // ── s13: background-task completion notifications ─────────────────
  // Drain any background agents that finished since the last turn and inject
  // their <task_notification> blocks into this turn's message. Best-effort:
  // a failure here must never block the main loop. Uses a fresh task id — the
  // original spawn call already received its placeholder tool_result.
  try {
    // Drain every registered background source (sub-agents AND shell commands).
    // Each source exposes the same collectBackgroundResults() contract so the
    // loop stays agnostic to what kind of work finished.
    const _drained = [];
    for (const _modPath of ['../tools/AgentTool', '../tools/backgroundShellRegistry']) {
      try {
        const _mod = require(_modPath);
        if (_mod && typeof _mod.collectBackgroundResults === 'function') {
          const _part = _mod.collectBackgroundResults();
          if (Array.isArray(_part) && _part.length) {
            _drained.push(..._part);
          }
        }
      } catch {
        /* one bad source must not stop the others */
      }
    }
    if (_drained.length) {
      const _notif = require('../domain/query/query/taskNotification').buildTaskNotifications(_drained);
      if (_notif) {
        ctx.currentMessage = `${_notif}\n\n${ctx.currentMessage || ''}`;
        if (ctx.onToolResult) {
          ctx.onToolResult('_task_notification', {}, {
            success: true
          }, iteration, 0, `${_drained.length} background task(s) completed`);
        }
      }
    }
  } catch {
    /* notifications are best-effort and never block the loop */
  }

  // ── s15: teammate lead-inbox injection ────────────────────────────
  // Prefer the durable, session-scoped message center when the host supplied
  // a trusted runtime context. The legacy process-local bus remains the
  // compatibility path for callers without that context.
  try {
    let _teamText = null;
    let _teammateCount = 0;
    if (ctx._messageCenterRuntime) {
      const _consumed = ctx._messageCenterRuntime.service.consumeMessages({
        ownerUserId: ctx._messageCenterRuntime.ownerUserId,
        sessionId: ctx._messageCenterRuntime.sessionId,
        runtimeId: ctx._messageCenterRuntime.runtimeId,
        runtimeGeneration: ctx._messageCenterRuntime.runtimeGeneration,
        turnId: ctx._messageCenterRuntime.turnId
      });
      _teammateCount = _consumed.messages.length;
      if (_teammateCount > 0) {
        _teamText = _consumed.messages.map(m => {
          const tag = m.kind && m.kind !== 'agent' ? ` type="${m.kind}"` : '';
          return `<teammate-message from="${m.sender_name}"${tag}>\n${m.body_text}\n</teammate-message>`;
        }).join('\n');
        ctx._pendingMessageCenterConsumption = ctx._messageCenterRuntime;
      }
    } else {
      _teamText = require('../../tools/teammateBus').collectTeammateMessagesAsText();
      _teammateCount = _teamText ? 1 : 0;
    }
    if (_teamText) {
      ctx.currentMessage = `${_teamText}\n\n${ctx.currentMessage || ''}`;
      if (ctx.onToolResult) {
        ctx.onToolResult('_teammate_message', {}, {
          success: true
        }, iteration, 0, ctx._messageCenterRuntime ? `${_teammateCount} session message(s) received` : 'teammate message(s) received');
      }
    }
  } catch {
    /* teammate injection is best-effort and never blocks the loop */
  }

  // ── s20: refresh the MCP tool partition before assembling the pool ────
  // This is the per-turn slot the s19 bridge was missing: every iteration,
  // re-sync the registry's MCP partition to the currently-connected servers
  // so a `connect_mcp` from the previous turn makes its `mcp__server__tool`
  // tools callable this turn, and a disconnect drops them. Cheap no-op when
  // no servers are connected; never throws into the loop.
  try {
    require('../domain/messaging/mcp/toolPool').refreshMcpToolPool();
  } catch {
    /* MCP pool refresh is best-effort and never blocks the loop */
  }

  // 每轮重置流式重复守卫：退化只在单轮的流内成立。
  ctx._streamRepetitionTripped = false;
  ctx._streamRepGuard = ctx._streamRepetitionGuard.isEnabled() ? ctx._streamRepetitionGuard.create() : null;
  // 每轮重置惯性前缀缓冲：_inertialStreamed 仅承载「本轮」流出的文本；跨轮的
  // 已产出前缀由 _inertialCarryover 持久保存，不在此清空。
  ctx._inertialStreamed = '';

  // 断线惯性 · Seam 0(无感衔接）：上一轮检测到断线惯性回合并完成了已下达的工具调用,
  // 这次模型调用就是「重连」——在循环顶部唯一 chokepoint 把重连提示前置注入 currentMessage,
  // 让重连后的模型显式知道「刚断过线、以上结果由惯性完成」从而据此续跑、勿重复。pull-clear。
  const _reconnectHint = ctx._turn.takeInertiaReconnectHint();
  if (_reconnectHint) {
    ctx.currentMessage = `${_reconnectHint}\n\n${ctx.currentMessage || ''}`;
  }

  // [AI-弱模型·照抄] 不信任弱模型:多套「照着做」的确定性流程注入(判定在 procedureCatalog 纯叶子,
  //   这里只做 IO)。首轮据用户消息匹配到某类高频任务 → 把整套编号流程前置注入 currentMessage,让弱
  //   模型「照着做」而非「开盲盒」。只在首轮注入一次(coding profile 已始终带流程**索引**,这里补**完整步骤**)。
  //   门控 KHY_PROCEDURE_CATALOG(parent KHY_WEAK_MODEL_GUIDANCE)关 → matchProcedure 返 null,逐字节
  //   回退(不注入)。整块 try/catch fail-soft,叶子出错绝不阻断主循环。
  if (iteration === 1) {
    try {
      const _pc = require('../procedureCatalog');
      const _proc = _pc.matchProcedure(ctx.originalUserMessage || ctx.userMessage || '', process.env);
      if (_proc) {
        const _block = _pc.buildProcedureBlock(_proc);
        if (_block) {
          ctx.currentMessage = `${_block}\n\n${ctx.currentMessage || ''}`;
          try {
            ctx._loopBreadcrumb('procedure-catalog', {
              iteration,
              procedure: _proc.id
            });
          } catch {
            /* breadcrumb best-effort */
          }
        }
      }
    } catch {
      /* procedure catalog best-effort — never block delivery on its own errors */
    }

    // 让 khyos 学会用自然语言驱动别的 agent:首轮据用户消息**确定性识别**是否点名某外部 agent
    // (「用 claude code…」「让 codex 跑测试」「叫 opencode 改这个」)。命中 → 前置注入一次性
    // 路由 nudge,逼弱模型真的用 Agent 工具委派(delegatable)或提示顶层 `khy <name>` 启动,而非
    // 内联硬啃或口头敷衍。coding profile 已始终带**能力指令**,这里补**点名时的确定性路由**。
    // 门控 KHY_EXTERNAL_AGENT_NUDGE(parent KHY_EXTERNAL_AGENT_DIRECTIVE)关 → detect 返 null,
    // 逐字节回退(不注入)。整块 try/catch fail-soft,叶子出错绝不阻断主循环。
    try {
      const _ead = require('../externalAgentDirective');
      // 用 originalUserMessage(1188 行声明的原始用户消息)——不能用 sanitizedUser,
      // 后者在本函数 4005 行才 const 声明,此处(2467)引用会触发 TDZ ReferenceError
      // 被下面 catch 静默吞掉,使 nudge 永不注入(实测:点名「用 claude code」也从不委派)。
      const _userMsg = ctx.originalUserMessage || ctx.userMessage || '';
      const _hit = _ead.detectExternalAgentRequest(_userMsg, process.env);
      if (_hit) {
        // G1 凭据：把「用户本轮确实点名」这一确定性事实按 turn 记入票券，工具侧核销。
        // 凭据必须由这里签发——工具侧看不到用户原文，模型自写标记换不到放行（2026-10-15）。
        // turnId 为空（traceSession 未就绪）时不签发：宁可不委派，也不给一张跨轮有效的票。
        try {
          require('../delegationTicket').issueDelegationTicket(ctx._turnId, _hit.id);
        } catch {
          /* 签发失败 ⇒ G1 不成立 ⇒ 工具侧 fail-closed 回自做，不会误放行 */
        }
        const _nudge = _ead.buildExternalAgentNudge(_userMsg, process.env);
        if (_nudge) {
          ctx.currentMessage = `${_nudge}\n\n${ctx.currentMessage || ''}`;
          try {
            ctx._loopBreadcrumb('external-agent-route', {
              iteration,
              agent: _hit.id,
              ticketed: !!ctx._turnId
            });
          } catch {
            /* breadcrumb best-effort */
          }
        }
      }
    } catch {
      /* external agent nudge best-effort — never block delivery on its own errors */
    }

    // 诊断锚定:用户在追问「为什么报这个错」且上一轮有已捕获的真实失败 → 前置注入一次性
    // [SYSTEM: 诊断锚定],pin 那条真因逼模型先诊断它,而非抓表层 token(如状态码数字)另起
    // 无关调查(实测:model_not_found 404 → 弱模型跑去查 nginx.conf)。门控 KHY_DIAGNOSTIC_GROUNDING
    // (parent KHY_WEAK_MODEL_GUIDANCE)关 → detect 返 false / build 返 null → 逐字节回退(不注入)。
    // 整块 try/catch fail-soft,叶子出错绝不阻断主循环。
    try {
      const _dg = require('../diagnosticGrounding');
      if (_dg.detectWhyFailureQuestion(ctx.originalUserMessage || ctx.userMessage || '', process.env)) {
        const _ground = _dg.buildGroundingDirective(undefined, process.env);
        if (_ground) {
          ctx.currentMessage = `${_ground}\n\n${ctx.currentMessage || ''}`;
          try {
            ctx._loopBreadcrumb('diagnostic-grounding', {
              iteration
            });
          } catch {
            /* breadcrumb best-effort */
          }
        }
      }
    } catch {
      /* diagnostic grounding best-effort — never block delivery on its own errors */
    }
  }

  // ── 上下文压缩：接近模型窗口时自动压缩 ─────────────────────
  // 对抗式核验：超过上下文分母后没有压缩上下文仍可继续交谈 → 此处接入。
  // 触发条件：累积 token > toolLoopCompactTriggerTokens(window, budget)（与底栏
  // autoCompactAt 同源，[DESIGN-ARCH-135] §8）。
  try {
    let _ccCtxWindow = Number(ctx.effectiveChatOpts?.contextWindowTokens) || 0;
    // 如果调用方未传入上下文窗口，从 aiGateway 获取（同步缓存或异步探测）
    if (_ccCtxWindow <= 0 && ctx.effectiveChatOpts?.preferredModel) {
      try {
        const _gw = require('../gateway/aiGateway');
        _ccCtxWindow = _gw.getModelContextWindow(ctx.effectiveChatOpts.preferredModel) || 0;
      } catch {
        /* fail-soft */
      }
    }
    // 最终回退：使用上下文窗口默认值
    if (_ccCtxWindow <= 0) {
      try {
        _ccCtxWindow = require('../../constants/contextWindowDefaults').UNKNOWN_MODEL_CONTEXT_WINDOW;
      } catch {
        _ccCtxWindow = 128000;
      }
    }
    if (_ccCtxWindow > 0 && ctx.conversationMessages.length >= 5) {
      const _ccEstFn = text => {
        try {
          return require('../khyUpgradeRuntime').estimateTokens(text);
        } catch {
          return Math.ceil((text || '').length / 4);
        }
      };
      const _ccTotalTokens = ctx.conversationMessages.reduce((s, m) => s + _ccEstFn(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')), 0);
      // 阈值与底栏倒计时**同源**（[DESIGN-ARCH-135] §8）：有本轮预算就走
      // autoCompactTriggerTokens(budget)（与底栏同一个表达式，结构上不可能漂移）；
      // 拿不到预算 → 回退 window × 0.7，与改动前逐字节相同（可回滚）。
      const _ccThreshold = (() => {
        try {
          return require('../contextRouter').toolLoopCompactTriggerTokens(_ccCtxWindow, ctx.effectiveChatOpts && ctx.effectiveChatOpts.contextBudgetTokens);
        } catch {
          return Math.floor(_ccCtxWindow * 0.7);
        }
      })();
      if (_ccTotalTokens > _ccThreshold) {
        const cc = require('../contextCompressor');
        // 过程显示（规则 2.6 多阶段进度）：压缩是一次含模型往返的长停顿，必须
        // 让宿主 UI 能画出「正在压缩对话…」而不是静默卡住。onCompactionPhase
        // 沿 TUI 既有的 phase:'compacting' 进度条管线走（useQueryBridge 桥接）；
        // 未传回调（headless/测试）→ 静默跳过，行为不变。
        const _ccStartedAt = Date.now();
        const _ccBeforeTokens = _ccTotalTokens;
        let _ccPhaseEmitted = false;
        if (typeof ctx.options.onCompactionPhase === 'function') {
          try {
            ctx.options.onCompactionPhase({
              phase: 'compacting',
              stage: 'starting',
              pct: 5,
              tokensBefore: _ccBeforeTokens,
              startedAt: _ccStartedAt
            });
            _ccPhaseEmitted = true;
          } catch {
            /* observer only */
          }
        }
        // 触发时机修复（2026-09-26）：contextWindowTokens 必须传**本轮预算**而非
        // 真实窗口。compress() 内部以「传入分母 × 0.70」为门槛；此处触发线是
        // budget × 0.75 ≈ 0.6 × window，分母若传窗口，压缩器会在门口再要 0.7 ×
        // window 才肯干活 → 触发点与门槛之间每次迭代都白调一次压缩并刷「未达
        // 触发线」跳过通知（分母错位即 BUG 形态）。有预算走预算；无预算回退窗口，
        // 与改动前逐字节相同（可回滚）。
        const _ccBudget = Number(ctx.effectiveChatOpts?.contextBudgetTokens) || 0;
        let _ccAfterTokens = _ccBeforeTokens;
        try {
          const _ccResult = await cc.compress(ctx.conversationMessages, {
            estimateTokensFn: _ccEstFn,
            callModelFn: ctx.chat,
            contextWindowTokens: _ccBudget > 0 ? _ccBudget : _ccCtxWindow,
            // 压缩期搬走的图片/大输出落进「本会话的 reports/tool-outputs/<sid>/」；
            // 不传则落 _unsessioned 桶（不变量仍成立，但按会话检索会散）。
            sessionId: ctx.traceSessionId || undefined,
            // compress() 内部里程碑（pruning 分割/瘦身 → summarizing 模型往返）
            // 转发到宿主的压缩事件通道，REPL/TUI 的进度条才有真实地板可画。
            onPhase: p => {
              if (!_ccPhaseEmitted || typeof ctx.options.onCompactionPhase !== 'function') {
                return;
              }
              try {
                ctx.options.onCompactionPhase({
                  phase: 'compacting',
                  stage: p && p.stage,
                  pct: p && p.pct,
                  tokensBefore: _ccBeforeTokens,
                  startedAt: _ccStartedAt
                });
              } catch {
                /* observer only */
              }
            }
          });
          if (_ccResult.compressed) {
            _ccAfterTokens = _ccResult.compressed.reduce((s, m) => s + _ccEstFn(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')), 0);
          }
          if (_ccResult.compressed && (_ccResult.usedMicrocompact || _ccResult.compressed.length < ctx.conversationMessages.length)) {
            const _before = ctx.conversationMessages.length;
            // 微压缩（T-039）条数不变、只把旧工具结果换成占位符：最近一组恒保留
            // （keep≥1），末条 user 内容逐字节不变，无需重建 currentMessage——
            // 本轮已加的前缀（诊断 grounding :2925）重建反而会丢。
            const _micro = _ccResult.usedMicrocompact === true;
            ctx.conversationMessages = _ccResult.compressed;
            // 重建 currentMessage 为压缩后的最后一条用户消息
            const _lastUser = [...ctx.conversationMessages].reverse().find(m => m.role === 'user');
            if (_lastUser && !_micro) {
              ctx.currentMessage = _lastUser.content;
            }
            if (ctx.context && typeof ctx.context.onActivity === 'function') {
              try {
                ctx.context.onActivity({
                  phase: 'context_compressed',
                  before: _before,
                  after: ctx.conversationMessages.length,
                  freedTokens: _ccResult.freedTokens || 0
                });
              } catch {
                /* non-critical */
              }
            }
          }
        } finally {
          // 终止符：发了 compacting 就必须配一次 compacted，任何出口恰好一次——
          // 否则进度条/spinner 文案留屏（buildSlidingWindow done 兜底的同一纪律）。
          // 压缩被跳过时 tokensAfter == tokensBefore，TUI 结果行自然省略、进度条照常卸下。
          if (_ccPhaseEmitted && typeof ctx.options.onCompactionPhase === 'function') {
            try {
              ctx.options.onCompactionPhase({
                phase: 'compacted',
                tokensBefore: _ccBeforeTokens,
                tokensAfter: _ccAfterTokens,
                durationMs: Date.now() - _ccStartedAt
              });
            } catch {
              /* observer only */
            }
          }
        }
      }
    }
  } catch {
    /* 压缩失败不影响主流程 */
  }
  if (ctx._loopFsm) {
    ctx._loopFsm.fire('send', {
      iteration
    });
  }
  let aiResult;
  // The batch payload rides THIS call only — beginChatCall() moves it out of
  // the turn state and clears it immediately, so no later iteration can
  // re-send it.
  const _callOpts = {
    ...ctx.effectiveChatOpts,
    ...ctx._turn.beginChatCall(),
    // Force tool use only on the FIRST iteration so the model actually
    // starts acting. On later iterations relax to 'auto' so it can narrate
    // between tool calls and write a natural-language closing summary —
    // a forced ('required'/'any') tool_choice makes the API suppress all
    // assistant text, which is the root cause of "no narration".
    _intentToolChoice: iteration === 1 && !ctx._forceNoToolsNext ? ctx.effectiveChatOpts._intentToolChoice : undefined,
    _isFollowUp: iteration > 1,
    // Forced-summarization turn (Fix #3): suppress function-calling for this one
    // turn so the model can only write the closing summary. One-shot — cleared
    // immediately after the call so the next turn behaves normally.
    _forceNoTools: ctx._forceNoToolsNext,
    _streamingExecutor: _streamingExec
  };
  // Capture THIS turn's tools-free intent before the one-shot reset below
  // clears _forceNoToolsNext; resolveToolCalls reads it to suppress dispatch.
  const _turnForceNoTools = _callOpts._forceNoTools;
  try {
    aiResult = await ctx.chat(ctx.currentMessage, _callOpts);
  } catch (chatErr) {
    // 防御纵深(门 KHY_TOOL_LOOP_CHAT_GUARD,默认开):网关契约是 generate() 返回
    // success:false 而非抛;但真正*意外*的异常(适配器 bug/解析崩溃/非预期 TypeError)
    // 会从这里穿透到调用方,杀掉整个多日无人值守 run。把它归一成「诚实的本轮结束」
    // 并 return——本轮优雅收尾、会话继续下一步,而不是让一次意外抛出中断连续几天的运行。
    // 门关 → 逐字节回退:重新抛出,恢复今日「异常穿透到调用方」的行为。
    // (T-012 第二步:门判定/重试/返回形状抽至 loop/chatGuardFlow.js,此处只做
    // 裁决落地——重抛同一对象、置位 _parseErrorRetried、赋回 aiResult。)
    const _guardVerdict = await ctx._handleUnexpectedChatError({
      chatErr,
      iteration,
      chat: ctx.chat,
      currentMessage: ctx.currentMessage,
      callOpts: _callOpts,
      streamingExec: _streamingExec,
      loopFsm: ctx._loopFsm,
      toolCallLog: ctx.toolCallLog,
      parseErrorRetried: ctx._parseErrorRetried
    });
    if (_guardVerdict.action === 'rethrow') {
      throw chatErr;
    }
    if (_guardVerdict.parseErrorRetried) {
      ctx._parseErrorRetried = true;
    }
    if (_guardVerdict.action === 'return') {
      // A caught chat failure is a real terminal state, not an unrecorded
      // fall-through. Preserve the guard's original error payload while
      // making the stop reason explicit for callers and journal readers.
      ctx._jEnd('unexpected-chat-error', false, iteration);
      return {
        __loopControl: "return",
        value: {
          ..._guardVerdict.result,
          stopReason: 'error'
        }
      };
    }
    if (_guardVerdict.touchedActivity) {
      ctx.lastActivityTime = Date.now();
    }
    aiResult = _guardVerdict.aiResult;
  }
  if (ctx._pendingMessageCenterConsumption && aiResult) {
    try {
      ctx._pendingMessageCenterConsumption.service.completeConsumption({
        ownerUserId: ctx._pendingMessageCenterConsumption.ownerUserId,
        sessionId: ctx._pendingMessageCenterConsumption.sessionId,
        runtimeGeneration: ctx._pendingMessageCenterConsumption.runtimeGeneration,
        turnId: ctx._pendingMessageCenterConsumption.turnId
      });
    } catch {
      /* at-least-once replay will reconcile an uncertain consumption */
    }
    ctx._pendingMessageCenterConsumption = null;
  }
  ctx._forceNoToolsNext = false;

  // Phase 7: Await all streaming pre-executions before checking cache
  if (_streamingExec) {
    try {
      await _streamingExec.awaitAll();
    } catch {
      /* non-critical — individual results still cached */
    }
  }

  // Activity: AI responded (even if error, the channel is alive)
  ctx.lastActivityTime = Date.now();
  if (ctx._loopFsm) {
    ctx._loopFsm.fire('ai_replied', {
      iteration,
      errorType: aiResult && aiResult.errorType || undefined
    });
  }
  if (typeof ctx.onCost === 'function' && aiResult && aiResult.tokenUsage) {
    try {
      ctx.onCost(aiResult.tokenUsage);
    } catch {
      /* non-critical projection */
    }
  }
  // Whole-loop cumulative usage for the return payloads (fix: callers only
  // saw the LAST round's usage, e.g. "62 tokens" after a 9-minute session).
  if (aiResult && aiResult.tokenUsage) {
    ctx._accumUsage(ctx._usageTotals, aiResult.tokenUsage);
  }
  // 系统层 D2 — accumulate this round's spend for the budget governor. Disabled
  // (ceiling 0) ⇒ extractTokenCount still runs but the top-of-loop assessBudget
  // is always 'ok', so this is observability-only and byte-identical legacy.
  // The amount dimension accumulates the same round priced in CNY (same
  // per-round-total spend notion as the token count: each call re-pays for its
  // growing input context, which is exactly what a cost ceiling should bound).
  if (ctx._tokenBudget && aiResult && aiResult.tokenUsage) {
    const _round = ctx._tokenBudget.extractTokenCount(aiResult.tokenUsage);
    ctx._tokensSpent += _round;
    if (ctx._costPricing) {
      const _buckets = ctx._tokenBudget.extractInputOutputTokens(aiResult.tokenUsage);
      const _roundCNY = ctx._costPricing(aiResult.provider, _buckets.input, _buckets.output);
      if (Number.isFinite(_roundCNY) && _roundCNY > 0) {
        ctx._costSpentCNY += _roundCNY;
      }
    }
    if (ctx._tokenBudgetCfg.ceiling > 0 && _round > 0) {
      try {
        require('../advancedDiagnostics').getInstance().recordTokenUsage(_round);
      } catch {
        /* observability only */
      }
    }
  }

  // 断线惯性 · Seam 1（完成已下达的工具调用）：流式层在瞬断且已有进度时交回 PARTIAL
  // (interrupted:true + 已下达 toolUseBlocks,无 errorType)。这些调用不需要模型即可完成,
  // 让它们落入下方常规解析/执行路径(惯性完成);但先剔除被中断截断、参数残缺的坏块,避免
  // 执行垃圾调用。同时置「重连提示」,由 Seam 0 在下一次模型调用(重连)前注入,实现无感衔接。
  // 严格只认 interrupted partial：真正的 errorType 断线没有可执行 block,不在此处理。
  if (ctx._inertia && ctx._inertia.isInertiaTurn(aiResult)) {
    try {
      const {
        executable,
        dropped
      } = ctx._inertia.filterExecutableBlocks(aiResult.toolUseBlocks);
      aiResult.toolUseBlocks = executable; // 仅放行可执行块 → 常规 hasStructuredToolUse 路径执行
      const _names = executable.map(b => b && (b.name || b.function && b.function.name) || '').filter(Boolean);
      ctx._turn.inertiaReconnectHint = ctx._inertia.buildModelReconnectHint({
        executedTools: _names,
        droppedCount: dropped.length
      });
      ctx._inertiaEvents.push({
        iteration,
        executed: executable.length,
        dropped: dropped.length
      });
    } catch {
      /* 惯性接缝 fail-soft：异常则退回原盲目执行,绝不阻断循环 */
    }
  }
  return {
    __loopControl: null,
    state: {
      iteration: iteration,
      toolResults: toolResults,
      hookSys: hookSys,
      _streamingExec: _streamingExec,
      _onToolCallOnce: _onToolCallOnce,
      aiResult: aiResult,
      _turnForceNoTools: _turnForceNoTools
    }
  };
}

module.exports = { prepareToolUseTurn };
