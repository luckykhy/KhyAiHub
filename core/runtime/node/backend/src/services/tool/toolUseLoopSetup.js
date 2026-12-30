"use strict";
async function setupToolUseLoop(ctx) {
  // Shadow FSM + phase observation wiring — extracted to
  // services/toolUseLoop/loopObservability.js (T-021 C3-P1 first slice).
  // Behavior-preserving; _currentIteration became iterationRef.current (the
  // onPhase hook reads the ref at fire time — same capture semantics).
  const {
    loopFsm: _loopFsm,
    iterationRef: _iterationRef,
    emitLoopPhaseEvent: _emitLoopPhaseEvent,
    wrapForkPhase: _wrapForkPhase
  } = ctx._setupLoopObservability({
    onPhase: ctx.onPhase,
    createLoopFsm: ctx._createLoopFsm
  });
  ctx._lastLoopFsm = _loopFsm;
  const onControlRequest = _wrapForkPhase(ctx.onControlRequestRaw);
  const originalUserMessage = String(ctx.userMessage || '');
  const gatedInput = ctx.applyIntentGate(originalUserMessage, ctx.options.intentGate || {});
  const userToolConstraints = ctx._extractUserToolConstraints(originalUserMessage);

  // ── 延迟工具预揭示：当 intentGate 检测到 desktop 模式时，提前将
  //   ComputerUse / DesktopControl 等 shouldDefer 工具揭示给模型，否则
  //   模型收到 DESKTOP_DIRECTIVE 但工具面板中根本看不到这些工具。
  //   与 cliAgentRunner 子代理路径同款机制（#4 工具发现），但作用于主聊天流。
  if (gatedInput.activatedModes && gatedInput.activatedModes.includes('desktop')) {
    const _dbgCU = process.env.KHY_DEBUG_CU === '1';
    if (_dbgCU) console.error('[DEBUG-CU] desktop mode detected, attempting tool reveal...');
    try {
      const {
        selectToolsToActivate
      } = require('./toolClusterActivation');
      const names = selectToolsToActivate(originalUserMessage);
      if (_dbgCU) console.error('[DEBUG-CU] selectToolsToActivate returned:', JSON.stringify(names));
      if (names.length > 0) {
        try {
          const toolRegistry = require('../../tools');
          const ensureFn = toolRegistry.ensureTool || toolRegistry.ensureToolForContext;
          if (_dbgCU) console.error('[DEBUG-CU] ensureFn:', typeof ensureFn);
          if (typeof ensureFn === 'function') {
            for (const name of names) {
              try {
                const result = await ensureFn(name);
                if (_dbgCU) console.error('[DEBUG-CU] ensureTool', name, ':', JSON.stringify(result));
              } catch (e) {
                if (_dbgCU) console.error('[DEBUG-CU] ensureTool', name, 'error:', e.message);
              }
            }
          }
        } catch (e) {
          if (_dbgCU) console.error('[DEBUG-CU] toolRegistry error:', e.message);
        }
      }
    } catch (e) {
      if (_dbgCU) console.error('[DEBUG-CU] outer error:', e.message);
    }
  }

  // ── 意图接住回核 / 先枚举再修复 / 跟进回核：一次性预循环守卫解析 ──
  // 六个只读值(意图接住开关/路径红oS守卫/意图frame/错误枚举开关/错误信号/跟进门控)
  // 抽到 services/domain/catalog/toolUseLoop/intentGuards.js。行为保真;叶子零静态 require,
  // ../khyUpgradeRuntime 以 thunk 注入(仅门控开时才 require),env 传 process.env,返回袋
  // 解构回原下划线名 → 下游只读引用不变(确认下游无重赋值)。
  const {
    intentCoverageEnabled: _intentCoverageEnabled,
    intentPathRedosGuard: _intentPathRedosGuard,
    intentFrame: _intentFrame,
    errorEnumEnabled: _errorEnumEnabled,
    errorSignals: _errorSignals,
    followThroughEnabled: _followThroughEnabled
  } = ctx._resolveIntentGuards({
    originalUserMessage,
    env: process.env,
    requireKhyUpgradeRuntime: () => require('../khyUpgradeRuntime'),
    extractErrorSignals: ctx.extractErrorSignals,
    isFollowThroughGuardEnabled: ctx.isFollowThroughGuardEnabled
  });

  // 结构化熔炉前置拦截（DESIGN-ARCH-036 §3.1）。默认开启、fail-soft、observe 模式零行为变更：
  // 默认即坍缩 NL 为封印信封并挂到 options 供下游消费/观测（KHY_STRUCTURED_FURNACE=0 关闭）；
  // 拒损在 enforce 子模式下才上抛，observe（默认）下仅记录。
  // observe 不改投喂模型的 message，保持既有交互流不回归（enforce 侵入式接管留后续 PR）。
  ctx.maybeForgeStructuredIntent(originalUserMessage, ctx.options, gatedInput);
  let traceAudit = null;
  try {
    traceAudit = require('../traceAuditService');
    traceAudit.ensureDiagnosticsBridge();
  } catch {
    /* optional */
  }
  const diagTraceId = ctx.options?._diagTraceId || ctx.genDiagTraceId();
  // 开发者可观测层（规范 DESIGN-ARCH-016 §1）：幂等挂载 NDJSON 脱敏日志 sink 到
  // diagnostics 单例。standalone 未显式开启时静默不挂，保持交互式 CLI 既有行为；
  // 失败一律吞掉，绝不影响 Agent 运行（防呆）。
  try {
    require('../agentDevLog').enableKhyosAgentDevLog({
      app: 'khyos',
      agent: ctx.options?.agentRole
    });
  } catch {
    /* optional: dev-log sink must never break the loop */
  }
  const requestId = String(ctx.options?.requestId || diagTraceId).trim() || diagTraceId;
  const traceSessionId = ctx.requestedSessionId || traceAudit?.getContext?.()?.sessionId || null;
  if (ctx.options && typeof ctx.options === 'object') {
    ctx.options._diagTraceId = diagTraceId;
    ctx.options.requestId = requestId;
  }
  if (traceAudit && traceSessionId) {
    try {
      traceAudit.attachTrace(diagTraceId, traceSessionId);
      traceAudit.logEvent('agent.loop.start', {
        requestId,
        maxIterations: ctx._resolveMaxIterations(ctx.requestedMaxIterations),
        messagePreview: originalUserMessage.slice(0, 600),
        activatedModes: gatedInput.activatedModes || []
      }, {
        sessionId: traceSessionId,
        traceId: diagTraceId,
        requestId,
        source: 'tool-loop',
        visibility: 'summary'
      });
    } catch {
      /* non-critical */
    }
  }

  // 按回合原子回滚（DESIGN-ARCH-096 §2-A）：本回合开启一个 turn 检查点，
  // 后续所有文件写工具经 toolExecutionContext.traceContext.turnId 归入此 turn。
  // fail-soft：服务缺失/异常一律降级为 no-turn，绝不阻断 Agent 主循环。
  let _turnId = null;
  try {
    const _tcs = require('../turnCheckpointService');
    _turnId = _tcs.beginTurn(traceSessionId);
    if (ctx.options && typeof ctx.options === 'object') ctx.options._turnId = _turnId;
  } catch {
    _turnId = null;
  }

  // Optional session-scoped message-center runtime. When the host supplies a
  // trusted owner context, teammate messages are persisted and injected only
  // into this session; otherwise the legacy process-local bus remains unchanged.
  let _messageCenterRuntime = null;
  const _messageCenterHostContext = ctx.options && ctx.options.messageCenterContext;
  if (_messageCenterHostContext && _messageCenterHostContext.ownerUserId && traceSessionId) {
    try {
      const _mc = require('../messageCenter/messageCenterService');
      const _mcSession = _mc.resolveSession({
        ownerUserId: _messageCenterHostContext.ownerUserId,
        identityKind: 'trace_session',
        identityValue: traceSessionId,
        descriptor: {
          title: _messageCenterHostContext.title || traceSessionId,
          sourceKind: 'cli'
        },
        createIfMissing: true
      });
      const _mcRuntimeId = String(_messageCenterHostContext.runtimeId || `${process.pid}:${requestId}`);
      const _mcClaimed = _mc.claimRuntime(_messageCenterHostContext.ownerUserId, _mcSession.session_id, _mcRuntimeId);
      _messageCenterRuntime = {
        service: _mc,
        ownerUserId: _messageCenterHostContext.ownerUserId,
        sessionId: _mcSession.session_id,
        runtimeId: _mcRuntimeId,
        runtimeGeneration: _mcClaimed.runtime_generation,
        turnId: String(_turnId || requestId)
      };
    } catch {
      _messageCenterRuntime = null;
    }
  }
  let _pendingMessageCenterConsumption = null;

  // ── 循环 journal（审计 T1）────────────────────────────────────────────────
  // 逐轮追加的持久轨迹，按 **runId** 分文件（不是按 cwd——按 cwd 单槽会被同目录
  // 并发会话互相覆盖，那正是 T1 的根因）。崩溃时留下一份「跑到第几轮、做过什么」
  // 的精确记录，供 findIncompleteRuns / summarizeForResume 回答"死在哪"。
  // 全链路 fail-soft：journal 不可用一律降级为 null，绝不阻断主循环。
  let _loopRunId = null;
  let _loopMaxIter = null;
  let _journalEnded = false;
  try {
    const _j = require('./toolLoopJournal');
    _loopRunId = _j.generateRunId();
    _loopMaxIter = ctx._resolveMaxIterations(ctx.requestedMaxIterations);
    _j.appendJournal(_loopRunId, _j.buildStartRecord({
      runId: _loopRunId,
      sessionId: traceSessionId,
      turnId: _turnId,
      requestId,
      traceId: diagTraceId,
      // 记生效上限而非请求值：请求值在未显式传入时是 null，事后无从判断是否被截断。
      maxIterations: _loopMaxIter,
      source: require("../../services/turnProvenance").resolveTurnSource(ctx.options?.turnSource),
      userMessage: String(ctx.userMessage == null ? '' : ctx.userMessage)
    }));
    if (ctx.options && typeof ctx.options === 'object') ctx.options._loopRunId = _loopRunId;
  } catch {
    _loopRunId = null;
  }
  // ── domain/catalog/toolUseLoop/iterationJournal.js (T-021 in-body slice #5) ──
  // Per-iteration journal recording + its _loopSeq / _loopToolCursor counters
  // relocated to ./iterationJournal.js as closure state (created once per
  // runToolUseLoop call → identical lifecycle). _loopRunId stays here (shared
  // with the start/end journal records below).
  const _iterationJournal = ctx._createIterationJournal();
  /**
   * 写 end 记录。所有出口共用，fail-soft。
   * 幂等：首个终点即定案，finally 的兜底只在一条终点都没写过时才补，
   * 绝不覆盖真实原因——没有终点的 run 让达成率的分母无从谈起。
   * @param {string} reason
   * @param {boolean} [ok]
   * @param {number} [iterations]
   */
  const _jEnd = (reason, ok = true, iterations = null) => {
    if (!_loopRunId || _journalEnded) {
      return;
    }
    _journalEnded = true;
    try {
      const _j3 = require('./toolLoopJournal');
      // 护栏拦停读数：只从 toolCallLog 的失败文案里数，不改任何控制流。
      let _guardN = 0;
      let _endedOnGuard = false;
      for (const _e of toolCallLog) {
        const _hit = ctx.isGuardInterventionText(_e && _e.result && _e.result.error);
        if (_hit) _guardN += 1;
        _endedOnGuard = _hit;
      }
      _j3.appendJournal(_loopRunId, _j3.buildEndRecord({
        reason,
        ok,
        iterations,
        maxIterations: _loopMaxIter,
        totalToolCalls,
        guardInterventions: _guardN,
        endedOnGuard: _endedOnGuard
      }));
    } catch {
      /* journal 绝不阻断主循环 */
    }
  };
  const _finalExit = (reason, ok, obj) => {
    _jEnd(reason, ok, obj && obj.iterations);
    return obj;
  }; // 哑出口收口：忘调 _jEnd 的 return 会被 finally 记成无信息的 exit-unrecorded（2026-11 实测 1776 run 里 634 个=35.7%）；幂等，绝不覆盖已写过的真实终点

  const toolCallLog = [];
  let currentMessage = gatedInput.message;

  // [AI-弱模型·照抄] 用户提示词结构化(判定/拼装在 promptStructurer 纯叶子,这里只做赋值 IO)。
  //   /goal「我发给 ai 的提示词,都先做结构化处理后再发给模型,提示词=结构+内容」:在任何 [SYSTEM]
  //   前言注入**之前**、currentMessage 还是用户原文时,把它包裹成「结构 + 内容」——绝不改写/删减原文
  //   (冲突时以原文为准),之后 planning/procedure 等前言仍叠加其上。门控 KHY_PROMPT_STRUCTURING 关 →
  //   buildStructuredPrompt 返 null → 保持原文(逐字节回退)。整块 try/catch fail-soft,叶子绝不阻断主循环。
  //   带图请求跳过:视觉模型不需要结构化脚手架(能直接看图);非视觉模型会忽略图片、只看到结构化文本
  //   并将其当作格式输出指令,导致返回模板而非真正看图。有图 → 原样发送,让适配层处理多模态路由。
  const _hasImages = Array.isArray(ctx.chatOpts?.images) && ctx.chatOpts.images.length > 0;
  if (!_hasImages) {
    try {
      const _structured = require('../promptStructurer').buildStructuredPrompt(currentMessage, process.env);
      if (_structured) {
        currentMessage = _structured;
        try {
          ctx._loopBreadcrumb('prompt-structuring', {
            applied: true
          });
        } catch {
          /* breadcrumb best-effort */
        }
      }
    } catch {
      /* prompt structuring best-effort — never block delivery on its own errors */
    }
  }

  // ── Open a structured receipt for this turn (A3, learned from DesireCore) ──
  // One receipt aggregates every tool call made while answering this request.
  // It is finalized in _emitDeliveryFinalEvent (the single turn-completion
  // funnel). Best-effort: a receipt failure must never affect the turn.
  try {
    require('../receiptService').startReceipt({
      sessionId: traceSessionId,
      traceId: diagTraceId,
      requestId,
      goal: originalUserMessage,
      source: require("../../services/turnProvenance").resolveTurnSource(ctx.options?.turnSource)
    });
  } catch {
    /* receipt optional */
  }
  let lastResult = null;
  let totalToolCalls = 0;
  let preflightApproved = null; // Set<string> of batch-approved tool names
  // 权限被拒后的「先尝试替代、最终诚实告知所需权限」状态(单一真源 permissionFallback)。
  // keys = 此前已被拒调用的稳定 key(用于识别重复/限尝试次数);denied = 用于最终诚实文案
  // 的(工具+被拒结果)清单。门控关时不参与决策,行为字节回退为既有「拒绝即停」。
  const _permFallbackState = {
    keys: [],
    denied: []
  };
  // 在某个 deny 早退点统一决策:返回 {stop, message}。
  //   stop=false → 已把「换方法」引导注入 resultObj.hint, 调用方**不要 return**, 继续循环
  //                让模型用其它方式达成目标;
  //   stop=true  → 调用方 return 停止;message 非空时用作诚实告知文案(列出所需权限),
  //                门控关 / fail-soft 时 message=null, 调用方回退既有「拒绝即停」文案(字节一致)。
  const _handleDenyFallback = (tool, params, resultObj) => {
    try {
      const pf = require('../permissionFallback');
      if (!pf._enabled()) {
        return {
          stop: true,
          message: null
        };
      } // 门控关 → 字节回退
      const key = pf.denyKey(tool, params);
      const decision = pf.evaluateDeny(_permFallbackState.keys, key);
      _permFallbackState.denied.push({
        tool,
        denyResult: resultObj
      });
      if (decision.stop) {
        return {
          stop: true,
          message: pf.buildExhaustedMessage(_permFallbackState.denied)
        };
      }
      _permFallbackState.keys.push(key);
      const guidance = pf.buildDenyGuidance(tool, resultObj);
      if (guidance && resultObj && typeof resultObj === 'object') {
        resultObj.hint = (resultObj.hint ? `${resultObj.hint}\n` : '') + guidance;
      }
      return {
        stop: false,
        message: null
      };
    } catch {
      return {
        stop: true,
        message: null
      }; // fail-soft → 既有行为
    }
  };
  // ── domain/catalog/toolUseLoop/loopGuardState.js (T-021 in-body phase slice #1) ──
  // 47 一次性(循环前)守卫/循环状态初值块逐字搬进 createLoopGuardState()；此处解构回原
  // 下划线名(let：体内会重赋值/自增)→ 下游读写逐字节不变。叶子只读字面量 + process.env，
  // 无 core 回边(M6 cycles 0)。_createLoopGuardState 于文件底部模块作用域 require。
  let {
    executionPlan,
    currentPlanStep,
    noToolNudgeUsed,
    _codingVerifyNudgeUsed,
    _verificationNudgeUsed,
    _goalDriftNudgeUsed,
    _execComplexityEscalated,
    _deliveryConclusionNudgeUsed,
    _resultGuardNoticeUsed,
    _intentCoverageNudgeUsed,
    _errorCoverageNudgeUsed,
    _followThroughNudgeUsed,
    _failureRecoveryNudgeUsed,
    _unfulfilledIntentNudges,
    _unknownProbesUsed,
    _pseudoRefusalNudgeUsed,
    _stallNudgeUsed,
    _stallNudgeMax,
    _bareRefusalRetries,
    _bareRefusalRetryMax,
    _lastRefusalSig,
    _repetitionRetries,
    _repetitionRetryMax,
    _lastRepetitionSig,
    _streamRepGuard,
    _streamRepetitionTripped,
    _uphSanitizeUsed,
    _allModifiedFiles,
    _selfEditAdvised,
    _weakModelAdvised,
    _verifyGateRounds,
    _verifyGateExhausted,
    _nonEditVerifyRounds,
    _stopReasonRecoveryUsed,
    _coherenceGateRounds,
    _coherenceGateExhausted,
    _closureGuardCount,
    _lastClosureSig,
    _kickoffGuardCount,
    _lastKickoffSig,
    _goalStopRedrives,
    _lastGoalStopSig,
    _parseErrorRetried,
    _auditFixDone,
    _auditFixAnnotation
  } = ctx._createLoopGuardState();

  // ── domain/catalog/toolUseLoop/abortCascade.js (T-021 in-body phase slice #2) ──
  // 双层 AbortController 级联 + externalSignal 接线 + interruptSignal 500ms 轮询 +
  // _toolAbortSig 解析(KHY_TOOL_ABORT_SIGNAL 门控) + 每轮 _createSiblingAbort 工厂，逐字
  // 搬进 setupAbortCascade()；叶子在同一执行位置构建 → 监听/定时器副作用时序不变。解构回
  // 原名 → 下游 parentAbort.signal / externalSignal / _toolAbortSig 读取逐字节不变。
  // _isAborted / _createSiblingAbort 当前未被调用，仍原样保留(取消粒度是独立行为改动集)。
  const {
    parentAbort,
    externalSignal,
    _toolAbortSig,
    _isAborted,
    _createSiblingAbort
  } = ctx._setupAbortCascade({
    options: ctx.options,
    interruptSignal: ctx.interruptSignal
  });
  // G-B: resolve the turn-cancel phase-boundary gate once, co-located with abort wiring.
  let _turnCancelEnabled = true;
  try {
    _turnCancelEnabled = require('../flagRegistry').isFlagEnabled('KHY_TURN_CANCEL_PHASE_BOUNDARY', process.env);
  } catch {
    _turnCancelEnabled = true;
  }

  // Harness/protocol context (tier profile + native-tooling detection + protocol
  // seam) — extracted to services/toolUseLoop/protocolContext.js (T-021 C3-P2).
  // Behavior-preserving; the bag is destructured into the original underscore
  // names so downstream references stay unchanged.
  let _toolCap = null;
  try {
    _toolCap = require('../gateway/modelToolingCapability');
  } catch {
    /* fail-soft: capability detection degrades to false */
  }
  let _toolCapStore = null;
  try {
    _toolCapStore = require('../gateway/toolCapabilityStore');
  } catch {
    /* fail-soft */
  }
  const _toolProtocolAdapter = require('./toolProtocolAdapter');
  const {
    harnessProfile: _harnessProfile,
    modelLacksNativeTools: _modelLacksNativeTools,
    activeProtocol: _activeProtocol,
    isTextProtocol: _isTextProtocol,
    activeAdapter: _activeAdapter
  } = ctx._resolveProtocolContext({
    chatOpts: ctx.chatOpts,
    options: ctx.options,
    modelTier: ctx._modelTier,
    loopBreadcrumb: ctx._loopBreadcrumb,
    toolCap: _toolCap,
    toolCapStore: _toolCapStore,
    toolProtocolAdapter: _toolProtocolAdapter
  });

  // 循环上限三元组(effectiveMaxIterations / maxElapsedMs / transientRecoveryMax)
  // 的一次性(循环前)解析,抽到 services/domain/catalog/toolUseLoop/budgets.js。行为保真;
  // 叶子零静态 require:aiGateway/intentGate 的原地懒 require 与四个 core-local 解析函数
  // 均由调用方注入;返回袋解构回原三名 → 下游引用不变(其余中间量私有于该模块)。
  const {
    effectiveMaxIterations,
    maxElapsedMs,
    transientRecoveryMax
  } = ctx._resolveLoopBudgets({
    chatOpts: ctx.chatOpts,
    requestedMaxIterations: ctx.requestedMaxIterations,
    originalUserMessage,
    options: ctx.options,
    gatedInput,
    harnessProfile: _harnessProfile,
    resolveMaxIterations: ctx._resolveMaxIterations,
    resolveTransientRecoveryMax: ctx._resolveTransientRecoveryMax,
    resolveMinSafeIterations: ctx._resolveMinSafeIterations,
    resolveMaxElapsedMs: ctx._resolveMaxElapsedMs,
    requireGateway: () => require('../gateway/aiGateway'),
    requireIntentGate: () => require('../intentGate')
  });
  let transientRecoveryUsed = 0;
  // /s! 紧急 steer 重发计数：用户抢占在飞模型回合并注入修正后原地重发，bounded 防滥用。
  // 与 transientRecoveryMax 分账——紧急 steer 是用户主动行为，不应被普通瞬态预算挤占或挤占之。
  let urgentSteerReissues = 0;
  const URGENT_STEER_MAX = ctx.parseInt(String(process.env.KHY_URGENT_STEER_MAX || '5'), 10) || 5;
  // Empty-reply auto-recovery (DESIGN-ARCH-046): an empty / no-text terminal
  // response is a degraded dead-end, not a real answer. Attempt a bounded retry
  // BEFORE surfacing the canned fallback, so the user never has to re-ask.
  // Default 1 ("auto-trigger one retry"). This budget is consumed ONLY on the
  // already-empty path — the normal non-empty path pays zero latency.
  const emptyRecoveryMax = ctx._resolveEmptyRecoveryMax(originalUserMessage, ctx.options);
  let emptyRecoveryUsed = 0;
  // Forced-summarization turn (Fix #3): when a tool run succeeded but the model
  // wrote NO closing text, ask it ONE more time with tools disabled so it is
  // forced to write a real summary from the data it already gathered — "成品优先
  // （模型写的总结）、原料兜底（_salvageToolResults 的原始数据）". Bounded to 1 so a
  // stubborn model can never spin here; if it still returns empty we fall to the
  // raw-data salvage floor below. Disabling tools (via _forceNoTools → ai.chat)
  // is what stops weak models from re-calling the same tool instead of answering.
  let forcedSummaryUsed = 0;
  const forcedSummaryMax = 1;
  // 主动协助 + 被动兜底（goal 2026-06-25）三个一次性闸门(防死循环):
  //  A1 缺总结——无工具长回答缺结论时主动推一轮补总结(_summaryAssistUsed),补不出再
  //     由服务端合成一句兜底(_summaryFallbackUsed);A3 空闲超时无内容时先续接一次(_idleAssistUsed)。
  let _summaryAssistUsed = 0;
  let _summaryFallbackUsed = false;
  let _idleAssistUsed = 0;
  // 断线惯性（goal 2026-06-25）：检测到断线惯性回合时,置「重连提示」待下一次 chat()
  // 前注入(无感衔接 + 告知模型已断开);_inertiaEvents 累积每次惯性回合的执行/丢弃计数,
  // 用于返回对象的 inertia 摘要与重连失败时的用户软提示。
  // 提示本体在 _turn(LoopTurnState)里,由 Seam 0 在循环顶部 pull-clear。
  const _turn = new ctx.LoopTurnState();
  const _inertiaEvents = [];
  // 五个每任务 auxiliary monitor 句柄的一次性(循环前)创建,抽到
  // services/domain/catalog/toolUseLoop/monitorState.js。行为保真;叶子零静态 require,
  // 五个服务模块由调用方(已顶层 _tryOr require)注入,返回袋解构回原下划线名 →
  // 下游引用与对返回状态对象的原地变异均不变。子 agent 抑制 + 模块缺失 fail-soft→null
  // 逐条内聚于该模块;刻意在 effectiveChatOpts 声明前读原始 chatOpts 避 TDZ。
  const {
    courseState: _courseState,
    reflectState: _reflectState,
    attributionState: _attributionState,
    fpfState: _fpfState,
    promptRound: _promptRound
  } = ctx._createLoopMonitorStates({
    chatOpts: ctx.chatOpts,
    userMessage: ctx.userMessage,
    initialMessages: ctx.initialMessages,
    courseMonitor: ctx._courseMonitor,
    adaptiveExec: ctx._adaptiveExec,
    promptRounds: ctx._promptRounds,
    fpfGuard: ctx._fpfGuard,
    actionAttribution: ctx._actionAttribution
  });
  // Set true to make the NEXT chat() turn suppress function-calling (consumed and
  // cleared at the call site). Drives the forced-summarization turn above.
  let _forceNoToolsNext = false;
  // Set true when the loop detector's CIRCUIT BREAKER (hard backstop) trips. A
  // weak model often ignores the inline [STOP] tool_result and keeps emitting
  // filler ("Let me use the right tools…") plus more doomed tool calls — the
  // very "绕圈子" pathology. Once broken, the next chat() turn is forced
  // tools-free (reusing _forceNoToolsNext) with a terminal instruction, so the
  // model can ONLY write a final text answer from what it already has. One trip
  // per loop is enough; a second trip means it never converged → bail out.
  let _circuitBroken = false;
  // Latched once the tools-free closing turn has been armed, so a second trip
  // (model still didn't converge) bails out instead of looping the nudge.
  let _circuitBrokenHandled = false;
  // "Empty text + tool block, repeatedly" pathology: a weak model that keeps
  // re-calling tools (e.g. re-fetching the same news) WITHOUT ever writing a
  // closing answer. The first such turn is legitimate (call a tool, no
  // preamble), but a streak is a silent dead-end — previously the empty-reply
  // recovery block (forced-summary → salvage → E01) was gated on `!hasToolBlocks`
  // so it could never fire while every empty turn carried a tool_use block, and
  // the loop spun until max-iterations and returned an empty finalResponse
  // ("✓ 网络搜索完成" with no output). Track the streak and, once it crosses the
  // threshold (default 2: one legitimate tool turn + one repeat), route the turn
  // into the SAME recovery instead of dispatching the tool again.
  let emptyTextWithToolsStreak = 0;
  const emptyTextWithToolsMax = (() => {
    const v = ctx.parseInt(String(process.env.KHY_EMPTY_TEXT_TOOL_LOOP_MAX ?? '2'), 10);
    return Number.isFinite(v) && v >= 1 ? v : 2;
  })();

  // ── domain/catalog/toolUseLoop/dedupLoopState.js (T-021 in-body slice #3) ──
  // Pre-loop dedup map + loop-state flags relocated to ./dedupLoopState.js;
  // destructured back here (const/let preserved) so every downstream
  // read/mutation is byte-identical to the former inline block.
  const _dedupLoopState = ctx._createDedupLoopState({
    inheritedDedupKeys: ctx.inheritedDedupKeys
  });
  const {
    _isFailedToolResult,
    executedCallKeys,
    fileReadHashes,
    _repeatCallStreak,
    _streamedAnswerFps,
    _lengthAutoContinueEnabled,
    _LENGTH_AUTO_CONTINUE_MAX
  } = _dedupLoopState;
  let {
    consecutiveDedupIterations,
    _autoWebSearchInjectedThisTurn,
    _shortStopContinuationUsed,
    _lengthAutoContinueUsed,
    _lengthRecoveryExhausted
  } = _dedupLoopState;
  // ── domain/catalog/toolUseLoop/loopDetector.js (T-021 in-body slice #4) ──
  // Phase-2 5-detector construction relocated to ./loopDetector.js; the fail-soft
  // try/catch (ToolLoopDetector + tool-registry both optional) is preserved and
  // runs at the identical source position. loopDetector is const downstream (never
  // reassigned after the cluster — grep-verified).
  const {
    loopDetector
  } = ctx._createLoopDetector({
    resolveKnownToolNames: ctx._resolveKnownToolNames
  });
  // Cross-turn repeat guard state (dormant unless the caller supplies
  // recentToolSignatures). cap bounds steers per turn so the steer can't loop.
  const _recentToolSigs = ctx._normalizeRecentSignatures(ctx.options.recentToolSignatures);
  const _crossTurnSteer = {
    counts: new Map(),
    cap: Math.max(1, Math.min(2, ctx._envIntOr(process.env.KHY_CROSS_TURN_TOOL_DEDUP_STEERS, 1)))
  };
  const capabilityAssessment = ctx._assessExecutionCapability(originalUserMessage, ctx.options);
  if (typeof ctx.onCapabilityCheck === 'function') {
    try {
      ctx.onCapabilityCheck(capabilityAssessment);
    } catch {
      /* non-critical */
    }
  }
  if (!capabilityAssessment.canProceed) {
    // Relaxed tiers (capabilityGate !== 'hard') are not pre-blocked: fold the
    // block reasons into warnings so the model still sees them via the prompt
    // injection below, and proceed.
    if (_harnessProfile.capabilityGate === 'hard') {
      return {
        __loopControl: "return",
        value: _finalExit('capability-gate-block', false, {
          finalResponse: ctx._formatCapabilityFailureResponse(capabilityAssessment),
          toolCallLog,
          iterations: 0,
          stopped: true,
          capabilityAssessment,
          errorType: 'capability'
        })
      };
    }
    if (_harnessProfile.capabilityGate === 'warn' && Array.isArray(capabilityAssessment.reasons)) {
      capabilityAssessment.warnings = [...(capabilityAssessment.warnings || []), ...capabilityAssessment.reasons];
    }
    capabilityAssessment.canProceed = true;
  }
  const transparencyEnabled = ctx._envFlagEnabled(ctx.options.transparency, ctx._envFlagEnabled(process.env.KHY_TOOL_LOOP_TRANSPARENCY, true));
  const effectiveChatOpts = {
    ...(ctx.chatOpts && typeof ctx.chatOpts === 'object' ? ctx.chatOpts : {}),
    // Model requests follow the host signal, not the pause/resume parent cascade.
    abortSignal: externalSignal || ctx.chatOpts.abortSignal || ctx.chatOpts.signal,
    // Thread the CLEAN original user message to chat() for every turn of this
    // loop. The per-turn `currentMessage` gets planning / key-findings / intent
    // prompts injected (see _injectPlanningPrompt / _injectKeyFindingsPrompt),
    // which would defeat detectPreferenceSignal's short-remark gate — so the
    // "太懂我了" preference learning in ai.js reads _originalUserMessage instead,
    // and only on the first iteration (guarded there via _isFollowUp). Without
    // this, learning silently dies in the default Ink TUI and classic REPL,
    // which both drive their turns through runToolUseLoop.
    _originalUserMessage: originalUserMessage
  };
  // 问题 #1: 非流式适配器（如 IDE-token 类 Kiro/Cursor）把整段回复一次性返回，
  // 从不触发 onChunk(type:'text')，于是模型在调用工具前写的「说明」从未被渲染——
  // TUI 只剩工具调用 + 结果，看起来「只有命令输出、没有命令说明」。这里包装调用方
  // 的 onChunk 以跟踪本轮是否真的流式过文本；若没有，下方在执行工具前会把剥离后的
  // preamble 作为 text chunk 补发一次，让所有消费端（TUI/mobile/nonInteractive）
  // 都能显示说明，与流式适配器表现一致。
  const _callerOnChunk = typeof effectiveChatOpts.onChunk === 'function' ? effectiveChatOpts.onChunk : null;
  let _sawStreamedText = false;
  // 惯性接续：累积本轮真正流给用户的文本前缀。连接中断时这段「已产出」就是惯性，
  // 用于在恢复接缝处无缝续接而非从零重启。每轮在 chat() 前重置（见循环顶部）。
  let _inertialStreamed = '';
  // De-dup guard for the non-streaming preamble re-emit below: on IDE-token
  // adapters (kiro/cursor) no text ever streams, so `_sawStreamedText` is false
  // every round and the model's pre-tool planning sentence gets re-emitted on
  // each loop pass. When a flaky channel makes the model repeat the SAME
  // planning preamble across retries, that surfaced as "连着三条一句一模一样的话".
  // Keep a fingerprint SET of process-narration preambles already emitted this
  // turn and skip any whose word-level similarity to a prior one exceeds ~80%.
  // Exact repeats were the only thing the old scalar caught; differently-worded
  // paraphrases of the same planning narration slipped through and printed twice.
  const _emittedPreambleFps = [];
  if (_callerOnChunk) {
    effectiveChatOpts.onChunk = chunk => {
      try {
        if (chunk && chunk.type === 'text' && chunk.text) {
          _sawStreamedText = true;
          // 流式重复退化守卫：一旦本轮文本开始 chanting，立即停止把洪水转发给用户，
          // 让其永远看不到「要要要…×1000」。这里不杀连接——本轮结束后的矫正块会
          // 丢弃废稿并重发纠偏指令让模型干净重写。
          if (_streamRepGuard) {
            if (_streamRepetitionTripped) {
              return;
            } // 已退化：吞掉后续重复块
            _streamRepGuard.push(chunk.text);
            if (_streamRepGuard.inspect().tripped) {
              _streamRepetitionTripped = true;
              return; // 连这第一块退化文本也吞掉，不外泄
            }
          }
          // 仅累积真正转发给用户的文本（退化 chanting 已在上面 return，不计入），
          // 使惯性前缀与用户屏幕所见一致。
          _inertialStreamed += chunk.text;
        }
      } catch {
        /* never block streaming */
      }
      return _callerOnChunk(chunk);
    };
  }
  // 抗拼接：当本轮已流式输出的文本将被判废重试（套话拒绝触发 nudge 重试）时，
  // 发一帧 reset 让按缓冲重渲染的消费端丢弃废稿，避免「废稿 + 重试好内容」拼接。
  // 仅在确有文本流出时发；发后清掉本轮流式状态，使下一轮 preamble 重新补发。
  const _emitStreamReset = reason => {
    if (!_sawStreamedText || !_callerOnChunk) {
      return;
    }
    try {
      _callerOnChunk(ctx._responseDebounce.buildResetChunk(reason));
    } catch {
      /* never block streaming */
    }
    _sawStreamedText = false;
    _emittedPreambleFps.length = 0;
  };
  if (traceSessionId) {
    effectiveChatOpts.sessionId = traceSessionId;
  }
  effectiveChatOpts.requestId = requestId;
  effectiveChatOpts._diagTraceId = diagTraceId;
  // In loop mode, intermediate replies may include narration text before a
  // <tool_call>. Render it as normal streaming text (flowing commentary)
  // rather than collapsing it into a single dim one-line preface. Routing it
  // to a one-liner was suppressing Claude-Code-style narration. Opt back in
  // via KHY_TOOL_LOOP_ROUTE_PREFACE=1 if the terse one-liner is preferred.
  if (effectiveChatOpts.suppressPrefixOnToolCall === undefined) {
    effectiveChatOpts.suppressPrefixOnToolCall = ctx._envFlagEnabled(process.env.KHY_TOOL_LOOP_SUPPRESS_TOOL_PREFACE, false);
  }
  if (effectiveChatOpts.routeToolPrefaceToNarration === undefined) {
    effectiveChatOpts.routeToolPrefaceToNarration = ctx._envFlagEnabled(process.env.KHY_TOOL_LOOP_ROUTE_PREFACE, false);
  }
  const intentForceOverride = ctx._envFlagEnabled(ctx.options?.intentGate?.forceOverride, ctx._envFlagEnabled(process.env.KHY_ULTRAWORK_FORCE_OVERRIDE, false));
  const gatePatch = gatedInput && typeof gatedInput.chatOptsPatch === 'object' ? gatedInput.chatOptsPatch : {};
  for (const [key, value] of Object.entries(gatePatch)) {
    if (value === undefined || value === null || value === '') {
      continue;
    }
    const existing = effectiveChatOpts[key];
    const canSet = intentForceOverride || existing === undefined || existing === null || existing === '';
    if (canSet) {
      effectiveChatOpts[key] = value;
    }
  }
  // Pass intentGate directive to chat layer for system prompt injection
  const userConstraintDirective = ctx._buildUserToolConstraintDirective(userToolConstraints);
  const combinedIntentDirective = [gatedInput.systemDirective, userConstraintDirective].filter(Boolean).join('\n\n');
  if (combinedIntentDirective) {
    effectiveChatOpts._intentDirective = combinedIntentDirective;
  }

  // 低阶模型自动检测：代理路径由 proxyServer 显式置位；KHY 自有 agent 路径
  // 改走 modelTier 脊椎（tier 判定的唯一来源），取代原内联正则。仅 T3（弱模型）
  // 标记为低阶；T0/T1/T2 不标记。modelTier 的 WEAK_RE 带字母边界守卫，不会像旧
  // 内联正则那样把 gemini-pro 误判为低阶（"mini" 嵌在 "ge·mini" 中）。
  if (!effectiveChatOpts._isLowTierModel && _harnessProfile.tier === 'T3') {
    effectiveChatOpts._isLowTierModel = true;
  }

  // 工具面板分级：仅 T3 弱模型裁减工具定义到 coding profile (~20 工具)，避免工具
  // 过多干扰弱模型；T0/T1/T2 保留全量面板。外部 proxyServer 置位的低阶标记仍尊重。
  if (effectiveChatOpts._isLowTierModel && Array.isArray(effectiveChatOpts.tools) && effectiveChatOpts.tools.length > 25) {
    try {
      const {
        getProfileTools
      } = require('../../tools/toolProfile');
      const allowed = getProfileTools('coding');
      if (allowed) {
        const allowedSet = new Set(allowed.map(n => n.toLowerCase()));
        // 包含 Claude 兼容别名
        try {
          const {
            TOOL_ALIASES
          } = require('../claudeCompat');
          if (TOOL_ALIASES) {
            for (const [alias, canonical] of Object.entries(TOOL_ALIASES)) {
              if (allowedSet.has(canonical.toLowerCase())) {
                allowedSet.add(alias.toLowerCase());
              }
            }
          }
        } catch {
          /* claudeCompat not available */
        }
        // 外部 agent 委派可达性:externalAgentDirective(parent=KHY_WEAK_MODEL_GUIDANCE)
        // 向 coding profile 注入「调 Agent 工具 subagent_type 委派外部 CLI agent」指令 +
        // 点名 nudge,但 coding profile 不含 Agent 工具 → 弱模型被裁掉 Agent 却仍被指令
        // 要求用它,指向不存在的工具(自相矛盾),故只能内联做而非真委派。directive 开
        // 时把 Agent 保留进弱模型面板使指令兑现;门关 → 不加 = 逐字节回退(Agent 照旧裁)。
        try {
          const _ead = require('../externalAgentDirective');
          if (_ead.isExternalAgentDirectiveEnabled(process.env)) {
            allowedSet.add('agent');
          }
        } catch {
          /* externalAgentDirective not available */
        }
        effectiveChatOpts.tools = effectiveChatOpts.tools.filter(t => allowedSet.has(String(t.name || '').toLowerCase()));
      }
    } catch {
      /* toolProfile not available, keep all */
    }
  }
  const emitDecision = payload => {
    if (!transparencyEnabled || typeof ctx.onDecision !== 'function') {
      return;
    }
    try {
      ctx.onDecision(payload);
    } catch {
      /* non-critical */
    }
  };
  const emitIterationSummary = payload => {
    if (!transparencyEnabled || typeof ctx.onIterationSummary !== 'function') {
      return;
    }
    try {
      ctx.onIterationSummary(payload);
    } catch {
      /* non-critical */
    }
  };

  // Inject planning prompt for complex tasks. 'lean' verbosity (T0) trusts the
  // model's native planning and skips the injected scaffolding entirely; the
  // decompose dial independently suppresses the forced-decomposition directive.
  const complexResult = ctx._isComplexTask(originalUserMessage);
  const isComplex = complexResult.isComplex;
  // ── Small-model structured pipeline (KHY_SMALL_MODEL_PIPELINE) ────────
  // Resolved once per loop from the harness tier + complexity score: T3 always,
  // T2 only when the task is complex enough, T0/T1 never. Flag off / module
  // missing → _pipelineConfig stays null → zero behavior change downstream.
  // _pipelineState is the escalation hook surface for task #6: selfCheckFailures
  // counts plan steps whose status became 'failed' (updated at checkpoint B).
  let _pipelineConfig = null;
  const _pipelineState = {
    tracker: null,
    selfCheckFailures: 0,
    summaryInjected: false
  };
  try {
    const _po = require('../pipelineOrchestrator');
    _pipelineConfig = _po.resolvePipelineConfig(_harnessProfile.tier, complexResult.score, {
      shortContext: _harnessProfile.shortContext
    });
    if (_pipelineConfig.enabled) {
      _pipelineState.tracker = _po.createCheckpointTracker();
    }
    ctx._loopBreadcrumb('small-model-pipeline', {
      enabled: _pipelineConfig.enabled,
      tier: _pipelineConfig.tier,
      checkpointInterval: _pipelineConfig.checkpointInterval,
      schemaLevel: _pipelineConfig.schemaLevel,
      score: complexResult.score
    });
  } catch {
    /* fail-soft: pipeline orchestration never blocks the loop */
  }
  // ── Auto-escalation state (stage 4, KHY_AUTO_ESCALATION, task #6) ────────
  // Created only for small-model sessions (T2/T3) with the flag on; stays
  // null for T0/T1 or flag-off → every downstream hook is a no-op (zero
  // overhead, zero behavior change). Semantic-failure handover only — the
  // aiGateway cascade keeps owning network/adapter failures.
  let _escalationState = null;
  try {
    if ((_harnessProfile.tier === 'T2' || _harnessProfile.tier === 'T3') && require('../flagRegistry').isFlagEnabled('KHY_AUTO_ESCALATION', process.env)) {
      _escalationState = require('../modelEscalationPolicy').createEscalationState();
    }
  } catch {
    /* fail-soft: escalation is an enhancement, never a blocker */
  }
  // Evaluate + apply the escalation in one call; on a hit the session's model
  // is switched (liveModelSwitch override + per-turn preferredModel) and the
  // caller injects the returned carry-forward text into the next message.
  // Shared by the tool-result path and the empty-reply path. Fail-soft.
  const _maybeEscalateNow = iterationNo => {
    if (!_escalationState) {
      return null;
    }
    try {
      const _esc = require('../modelSwitchManager').maybeEscalate({
        state: _escalationState,
        pipelineState: _pipelineState,
        loopState: {
          executionPlan,
          currentPlanStep,
          toolCallLog,
          currentModelId: String(effectiveChatOpts.preferredModel || effectiveChatOpts.model || ctx.options?.model || process.env.GATEWAY_PREFERRED_MODEL || ''),
          iteration: iterationNo
        },
        env: process.env
      });
      if (_esc && _esc.escalated) {
        // Route every subsequent chat() turn of this loop to the target model.
        effectiveChatOpts.preferredModel = _esc.targetModelId;
        effectiveChatOpts.model = _esc.targetModelId;
        // Metrics seam (task #7): _esc.event is the single escalation record.
        ctx._loopBreadcrumb('model-escalation', _esc.event);
        if (ctx.onToolResult) {
          try {
            ctx.onToolResult('_system_escalation', {}, {
              success: true
            }, iterationNo, 0, _esc.statusMessage);
          } catch {
            /* non-critical projection */
          }
        }
        return _esc;
      }
      if (_esc && _esc.skippedReason) {
        ctx._loopBreadcrumb('model-escalation-skipped', {
          reason: _esc.skippedReason,
          iteration: iterationNo
        });
      }
    } catch {
      /* fail-soft: escalation never breaks the loop */
    }
    return null;
  };
  if (_harnessProfile.promptVerbosity !== 'lean' && isComplex && process.env.KHY_TASK_PLAN !== 'false') {
    const autoDecompose = _harnessProfile.decompose && ctx._shouldAutoDecompose(originalUserMessage, complexResult.score);
    let _planState = null;
    try {
      const _planStateMod = require('../agentPlanState');
      _planState = _planStateMod.createPlanState({ userMessage: originalUserMessage });
    } catch {
      _planState = null;
    }
    currentMessage = ctx._injectPlanningPrompt(currentMessage, {
      autoDecompose,
      planState: _planState,
      userMessage: originalUserMessage
    });
  }
  // 关键节点主动汇报：教模型在命中里程碑时用 <finding> 标记吐出（根因/突破/受阻），
  // 由 loop 解析剥离、消费者渲染。与 planning 同为 user-message 前言；lean 档与子
  // agent 抑制（子 agent 输出折进父级 tree，逐子汇报是噪音）。
  if (_harnessProfile.promptVerbosity !== 'lean' && isComplex && !effectiveChatOpts._isSubagent) {
    currentMessage = ctx._injectKeyFindingsPrompt(currentMessage, process.env);
  }
  // 重复请求轮次提示:第 ≥2 轮注入 [SYSTEM] 指令,让模型继续深入而非声称「已经做完了」。
  if (_promptRound >= 2 && ctx._promptRounds && !effectiveChatOpts._isSubagent) {
    try {
      const _roundHint = ctx._promptRounds.buildRoundHint(_promptRound, process.env);
      if (_roundHint) {
        currentMessage = `${_roundHint}\n\n${currentMessage}`;
      }
    } catch {
      /* fail-soft:轮次提示绝不反噬主流程 */
    }
  }
  if (Array.isArray(capabilityAssessment.warnings) && capabilityAssessment.warnings.length > 0) {
    const warningText = capabilityAssessment.warnings.join('；').slice(0, 240);
    currentMessage += `\n\n[SYSTEM: Capability precheck note: ${warningText}. Continue execution only when feasible. If blocked, explain why clearly.]`;
  }
  if (_harnessProfile.promptVerbosity !== 'lean' && ctx._looksLikeAppLaunchRequest(originalUserMessage)) {
    currentMessage += '\n\n[SYSTEM: For app launch tasks, use the open_app tool first. Avoid shell probing commands like which/ps/nohup/grep unless open_app has already failed and you explain that failure.]';
  }
  // CC 对齐计划模式:先调研再做计划。本轮为计划模式且门开时,首轮 currentMessage 追加只读调研指令——
  // 教模型先用只读工具(Read/Grep/Glob/LS)尽调、再调 ExitPlanMode(plan) 呈现计划(实时工具行即进度,
  // 不弹「正在生成执行计划」大方框)。纯叶子 planModeDirective 持门 KHY_PLAN_CC_RESEARCH,门关返空串
  // → 不注入(逐字节回退)。fail-soft:指令构造绝不反噬主流程。
  if (ctx.planMode) {
    try {
      const _pd = require('../planModeDirective').buildPlanDirective(process.env);
      if (_pd) {
        currentMessage += `\n\n${_pd}`;
      }
    } catch {
      /* fail-soft:计划指令绝不反噬主流程 */
    }
  }

  // Guardrails: idle timeout (activity-aware), read-only cap, and consecutive failure cap
  // These thresholds adapt based on task complexity instead of being fixed
  const loopStartTime = Date.now();
  let lastActivityTime = Date.now(); // Reset on each productive iteration
  const _checkpointThrottle = ctx._createCheckpointThrottle(); // throttle timer → ./checkpointThrottle.js (slice #7)
  const IDLE_TIMEOUT_MS = maxElapsedMs; // Reuse config value as idle timeout, not hard wall
  const MAX_READ_ONLY_ITERATIONS = isComplex ? 8 : 5;
  const MAX_CONSECUTIVE_FAILURES = isComplex ? 5 : 3;
  const MAX_WEB_LOOKUP_FAILURES = 2;
  let consecutiveReadOnlyIterations = 0;
  let consecutiveFailureIterations = 0;
  let consecutiveWebLookupFailureIterations = 0;
  // 搜索循环主动收敛(goal 2026-06-25):连续「纯搜索且成功却不收口」的轮数 +
  // 是否已强制过一次收敛(一次性)。判定由 ./query/searchConvergence 单源裁定,见下方接缝。
  let _searchOnlyRounds = 0;
  let _searchConvergenceForced = 0;

  // ── Crash recovery: inject prior canonical state if available ──────
  try {
    const _canonicalState = require('../canonicalState');
    const sessionId = ctx.requestedSessionId || 'default';
    const recovered = _canonicalState.load(sessionId);
    if (recovered && recovered.goal && Date.now() - (recovered.timestamp || 0) < 3600_000) {
      const recoveryPrompt = _canonicalState.formatAsPrompt(recovered);
      if (recoveryPrompt) {
        currentMessage = `[SYSTEM: Recovered context from prior session]\n${recoveryPrompt}\n\n${currentMessage}`;
      }
    }
  } catch {
    /* canonical state recovery is best-effort */
  }
  let _goalModeSavedState = null;
  return {
    __loopControl: null,
    state: {
      _loopFsm: _loopFsm,
      _iterationRef: _iterationRef,
      onControlRequest: onControlRequest,
      originalUserMessage: originalUserMessage,
      gatedInput: gatedInput,
      userToolConstraints: userToolConstraints,
      _intentCoverageEnabled: _intentCoverageEnabled,
      _intentPathRedosGuard: _intentPathRedosGuard,
      _intentFrame: _intentFrame,
      _errorEnumEnabled: _errorEnumEnabled,
      _errorSignals: _errorSignals,
      _followThroughEnabled: _followThroughEnabled,
      traceAudit: traceAudit,
      diagTraceId: diagTraceId,
      requestId: requestId,
      traceSessionId: traceSessionId,
      _turnId: _turnId,
      _messageCenterRuntime: _messageCenterRuntime,
      _pendingMessageCenterConsumption: _pendingMessageCenterConsumption,
      _loopRunId: _loopRunId,
      _journalEnded: _journalEnded,
      _iterationJournal: _iterationJournal,
      _jEnd: _jEnd,
      _finalExit: _finalExit,
      toolCallLog: toolCallLog,
      currentMessage: currentMessage,
      lastResult: lastResult,
      totalToolCalls: totalToolCalls,
      preflightApproved: preflightApproved,
      _handleDenyFallback: _handleDenyFallback,
      executionPlan: executionPlan,
      currentPlanStep: currentPlanStep,
      noToolNudgeUsed: noToolNudgeUsed,
      _codingVerifyNudgeUsed: _codingVerifyNudgeUsed,
      _verificationNudgeUsed: _verificationNudgeUsed,
      _goalDriftNudgeUsed: _goalDriftNudgeUsed,
      _execComplexityEscalated: _execComplexityEscalated,
      _deliveryConclusionNudgeUsed: _deliveryConclusionNudgeUsed,
      _resultGuardNoticeUsed: _resultGuardNoticeUsed,
      _intentCoverageNudgeUsed: _intentCoverageNudgeUsed,
      _errorCoverageNudgeUsed: _errorCoverageNudgeUsed,
      _followThroughNudgeUsed: _followThroughNudgeUsed,
      _failureRecoveryNudgeUsed: _failureRecoveryNudgeUsed,
      _unfulfilledIntentNudges: _unfulfilledIntentNudges,
      _unknownProbesUsed: _unknownProbesUsed,
      _pseudoRefusalNudgeUsed: _pseudoRefusalNudgeUsed,
      _stallNudgeUsed: _stallNudgeUsed,
      _stallNudgeMax: _stallNudgeMax,
      _bareRefusalRetries: _bareRefusalRetries,
      _bareRefusalRetryMax: _bareRefusalRetryMax,
      _lastRefusalSig: _lastRefusalSig,
      _repetitionRetries: _repetitionRetries,
      _repetitionRetryMax: _repetitionRetryMax,
      _lastRepetitionSig: _lastRepetitionSig,
      _streamRepGuard: _streamRepGuard,
      _streamRepetitionTripped: _streamRepetitionTripped,
      _uphSanitizeUsed: _uphSanitizeUsed,
      _allModifiedFiles: _allModifiedFiles,
      _selfEditAdvised: _selfEditAdvised,
      _weakModelAdvised: _weakModelAdvised,
      _verifyGateRounds: _verifyGateRounds,
      _verifyGateExhausted: _verifyGateExhausted,
      _nonEditVerifyRounds: _nonEditVerifyRounds,
      _stopReasonRecoveryUsed: _stopReasonRecoveryUsed,
      _coherenceGateRounds: _coherenceGateRounds,
      _coherenceGateExhausted: _coherenceGateExhausted,
      _closureGuardCount: _closureGuardCount,
      _lastClosureSig: _lastClosureSig,
      _kickoffGuardCount: _kickoffGuardCount,
      _lastKickoffSig: _lastKickoffSig,
      _goalStopRedrives: _goalStopRedrives,
      _lastGoalStopSig: _lastGoalStopSig,
      _parseErrorRetried: _parseErrorRetried,
      _auditFixDone: _auditFixDone,
      _auditFixAnnotation: _auditFixAnnotation,
      parentAbort: parentAbort,
      externalSignal: externalSignal,
      _toolAbortSig: _toolAbortSig,
      _turnCancelEnabled: _turnCancelEnabled,
      _harnessProfile: _harnessProfile,
      _modelLacksNativeTools: _modelLacksNativeTools,
      _isTextProtocol: _isTextProtocol,
      _activeAdapter: _activeAdapter,
      effectiveMaxIterations: effectiveMaxIterations,
      transientRecoveryMax: transientRecoveryMax,
      transientRecoveryUsed: transientRecoveryUsed,
      urgentSteerReissues: urgentSteerReissues,
      URGENT_STEER_MAX: URGENT_STEER_MAX,
      emptyRecoveryMax: emptyRecoveryMax,
      emptyRecoveryUsed: emptyRecoveryUsed,
      forcedSummaryUsed: forcedSummaryUsed,
      forcedSummaryMax: forcedSummaryMax,
      _summaryAssistUsed: _summaryAssistUsed,
      _summaryFallbackUsed: _summaryFallbackUsed,
      _idleAssistUsed: _idleAssistUsed,
      _turn: _turn,
      _inertiaEvents: _inertiaEvents,
      _courseState: _courseState,
      _reflectState: _reflectState,
      _attributionState: _attributionState,
      _fpfState: _fpfState,
      _promptRound: _promptRound,
      _forceNoToolsNext: _forceNoToolsNext,
      _circuitBroken: _circuitBroken,
      _circuitBrokenHandled: _circuitBrokenHandled,
      emptyTextWithToolsStreak: emptyTextWithToolsStreak,
      emptyTextWithToolsMax: emptyTextWithToolsMax,
      _isFailedToolResult: _isFailedToolResult,
      executedCallKeys: executedCallKeys,
      fileReadHashes: fileReadHashes,
      _repeatCallStreak: _repeatCallStreak,
      _streamedAnswerFps: _streamedAnswerFps,
      _lengthAutoContinueEnabled: _lengthAutoContinueEnabled,
      _LENGTH_AUTO_CONTINUE_MAX: _LENGTH_AUTO_CONTINUE_MAX,
      consecutiveDedupIterations: consecutiveDedupIterations,
      _autoWebSearchInjectedThisTurn: _autoWebSearchInjectedThisTurn,
      _shortStopContinuationUsed: _shortStopContinuationUsed,
      _lengthAutoContinueUsed: _lengthAutoContinueUsed,
      _lengthRecoveryExhausted: _lengthRecoveryExhausted,
      loopDetector: loopDetector,
      _recentToolSigs: _recentToolSigs,
      _crossTurnSteer: _crossTurnSteer,
      effectiveChatOpts: effectiveChatOpts,
      _callerOnChunk: _callerOnChunk,
      // 标志在 setup 闭包里由 onChunk 包装器改写,循环体必须读同一个变量。按值导出会把
      // 声明那一刻的 false 拷走,「本轮已流式过文本」于是永远为假,补发守卫形同虚设。
      get _sawStreamedText() { return _sawStreamedText; },
      set _sawStreamedText(value) { _sawStreamedText = value; },
      _inertialStreamed: _inertialStreamed,
      _emittedPreambleFps: _emittedPreambleFps,
      _emitStreamReset: _emitStreamReset,
      emitDecision: emitDecision,
      emitIterationSummary: emitIterationSummary,
      isComplex: isComplex,
      _pipelineConfig: _pipelineConfig,
      _pipelineState: _pipelineState,
      _escalationState: _escalationState,
      _maybeEscalateNow: _maybeEscalateNow,
      lastActivityTime: lastActivityTime,
      _checkpointThrottle: _checkpointThrottle,
      IDLE_TIMEOUT_MS: IDLE_TIMEOUT_MS,
      MAX_READ_ONLY_ITERATIONS: MAX_READ_ONLY_ITERATIONS,
      MAX_CONSECUTIVE_FAILURES: MAX_CONSECUTIVE_FAILURES,
      MAX_WEB_LOOKUP_FAILURES: MAX_WEB_LOOKUP_FAILURES,
      consecutiveReadOnlyIterations: consecutiveReadOnlyIterations,
      consecutiveFailureIterations: consecutiveFailureIterations,
      consecutiveWebLookupFailureIterations: consecutiveWebLookupFailureIterations,
      _searchOnlyRounds: _searchOnlyRounds,
      _searchConvergenceForced: _searchConvergenceForced,
      _goalModeSavedState: _goalModeSavedState
    }
  };
}

module.exports = { setupToolUseLoop };
