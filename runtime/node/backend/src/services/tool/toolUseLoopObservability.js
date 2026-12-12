"use strict";
async function runObservabilityPath(ctx) {
  // Observability (default OFF, zero output change): when KHY_CAPABILITY_ROUTE_DEBUG
  // is set, compose and surface the inspectable capability route for this turn
  // so the user can SEE which capabilities composed and why others were skipped
  // — the whole point of cut 1. Composition is read-only and never gates any
  // seam; the seams still fire at their own isEnabledAt() checks above.
  if (ctx._envFlagEnabled(process.env.KHY_CAPABILITY_ROUTE_DEBUG, false)) {
    try {
      const _route = ctx._capMatrix.composeRoute({
        signals: {
          modes: ctx._activatedModes
        },
        ctx: ctx._capCtx()
      });
      ctx._lastCapabilityRoute = _route;
      if (ctx.onToolResult) {
        ctx.onToolResult('_capability_route', {}, {
          success: true
        }, ctx.iteration, 0, ctx._formatCapRoute(_route));
      }
    } catch {
      /* route observability is best-effort and never blocks the loop */
    }
  }

  // 2a. Parse execution plan from first response (task decomposition)
  if (ctx.iteration === 1 && ctx.isComplex && !ctx.executionPlan) {
    ctx.executionPlan = ctx._parseExecutionPlan(ctx.aiResult.reply);
    if (ctx.executionPlan && ctx.onPlanReady) {
      ctx.onPlanReady(ctx.executionPlan);
    }
  }

  // 2a-bis. 关键节点主动汇报（语义半）：模型可在任意一轮吐出 <finding> 标记
  // （根因/突破/受阻）。不按 iteration 门控；子 agent 抑制。原始标记由
  // _stripExecutionPlan 在所有显示点剥离，这里只把结构化 finding 发给消费者。
  if (ctx._keyFindings && typeof ctx.onKeyFinding === 'function' && !ctx.effectiveChatOpts._isSubagent) {
    try {
      for (const f of ctx._keyFindings.parseModelFindings(ctx.aiResult.reply, process.env) || []) {
        ctx.onKeyFinding(f);
      }
    } catch {
      /* reporting is best-effort and never blocks the loop */
    }
  }

  // Also include legacy [CMD:...] commands as pseudo-tool-calls
  if (ctx.aiResult.commands && ctx.aiResult.commands.length > 0) {
    for (const cmd of ctx.aiResult.commands) {
      ctx.toolCalls.push({
        name: '_legacy_cmd',
        params: {
          command: cmd
        },
        legacy: true
      });
    }
  }
  ctx.toolCalls = ctx._rewriteShellCallsForAppLaunch(ctx.toolCalls, ctx.userMessage);

  // CC 对齐计划模式收尾:模型调 ExitPlanMode 表示计划已就绪。计划模式下拦在任何工具派发 / 只读闸
  // 之前——把计划参数交回宿主(TUI → PlanApproval 审阅框:planPhase='reviewing'),并按终端契约收口
  // 本轮循环。仅当 planMode(本轮计划模式)才拦,避免普通轮误调 ExitPlanMode 时被截停。cancel 动作
  // 不交计划(宿主回落普通模式)。fail-soft:回调抛错绝不阻断收口。
  if (ctx.planMode) {
    const _exitPlan = ctx.toolCalls.find(c => c && (c.name === 'ExitPlanMode' || c.name === 'exit_plan_mode'));
    if (_exitPlan) {
      const _exitParams = _exitPlan.params || {};
      if (_exitParams.action !== 'cancel' && typeof ctx.onExitPlanMode === 'function') {
        // 分叉阶段通知：回合在此分叉出「等待计划审批」，用户批准/取消都发生在
        // 循环之外（批准 = 新回合）。FSM 此前停在 parse_ai_output 被非终态遗弃，
        // 补 fire('finish') 让影子机诚实收口（阶段链显示「等待选择 → 已完成」）。
        if (typeof ctx.onPhase === 'function') {
          try {
            ctx.onPhase({
              kind: 'fork',
              fork: 'plan_review',
              at: Date.now()
            });
          } catch {
            /* observer only */
          }
        }
        try {
          ctx.onExitPlanMode(_exitParams);
        } catch {
          /* fail-soft:计划投递绝不阻断收口 */
        }
      }
      if (ctx._loopFsm) {
        try {
          ctx._loopFsm.fire('finish', {
            planExit: true
          });
        } catch {
          /* shadow FSM never throws */
        }
      }
      let _planProse = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply));
      // Plan-exit turns may carry ONLY a tool_use block (empty prose): fall
      // back to the honest end-of-loop reply instead of returning silence.
      if (!String(_planProse || '').trim()) {
        _planProse = ctx._buildLoopEndFallbackReply(ctx.toolCallLog, {
          iterations: ctx.iteration,
          userMessage: ctx.originalUserMessage
        });
      }
      return {
        __loopControl: "return",
        value: ctx._finalExit('plan-exit', true, {
          finalResponse: _planProse,
          terminalNotice: '',
          toolCallLog: ctx.toolCallLog,
          iterations: ctx.iteration,
          provider: ctx.aiResult.provider,
          tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult.tokenUsage),
          conversationMessages: ctx.conversationMessages,
          harnessProfile: ctx._harnessProfile,
          planExit: {
            action: _exitParams.action || 'approve'
          }
        })
      };
    }
  }

  // Patch empty web_search queries — models sometimes decide to search
  // but fail to include the query parameter.  Derive from user message.
  ctx._patchEmptySearchQuery(ctx.toolCalls, ctx.originalUserMessage);

  // Patch empty shell commands — small models output ▶ Bash() with no command.
  // Infer from user request context (e.g. "整理桌面" → list Desktop).
  ctx._patchEmptyShellCommand(ctx.toolCalls, ctx.originalUserMessage);

  // Patch empty local search keyword — small models output Search() with no args.
  ctx._patchEmptyLocalSearchKeyword(ctx.toolCalls, ctx.originalUserMessage);

  // Drop degenerate no-op prose echoes (e.g. `echo "好的，给你讲个笑话："` on a
  // text-only turn). Such a call has no side effect and reprints text the model
  // already wrote; re-dispatching it trips the identical-result guardrail. When
  // this leaves zero calls, the loop delivers the model's reply directly.
  if (ctx._degenerateShellEcho && typeof ctx._degenerateShellEcho.filterDegenerateEchoCalls === 'function') {
    try {
      const before = ctx.toolCalls.length;
      const res = ctx._degenerateShellEcho.filterDegenerateEchoCalls(ctx.toolCalls, process.env);
      if (res && Array.isArray(res.toolCalls) && res.dropped > 0) {
        ctx.toolCalls = res.toolCalls;
        ctx._loopBreadcrumb('degenerate-echo-dropped', {
          dropped: before - ctx.toolCalls.length,
          remaining: ctx.toolCalls.length,
          iteration: ctx.iteration
        });
      }
    } catch {
      /* fail-soft: keep every call on any error */
    }
  }

  // Auto-web-search: only inject when the shared source classifier says the
  // answer needs external/current evidence. Local reads and local project
  // investigation must stay on Read/Glob/Grep even when wording says "查一下".
  ctx.autoWebSearchInjected = false;
  ctx.autoScaffoldInjected = false;
  const _autoSearchText = ctx._sanitizeSearchSourceMessage(ctx.originalUserMessage);
  const _autoSearchAssessment = ctx._searchNecessity && typeof ctx._searchNecessity.assessSearchNeed === 'function' ? ctx._searchNecessity.assessSearchNeed(_autoSearchText) : null;
  const _autoSearchSourceAllowed = !_autoSearchAssessment || _autoSearchAssessment.reason === 'disabled' ? ctx._looksLikeInfoSearchRequest(ctx.originalUserMessage) : _autoSearchAssessment.source === 'web-research' && _autoSearchAssessment.need === 'required';
  if (ctx.toolCalls.length === 0 && ctx.iteration === 1 && ctx._envFlagEnabled(process.env.KHY_AUTO_WEBSEARCH_ON_INFO_TASK, true) && !ctx.userToolConstraints.disallowAllTools && !ctx.userToolConstraints.disallowSearch && ctx._looksLikeInfoSearchRequest(ctx.originalUserMessage) && _autoSearchSourceAllowed &&
  // 重复输出修复(P0):模型本轮已流式输出实质答案时不再注入后台搜索——否则搜索结果回灌
  // 会驱动模型基于结果把同一答案复述一遍并附加引用,造成屏幕上出现两遍近似内容。
  !(ctx._sawStreamedText && ctx._answerEchoGuard.isSubstantive(ctx.aiResult.reply))) {
    const maxAutoQueries = ctx._parsePositiveInt(process.env.KHY_AUTO_WEBSEARCH_QUERY_CANDIDATES, 3, 1, 6);
    const configuredMode = ctx.options?.autoWebSearchMode || ctx.options?.autoWebSearch?.mode || process.env.KHY_AUTO_WEBSEARCH_MODE || 'auto';
    const resolvedMode = ctx._resolveAutoWebSearchMode(ctx.originalUserMessage, configuredMode);
    const candidates = ctx._buildSearchQueryCandidates(ctx.originalUserMessage, maxAutoQueries, resolvedMode);
    if (candidates.length > 0) {
      ctx.toolCalls = candidates.map(query => ({
        name: 'web_search',
        params: {
          query
        }
      }));
      ctx.autoWebSearchInjected = true;
      // 记录本轮曾注入 auto-web-search,供回声断路器放宽 lenRatioMax(见上方拦截处)。
      ctx._autoWebSearchInjectedThisTurn = true;
    }
  }

  // Auto-scaffold: when intent is project structure creation and no tool call
  // was returned, infer a scaffold spec from user text and execute directly.
  // Sanitize to strip [System Skill/Memory/Context] hints injected by the
  // agentic harness — their descriptions contain words like "scaffold" and
  // "initialize...project" that would otherwise false-positive every request.
  const sanitizedOriginal = ctx._sanitizeSearchSourceMessage(ctx.originalUserMessage);
  const scaffoldOriginal = ctx._sanitizeSearchSourceMessage(ctx.originalUserMessage, {
    collapseWhitespace: false
  });
  if (ctx.toolCalls.length === 0 && ctx.iteration === 1 && ctx._envFlagEnabled(process.env.KHY_AUTO_SCAFFOLD_ON_INTENT, true) && !ctx.userToolConstraints.disallowAllTools && ctx._looksLikeProjectScaffoldRequest(scaffoldOriginal)) {
    const defaultConcurrency = ctx._parsePositiveInt(process.env.KHY_SCAFFOLD_DEFAULT_CONCURRENCY, 4, 1, 16);
    const parsedScaffold = ctx._extractScaffoldSpecFromMessage(scaffoldOriginal, {
      defaultConcurrency
    });
    if (parsedScaffold) {
      ctx.toolCalls = [{
        name: 'scaffoldFiles',
        params: parsedScaffold
      }];
      ctx.autoScaffoldInjected = true;
    }
  }

  // ── Proactive collaboration (DESIGN-ARCH-031) ─────────────────────────
  // When the lead agent is handed a clearly decomposable, multi-deliverable
  // task but the model itself emitted no tool call, proactively DECOMPOSE the
  // task and DELEGATE the independent pieces to a bounded fan-out of
  // collaborating sub-agents (the orchestrated `agent` path), instead of
  // grinding the parts serially or waiting for the user to ask for sub-agents.
  // This is the seam that turns "passive serial response" into "proactive
  // collaboration". Guards: lead loop only (!_isSubagent — never recurse),
  // agent tool must be in the pool, env-gated, conservative detector, fail-soft.
  ctx.autoCollaborationInjected = false;
  if (ctx.toolCalls.length === 0 && ctx.iteration === 1 && !ctx.autoWebSearchInjected && !ctx.autoScaffoldInjected && !ctx.effectiveChatOpts._isSubagent && !ctx.userToolConstraints.disallowAllTools) {
    try {
      let _agentToolAvailable = false;
      try {
        const _tr = require('../../tools');
        _agentToolAvailable = !!(_tr && typeof _tr.get === 'function' && (_tr.get('agent') || _tr.get('Task')));
      } catch {
        /* tool registry unavailable → treat agent tool as absent */
      }
      const _collab = require('../proactiveCollaboration');
      const _proposal = _collab.proposeCollaboration(ctx.originalUserMessage, {
        // byte-identical to _envFlagEnabled(KHY_PROACTIVE_COLLAB, true): the
        // outer if already enforces iteration===1 && toolCalls.length===0 &&
        // !_isSubagent, a superset of the descriptor's firstTurnEmptyNoSub.
        enabled: ctx._capMatrix.isEnabledAt(ctx.CAP_SEAMS.PRE_DISPATCH, 'proactiveCollab', ctx._capCtx()),
        agentToolAvailable: _agentToolAvailable
      });
      if (_proposal.inject && _proposal.toolCall) {
        ctx.toolCalls = [_proposal.toolCall];
        ctx.autoCollaborationInjected = true;
        if (ctx.onToolResult) {
          ctx.onToolResult('_proactive_collaboration', {}, {
            success: true
          }, ctx.iteration, 0, _proposal.reason);
        }
      }
    } catch {
      /* proactive collaboration is best-effort and never blocks the loop */
    }
  }
  const intentFilter = ctx._filterToolCallsByIntent(ctx.toolCalls, ctx.originalUserMessage, ctx.userToolConstraints);
  ctx.removedConstraintCalls = Array.isArray(intentFilter.removedByConstraint) ? intentFilter.removedByConstraint : [];
  const removedIntentMismatchCalls = Array.isArray(intentFilter.removedByIntent) ? intentFilter.removedByIntent : [];
  ctx.toolCalls = Array.isArray(intentFilter.kept) ? intentFilter.kept : ctx.toolCalls;

  // ── Unknown-Problem Handler state machine (DESIGN-ARCH-050) ──────────
  // Flag-gated (KHY_UNKNOWN_PROBLEM_HANDLER, default off); fail-open — the
  // handler must never break the loop. Two structure-driven state locks:
  //   (a) Info-request gate: the model emitted a 🔍 未知点识别 / ❓ 确认信息
  //       structure, i.e. it is WAITING for the user. Clear any tool calls so
  //       the existing empty-toolCalls path returns the questions to the user
  //       instead of executing on unconfirmed assumptions. This is the code
  //       half of the "NEVER skip 信息请求 to directly 执行" double-constraint
  //       (the prompt half forbids emitting execution structure before a plan
  //       is chosen; the code half enforces it even if the model slips).
  //   (b) Deviation rollback: the model emitted a ⚠️ 偏离预警, i.e. a step
  //       failed. Inject the context-sanitization directive once so the next
  //       reasoning round drops the failed assumptions instead of looping on
  //       them. Bounded to a single injection per turn to avoid spin.
  ctx._uphInfoRequestActive = false;
  try {
    const _uph = require('../unknownProblemHandler');
    // module-kind flag: isEnabledAt delegates to unknownProblemHandler.isEnabled()
    // (precondition is PRE.always), so this is byte-identical to _uph.isEnabled().
    if (ctx._capMatrix.isEnabledAt(ctx.CAP_SEAMS.EMPTY_TOOLCALLS, 'unknownProblem', ctx._capCtx())) {
      if (_uph.isInfoRequest(ctx.aiResult.reply) && ctx.toolCalls.length > 0) {
        if (ctx.onToolResult) {
          ctx.onToolResult('_system_info_request', {}, {
            success: true
          }, ctx.iteration, 0, '检测到信息请求结构（未知点识别），暂停执行、交还用户确认');
        }
        ctx.toolCalls = [];
      }
      // Whether or not it carried a tool call, an info-request reply IS the
      // turn's conclusion: it must be handed to the user verbatim. Mark it so
      // the empty-toolCalls delivery nudges below do not mistake the questions
      // for an incomplete short answer and drive a speculative extra turn.
      ctx._uphInfoRequestActive = _uph.isInfoRequest(ctx.aiResult.reply);
      if (_uph.isDeviationWarning(ctx.aiResult.reply) && ctx.toolCalls.length === 0 && !ctx._uphSanitizeUsed) {
        ctx._uphSanitizeUsed = true;
        ctx.currentMessage = `${_uph.buildSanitizationDirective()}\n\n${ctx.originalUserMessage || ctx.userMessage || ''}`;
        return {
          __loopControl: "continue"
        };
      }
    }
  } catch {
    /* fail-open: state machine must never break the tool loop */
  }

  // Prime suspect for "answer done but still 思考中": the model attached a
  // trailing tool_use to an already-substantive reply, so the loop executes
  // it and runs another (visibly idle) model turn beneath the finished answer.
  if (ctx.toolCalls.length > 0) {
    const _replyTextLen = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply)).replace(/\s/g, '').length;
    if (_replyTextLen >= 200) {
      ctx._loopBreadcrumb('trailing-tool-use-after-text', {
        iteration: ctx.iteration,
        replyChars: _replyTextLen,
        toolCalls: ctx.toolCalls.map(c => c && c.name).filter(Boolean),
        autoWebSearchInjected: ctx.autoWebSearchInjected,
        autoScaffoldInjected: ctx.autoScaffoldInjected
      });
    }
  }
  if (ctx.removedConstraintCalls.length > 0 && ctx.toolCalls.length === 0 && !ctx.noToolNudgeUsed) {
    ctx.noToolNudgeUsed = true;
    const strippedReply = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply));
    if (ctx.onNoToolCall) {
      ctx.onNoToolCall(ctx.iteration, strippedReply, {
        placeholder: ctx._looksLikeProgressOnlyReply(strippedReply),
        actionTask: ctx._looksLikeActionRequest(ctx.userMessage),
        autoContinued: true,
        constraintBlocked: true,
        blockedTools: ctx.removedConstraintCalls.map(call => call?.name).filter(Boolean)
      });
    }
    ctx.currentMessage = ctx._buildConstraintRespectNudge(ctx.userMessage, strippedReply, ctx.userToolConstraints, ctx.removedConstraintCalls);
    return {
      __loopControl: "continue"
    };
  }
  if (ctx._harnessProfile.nudges && removedIntentMismatchCalls.length > 0 && ctx.toolCalls.length === 0 && ctx.iteration === 1 && !ctx.noToolNudgeUsed) {
    ctx.noToolNudgeUsed = true;
    const strippedReply = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply));
    if (ctx.onNoToolCall) {
      ctx.onNoToolCall(ctx.iteration, strippedReply, {
        placeholder: ctx._looksLikeProgressOnlyReply(strippedReply),
        actionTask: ctx._looksLikeActionRequest(ctx.userMessage),
        autoContinued: true,
        intentMismatch: true
      });
    }
    ctx.currentMessage = ctx._buildNoToolCallNudge(ctx.userMessage, `${strippedReply}\n\n[System notice] open_app was blocked because this request does not appear to be an app-launch command. Answer the user directly or use a relevant non-launch tool.`);
    return {
      __loopControl: "continue"
    };
  }
  const plannedTools = ctx._buildPlannedToolList(ctx.toolCalls);
  ctx.emitDecision({
    iteration: ctx.iteration,
    mode: ctx.toolCalls.length > 0 ? 'tool' : 'final',
    preview: ctx.autoWebSearchInjected ? `Auto web search(${ctx._resolveAutoWebSearchMode(ctx.originalUserMessage, ctx.options?.autoWebSearchMode || ctx.options?.autoWebSearch?.mode || process.env.KHY_AUTO_WEBSEARCH_MODE || 'auto')}) x${ctx.toolCalls.length}: ${String(ctx.toolCalls[0]?.params?.query || '').slice(0, 80)}` : ctx.autoScaffoldInjected ? `Auto scaffold: ${String(ctx.toolCalls[0]?.params?.root || '.')} (${Array.isArray(ctx.toolCalls[0]?.params?.directories) ? ctx.toolCalls[0].params.directories.length : 0} dirs / ${Array.isArray(ctx.toolCalls[0]?.params?.files) ? ctx.toolCalls[0].params.files.length : 0} files)` : ctx.autoCollaborationInjected ? `Proactive collaboration: delegating ${Array.isArray(ctx.toolCalls[0]?.params?.subtasks) ? ctx.toolCalls[0].params.subtasks.length : 0} sub-tasks to parallel agents` : ctx._extractDecisionPreview(ctx.aiResult.reply),
    toolCount: ctx.toolCalls.length,
    tools: plannedTools
  });

  // 问题 #1 (续): 适配器本轮未流式任何文本、但模型在工具调用前写了说明 → 现在把
  // 这段说明作为 text chunk 补发一次。否则非流式适配器只会显示工具调用 + 结果，
  // 没有任何「命令执行说明」。流式适配器已发过文本（_sawStreamedText=true）则跳过，
  // 避免重复渲染。
  if (ctx.toolCalls.length > 0 && !ctx._sawStreamedText && ctx._callerOnChunk) {
    const _preamble = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply)).trim();
    if (_preamble && _preamble.replace(/\s/g, '').length >= 8) {
      // Cross-iteration narration de-dup (duplicate-output fix): skip when this
      // preamble is an exact OR >80%-similar paraphrase of one already emitted
      // this turn. A flaky channel that re-runs the same planning sentence — or
      // re-words it slightly each retry — must not print it N times. isEcho's
      // exact/containment path covers verbatim repeats; jaccard:0.8 covers the
      // re-worded ones. Fail-soft: on any guard error fall back to emitting so
      // legitimate first-time narration is never silently dropped.
      const _pfp = ctx._answerEchoGuard.normalize(_preamble);
      let _dupPreamble = false;
      try {
        _dupPreamble = ctx._answerEchoGuard.isEcho(_pfp, ctx._emittedPreambleFps, {
          jaccard: 0.8
        });
      } catch {
        _dupPreamble = false;
      }
      if (!_dupPreamble) {
        ctx._emittedPreambleFps.push(_pfp);
        try {
          ctx._callerOnChunk({
            type: 'text',
            text: _preamble
          });
        } catch {
          /* non-critical narration replay */
        }
      }
    }
  }

  // 3. No tool calls → final response
  // 批1 — stop_reason 续跑保护: a NATIVE turn whose stop_reason says tool_use but
  // whose structured blocks were lost (and whose text fallback recovered nothing)
  // must not be silently finalized — the model meant to act. Re-prompt ONCE to let
  // it re-emit the call, instead of concluding on a half-finished turn. Bounded by a
  // one-shot flag; native-only + KHY_TRUST_STOP_REASON via _shouldTrustStopReason.
  if (ctx.toolCalls.length === 0 && !ctx._stopReasonRecoveryUsed && ctx.normalizedStopReason === 'tool_use' && ctx._shouldTrustStopReason(ctx._isTextProtocol)) {
    ctx._stopReasonRecoveryUsed = true;
    ctx._loopBreadcrumb('stop-reason-recovery', {
      iteration: ctx.iteration,
      stopReason: ctx.aiResult.stopReason
    });
    ctx.currentMessage = '[SYSTEM: Your previous turn signaled a tool call (stop_reason=tool_use) ' + 'but no tool call was received. Please re-issue the intended tool call now, ' + 'or, if no tool is needed, give your final answer directly.]';
    return {
      __loopControl: "continue"
    };
  }

  // ── Small-model pipeline checkpoint C: pre-conclusion summary phase ──
  // When a structured plan (≥2 steps) ran under the pipeline, ask the model
  // for the three-part final summary ONCE before concluding. One-shot via
  // _pipelineState.summaryInjected; flag off / config disabled → zero change.
  if (ctx.toolCalls.length === 0 && ctx._pipelineConfig && ctx._pipelineConfig.enabled && !ctx._pipelineState.summaryInjected && ctx.executionPlan && Array.isArray(ctx.executionPlan.steps) && ctx.executionPlan.steps.length >= 2) {
    try {
      const _po = require('../pipelineOrchestrator');
      const _sumMsg = _po.buildCheckpointMessage('PHASE_SUMMARY', {
        steps: ctx.executionPlan.steps,
        currentStep: ctx.currentPlanStep
      }, {
        tier: ctx._pipelineConfig.tier
      });
      if (_sumMsg) {
        ctx._pipelineState.summaryInjected = true;
        ctx._loopBreadcrumb('small-model-pipeline', {
          checkpoint: 'PHASE_SUMMARY',
          steps: ctx.executionPlan.steps.length,
          iteration: ctx.iteration
        });
        ctx.currentMessage = _sumMsg;
        return {
          __loopControl: "continue"
        };
      }
    } catch {
      /* fail-soft: summary checkpoint never blocks conclusion */
    }
  }

  // Phase R2-3B: Verification nudge — when 3+ file writes without any verify/test tool,
  // inject a one-shot reminder (learned from CC's TodoWrite verification nudge).
  if (ctx.toolCalls.length === 0 && !ctx._verificationNudgeUsed) {
    const writeCount = ctx.toolCallLog.filter(t => /^(write_file|editFile|FileEdit|FileWrite|file_write|writeFile|edit_file)$/i.test(t.tool)).length;
    const hasVerify = ctx.toolCallLog.some(t => /verify|test|check|lint|typecheck|runTests/i.test(t.tool));
    if (writeCount >= 3 && !hasVerify && ctx.iteration > 1) {
      ctx._verificationNudgeUsed = true;
      ctx.currentMessage = '[SYSTEM: You completed ' + writeCount + ' file modifications without running any verification. ' + 'Before concluding, run relevant tests or verify your changes to ensure correctness.]';
      return {
        __loopControl: "continue"
      };
    }
  }

  // ── 目标偏差守卫（2026-12-03）──────────────────────────────────────
  // 用户诉求「执行过程中产生目标偏差希望及时纠正」：当有进行中的 hq 任务契约
  // （hq task set doing/review 在同进程登记）时，模型准备收尾却仍有未确认的
  // 拍板项或越界改动，就注入一次纠正提示（prompt 级、不阻断，一次会话一次）。
  if (ctx.toolCalls.length === 0 && !ctx._goalDriftNudgeUsed) {
    try {
      const contract = require('../task/activeTaskContract').get();
      if (contract) {
        const {
          assessDrift,
          buildDriftNudge
        } = require('../task/goalDriftSignals');
        const driftFindings = assessDrift({
          contract,
          entries: ctx.toolCallLog,
          cwd: ctx.effectiveChatOpts?.cwd || process.env.KHYQUANT_CWD || process.cwd()
        });
        const driftNudge = buildDriftNudge(driftFindings);
        if (driftNudge) {
          ctx._goalDriftNudgeUsed = true;
          ctx.currentMessage = driftNudge;
          return {
            __loopControl: "continue"
          };
        }
      }
    } catch {
      /* 偏差守卫 best-effort：绝不因它改变主流程 */
    }
  }

  // ── Hard verification gate (edit → verify → iterate) ─────────────
  // When the model tries to conclude AFTER making successful edits, force a
  // syntax + adversarial verification pass. Unlike the soft nudges above,
  // this is a GATE: a FAIL verdict injects the failures and forces another
  // iteration instead of letting the turn end. Bounded by KHY_VERIFY_MAX_ROUNDS
  // (default 2) so it can never deadlock — at the ceiling we conclude but
  // annotate that verification did not pass.
  if (ctx.toolCalls.length === 0 && ctx._allModifiedFiles.size > 0 && ctx._capMatrix.isEnabledAt(ctx.CAP_SEAMS.EMPTY_TOOLCALLS, 'verifyGate', ctx._capCtx())) {
    const maxRounds = ctx._parsePositiveInt(process.env.KHY_VERIFY_MAX_ROUNDS, 2, 1, 5);
    if (ctx._verifyGateRounds < maxRounds) {
      const filesToVerify = [...ctx._allModifiedFiles];
      const gateCwd = ctx.effectiveChatOpts?.cwd || process.env.KHYQUANT_CWD || process.cwd();
      const {
        quickSyntaxCheck,
        adversarialVerifyEnsemble
      } = require('../../agents/built-in/verificationAgent');
      let gateFailed = false;
      let gateInjection = '';

      // 1) Cheap syntax gate first — a syntax error is an unambiguous FAIL.
      try {
        const syntax = quickSyntaxCheck(filesToVerify, gateCwd);
        if (!syntax.pass && Array.isArray(syntax.errors) && syntax.errors.length > 0) {
          gateFailed = true;
          gateInjection = '[VERIFICATION GATE — SYNTAX ERRORS in files you modified. Fix them with tool calls before concluding:]\n' + syntax.errors.map(e => `  - ${e}`).join('\n');
        }
      } catch {
        /* syntax check best-effort */
      }

      // 2) Adversarial verification only when syntax passed.
      if (!gateFailed) {
        try {
          const verdictResult = await adversarialVerifyEnsemble({
            files: filesToVerify,
            cwd: gateCwd,
            taskDescription: ctx.originalUserMessage || ctx.userMessage,
            toolResults: ctx.toolCallLog,
            executeAI: async probePrompt => {
              const r = await ctx.chat(probePrompt, ctx._probeChatOpts(ctx.effectiveChatOpts));
              return r && (r.reply || r.content || r.text) || '';
            }
          });
          if (verdictResult && verdictResult._source === 'ensemble') {
            ctx._loopBreadcrumb('ensemble-verify', {
              line: 'code',
              verdict: verdictResult.verdict,
              ok: verdictResult.ok,
              fail: verdictResult.fail,
              votes: verdictResult.votes
            });
          }
          if (verdictResult && verdictResult.verdict === 'FAIL') {
            gateFailed = true;
            const failedChecks = (verdictResult.checks || []).filter(c => c.result === 'FAIL').map(c => `  - ${c.command}: ${String(c.output || '').slice(0, 200)}`).join('\n');
            gateInjection = '[VERIFICATION GATE — adversarial verification FAILED. Address these issues with tool calls, then conclude:]\n' + (failedChecks || verdictResult.summary || 'Verification did not pass.');
          }
        } catch {
          /* adversarial verify best-effort — never block delivery on its own errors */
        }
      }
      if (gateFailed) {
        ctx._verifyGateRounds++;
        if (ctx._loopFsm) {
          ctx._loopFsm.fire('verify', {
            iteration: ctx.iteration,
            gate: 'verify',
            rounds: ctx._verifyGateRounds
          });
        }
        if (ctx.onNoToolCall) {
          ctx.onNoToolCall(ctx.iteration, ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply)), {
            placeholder: false,
            actionTask: true,
            verificationGate: true,
            gateRound: ctx._verifyGateRounds,
            autoContinued: true
          });
        }
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'verificationGate',
          gateRound: ctx._verifyGateRounds
        });
        ctx.currentMessage = gateInjection + `\n\n[Verification round ${ctx._verifyGateRounds}/${maxRounds}. Fix the issues above with tool calls, then conclude.]`;
        return {
          __loopControl: "continue"
        };
      }
    } else {
      // Retry ceiling reached — let the turn conclude but flag it so the
      // delivery summary makes clear verification never passed.
      ctx._verifyGateExhausted = true;
    }
  }

  // ── [P6] Non-edit evidence-sufficiency gate ──────────────────────
  // The hard gate above only fires when files were modified. CC keeps a
  // verification reflex for research/shell/API work too: a task that ran
  // substantive non-edit tools (commands, web/search, fetch) but produced no
  // file changes can still conclude on thin evidence. When the model tries to
  // wrap up after enough such calls, run ONE lightweight evidence self-check
  // (no syntax/test/build steps). A FAIL injects the gaps and forces one more
  // iteration. Bounded by KHY_VERIFY_NONEDIT_ROUNDS (default 1); disabled with
  // KHY_VERIFY_NONEDIT=off.
  if (ctx.toolCalls.length === 0 && ctx._allModifiedFiles.size === 0 && ctx._capMatrix.isEnabledAt(ctx.CAP_SEAMS.EMPTY_TOOLCALLS, 'verifyNonEdit', ctx._capCtx())) {
    const _normTool = s => String(s || '').toLowerCase().replace(/[\s_-]/g, '');
    const _substantiveRe = /^(bash|shell|shellcommand|runcommand|exec|execcommand|runshell|websearch|webfetch|web|fetch|fetchurl|httprequest|apicall|universalsearch|search)$/;
    const substantiveCalls = ctx.toolCallLog.filter(t => _substantiveRe.test(_normTool(t.tool)) && !(t.result && t.result.success === false)).length;
    const threshold = ctx._parsePositiveInt(process.env.KHY_VERIFY_NONEDIT_THRESHOLD, 2, 1, 20);
    const maxRounds = ctx._parsePositiveInt(process.env.KHY_VERIFY_NONEDIT_ROUNDS, 1, 1, 3);
    if (substantiveCalls >= threshold && ctx._nonEditVerifyRounds < maxRounds) {
      const draftConclusion = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply));
      try {
        const {
          evidenceSufficiencyEnsemble
        } = require('../verificationAgent');
        const verdictResult = await evidenceSufficiencyEnsemble({
          taskDescription: ctx.originalUserMessage || ctx.userMessage,
          toolResults: ctx.toolCallLog,
          draftConclusion,
          executeAI: async probePrompt => {
            const r = await ctx.chat(probePrompt, ctx._probeChatOpts(ctx.effectiveChatOpts));
            return r && (r.reply || r.content || r.text) || '';
          }
        });
        if (verdictResult && verdictResult._source === 'ensemble') {
          ctx._loopBreadcrumb('ensemble-verify', {
            line: 'evidence',
            verdict: verdictResult.verdict,
            ok: verdictResult.ok,
            fail: verdictResult.fail,
            votes: verdictResult.votes
          });
        }
        if (verdictResult && verdictResult.verdict === 'FAIL') {
          ctx._nonEditVerifyRounds++;
          const gapList = (verdictResult.gaps || []).map(g => `  - ${g}`).join('\n');
          if (ctx.onNoToolCall) {
            ctx.onNoToolCall(ctx.iteration, draftConclusion, {
              placeholder: false,
              actionTask: true,
              verificationGate: true,
              nonEditEvidence: true,
              gateRound: ctx._nonEditVerifyRounds,
              autoContinued: true
            });
          }
          ctx._loopBreadcrumb('nudge-continue', {
            iteration: ctx.iteration,
            nudge: 'nonEditEvidenceGate',
            gateRound: ctx._nonEditVerifyRounds
          });
          ctx.currentMessage = '[EVIDENCE GATE — your conclusion is not yet sufficiently supported by the evidence gathered. ' + 'Close these gaps with further tool calls (search/read/run), then conclude:]\n' + (gapList || 'Gather or cite concrete evidence for your key claims before concluding.') + `\n\n[Evidence round ${ctx._nonEditVerifyRounds}/${maxRounds}.]`;
          return {
            __loopControl: "continue"
          };
        }
      } catch {
        /* evidence self-check best-effort — never block delivery on its own errors */
      }
    }
  }

  // ── [P6.5] 文档引述观察（S1 观察者，docVsMeasuredPolicy）────────────
  // 「文档 vs 实测」的粒度缺口：上面的 P6 证据门只在已发生 ≥2 次实质工具调用时启动，
  // 不覆盖「零工具调用、直接引述仓内文档/源码路径收尾」的情形。本块补上该收尾观察：
  // 草稿引述的仓内路径本回合没有任何工具调用碰过 → 落一条观察记录。S1 语义：只记录、
  // 绝不改变流程（无 nudge、无 continue、不改写输出）。门控 KHY_DOC_VS_MEASURED 关 →
  // observed:false → 逐字节回退。
  //
  // 落盘走两条既有通道，缺一不可：
  //   ① toolLoopJournal（默认开，best-effort，绝不落 stdout）——S1 攒样本的主通道。
  //      只走 ② 会零样本：_loopBreadcrumb 在 KHY_LOOP_DEBUG 未设时第一行就 return
  //      （./loop/diagnostics.js），默认运行下结论被直接丢弃,与 FEATURE-OWNERSHIP 里
  //      「累计 ≥200 条样本」的承诺不符（2026-10-13 复核判定 mustFix）。
  //   ② _loopBreadcrumb（KHY_LOOP_DEBUG 开时才落文件）——诊断叠加，不替代 ①。
  if (ctx.toolCalls.length === 0) {
    try {
      const _dvm = require('../docVsMeasuredPolicy');
      const _obs = _dvm.observeConclusion({
        draft: ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply)),
        toolCallLog: ctx.toolCallLog
      }, {
        env: process.env
      });
      if (_obs && _obs.observed) {
        ctx._loopBreadcrumb('doc-grounding', {
          iteration: ctx.iteration,
          unopened: _obs.unopened,
          evidenceCalls: _obs.evidenceCalls
        });
        try {
          const _jl = require('./toolLoopJournal');
          _jl.appendJournal(ctx._loopRunId, {
            event: 'doc-grounding',
            iteration: ctx.iteration,
            unopened: _obs.unopened,
            evidenceCalls: _obs.evidenceCalls,
            at: new Date().toISOString()
          });
        } catch {
          /* journal is best-effort — never break the loop */
        }
      }
    } catch {
      /* S1 observer is best-effort; never break the loop */
    }

    // ── 执行漂移观察（S1 只记录，executionDriftPolicy）─────────────────
    // 收尾三条：计划未完成 / 点名的验收命令没跑 / 无证据宣布完成。goal 模式下
    // 完成判定交给 goalStopGate（它按目标声明的标准逐条核对），这里跳过以免记两遍。
    try {
      const _drift = require('./executionDriftPolicy').observeConclusion({
        userMessage: ctx.userMessage,
        toolCallLog: ctx.toolCallLog,
        plan: ctx.executionPlan,
        draft: ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply)),
        hasGoal: (ctx.gatedInput.activatedModes || []).includes('goal')
      });
      if (_drift.observed && ctx._loopRunId) {
        require('./toolLoopJournal').appendJournal(ctx._loopRunId, {
          event: 'exec-drift',
          phase: 'conclusion',
          iteration: ctx.iteration,
          findings: _drift.findings,
          at: new Date().toISOString()
        });
      }
    } catch {
      /* S1 observer is best-effort; never break the loop */
    }
  }

  // ── 项目整体一致性门 ([DESIGN-ARCH-050]) ─────────────────────────
  // 用户痛点：单个文件没问题，聚成项目后导入断链 / 入口失配 / 清单指空，一跑就崩。
  // 当模型在写过多文件后想收尾时，对「本会话产物 + 磁盘」做整体静态体检；发现高置信度
  // 断裂就把它顶回去，逼模型先把项目装配成一个能跑的整体。确定性、零模型、与模型档无关，
  // 即便 nudges 关闭也生效。有界（KHY_PROJECT_COHERENCE_ROUNDS，默认 2），到顶放行并标注。
  if (ctx.toolCalls.length === 0 && ctx._allModifiedFiles.size >= 2 && ctx._capMatrix.isEnabledAt(ctx.CAP_SEAMS.EMPTY_TOOLCALLS, 'projectCoherence', ctx._capCtx())) {
    const _cohMaxRounds = ctx._parsePositiveInt(process.env.KHY_PROJECT_COHERENCE_ROUNDS, 2, 1, 5);
    if (ctx._coherenceGateRounds < _cohMaxRounds) {
      try {
        const projectCoherence = require('../projectCoherence');
        const gateCwd = ctx.effectiveChatOpts?.cwd || process.env.KHYQUANT_CWD || process.cwd();
        const decision = projectCoherence.evaluateCoherenceGate({
          files: [...ctx._allModifiedFiles],
          cwd: gateCwd,
          rounds: ctx._coherenceGateRounds,
          maxRounds: _cohMaxRounds,
          blockOnMedium: ctx._envFlagEnabled(process.env.KHY_PROJECT_COHERENCE_MEDIUM, false)
        });
        if (decision.shouldGate) {
          ctx._coherenceGateRounds++;
          if (ctx._loopFsm) {
            ctx._loopFsm.fire('verify', {
              iteration: ctx.iteration,
              gate: 'coherence',
              rounds: ctx._coherenceGateRounds
            });
          }
          if (ctx.onNoToolCall) {
            ctx.onNoToolCall(ctx.iteration, ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply)), {
              placeholder: false,
              actionTask: true,
              coherenceGate: true,
              gateRound: ctx._coherenceGateRounds,
              gapCount: decision.blocking.length,
              autoContinued: true
            });
          }
          ctx._loopBreadcrumb('nudge-continue', {
            iteration: ctx.iteration,
            nudge: 'projectCoherenceGate',
            gateRound: ctx._coherenceGateRounds,
            gaps: decision.blocking.length
          });
          ctx.currentMessage = decision.message;
          return {
            __loopControl: "continue"
          };
        }
      } catch {
        /* coherence analysis best-effort — never block delivery on its own errors */
      }
    } else {
      ctx._coherenceGateExhausted = true;
    }
  }

  // ── 完成时审计→修复闭环（阶段性/大任务收尾，用户指令）─────────────────
  // 用户痛点：大任务收尾时没人对抗式复查，bug/安全/竞态悄悄进交付。
  // 设计：当模型在「改了文件 / 有执行计划 / Goal 模式」后想收尾时，自动派只读
  // 审计智能体挑刺；发现 CRITICAL/HIGH 即派编辑型修复智能体修复，再重审确认
  // （全自动 + 有界重审 KHY_AUDIT_FIX_MAX_ROUNDS 默认 2）。遗留问题透明标注到
  // 交付末尾。本闸放在所有验证门之后（先过语法/测试/一致性），一次性（_auditFixDone），
  // 且仅主循环触发（子 agent 不递归，triggerGate 内 isSubagent 守卫）。整段 fail-soft：
  // 审计闭环自身任何异常都绝不阻断交付。
  if (ctx.toolCalls.length === 0 && !ctx._auditFixDone && !ctx.effectiveChatOpts._isSubagent) {
    try {
      const auditFixLoop = require('../auditFixLoop');
      const _gate = auditFixLoop.triggerGate.shouldAudit({
        modifiedFileCount: ctx._allModifiedFiles.size,
        hasExecutionPlan: !!(ctx.executionPlan && Array.isArray(ctx.executionPlan.steps) && ctx.executionPlan.steps.length > 0),
        // KHY_GOAL_MODE_ACTIVE is also used as the shared permission marker
        // for ultrawork/coding. Audit on the explicit intent for this turn,
        // otherwise those modes make a text-only completion spawn agents.
        goalModeActive: (ctx.gatedInput.activatedModes || []).includes('goal'),
        isSubagent: !!ctx.effectiveChatOpts._isSubagent
      });
      if (_gate.audit) {
        ctx._auditFixDone = true; // mark before dispatch so a thrown error can't re-enter
        const _afFiles = [...ctx._allModifiedFiles];
        const _afTimeoutMs = auditFixLoop.triggerGate.dispatchTimeoutSeconds() * 1000;
        // 自修复事务:fix 阶段改完文件后,自动在改动集上跑语法/守卫校验,全绿才保留、
        // 任一不绿就回滚到改前状态(快照→修复→校验→保留或回滚)。门控 KHY_SELF_REPAIR_TRANSACTION
        // 默认开;关闭即字节回退到「fix agent 直接改」。决策收纯叶子,IO 在 selfRepair/primitives。
        const selfRepairTransaction = require('../selfRepairTransaction');
        const _repairTxnNotes = [];
        // Inject the sub-agent dispatcher: reuse the singleton AgentTool so the
        // audit/fix agents run through the exact same loop, permission channel,
        // and depth guard as any other sub-agent (depth 1, leaf executors).
        const _runAgent = async ({
          role,
          prompt
        }) => {
          try {
            const agentTool = require('../../tools/AgentTool');
            const res = await agentTool.execute({
              prompt,
              subagent_type: role,
              role,
              timeout: Math.round(_afTimeoutMs / 1000)
            }, {
              _agentContext: ctx.options._agentContext || null,
              traceContext: {
                onControlRequest: ctx.onControlRequest,
                onAgentProgress: null
              }
            });
            return {
              text: res && (res.output || res.error) || '',
              filesModified: res && res.filesModified || [],
              success: !!(res && res.success !== false)
            };
          } catch (e) {
            return {
              text: '',
              filesModified: [],
              success: false,
              error: e && e.message
            };
          }
        };
        const _dispatchAgent = async ({
          role,
          prompt
        }) => {
          // 仅 fix 阶段(会改文件)包裹事务;audit 只读不包裹。门控关 → 直接跑。
          if (role !== 'fix' || !selfRepairTransaction.isEnabled(process.env)) {
            return _runAgent({
              role,
              prompt
            });
          }
          try {
            const {
              runRepairTransaction
            } = require('../domain/maintenance/selfRepair/transactionRunner');
            const prim = require('../domain/maintenance/selfRepair/primitives').create({});
            const r = await runRepairTransaction({
              runFix: () => _runAgent({
                role,
                prompt
              }),
              snapshot: prim.snapshot,
              restore: prim.restore,
              validateFiles: prim.validateFiles,
              env: process.env
            });
            const txn = r && r.transaction;
            if (txn && txn.annotation) {
              _repairTxnNotes.push(txn.annotation);
            }
            // 回滚后这些文件已还原 → 不计入会话改动(返回空 filesModified)。
            if (txn && txn.decision && txn.decision.keep === false) {
              return {
                text: r.text,
                filesModified: [],
                success: !!r.success
              };
            }
            return {
              text: r.text,
              filesModified: r && r.filesModified || [],
              success: !!(r && r.success)
            };
          } catch (e) {
            // 事务机器故障 → fail-soft 回退到未包裹的 fix(绝不比今天差)。
            return _runAgent({
              role,
              prompt
            });
          }
        };
        ctx._loopBreadcrumb('audit-fix-start', {
          iteration: ctx.iteration,
          reason: _gate.reason,
          files: _afFiles.length
        });
        const _afResult = await auditFixLoop.runAuditFixCycle({
          dispatchAgent: _dispatchAgent,
          taskDescription: ctx.originalUserMessage || ctx.userMessage,
          files: _afFiles,
          onEvent: evt => {
            try {
              if (ctx.onNoToolCall && (evt.type === 'audit_start' || evt.type === 'fix_start')) {
                // surface progress through the same channel the verify gate uses
                ctx.onNoToolCall(ctx.iteration, '', {
                  auditFix: true,
                  phase: evt.type,
                  round: evt.round,
                  autoContinued: false
                });
              }
            } catch {
              /* progress best-effort */
            }
          }
        });
        ctx._auditFixAnnotation = auditFixLoop.buildAnnotation(_afResult) || '';
        // 追加自修复事务注解(每轮 fix 的保留/回滚透明可见)。
        if (_repairTxnNotes.length) {
          ctx._auditFixAnnotation += _repairTxnNotes.join('');
        }
        ctx._loopBreadcrumb('audit-fix-done', {
          iteration: ctx.iteration,
          outcome: _afResult.outcome,
          remaining: _afResult.totalActionableRemaining,
          filesFixed: (_afResult.filesFixed || []).length
        });
        // Fix agent may have edited files — fold them into the session accumulator
        // so downstream consumers (and any future re-runs) see them.
        for (const _f of _afResult.filesFixed || []) {
          ctx._allModifiedFiles.add(_f);
        }
      }
    } catch {
      /* audit→fix loop is best-effort — never block delivery on its own errors */
    }
  }
  return {
    __loopControl: null
  };
}

module.exports = { runObservabilityPath };
