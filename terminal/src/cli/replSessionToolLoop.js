"use strict";
async function runToolLoopPath(ctx) {
  // ── Tool-use loop path (execution-first) ─────────────────────
  const toolUseLoop = require('../../../core/runtime/node/backend/src/services/toolUseLoop');
  const loopManaged = toolUseLoop.isEnabled();
  ctx._featureCapabilityMap.markAiTask(ctx.finalAiInput, loopManaged);
  if (!ctx._taskMindMapAutoShow) {
    ctx._printFeatureCapabilityCompact('Feature map updated');
  }
  // Claude Code: no busy-mode hint text
  ctx.showBusyInterjectPrompt();
  const chatFn = require('./replSessionChat').createReplChatFunction(() => ({
    AdaptiveChunker: ctx.AdaptiveChunker,
    LineBuffer: ctx.LineBuffer,
    get _briefCollapseOpts() {
      return ctx._briefCollapseOpts;
    },
    set _briefCollapseOpts(value) {
      ctx._briefCollapseOpts = value;
    },
    get _briefRenderedLines() {
      return ctx._briefRenderedLines;
    },
    set _briefRenderedLines(value) {
      ctx._briefRenderedLines = value;
    },
    _buildIntentAssuranceDebugSnapshot: ctx._buildIntentAssuranceDebugSnapshot,
    get _busyStreaming() {
      return ctx._busyStreaming;
    },
    set _busyStreaming(value) {
      ctx._busyStreaming = value;
    },
    _clearVisibleBusyPromptLine: ctx._clearVisibleBusyPromptLine,
    get _costThresholdWarned() {
      return ctx._costThresholdWarned;
    },
    set _costThresholdWarned(value) {
      ctx._costThresholdWarned = value;
    },
    _createStreamingMdState: ctx._createStreamingMdState,
    get _currentStatusVerbosity() {
      return ctx._currentStatusVerbosity;
    },
    set _currentStatusVerbosity(value) {
      ctx._currentStatusVerbosity = value;
    },
    _deferredStatuses: ctx._deferredStatuses,
    _deriveLiveActivity: ctx._deriveLiveActivity,
    _flushDeferredStatuses: ctx._flushDeferredStatuses,
    _flushTransientStatus: ctx._flushTransientStatus,
    _initTracker: ctx._initTracker,
    _intentAssuranceDebugEnabled: ctx._intentAssuranceDebugEnabled,
    _isDynamicProgressStatus: ctx._isDynamicProgressStatus,
    _isFailureMetricOnlyStatus: ctx._isFailureMetricOnlyStatus,
    _isFailureSignalStatus: ctx._isFailureSignalStatus,
    _isLowValueGatewayStatus: ctx._isLowValueGatewayStatus,
    _isSmallTask,
    get _lastCacheHitRate() {
      return ctx._lastCacheHitRate;
    },
    set _lastCacheHitRate(value) {
      ctx._lastCacheHitRate = value;
    },
    get _lastCheckpointAt() {
      return ctx._lastCheckpointAt;
    },
    set _lastCheckpointAt(value) {
      ctx._lastCheckpointAt = value;
    },
    get _lastIntentAssuranceDebug() {
      return ctx._lastIntentAssuranceDebug;
    },
    set _lastIntentAssuranceDebug(value) {
      ctx._lastIntentAssuranceDebug = value;
    },
    get _lastPrefixShape() {
      return ctx._lastPrefixShape;
    },
    set _lastPrefixShape(value) {
      ctx._lastPrefixShape = value;
    },
    _markDeliveryGapPending: ctx._markDeliveryGapPending,
    _normalizeProgressKey: ctx._normalizeProgressKey,
    _normalizeStatusDedupKey: ctx._normalizeStatusDedupKey,
    _phaseActionLabel: ctx._phaseActionLabel,
    _phaseStageLabel: ctx._phaseStageLabel,
    _printIntentAssuranceDebugSnapshot: ctx._printIntentAssuranceDebugSnapshot,
    _recordFoldedStatus: ctx._recordFoldedStatus,
    _renderTextBlock: ctx._renderTextBlock,
    get _sessionCache() {
      return ctx._sessionCache;
    },
    set _sessionCache(value) {
      ctx._sessionCache = value;
    },
    _shouldBypassStartSilent: ctx._shouldBypassStartSilent,
    get _streamFlushedToTerminal() {
      return ctx._streamFlushedToTerminal;
    },
    set _streamFlushedToTerminal(value) {
      ctx._streamFlushedToTerminal = value;
    },
    _tkSpin: ctx._tkSpin,
    _tstatus: ctx._tstatus,
    _tuiCtrl: ctx._tuiCtrl,
    get _turnStreamedText() {
      return ctx._turnStreamedText;
    },
    set _turnStreamedText(value) {
      ctx._turnStreamedText = value;
    },
    ai: ctx.ai,
    c: ctx.c,
    closeThinkingStream: ctx.closeThinkingStream,
    compactGatewayStatusText: ctx.compactGatewayStatusText,
    flushTextBuffer: ctx.flushTextBuffer,
    handleControlRequest: ctx.handleControlRequest,
    loopManaged,
    mapToolToPhaseLabel: ctx.mapToolToPhaseLabel,
    onChunk: ctx.onChunk,
    parseInt: ctx.parseInt,
    renderer: ctx.renderer,
    showBusyInterjectPrompt: ctx.showBusyInterjectPrompt,
    spinner: ctx.spinner,
    get streamState() {
      return ctx.streamState;
    },
    set streamState(value) {
      ctx.streamState = value;
    },
    tracker: ctx.tracker
  }));
  let loopResult;
  let _cooperativeFallbackText = null;
  let _cooperativeLabel = '';
  let loopIterations = 0;
  let _regressionGateResult = null;
  // [delivery] 交付判定(pass/warn/fail)与报告路径——由 harness delivery_verdict 事件填充,
  // 完成面板据此如实呈现目标达成度,而不是只看工具失败数。null=未取得判定(不作假)。
  let _deliveryVerdict = null;
  let _deliveryReportPath = '';
  // [cross-model verify] 跨供应商交叉验证结果——由 harness cross_model_verify_result
  // 事件填充。完成面板据此展示「异供应商模型审查」结论，这是竞品结构性做不到的差异。
  let _crossModelVerifyResult = null;
  let _loopToolCount = 0;
  // 过程叙述「不机械」:本回合每类工具出现次数,供共享 voice 轮换续接句(见 streaming
  // 路径同名 helper)。loop-callback 路径与 streaming 路径各持一个计数器(两路径互斥)。
  const _loopPrefaceOccurrences = new Map();
  // 连续同类工具 preface 抑制(修刷屏):记上一条已发出 preface 的工具类别键。
  let _lastLoopPrefaceKey = '';
  const _nextLoopPrefaceOcc = toolName => {
    try {
      const key = String(toolName || '').toLowerCase().replace(/[\s_-]/g, '');
      const cur = _loopPrefaceOccurrences.get(key) || 0;
      _loopPrefaceOccurrences.set(key, cur + 1);
      return cur;
    } catch {
      return 0;
    }
  };
  // small task: suppress verbose process steps (decision detail, capability check, etc.)
  const _isSmallTask = (() => {
    try {
      const {
        resolveTaskScale
      } = require('../../../core/runtime/node/backend/src/services/taskScale');
      return resolveTaskScale(ctx.finalAiInput) === 'small';
    } catch {
      return false;
    }
  })();
  const _loopStartTime = Date.now();
  const deterministicQuickTasksEnabled = String(process.env.KHY_DETERMINISTIC_QUICK_TASKS || 'true').toLowerCase() !== 'false';
  let quickTaskPlan = null;
  // 图片附着时通常应让路给视觉路径(用户文本多为图注/指令,不应被 calc/file-op 等
  // 确定性 handler 劫持)。**唯一例外**:一段裸 API Key 绝不可能是合法图注——若用户
  // 在识图失败后直接粘 key,必须仍被 key_update 拦截写入,否则 key 会随图一起被送进
  // 视觉/agent 路径当作泛化 token 处理(model 去解码 hash / 搜盘),邀请贴 key 的承诺落空。
  const _imageAttached = !!(ctx._inlineImageOpts && Array.isArray(ctx._inlineImageOpts.images) && ctx._inlineImageOpts.images.length > 0);
  if (deterministicQuickTasksEnabled) {
    try {
      const quickTaskService = require('../../../core/runtime/node/backend/src/services/quickTaskService');
      const _plan = quickTaskService.detectQuickTask(ctx.finalAiInput, {
        cwd: process.cwd()
      });
      // 有图时只接受 key_update(裸 key 永不是图注);无图时接受全部确定性计划。
      if (_plan && (!_imageAttached || _plan.type === 'key_update')) {
        quickTaskPlan = _plan;
      }
    } catch {
      /* non-blocking */
    }
  }
  const useDeterministicQuickTask = !!(quickTaskPlan && quickTaskPlan.type);
  if (useDeterministicQuickTask) {
    ctx.renderer.printStepLine('active', '执行策略', quickTaskPlan.type, `确定性快执行（${quickTaskPlan.label || quickTaskPlan.type}）`);
  }
  if (useDeterministicQuickTask) {
    const quickTaskService = require('../../../core/runtime/node/backend/src/services/quickTaskService');
    const quickStartedAt = Date.now();
    let quickResult;
    try {
      quickResult = await Promise.resolve(quickTaskService.executeQuickTask(quickTaskPlan, {
        cwd: process.cwd(),
        onStatus: (status = {}) => {
          const level = status.level === 'success' ? 'success' : status.level === 'error' ? 'error' : 'active';
          const action = String(status.action || '快速执行').trim() || '快速执行';
          const target = String(status.target || '').trim();
          const progress = String(status.progress || '').trim();
          const detail = String(status.detail || '').trim();
          const progressText = progress || '步骤已启动，等待下一条进度更新';
          ctx.renderer.printStepLine(level, action, target, progressText);
          if (detail) {
            ctx.renderer.printStepDetail(detail);
          }
        }
      }));
    } catch (err) {
      quickResult = {
        success: false,
        error: String(err && err.message ? err.message : err || '快速执行失败')
      };
    }
    const quickText = quickTaskService.formatQuickTaskResult(quickResult);
    const quickElapsed = Date.now() - quickStartedAt;
    ctx.renderer.printStepLine(quickResult && quickResult.success ? 'success' : 'error', '快速执行结果', quickTaskPlan.label || quickTaskPlan.type || 'quick-task', require('./ccFormat').ccFormatDurationOr(quickElapsed, `${(quickElapsed / 1000).toFixed(1)}s`, process.env));
    // Record Tier 1 turns into session context memory
    try {
      const _lb = require('../../../core/runtime/node/backend/src/services/localBrainService');
      _lb.pushContext('user', ctx.finalAiInput);
      if (quickText) {
        _lb.pushContext('assistant', quickText, {
          category: quickTaskPlan.category || quickTaskPlan.type
        });
      }
    } catch {
      /* non-blocking */
    }

    // ── 协作模式：有模型 + cooperative → 注入数据为上下文，交给模型增强 ──
    const _isCooperative = quickTaskPlan.cooperative && quickResult && quickResult.success;
    let _cooperativeModelAvail = false;
    if (_isCooperative) {
      try {
        _cooperativeModelAvail = require('../../../core/runtime/node/backend/src/services/localBrainService').isModelAvailable();
      } catch {}
    }
    if (_isCooperative && _cooperativeModelAvail && quickText && !ctx._localMode) {
      // 重写 finalAiInput，注入本地数据为上下文，不设 loopResult → 继续到模型路径
      const _dataLabel = quickTaskPlan.category || quickTaskPlan.type || 'local-data';
      _cooperativeLabel = quickTaskPlan.label || _dataLabel;
      _cooperativeFallbackText = quickText;
      const _originalInput = ctx.finalAiInput;
      ctx.finalAiInput = `[KHY 本地能力已获取以下实时数据/分析结果，请基于此数据用自然语言回答用户问题，不要重复原始数据格式]\n\n` + `【${_dataLabel}】\n${quickText}\n\n` + `用户原始问题: ${_originalInput}`;
      ctx.renderer.printStepLine('success', '本地数据', _cooperativeLabel, '已获取实时结果，正在交给模型生成最终答复');
    } else {
      // 无模型 / 非协作 / 失败 → 直接展示（当前行为）
      ctx.spinner.stop();
      if (quickText) {
        ctx.printLines(ctx.renderer.renderAiResponse(quickText), '  ');
        console.log('');
        ctx.responseAlreadyRendered = true;
      }
      loopResult = {
        finalResponse: quickText || '',
        provider: 'khy-quick-task',
        tokenUsage: null,
        errorType: quickResult && quickResult.success ? null : quickResult && quickResult.error ? String(quickResult.error) : 'quick_task_failed',
        iterations: 1,
        toolCallLog: []
      };
    }
  }

  // ── Force local mode: deterministic brain → local LLM → web search ──
  // "本地模式" means no cloud dependency, NOT "no model": a locally-running
  // model (Ollama / llama.cpp) is still local, so prefer it for anything
  // the deterministic Tier 1/2 brain can't answer.
  if (ctx._localMode && !loopResult) {
    try {
      const localBrain = require('../../../core/runtime/node/backend/src/services/localBrainService');
      ctx.spinner.stop();
      const fallback = await localBrain.tryFallback(ctx.finalAiInput, {
        cwd: process.cwd(),
        forceLocal: true,
        skipWebSolver: true
      });
      if (fallback && fallback.handled) {
        ctx.renderer.printStepLine('success', 'KHY 本地', fallback.category || '', '');
        ctx.printLines(ctx.renderer.renderAiResponse(String(fallback.response || '')), '  ');
        console.log('');
        ctx.responseAlreadyRendered = true;
        loopResult = {
          finalResponse: fallback.response,
          provider: 'khy-local-forced',
          tokenUsage: null,
          iterations: 0,
          toolCallLog: []
        };
      } else {
        // Deterministic brain missed. Before degrading to web-search
        // links, run the local tool loop. If a local model (Ollama /
        // llama.cpp) is available it drives the loop; if NOT, the loop
        // still runs deterministically (no model) via its rule-based
        // planner — "本地模式无模型也要能用". Either way tools go through the
        // same guarded executeTool funnel.
        let localLLMHandled = false;
        try {
          const gateway = require('../../../core/runtime/node/backend/src/services/gateway/aiGateway');
          const localLoop = require('../../../core/runtime/node/backend/src/services/localToolLoop');
          const localKey = typeof gateway.getAvailableLocalAdapter === 'function' ? gateway.getAvailableLocalAdapter() : null;

          // Routing (loop-collapse):
          //  • KHY_LEGACY_LOCAL_LOOP=1 → legacy localToolLoop MODEL mode
          //    (kill-switch, removed in a later cleanup PR).
          //  • local model present → UNIFIED runToolUseLoop over the text
          //    tool-call protocol, so the weak model gains PostToolUse
          //    hooks, failsafe attribution, write-diff and dedup for free.
          //  • no model (offline) → standalone deterministic localToolLoop
          //    planner (kept independent by design — read-only).
          const legacyLocalLoop = /^(1|true|yes|on)$/i.test(String(process.env.KHY_LEGACY_LOCAL_LOOP || '').trim());
          const useMainLoop = !!localKey && !legacyLocalLoop;
          let originSource = '确定性';
          let providerLabel = 'KHY 本地工具';
          let providerKey = 'deterministic';
          if (localKey) {
            const origin = gateway.getAdapterOrigin ? gateway.getAdapterOrigin(localKey) : {
              source: localKey
            };
            originSource = origin.source || localKey;
            providerLabel = 'KHY 本地模型';
            providerKey = localKey;
          }
          const busyLabel = () => localKey ? `本地模型推理中（${originSource}）` : '本地工具循环（无模型）';
          if (ctx.spinner && ctx.spinner.start) {
            ctx.spinner.start(busyLabel());
          }

          // Tell the deterministic planner whether the network is up, so
          // it won't plan WebFetch/WebSearch while we hold a fresh offline
          // reading (those would just burn a connect timeout before
          // failing). Permissive: defaults to true unless confidently offline.
          let netUpForPlan = true;
          try {
            const netDetector = require('../../../core/runtime/node/backend/src/services/networkDetector');
            netUpForPlan = typeof netDetector.shouldAttemptNetwork === 'function' ? netDetector.shouldAttemptNetwork() : true;
          } catch {
            /* detector unavailable → stay permissive */
          }

          // Normalized across both loops: { finalText, ranTool, iterations, toolCalls }.
          let finalText = '';
          let ranTool = false;
          let iterations = 0;
          let toolCalls = [];
          if (useMainLoop) {
            // ── UNIFIED PATH: weak local model on the text protocol ──────
            const {
              makeLocalModelChat
            } = require('../../../core/runtime/node/backend/src/services/localChatAdapters');
            const {
              runToolUseLoop
            } = require('../../../core/runtime/node/backend/src/services/toolUseLoop');
            // Approval channel present → advertise the write/shell delivery
            // tier. executeTool still fail-closes every high-risk call; the
            // syscall gateway L2 red lines are never relaxed here.
            const chat = makeLocalModelChat(gateway, localKey, {
              writeEnabled: typeof ctx.handleControlRequest === 'function'
            });
            const loopRes = await runToolUseLoop(ctx.finalAiInput, {
              chat,
              toolCallProtocol: 'text',
              sessionId: 'local-tool-loop',
              onControlRequest: ctx.handleControlRequest,
              // 压缩过程显示（规则 2.6）：与主循环同一契约——压缩期间在 spinner
              // 行画**真进度条**（阶段/地板同源 compactionDisplay），结束恢复
              // 本地忙碌标签。best-effort，异常静默。
              onCompactionPhase: evt => {
                try {
                  if (!evt || !evt.phase) {
                    return;
                  }
                  const _disp = require('./compactionDisplay');
                  if (evt.phase === 'compacting') {
                    ctx.spinner.stop();
                    ctx.spinner.start(ctx.chalk().magenta('✻ ') + _disp.buildCompactionLine(evt, {
                      now: Date.now
                    }));
                  } else if (evt.phase === 'compacted') {
                    ctx.spinner.stop();
                    ctx.spinner.start(busyLabel());
                  }
                } catch {
                  /* observer only */
                }
              },
              // Same cross-turn repeat guard feed as the main path.
              recentToolSignatures: {
                exact: ctx._recentToolSigs.map(e => e.sig).filter(Boolean),
                intents: ctx._recentToolSigs.map(e => e.intentKey).filter(Boolean)
              },
              onToolCall: name => {
                if (ctx.spinner && ctx.spinner.stop) {
                  ctx.spinner.stop();
                }
                ctx.renderer.printStepLine('active', '本地工具', name || '', '');
                if (ctx.spinner && ctx.spinner.start) {
                  ctx.spinner.start(busyLabel());
                }
              },
              onToolResult: (name, result, params) => {
                // Surface denials/failures — a weak model's denied write
                // must not be silently swallowed.
                const r = result || {};
                if (r.denied) {
                  if (ctx.spinner && ctx.spinner.stop) {
                    ctx.spinner.stop();
                  }
                  ctx.renderer.printStepLine('error', '本地工具', name || '', '已拒绝');
                  if (ctx.spinner && ctx.spinner.start) {
                    ctx.spinner.start(busyLabel());
                  }
                } else if (r.success === false) {
                  if (ctx.spinner && ctx.spinner.stop) {
                    ctx.spinner.stop();
                  }
                  ctx.renderer.printStepLine('error', '本地工具', name || '', '失败');
                  if (ctx.spinner && ctx.spinner.start) {
                    ctx.spinner.start(busyLabel());
                  }
                } else {
                  // Harvest the successful local call's signature (bounded).
                  try {
                    const sigFor = require('../../../core/runtime/node/backend/src/services/toolUseLoop')._signatureForCall;
                    const {
                      sig,
                      intentKey
                    } = sigFor(name, params || {}, null);
                    if (sig || intentKey) {
                      ctx._recentToolSigs.push({
                        sig,
                        intentKey
                      });
                      if (ctx._recentToolSigs.length > 8) {
                        ctx._recentToolSigs.shift();
                      }
                    }
                  } catch {
                    /* best-effort */
                  }
                }
              }
            });
            if (ctx.spinner && ctx.spinner.stop) {
              ctx.spinner.stop();
            }
            finalText = loopRes && String(loopRes.finalResponse || '').trim();
            toolCalls = loopRes && loopRes.toolCallLog || [];
            ranTool = toolCalls.length > 0;
            iterations = loopRes && loopRes.iterations || 0;
          } else {
            // ── LEGACY / DETERMINISTIC PATH via localToolLoop ────────────
            // generate undefined → deterministic no-model planner.
            let generate;
            if (localKey) {
              generate = (prompt, genOpts = {}) => gateway.generateWithSubModel(prompt, localKey, {
                cwd: process.cwd(),
                system: genOpts.system,
                messages: genOpts.messages
              });
            }
            const loopRes = await localLoop.runLocalToolLoop(ctx.finalAiInput, {
              generate,
              networkUp: netUpForPlan,
              // Real fs existence drives the read-before-write enforcer: an
              // edit always needs a prior read; a write only when the target
              // already exists (overwrite) — a fresh create needs no read.
              fileExists: p => {
                try {
                  return require('fs').existsSync(require('path').resolve(process.cwd(), String(p)));
                } catch {
                  return false;
                }
              },
              // Approval channel tags the audit trail and carries the
              // can_use_tool prompt; without it the write tier fail-closes.
              traceContext: {
                sessionId: 'local-tool-loop',
                onControlRequest: ctx.handleControlRequest
              },
              onStep: ev => {
                // State transparency: surface each tool step as it runs.
                if (ev.type === 'tool') {
                  if (ctx.spinner && ctx.spinner.stop) {
                    ctx.spinner.stop();
                  }
                  ctx.renderer.printStepLine('active', '本地工具', ev.name || '', '');
                  if (ctx.spinner && ctx.spinner.start) {
                    ctx.spinner.start(busyLabel());
                  }
                } else if (ev.type === 'tool_result' && ev.result) {
                  const r = ev.result;
                  if (r.denied) {
                    if (ctx.spinner && ctx.spinner.stop) {
                      ctx.spinner.stop();
                    }
                    ctx.renderer.printStepLine('error', '本地工具', ev.name || '', '已拒绝');
                    if (ctx.spinner && ctx.spinner.start) {
                      ctx.spinner.start(busyLabel());
                    }
                  } else if (r.success === false) {
                    if (ctx.spinner && ctx.spinner.stop) {
                      ctx.spinner.stop();
                    }
                    ctx.renderer.printStepLine('error', '本地工具', ev.name || '', '失败');
                    if (ctx.spinner && ctx.spinner.start) {
                      ctx.spinner.start(busyLabel());
                    }
                  }
                }
              }
            });
            if (ctx.spinner && ctx.spinner.stop) {
              ctx.spinner.stop();
            }
            finalText = loopRes && String(loopRes.finalText || '').trim();
            toolCalls = loopRes && loopRes.toolCalls || [];
            ranTool = toolCalls.length > 0;
            iterations = loopRes && loopRes.iterations || 0;
          }

          // With a model, any non-empty answer counts. Without a model, an
          // empty deterministic result means "no tool intent matched" → let
          // it fall through to web search rather than printing nothing.
          if (finalText && (localKey || ranTool)) {
            ctx.renderer.printStepLine('success', providerLabel, originSource, '');
            ctx.printLines(String(finalText), '  ');
            console.log('');
            ctx.responseAlreadyRendered = true;
            loopResult = {
              finalResponse: finalText,
              provider: `khy-local-${providerKey}`,
              tokenUsage: null,
              iterations,
              toolCallLog: toolCalls
            };
            localLLMHandled = true;
          }
        } catch {
          /* local loop failed — fall through to web search */
        }

        // 工具循环未命中（非可执行任务）→ 尽力联网求解：多策略检索
        // （原始查询→核心词→关键词蒸馏）+ 跨策略聚合 + IR/organize 综合；
        // 确实无结果时给出诚实的「已尝试 + 如何继续」，而非道歉或能力菜单。
        if (!localLLMHandled) {
          const c = require('chalk');
          let solved = null;
          try {
            solved = await localBrain.solveWithWeb(ctx.finalAiInput);
          } catch {
            /* solver unavailable → honest message below */
          }
          if (solved && solved.answer) {
            if (solved.resultCount > 0) {
              ctx.renderer.printStepLine('success', 'KHY 本地', '网络搜索', '');
            }
            ctx.printLines(ctx.renderer.renderAiResponse(String(solved.answer)), '  ');
            console.log('');
            loopResult = {
              finalResponse: solved.answer,
              provider: 'khy-local-forced',
              tokenUsage: null,
              iterations: 0,
              toolCallLog: []
            };
          } else {
            // 离线或检索通道不可用：诚实告知 + 可继续的方式（仍非道歉）。
            console.log(c.yellow('\n  本地模式 — 当前离线，无法联网检索该问题。\n'));
            console.log(c.dim('  你可以：联网后重试、把问题拆得更具体，或输入 /local 关闭本地模式以使用 AI 模型。\n'));
            loopResult = {
              finalResponse: '',
              provider: 'khy-local-forced',
              tokenUsage: null,
              iterations: 0,
              toolCallLog: []
            };
          }
          ctx.responseAlreadyRendered = true;
        }
      }
    } catch (e) {
      ctx.spinner.stop();
      ctx.printError(`本地模式处理失败: ${e.message}`);
      loopResult = {
        finalResponse: '',
        provider: 'khy-local-forced',
        tokenUsage: null,
        iterations: 0,
        toolCallLog: []
      };
    }
  }
  if (!loopResult) {
    if (await (async () => {
      // ── Tier 2: 无模型保底层 ─────────────────────────────────
      if (useDeterministicQuickTask) {
        return false;
      }
      try {
        const localBrain = require('../../../core/runtime/node/backend/src/services/localBrainService');
        if (!localBrain.isModelAvailable()) {
          ctx.spinner.stop();
          // 首次模型不可用时输出一次性诊断公告
          if (typeof localBrain._checkModelFailureAnnouncement === 'function') {
            const announcement = localBrain._checkModelFailureAnnouncement();
            if (announcement) {
              const c = require('chalk');
              ctx.printLines(announcement.split('\n').map(l => c.yellow(`  ${l}`)).join('\n'));
              console.log('');
            }
          }
          const fallback = await localBrain.tryFallback(ctx.finalAiInput, {
            cwd: process.cwd()
          });
          if (fallback && fallback.handled) {
            ctx.renderer.printStepLine('success', 'KHY 本地', fallback.category || '', '');
            // 本地问候/帮助类回退是纯文本,直接逐行打印,绝不再经 renderer.renderAiResponse
            // (AI markdown 渲染)—— 否则会与本地回退的直接呈现叠加成「渲染两次」。这正是
            // repl.tasks.interaction 「renders the intro only once」回归测试所守护的行为:
            // 快速任务路径走 renderAiResponse(断言 1 次),问候回退走直接路径(断言 0 次)。
            const lines = String(fallback.response || '').split('\n');
            ctx.printLines(lines.join('\n'), '  ');
            console.log('');
            ctx.responseAlreadyRendered = true;
            loopResult = {
              finalResponse: fallback.response,
              provider: 'khy-local',
              tokenUsage: null,
              iterations: 0,
              toolCallLog: []
            };
            return true;
          }
          // 兜底菜单
          const c = require('chalk');
          const apiDesc = typeof localBrain.describeApis === 'function' ? localBrain.describeApis() : localBrain.listCapabilities().join('\n');
          console.log(c.yellow('\n  当前未配置 AI 模型。KHY 仍可为您提供以下本地服务：\n'));
          ctx.printLines(apiDesc.split('\n').map(l => c.dim(`  ${l}`)).join('\n'));
          console.log(c.dim('\n  运行 khy gateway config 配置 AI 模型，解锁完整能力。\n'));
          // API Key 失效→无模型也主动邀请更新(KHY_KEY_UPDATE_FLOW)。用户随后直接粘一把
          // 裸 key,由 localBrainService 的 key_update 确定性 handler 就地写入(全程无需模型)。
          let _keyInvite = '';
          try {
            _keyInvite = require('../../../core/runtime/node/backend/src/services/keyUpdateFlow').buildKeyUpdateInvite({}, process.env);
            if (_keyInvite) {
              console.log(c.yellow(`  ${_keyInvite}\n`));
            }
          } catch {
            /* invite optional */
          }
          try {
            const hint = require('../../../core/runtime/node/backend/src/services/gateway/gatewayGuide').guideHintLine();
            if (hint) {
              console.log(c.dim(`  ${hint}\n`));
            }
          } catch {
            /* hint optional */
          }
          // 兜底菜单**就是**本轮回复:它已直接打印(上面的 console.log),故必须
          // 与「问候回退」分支一样标记 responseAlreadyRendered=true,并把菜单纯文本
          // 记入 finalResponse。否则空 finalResponse 会触发下游 zero-silent-failure
          // 闸门(empty_reply),在诚实菜单之后再叠加一个自相矛盾的「模型请求失败」面板
          // —— 这恰恰破坏了「无模型也能诚实降级」的 Tier A 契约。
          const _menuPlain = `当前未配置 AI 模型。KHY 仍可为您提供以下本地服务：\n${apiDesc}\n运行 khy gateway config 配置 AI 模型，解锁完整能力。${_keyInvite ? `\n${_keyInvite}` : ''}`;
          ctx.responseAlreadyRendered = true;
          loopResult = {
            finalResponse: _menuPlain,
            provider: 'khy-local-fallback',
            tokenUsage: null,
            iterations: 0,
            toolCallLog: []
          };
          return true;
        }
      } catch (e) {
        // Log Tier 2 failure for diagnostics (previously fully silent)
        try {
          console.error('[repl] Tier 2 localBrain error:', e?.message || String(e));
        } catch {
          /* ignore */
        }
      }
      return false;
    })()) {
      // Tier 2 handled — loopResult already set above
    } else if (_cooperativeFallbackText) {
      // ── Cooperative 超时保护：模型 15s 无响应 → 回退本地结果 ──
      const _COOPERATIVE_TIMEOUT_MS = ctx.parseInt(String(process.env.KHY_COOPERATIVE_TIMEOUT_MS || '15000'), 10) || 15000;
      let _coopTimedOut = false;
      const _coopModelPromise = (async () => {
        if (toolUseLoop.isEnabled()) {
          const _coopChatFn = chatFn;
          const r = await _coopChatFn(ctx.finalAiInput, ctx._turnChatOpts);
          return {
            finalResponse: r.reply,
            provider: r.provider,
            tokenUsage: r.tokenUsage,
            errorType: r.errorType || null,
            iterations: 1,
            toolCallLog: []
          };
        } else {
          const r = await chatFn(ctx.finalAiInput, ctx._turnChatOpts);
          return {
            finalResponse: r.reply,
            provider: r.provider,
            tokenUsage: r.tokenUsage,
            errorType: r.errorType || null,
            iterations: 1,
            toolCallLog: []
          };
        }
      })();
      let _coopTimeoutHandle = null;
      const _coopTimeoutPromise = new Promise(resolve => {
        _coopTimeoutHandle = setTimeout(() => {
          _coopTimedOut = true;
          resolve(null);
        }, _COOPERATIVE_TIMEOUT_MS);
      });
      const _coopResult = await Promise.race([_coopModelPromise, _coopTimeoutPromise]);
      if (_coopResult && _coopTimeoutHandle) {
        clearTimeout(_coopTimeoutHandle);
        _coopTimeoutHandle = null;
      }
      if (_coopTimedOut || !_coopResult) {
        // 模型超时，回退到本地结果直接展示
        ctx.spinner.stop();
        ctx.renderer.printStepLine('active', '等待超时', '', `本地已获取数据，等待 AI 增强超时（${Math.round(_COOPERATIVE_TIMEOUT_MS / 1000)}s），使用本地结果`);
        ctx.renderer.renderAiResponse(_cooperativeFallbackText).split('\n').forEach(line => console.log(`  ${line}`));
        console.log('');
        ctx.responseAlreadyRendered = true;
        loopResult = {
          finalResponse: _cooperativeFallbackText,
          provider: 'khy-cooperative-fallback',
          tokenUsage: null,
          errorType: null,
          iterations: 1,
          toolCallLog: []
        };
      } else {
        ctx.spinner.stop();
        loopResult = _coopResult;
      }
    } else if (toolUseLoop.isEnabled()) {
      // Claude Code-style read/search collapse tracking (READ_SEARCH_TOOLS
      // is a module constant — see top of file).
      let _collapseGroup = {
        count: 0,
        searches: 0,
        reads: 0,
        files: new Set(),
        patterns: []
      };
      const _flushCollapseGroup = () => {
        if (_collapseGroup.count <= 1) {
          return;
        } // Don't collapse single operations
        const parts = [];
        if (_collapseGroup.searches > 0) {
          parts.push(`搜索 ${_collapseGroup.searches} 次`);
        }
        if (_collapseGroup.reads > 0) {
          parts.push(`读取 ${_collapseGroup.reads} 个文件`);
        }
        if (parts.length > 0) {
          const summary = parts.join('，');
          ctx.renderer.printStepLine('success', 'Explored', '', `${summary} (ctrl+o 展开)`);
          const patternPreview = _collapseGroup.patterns.map(p => String(p || '').trim()).filter(Boolean).slice(0, 3);
          if (patternPreview.length > 0) {
            ctx.renderer.printStepDetail(`Patterns: ${patternPreview.join(' | ')}`);
          }
          const filePreview = [..._collapseGroup.files].map(f => String(f || '').trim()).filter(Boolean).slice(0, 4);
          if (filePreview.length > 0) {
            ctx.renderer.printStepDetail(`Read: ${filePreview.join(', ')}`);
          }
        }
        _collapseGroup = {
          count: 0,
          searches: 0,
          reads: 0,
          files: new Set(),
          patterns: []
        };
      };

      // Agent tree-view controller: tracks sub-agent progress for real-time tree display
      try {
        // Lazy-load to avoid circular dependency issues at startup
        var AgentTreeController = require('./agentTreeController').AgentTreeController;
      } catch {
        /* agentTreeController not available */
      }
      const loopMaxIterations = (() => {
        const base = ctx.parseInt(String(process.env.KHY_TOOL_LOOP_MAX_ITERATIONS || '12'), 10) || 12;
        const lengthBoost = String(ctx.finalAiInput || '').length >= 700 ? 6 : 0;
        let intentBoost = 0;
        try {
          const {
            detectModes,
            getLoopLimitBoost
          } = require('../../../core/runtime/node/backend/src/services/intentGate');
          const detected = detectModes(ctx.finalAiInput);
          intentBoost = getLoopLimitBoost(detected.modes).outerBoost;
        } catch {
          /* intentGate not available */
        }
        const maxCap = ctx.parseInt(String(process.env.KHY_INTENT_LOOP_MAX_CAP || '60'), 10) || 60;
        return Math.max(8, Math.min(maxCap, base + lengthBoost + intentBoost));
      })();
      // ESC → 取消在途工具:仅当门控 KHY_TOOL_ABORT_SIGNAL 开时,为本轮 loop 建一个 abort
      // controller 并交给 loop;_requestRelayCancel(ESC/输入中断)会 abort 它。关 → 不建、
      // 不传 abortSignal,逐字节回退今日行为。每轮覆盖,末尾清空(见 loop 之后)。
      let _toolAbortWiring = true;
      try {
        _toolAbortWiring = require('../../../core/runtime/node/backend/src/services/flagRegistry').isFlagEnabled('KHY_TOOL_ABORT_SIGNAL', process.env);
      } catch {
        _toolAbortWiring = true;
      }
      ctx._activeToolLoopAbort = _toolAbortWiring ? new ctx.AbortController() : null;
      const _collabRuntime = require('../../../core/runtime/node/backend/src/services/collaborationLedgerService').getCollaborationRuntime();
      const _collabBroker = new (require('../../../core/runtime/node/backend/src/services/tool/loop/approvalBroker').ApprovalBroker)({
        persistAlways: true,
        recorder: _collabRuntime.recorder
      });
      const _collabStage = require('../../../core/runtime/node/backend/src/services/tool/loop/collaborationStage').resolveCollaborationStage(process.env.KHY_HUMAN_AGENT_STAGE);
      const _collabMode = process.env.KHY_PERMISSION_MODE === 'plan' ? 'plan' : process.env.KHY_PERMISSION_MODE === 'acceptEdits' ? 'autoEdit' : process.env.KHY_PERMISSION_MODE === 'bypass' || process.env.KHY_PERMISSION_MODE === 'auto' ? 'fullAccess' : 'confirm';
      const _collabRunId = `repl-${Date.now()}`;
      const _collab = {
        enabled: true,
        stage: _collabStage,
        mode: _collabMode,
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
        runId: _collabRunId,
        turnId: _collabRunId,
        sessionId: 'local-tool-loop',
        broker: _collabBroker,
        recorder: _collabRuntime.recorder
      };
      const loopOptions = {
        chat: chatFn,
        approvalBroker: _collabBroker,
        collaboration: _collab,
        collaborationTraceContext: {
          collaboration: _collab,
          cwd: _collab.cwd,
          workspaceRoot: _collab.workspaceRoot,
          runId: _collabRunId,
          turnId: _collabRunId,
          sessionId: 'local-tool-loop'
        },
        chatOpts: ctx._turnChatOpts,
        maxIterations: loopMaxIterations,
        ...(ctx._activeToolLoopAbort ? {
          abortSignal: ctx._activeToolLoopAbort.signal
        } : {}),
        // 自维护顾问人面(§2 工具路径):AI 面已由 loop 注入 currentMessage,这里把给人看
        // 的一行直接打印(本轮进行中,输入框已离开,console.log 安全)。best-effort。
        onSelfEditAdvisory: adv => {
          try {
            if (adv && adv.humanLine) {
              console.log('\n' + adv.humanLine);
            }
          } catch {
            /* best-effort */
          }
        },
        // 压缩过程显示（规则 2.6）：工具循环迭代前的自动压缩不经过 chat/onStatus，
        // 此前全程静默。onCompactionPhase 在 spinner 行画**真进度条**（阶段/地板
        // 同源 cli/compactionDisplay，与 TUI 共享口径）——开始铺条，结束恢复
        // 工具循环忙碌文案。finally 保证终止符，所以两个 phase 都必须处理。
        onCompactionPhase: evt => {
          try {
            if (!evt || !evt.phase) {
              return;
            }
            const _disp = require('./compactionDisplay');
            if (evt.phase === 'compacting') {
              ctx.spinner.stop();
              ctx.spinner.start(ctx.chalk().magenta('✻ ') + _disp.buildCompactionLine(evt, {
                now: Date.now
              }));
            } else if (evt.phase === 'compacted') {
              ctx.spinner.stop();
              ctx.spinner.start('模型推理中');
            }
          } catch {
            /* observer only */
          }
        },
        // Cross-turn repeat guard: feed recent successful signatures so a call
        // already answered in a prior turn is steered, not silently re-run.
        recentToolSignatures: {
          exact: ctx._recentToolSigs.map(e => e.sig).filter(Boolean),
          intents: ctx._recentToolSigs.map(e => e.intentKey).filter(Boolean)
        },
        // Interactive AskUserQuestion channel: the loop surfaces structured
        // question results through this, reusing the same renderer/answer
        // packing as the gateway control_request path.
        onControlRequest: ctx.handleControlRequest,
        getSteerMessages: () => {
          const merged = [];
          const featurePayload = ctx._buildFeatureCapabilitySteerMessage();
          if (featurePayload && featurePayload !== ctx._lastFeatureMapSteerPayload) {
            merged.push(featurePayload);
            ctx._lastFeatureMapSteerPayload = featurePayload;
          }
          const mindPayload = ctx._buildTaskMindMapSteerMessage();
          if (mindPayload && mindPayload !== ctx._lastMindMapSteerPayload) {
            merged.push(mindPayload);
            ctx._lastMindMapSteerPayload = mindPayload;
          }
          if (ctx._steerQueue.length > 0) {
            merged.push(...ctx._steerQueue.splice(0));
          }
          return merged;
        },
        // /s! 紧急 steer 抢占信号（pull-clear）：工具循环在 cancel 后查询本回调，
        // 返回 true 表示本次 cancel 是用户抢占，应注入修正并原地重发而非整体 bail。
        consumeUrgentSteer: () => {
          const v = ctx._urgentSteerPending;
          ctx._urgentSteerPending = false;
          return v;
        },
        onCapabilityCheck: (assessment = {}) => {
          if (_isSmallTask) {
            return;
          } // small 任务不显示能力评估
          const reasons = Array.isArray(assessment.reasons) ? assessment.reasons : [];
          const warnings = Array.isArray(assessment.warnings) ? assessment.warnings : [];
          if (assessment.canProceed === false) {
            ctx.renderer.printStepLine('error', '能力评估', '受限', reasons[0] || '任务超出当前可执行能力');
            return;
          }
          // Suppress routine "passed" checks in brief/normal mode
          if (ctx._currentStatusVerbosity !== 'detailed') {
            return;
          }
          if (warnings.length > 0) {
            ctx.renderer.printStepLine('active', '能力评估', '有风险', warnings[0]);
          } else {
            ctx.renderer.printStepLine('success', '能力评估', '通过', '确认当前模型和工具足以完成任务');
          }
        },
        onDecision: (decision = {}) => {
          // 流式输出已结束，重置 streaming 标志让忙碌输入框恢复可见
          ctx._busyStreaming = false;
          ctx._flushDeferredStatuses();
          if (_isSmallTask) {
            return;
          } // small 任务不显示 AI 决策过程
          const preview = String(decision.preview || '').trim();
          const tools = Array.isArray(decision.tools) ? decision.tools : [];
          const mode = String(decision.mode || '');
          const round = `第${decision.iteration || 1}轮`;
          if (mode === 'tool') {
            ctx.renderer.printStepLine('active', 'AI 决策', round, preview || '分析你的需求后，决定调用工具');
            if (tools.length > 0) {
              const list = tools.slice(0, 5).join(' → ');
              const suffix = tools.length > 5 ? ` +${tools.length - 5}` : '';
              ctx.renderer.printStepDetail(`计划工具: ${list}${suffix}`);
            }
          }
          // mode='final' (无工具决策) 不输出步骤行 — 模型已直接回答，无需再说"无需工具"
          if (ctx._taskMindMap) {
            ctx._taskMindMap.markDecision(decision);
          }
        },
        onPlanReady: plan => {
          // 主动说明：把模型解析出的 <execution_plan>（默认会被剥除、用户看不到）
          // 作为一段「这件事打算怎么做」的前置说明渲染出来，让复杂任务开场先讲清
          // 整体步骤而不是闷头连环调用工具。单一真源（toolPrefaceVoice），best-effort。
          try {
            const e = process.env;
            if (String(e.KHY_TOOL_PREFACE || '').trim() === '0') {
              return;
            }
            if (String(e.KHY_PLAN_ANNOUNCE || '').trim() === '0') {
              return;
            }
            const voice = require('toolPrefaceVoice.js');
            const text = typeof voice.composePlanAnnouncement === 'function' ? voice.composePlanAnnouncement(plan) : '';
            if (text) {
              ctx._renderTextBlock(text);
            }
          } catch {
            /* proactive plan narration is best-effort; never break the loop */
          }
        },
        onKeyFinding: finding => {
          // 关键节点主动汇报：把 loop 发来的 finding（测试结果 / 根因 / 突破 /
          // 受阻）渲成一段可见说明。单一真源 utils/text/keyFindings.js，best-effort。
          try {
            if (!finding) {
              return;
            }
            const kf = require('keyFindings.js');
            const text = finding.kind === 'test' ? kf.composeFindingReport(finding) : kf.composeModelFinding(finding);
            if (text) {
              ctx._renderTextBlock(text);
            }
          } catch {
            /* proactive finding narration is best-effort; never break the loop */
          }
        },
        onIterationSummary: (summary = {}) => {
          if (_isSmallTask) {
            return;
          } // small 任务不显示轮次小结
          const total = Number(summary.total || 0);
          if (total <= 0) {
            return;
          }
          // ── Rich iteration summary with breakdown ──
          const b = summary.breakdown || {};
          const parts = [];
          if (b.reads > 0) {
            parts.push(`读取 ${b.reads} 个文件`);
          }
          if (b.searches > 0) {
            parts.push(`搜索 ${b.searches} 次`);
          }
          if (b.writes > 0) {
            parts.push(`修改 ${b.writes} 个文件`);
          }
          if (b.commands > 0) {
            parts.push(`执行 ${b.commands} 条命令`);
          }
          if (b.agents > 0) {
            parts.push(`${b.agents} 个子任务`);
          }
          const failed = Number(summary.failed || 0);
          if (failed > 0) {
            parts.push(`${failed} 失败`);
          }
          const elapsed = summary.elapsedMs > 0 ? `  ${require('./ccFormat').ccFormatDurationOr(summary.elapsedMs, `${(summary.elapsedMs / 1000).toFixed(1)}s`, process.env)}` : '';
          const details = parts.length > 0 ? parts.join(' · ') : `${total} 次调用`;
          // 每轮推进判决(roundAdvanceAssessor):门开且有判决时,在小结行尾附紧凑标签(推进/停滞/空转)——
          // 衡量该轮的必要性与价值;门关时 summary.advance 缺失,此段无副作用(逐字节回退到无标签小结)。
          const _adv = summary.advance;
          const advTag = _adv && _adv.label ? `  [${_adv.label}]` : '';
          ctx.renderer.printStepLine(failed > 0 ? 'active' : 'success', `第 ${summary.iteration || 1} 轮小结`, '', `${details}${elapsed}${advTag}`);
          // Show modified file names if small count
          if (summary.modifiedFiles && summary.modifiedFiles.length > 0 && summary.modifiedFiles.length <= 5) {
            const basenames = summary.modifiedFiles.map(f => require('path').basename(f));
            ctx.renderer.printStepDetail(`修改：${basenames.join(', ')}`);
          }
          if (ctx._taskMindMap) {
            ctx._taskMindMap.markIterationSummary(summary);
          }
        },
        // 回合阶段链（v2）：循环 FSM 的关键截断点映射到标题相位，让
        // 「判断是否完成 / 校验」也有可见反馈。只改标题不加打印行 ——
        // REPL 已有 per-round 信息与工具步骤行，再加行会刷屏。
        onPhase: e => {
          try {
            if (!e || typeof e !== 'object') return;
            if (e.to === 'execute_tools') {
              ctx.updateTitlePhase('tool');
            } else if (e.to === 'final_response') {
              ctx.updateTitlePhase('generating');
            } else if (e.to === 'send_to_ai' || e.to === 'parse_ai_output' || e.to === 'verify_gate') {
              ctx.updateTitlePhase('thinking');
            }
          } catch {
            /* observer only */
          }
        },
        onIteration: iteration => {
          loopIterations = iteration;
          // 进入新一轮迭代 = 回合边界，无工具在飞；steer 将于此刻被读取注入。
          ctx._inFlightStep = null;
          // Flush collapse group between iterations (AI is about to make new decisions)
          if (iteration > 1) {
            _flushCollapseGroup();
          }
        },
        onToolCall: (toolName, params) => {
          // Flush any remaining text from the previous iteration's streaming
          // before switching to tool display — prevents text truncation when
          // auto-injected tools (web search etc.) interrupt the model's output.
          if (ctx.streamState._chunker) {
            ctx.streamState._chunker.flushAll();
            ctx.streamState._textBuffer = '';
          } else {
            const remaining = (ctx.streamState._textBuffer || '').trim();
            ctx.streamState._textBuffer = '';
            if (remaining) {
              ctx._renderTextBlock(remaining);
            }
          }
          if (ctx.streamState._streamingMd) {
            ctx.streamState._streamingMd.flush();
          }

          // 流式输出已结束，进入工具执行 — 重置 streaming 让忙碌输入框可见
          ctx._busyStreaming = false;
          ctx._flushDeferredStatuses();
          if (ctx._replFsm) {
            ctx._replFsm.fire('tool_start');
          }
          // 工具起飞：记录在飞步骤，供 steer 落地时机描述使用。
          ctx._inFlightStep = {
            name: String(toolName || '工具'),
            startedAt: Date.now()
          };
          ctx._currentOp = 'Tool use';
          _loopToolCount++;
          ctx.spinner.stop();
          ctx.updateTitlePhase('tool', ctx.mapToolToPhaseLabel(toolName));
          // Restart spinner with tool-specific phase so user sees "联网搜索中" etc.
          const toolDetail = String(toolName).toLowerCase().replace(/[\s_-]/g, '');
          ctx.spinner.start('tool');
          ctx.spinner.setPhase('tool', toolDetail);
          const activity = ctx._toolProgressStart(toolName, params || {});
          if (activity) {
            ctx.renderer.printStepLine('active', activity.label, activity.target || '');
            // 连续同类工具抑制(修刷屏):上一条已发出 preface 的工具与本工具同类 → 静默,
            // 一串同类工具只在首个开口。叶子不可用 / 门控关 → suppress 返 false 逐字节回退。
            let _suppressPreface = false;
            try {
              const _voiceMod = require('toolPrefaceVoice.js');
              if (_voiceMod && typeof _voiceMod.suppressConsecutivePreface === 'function') {
                _suppressPreface = _voiceMod.suppressConsecutivePreface(toolName, _lastLoopPrefaceKey, process.env);
              }
            } catch {
              /* 抑制判定出错绝不吞掉叙述 */
            }
            if (!_suppressPreface) {
              const reason = ctx._toolProgressReason(toolName, params || {}, _nextLoopPrefaceOcc(toolName));
              if (reason) {
                ctx.renderer.printStepDetail(reason);
                try {
                  _lastLoopPrefaceKey = String(toolName || '').toLowerCase().replace(/[\s_-]/g, '');
                } catch {
                  /* cosmetic tracker — never disturb the loop */
                }
              }
            }
          }
          if (ctx._taskMindMap) {
            ctx._taskMindMap.markToolCall(toolName, params || {});
            if (ctx._taskMindMapAutoShow) {
              ctx._printTaskMindMapCompact('Mind map · tool call');
            }
          }
          ctx._featureCapabilityMap.markToolCall(toolName, params || {});
          if (ctx._taskMindMapAutoShow) {
            ctx._printFeatureCapabilityCompact('Feature map · tool call');
          }
          const normalizedName = String(toolName).toLowerCase().replace(/[\s_-]/g, '');
          const isReadSearch = ctx.READ_SEARCH_TOOLS.has(toolName) || ctx.READ_SEARCH_TOOLS.has(normalizedName);
          if (isReadSearch) {
            // Track in collapse group
            _collapseGroup.count++;
            if (/grep|search|glob|find|explore/i.test(toolName)) {
              _collapseGroup.searches++;
              if (params?.pattern) {
                _collapseGroup.patterns.push(params.pattern);
              }
            } else {
              _collapseGroup.reads++;
              const filePath = params?.path || params?.file_path || params?.filePath || '';
              if (filePath) {
                _collapseGroup.files.add(filePath);
              }
            }
            // After 2 consecutive read/search ops, suppress individual lines
            // and show a collapsing counter instead
            if (_collapseGroup.count > 2) {
              const summary = [];
              if (_collapseGroup.searches > 0) {
                summary.push(`搜索 ${_collapseGroup.searches} 次`);
              }
              if (_collapseGroup.reads > 0) {
                summary.push(`读取 ${_collapseGroup.reads} 个文件`);
              }
              ctx.renderer.printCollapseCounter(summary.join('，'));
              return; // skip printToolCallStart for this tool
            }
          } else {
            // Non-read-search tool: flush any pending collapse group
            _flushCollapseGroup();
          }

          // Claude Code: ⏺ ToolName(params) — one clean line per tool
          ctx.renderer.printToolCallStart(toolName, params);

          // Agent tools get special treatment: register in tree controller for live tracking
          const normName = String(toolName).toLowerCase().replace(/[\s_-]/g, '');
          if (normName === 'agent' || normName === 'spawnworker' || normName === 'subagent') {
            if (ctx.AgentTreeController && !ctx.agentTreeCtrl) {
              ctx.agentTreeCtrl = new ctx.AgentTreeController();
              ctx.agentTreeCtrl.start();
            }
            if (ctx.agentTreeCtrl) {
              const agentId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
              const agentName = `${params?.subagent_type || params?.role || 'general'}: ${(params?.prompt || '').slice(0, 40)}`;
              const progressCb = ctx.agentTreeCtrl.register(agentId, agentName, params?.subagent_type || 'general');
              return {
                onAgentProgress: progressCb,
                _agentTreeId: agentId
              };
            }
            // Fallback: static header if tree controller unavailable
            const role = params?.role || 'general';
            const prompt = (params?.prompt || '').slice(0, 50);
            ctx.renderer.renderAgentHeader(1, `${role}: ${prompt}...`);
          }
        },
        onParallelBatch: calls => {
          // Register parallel agents in tree controller for live tracking
          const agentCalls = calls.filter(c => /^(agent|spawn_worker|sub_agent)$/i.test(String(c.name).replace(/[\s_-]/g, '')));
          if (agentCalls.length >= 1) {
            if (ctx.AgentTreeController && !ctx.agentTreeCtrl) {
              ctx.agentTreeCtrl = new ctx.AgentTreeController();
              ctx.agentTreeCtrl.start();
            }
            if (ctx.agentTreeCtrl) {
              for (const call of agentCalls) {
                const agentId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
                const agentName = `${call.params?.subagent_type || call.params?.role || 'general'}: ${(call.params?.prompt || '').slice(0, 40)}`;
                const progressCb = ctx.agentTreeCtrl.register(agentId, agentName, call.params?.subagent_type);
                call._traceContext = {
                  ...(call._traceContext || {}),
                  onAgentProgress: progressCb,
                  _agentTreeId: agentId
                };
              }
            } else {
              // Fallback: static display
              if (agentCalls.length >= 2) {
                ctx.renderer.renderAgentHeader(agentCalls.length, '(ctrl+o to expand)');
                const agentInfos = agentCalls.map(c => ({
                  name: `${c.params?.role || 'general'} agent`,
                  status: 'running',
                  detail: (c.params?.prompt || '').slice(0, 60)
                }));
                ctx.renderer.renderAgentProgress(agentInfos);
              }
            }
          }
        },
        onToolResult: (toolName, params, result, _iteration, elapsedMs) => {
          // 工具落地：清空在飞步骤（即将进入回合边界，steer 随后被读取）。
          ctx._inFlightStep = null;
          // Claude Code: overwrite tool start line with success/error dot + ⎿ result
          // 第三档 notice:非成功但属可预期的边界情况(`ls <一个文件>`、探针命令非零
          // 退出)—— 用独立的 notice 状态,不落进红色失败通道。
          const _tier = result && result.success === true ? 'success' : result && result.severity === 'notice' ? 'notice' : 'error';
          const status = _tier;
          let detail = '';
          if (result && result.denied) {
            detail = '权限被拒绝';
          } else if (_tier === 'success') {
            detail = ctx._formatToolResult(toolName, result, params);
          } else if (result && result._displayHint != null) {
            // Guard-injected steer (cross-turn repeat / loop) carries a clean,
            // user-facing summary here; the raw `error` holds the model-only
            // [SYSTEM:…] nudge and must never reach the visible ✗ line.
            detail = String(result._displayHint).slice(0, 120);
          } else if (_tier === 'notice') {
            detail = ctx._stripInternalControlText(String(result.noticeReason || result.error || '已执行（非零退出）')).slice(0, 120);
          } else {
            const err = result && result.error;
            detail = err && typeof err === 'object' ? err.message || JSON.stringify(err) : err || 'failed';
            // Defensive: strip any leaked internal control text before display.
            detail = ctx._stripInternalControlText(String(detail)).slice(0, 120);
          }
          ctx.renderer.printToolCallResult(toolName, params, status, detail, elapsedMs || 0);
          const activityDone = ctx._toolProgressDone(toolName, _tier !== 'error', detail);
          if (activityDone) {
            ctx.renderer.printStepLine(activityDone.status, activityDone.label, '', activityDone.detail || '');
          }
          const reflection = ctx._toolResultReflection(toolName, status === 'success', detail);
          if (reflection) {
            ctx.renderer.printStepDetail(reflection);
          }
          if (ctx._taskMindMap) {
            ctx._taskMindMap.markToolResult(toolName, status === 'success', detail);
            if (ctx._taskMindMapAutoShow) {
              ctx._printTaskMindMapCompact('Mind map · tool result');
            }
          }
          ctx._featureCapabilityMap.markToolResult(toolName, status === 'success', detail);
          if (ctx._taskMindMapAutoShow) {
            ctx._printFeatureCapabilityCompact('Feature map · tool result');
          }
          ctx.maybeRenderWriteDiff(toolName, params, result, ctx.c);
          ctx.maybeRenderInlineDiffFromToolOutput(toolName, result, ctx.c);
          // Cross-turn repeat guard feed: harvest this call's signature iff it
          // succeeded. Bounded to 8 so long sessions can't accumulate false
          // positives. Fail-soft — a harvest error never disturbs rendering.
          try {
            if (status === 'success' && !(result && result.denied)) {
              const sigFor = require('../../../core/runtime/node/backend/src/services/toolUseLoop')._signatureForCall;
              const {
                sig,
                intentKey
              } = sigFor(toolName, params || {}, null);
              if (sig || intentKey) {
                ctx._recentToolSigs.push({
                  sig,
                  intentKey
                });
                if (ctx._recentToolSigs.length > 8) {
                  ctx._recentToolSigs.shift();
                }
              }
            }
          } catch {
            /* signature harvest is best-effort */
          }
        }
      };
      const harnessEnabled = (() => {
        const raw = String(process.env.KHY_REPL_HARNESS || 'true').trim().toLowerCase();
        return !['0', 'false', 'off', 'no', 'n'].includes(raw);
      })();
      // 轮次封顶:KHY_HARNESS_RETRY_ATTEMPTS 原来只有下界,填 999 就真跑 999 轮
      // 整条工具循环(每轮都是一次完整 tool loop,不是一次 HTTP 请求)。上界统一取
      // constants/retryBudget 的 MAX_RETRY_ROUNDS,「自动恢复 N/M」的 M 才是真值。
      const harnessRetryAttempts = require('../../../core/runtime/node/backend/src/constants/retryBudget').clampRetryRounds(ctx.parseInt(String(process.env.KHY_HARNESS_RETRY_ATTEMPTS || '2'), 10), 2);
      const harnessRetryMinDelayMs = Math.max(100, ctx.parseInt(String(process.env.KHY_HARNESS_RETRY_MIN_DELAY_MS || '700'), 10) || 700);
      const harnessRetryMaxDelayMs = Math.max(harnessRetryMinDelayMs, ctx.parseInt(String(process.env.KHY_HARNESS_RETRY_MAX_DELAY_MS || '5000'), 10) || 5000);
      const harnessMaxContinuationRounds = Math.max(0, ctx.parseInt(String(process.env.KHY_HARNESS_MAX_CONTINUATION_ROUNDS || '3'), 10) || 3);
      if (harnessEnabled) {
        try {
          const {
            createAgenticHarness
          } = require('../../../core/runtime/node/backend/src/services/agenticHarnessService');
          const harness = createAgenticHarness();
          loopResult = await harness.run({
            userMessage: ctx.finalAiInput,
            chat: chatFn,
            chatOpts: ctx._turnChatOpts,
            loopOptions,
            recentFiles: [],
            taskLabel: 'repl-tool-loop',
            retryAttempts: harnessRetryAttempts,
            retryMinDelayMs: harnessRetryMinDelayMs,
            retryMaxDelayMs: harnessRetryMaxDelayMs,
            maxContinuationRounds: harnessMaxContinuationRounds,
            onEvent: event => {
              if (!event) {
                return;
              }
              if (event.type === 'retry') {
                const attempt = Number(event.attempt || 0);
                const maxAttempts = Number(event.maxAttempts || 0);
                const waitSec = Math.max(0, Number(event.delayMs || 0) / 1000);
                ctx.renderer.printStepLine('active', '自动恢复', `${attempt}/${maxAttempts}`, `第${attempt}次请求失败，等待 ${waitSec.toFixed(1)}s 后重试`);
              } else if (event.type === 'continuation') {
                ctx.renderer.printStepLine('active', '自动续跑', `${event.round}/${event.maxRounds}`, 'AI 达到单轮上限，自动开启下一轮继续');
              } else if ((event.type === 'bugfix_regression_gate' || event.type === 'change_regression_gate') && event.phase === 'baseline_completed') {
                const target = Array.isArray(event.requiredSteps) && event.requiredSteps.length > 0 ? event.requiredSteps.join('+') : 'auto';
                ctx.renderer.printStepLine('active', '变更验证', '采集基线', `记录修改前的测试状态作为基准（步骤: ${target}）`);
              } else if ((event.type === 'bugfix_regression_gate' || event.type === 'change_regression_gate') && event.phase === 'final_evaluation') {
                // 存储结果，稍后折叠到完成面板 summary 中，不直接打印步骤行
                const detail = String(event.summary || '').replace(/\s+/g, ' ').trim().slice(0, 140);
                _regressionGateResult = {
                  passed: !!event.passed,
                  detail: detail || (event.passed ? '修改前后对比通过，未引入新问题' : '发现修改引入了新的失败')
                };
              } else if (event.type === 'bugfix_regression_gate_error' || event.type === 'change_regression_gate_error') {
                const detail = String(event.error || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 140);
                _regressionGateResult = {
                  passed: false,
                  detail: detail || '验证过程异常',
                  error: true
                };
              } else if (event.type === 'delivery_verdict') {
                // 交付判定事件:记录真实 verdict(pass/warn/fail),供完成面板如实呈现——
                // 绝不用「工具零失败」替代「目标是否真的达成」。
                const verdict = String(event.verdict || '');
                if (verdict === 'pass') {
                  _deliveryVerdict = {
                    verdict: 'pass',
                    blockedBy: event.blockedBy,
                    summary: event.summary
                  };
                } else if (verdict === 'fail' || verdict === 'warn') {
                  _deliveryVerdict = {
                    verdict,
                    blockedBy: Array.isArray(event.blockedBy) ? event.blockedBy : [],
                    summary: String(event.summary || '')
                  };
                }
              } else if (event.type === 'delivery_gate_report') {
                _deliveryReportPath = event.path || '';
              } else if (event.type === 'cross_model_verify_result') {
                // 跨供应商交叉验证结果:记录 verdict + issueCount + 模型名,
                // 供完成面板展示「异供应商独立审查」结论。
                _crossModelVerifyResult = {
                  reviewModel: String(event.reviewModel || ''),
                  reviewVendor: String(event.reviewVendor || ''),
                  primaryVendor: String(event.primaryVendor || ''),
                  verdict: String(event.verdict || ''),
                  issueCount: Number(event.issueCount || 0),
                  stage: String(event.stage || 'S1')
                };
              }
            }
          });
        } catch (harnessErr) {
          ctx.renderer.printStepLine('error', '执行引擎', '降级', `高级执行框架出错，切换到基础模式继续: ${String(harnessErr?.message || '未知错误')}`);
          loopResult = await toolUseLoop.runToolUseLoop(ctx.finalAiInput, loopOptions);
        }
      } else {
        loopResult = await toolUseLoop.runToolUseLoop(ctx.finalAiInput, loopOptions);
      }
      // Flush any remaining collapse group
      _flushCollapseGroup();
    } else {
      const r = await chatFn(ctx.finalAiInput, ctx._turnChatOpts);
      loopResult = {
        finalResponse: r.reply,
        provider: r.provider,
        tokenUsage: r.tokenUsage,
        errorType: r.errorType || null,
        iterations: 1,
        toolCallLog: [],
        // [T-054] 直连 chat 路径同样透传 routeFact（aiChatCore 成功 return 带它），
        // 供回合末「实际应答」补充与工具循环路径共用同一判据。
        routeFact: r.routeFact || null
      };
    }
  }

  // Safety net: if loopResult is still undefined after all paths (Tier 2
  // silently failed, toolUseLoop threw, harness errored without fallback),
  // construct a minimal error result so downstream rendering always has
  // something to display — this eliminates the silent-failure scenario.
  if (!loopResult) {
    loopResult = {
      finalResponse: '',
      errorType: 'internal_no_result',
      provider: 'none',
      tokenUsage: null,
      iterations: 0,
      toolCallLog: []
    };
  }
  ctx.aiResult = {
    reply: loopResult?.finalResponse || '',
    terminalNotice: loopResult?.terminalNotice || '',
    provider: loopResult?.provider,
    tokenUsage: loopResult?.tokenUsage,
    toolSummary: loopResult?.toolSummary || undefined,
    errorType: loopResult?.errorType || null,
    elapsed: 0,
    // [T-054] 路由事实单一真源透传：finishResult 每次 generate 出口挂载的
    // routeFact（成功+失败都挂）经 toolUseLoopCore 自然收尾 return 带回，
    // 这里原样带进 aiResult，供回合末「实际应答」补充读取（与当轮信封同源，
    // 零二次解析）。失败轮若上游未带回（aiChatCore 失败 return 不挂它）→ null，
    // 补充判据据此闭嘴，绝不猜。
    routeFact: loopResult?.routeFact || null
  };

  // ═══ DIAGNOSTIC — gated by KHY_DEBUG_TOOL_LOOP=1 ═══
  // Shows exactly what the AI returned and what state the render logic will see.
  if (process.env.KHY_DEBUG_TOOL_LOOP === '1') {
    try {
      const _dReply = (ctx.aiResult.reply || '').slice(0, 80);
      const _dState = `iter=${loopIterations} streamed=${ctx.streamState._streamedTextLen || 0} turnText=${(ctx._turnStreamedText || '').length} dedup=${ctx.responseAlreadyRendered}`;
      console.error(`\n[KHY-DIAG] reply(${(ctx.aiResult.reply || '').length}): "${_dReply}" | ${_dState} | err=${ctx.aiResult.errorType || 'none'} provider=${ctx.aiResult.provider || '?'}`);
    } catch {
      /* diag never throws */
    }
  }
  if (loopIterations > 0) {
    const log = (loopResult.toolCallLog || []).filter(t => t.tool !== '_legacy_cmd');
    const toolCount = log.length;
    if (toolCount > 0) {
      const searches = log.filter(t => /grep|glob|search|find/i.test(t.tool)).length;
      const reads = log.filter(t => /read/i.test(t.tool)).length;
      const bashes = log.filter(t => /bash|shell|command/i.test(t.tool)).length;
      const webSearches = log.filter(t => /websearch|webfetch/i.test(t.tool)).length;
      const succeeded = log.filter(t => {
        if (typeof t?.result?.success === 'boolean') {
          return t.result.success;
        }
        if (typeof t?.success === 'boolean') {
          return t.success;
        }
        return false;
      }).length;
      const failed = toolCount - succeeded;
      const totalElapsed = log.reduce((sum, t) => sum + (t.elapsed || 0), 0);
      const elapsedStr = totalElapsed > 1000 ? require('./ccFormat').ccFormatDurationOr(totalElapsed, `${(totalElapsed / 1000).toFixed(1)}s`, process.env) : `${totalElapsed}ms`;

      // ── Build structured file changes ──
      const fileChanges = [];
      const seenPaths = new Map();
      for (const t of log) {
        const tool = String(t.tool || '').toLowerCase().replace(/[\s_-]/g, '');
        const fp = t.params?.file_path || t.params?.filePath || t.params?.path || '';
        if (!fp) {
          continue;
        }
        if (/^(write|writefile|createfile)$/.test(tool)) {
          if (!seenPaths.has(fp)) {
            const diff = t.result?._khyWriteDiff;
            const isNew = diff && !diff.beforeContent;
            const lines = diff?.afterContent ? diff.afterContent.split('\n').length : 0;
            seenPaths.set(fp, true);
            fileChanges.push({
              path: fp,
              operation: isNew ? 'create' : 'modify',
              diff: lines > 0 ? `${lines} 行` : ''
            });
          }
        } else if (/^(edit|editfile|fileedit)$/.test(tool)) {
          const oldLen = (t.params?.old_string || t.params?.oldString || '').split('\n').length;
          const newLen = (t.params?.new_string || t.params?.newString || '').split('\n').length;
          const added = Math.max(0, newLen - oldLen);
          const removed = Math.max(0, oldLen - newLen);
          const existing = seenPaths.get(fp);
          if (existing && typeof existing === 'object') {
            existing.added = (existing.added || 0) + added;
            existing.removed = (existing.removed || 0) + removed;
          } else if (!seenPaths.has(fp)) {
            const entry = {
              path: fp,
              operation: 'modify',
              diff: `+${added}/-${removed}`,
              added,
              removed
            };
            seenPaths.set(fp, entry);
            fileChanges.push(entry);
          }
        }
      }
      // Rebuild diff strings for aggregated edits
      for (const fc of fileChanges) {
        if (fc.added !== undefined) {
          fc.diff = `+${fc.added}/-${fc.removed}`;
        }
      }

      // Merge upstream file operations (e.g. Codex CLI internal file writes)
      const upstreamFileOps = ctx.aiResult?.toolSummary?.fileOps;
      if (Array.isArray(upstreamFileOps)) {
        for (const op of upstreamFileOps) {
          const operation = String(op?.operation || 'create');
          const fp = op?.path || op?.toPath || op?.fromPath || '';
          const fromPath = op?.fromPath || '';
          const toPath = op?.toPath || '';
          if (!fp) {
            continue;
          }
          const exists = fileChanges.some(entry => entry.operation === operation && String(entry.path || '') === fp && String(entry.fromPath || '') === fromPath && String(entry.toPath || '') === toPath);
          if (exists) {
            continue;
          }
          if (operation === 'create' || operation === 'modify' || operation === 'scaffold') {
            seenPaths.set(fp, true);
          }
          fileChanges.push({
            path: fp,
            operation,
            fromPath,
            toPath,
            diff: ''
          });
        }
      }

      // ── Build commands list ──
      const commands = [];
      for (const t of log) {
        const tool = String(t.tool || '').toLowerCase().replace(/[\s_-]/g, '');
        if (/^(bash|shell|shellcommand)$/.test(tool)) {
          const cmd = String(t.params?.command || '').trim();
          if (cmd && !/^\s*(ls|dir|cat|head|tail|find|tree|pwd|whoami|echo)\b/i.test(cmd)) {
            commands.push({
              cmd: cmd.length > 40 ? cmd.slice(0, 37) + '...' : cmd,
              success: t.result?.success !== false
            });
          }
        }
      }

      // ── Build completion summary lines ──
      const _completionSummary = [];
      if (fileChanges.length > 0) {
        const creates = fileChanges.filter(f => f.operation === 'create' || f.operation === 'scaffold').length;
        const mods = fileChanges.filter(f => f.operation === 'modify').length;
        const renames = fileChanges.filter(f => f.operation === 'rename').length;
        const moves = fileChanges.filter(f => f.operation === 'move').length;
        const deletes = fileChanges.filter(f => f.operation === 'delete').length;
        const parts = [];
        if (mods > 0) {
          parts.push(`修改了 ${mods} 个文件`);
        }
        if (creates > 0) {
          parts.push(`新建了 ${creates} 个文件`);
        }
        if (renames > 0) {
          parts.push(`重命名了 ${renames} 个文件`);
        }
        if (moves > 0) {
          parts.push(`移动了 ${moves} 个文件`);
        }
        if (deletes > 0) {
          parts.push(`删除了 ${deletes} 个文件`);
        }
        if (parts.length > 0) {
          _completionSummary.push(parts.join('，'));
        }
      }
      if (commands.length > 0) {
        const allOk = commands.every(cmd => cmd.success !== false);
        _completionSummary.push(allOk ? '所有命令执行成功' : `${commands.filter(cmd => cmd.success === false).length} 条命令失败`);
      }
      // Decomposition report
      const _subtaskReport = loopResult.decomposed && loopResult.subtaskResults ? {
        total: loopResult.subtaskResults.length,
        succeeded: loopResult.successCount || 0,
        failed: loopResult.failCount || 0
      } : null;

      // ── 将回归闸门结果折叠到完成面板 summary 中 ──
      if (_regressionGateResult) {
        const gateIcon = _regressionGateResult.passed ? '✓' : '✗';
        _completionSummary.push(`${gateIcon} 变更验证: ${_regressionGateResult.detail}`);
      }

      // ── 将交付判定(fail/warn)如实折叠到完成面板 summary ──
      // 目标达成与否以 delivery_verdict 为准(有真实 gate 证据),而非仅看工具是否零失败。
      if (_deliveryVerdict && _deliveryVerdict.verdict === 'fail') {
        const blocked = Array.isArray(_deliveryVerdict.blockedBy) && _deliveryVerdict.blockedBy.length > 0 ? _deliveryVerdict.blockedBy.join('、') : _deliveryVerdict.summary || '有交付条件未满足';
        _completionSummary.push(`✗ 交付未达成: ${blocked}${_deliveryReportPath ? `（详见 ${_deliveryReportPath}）` : ''}`);
      } else if (_deliveryVerdict && _deliveryVerdict.verdict === 'warn') {
        const reason = _deliveryVerdict.summary || '存在待人工确认项';
        _completionSummary.push(`△ 交付需确认: ${reason}`);
      }

      // ── 将跨供应商交叉验证结果折叠到完成面板 summary ──
      // 展示「异供应商模型独立审查」结论——这是单供应商竞品结构性做不到的差异。
      if (_crossModelVerifyResult) {
        const cmv = _crossModelVerifyResult;
        const vendorLabel = cmv.reviewVendor || '异供应商';
        const modelLabel = cmv.reviewModel || 'cross-model';
        if (cmv.verdict === 'pass' || cmv.issueCount === 0) {
          _completionSummary.push(`✓ 交叉验证: ${modelLabel} (${vendorLabel}) — 无异议`);
        } else if (cmv.verdict === 'issues') {
          _completionSummary.push(`△ 交叉验证: ${modelLabel} (${vendorLabel}) — 发现 ${cmv.issueCount} 处问题（已反馈修复）`);
        } else if (cmv.verdict === 'fail') {
          _completionSummary.push(`✗ 交叉验证: ${modelLabel} (${vendorLabel}) — 判定未通过（${cmv.issueCount} 处问题）`);
        }
      }

      // ── Print structured completion panel ──
      // Mark as warning if: any tools failed, loop bailed out, max iterations hit,
      // or the delivery verdict says the goal wasn't actually met (fail).
      const _panelSuccess = failed === 0 && !loopResult.consecutiveFailureBailout && !loopResult.maxIterationsReached && (!_deliveryVerdict || _deliveryVerdict.verdict !== 'fail');
      ctx.renderer.printCompletionPanel({
        success: _panelSuccess,
        iterations: loopIterations,
        totalCalls: toolCount,
        succeeded,
        elapsed: elapsedStr,
        fileChanges,
        commands: commands.slice(0, 5),
        searches: searches + webSearches,
        reads,
        summary: _completionSummary.length > 0 ? _completionSummary : undefined,
        subtaskReport: _subtaskReport
      });
      ctx._markDeliveryGapPending();
    }
  }
  if (loopResult.consecutiveFailureBailout) {
    console.log(ctx.c.hex('#FFC107')('  连续工具调用失败，已停止重试'));
    ctx._markDeliveryGapPending();
  } else if (loopResult.timeLimitReached) {
    const limitMs = Number(loopResult.maxElapsedMs || 0);
    const totalSec = Math.max(1, Math.ceil(limitMs / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    const limitText = m > 0 && s > 0 ? `${m}m ${s}s` : m > 0 ? `${m}m` : `${s}s`;
    if (loopResult.absoluteLimit) {
      // Absolute wall-clock cap hit while the task was actively progressing
      const iters = Number(loopResult.iterations || 0);
      const calls = Array.isArray(loopResult.toolCallLog) ? loopResult.toolCallLog.length : 0;
      console.log(ctx.c.hex('#FFC107')(`  工具循环已活跃运行 ${limitText} 达绝对时间上限（完成 ${iters} 轮迭代 / ${calls} 次工具调用），将自动续跑`));
    } else {
      console.log(ctx.c.hex('#FFC107')(`  工具循环已 ${limitText} 无新进展，返回已收集结果`));
    }
    ctx._markDeliveryGapPending();
  } else if (loopResult.maxIterationsReached) {
    const contInfo = loopResult.continuationRounds > 0 ? ` (含 ${loopResult.continuationRounds} 轮续跑)` : '';
    console.log(ctx.c.hex('#FFC107')(`  达到最大迭代次数 (${loopResult.iterations}${contInfo})，返回最后结果`));
    ctx._markDeliveryGapPending();
  }
  if (ctx._taskMindMap) {
    const completed = !(loopResult.consecutiveFailureBailout || loopResult.timeLimitReached);
    let reason = '';
    if (loopResult.consecutiveFailureBailout) {
      reason = 'stopped after consecutive tool failures';
    } else if (loopResult.timeLimitReached) {
      // Distinguish the absolute wall-clock cap from the idle-window timeout
      reason = loopResult.absoluteLimit ? 'stopped after absolute time limit' : 'stopped after tool loop idle window';
    } else if (loopResult.maxIterationsReached) {
      reason = 'stopped by max iterations';
    }
    // 更新内部状态但不输出 — 避免完成面板后的输出污染
    ctx._taskMindMap.complete({
      success: completed,
      reason
    });
    ctx._featureCapabilityMap.markAiCompletion(completed, reason || 'tool loop done');
  }
  // Never suppress error responses via dedup — when the final result
  // carries an errorType the user MUST see the error panel, even if
  // a previous iteration already streamed text to the terminal.
  // Shared by the dedup branches below. When dedup suppresses the final
  // render, the streamed body already reached the user — mark the reply
  // as printed so the finally last-resort guard never reprints it, and
  // render the server-appended tail (terminalNotice: Sources / failure
  // summaries / verification notes) exactly once — that tail never
  // entered the token stream and would otherwise be silently dropped.
  const _markStreamedReplyDelivered = () => {
    ctx.responseAlreadyRendered = true;
    ctx._replyTextPrinted = true;
    const _notice = String(loopResult.terminalNotice || '').trim();
    if (!_notice) {
      return;
    }
    // Never print the notice twice — skip if it was already streamed.
    if ((ctx._turnStreamedText || '').replace(/\s+/g, '').includes(_notice.replace(/\s+/g, ''))) {
      return;
    }
    ctx._flushDeliveryGap();
    const renderedNotice = ctx.renderer.renderAiResponse(_notice);
    renderedNotice.split('\n').forEach(l => console.log(`  ${l}`));
  };
  // The token stream only ever carried the reply body — the server appends
  // terminalNotice afterwards — so dedup must compare against the body,
  // not the full finalResponse (otherwise endsWith never matches and the
  // whole reply, Sources tail included, gets printed a second time).
  const _finalReplyBody = (() => {
    const full = String(loopResult.finalResponse || '');
    const tail = String(loopResult.terminalNotice || '');
    return tail && full.endsWith(tail) ? full.slice(0, full.length - tail.length) : full;
  })();
  if (loopIterations > 1 && loopResult.finalResponse && !loopResult.errorType && ctx.streamState._streamedTextLen > 0) {
    // Only mark as rendered if _turnStreamedText actually has visible content
    // that reached the user. Bare-refusal retry can increment _streamedTextLen
    // via onChunk but chunker buffer may never flush to terminal.
    // Additional guard: _streamFlushedToTerminal must be true — proves the
    // chunker callback fired and text was actually written to stdout.
    if ((ctx._turnStreamedText || '').replace(/\s/g, '').length >= 2 && ctx._streamFlushedToTerminal) {
      _markStreamedReplyDelivered();
    }
  } else if (loopResult.finalResponse && !loopResult.errorType && ctx.streamState._streamedTextLen === 0 && ctx._renderDedup && (
  // Match either the full finalResponse (model streamed the tail too)
  // or the body with terminalNotice stripped (server appended the tail
  // after streaming — endsWith on the full text would never match).
  ctx._renderDedup.finalAlreadyStreamed(loopResult.finalResponse, ctx._turnStreamedText, process.env) || ctx._renderDedup.finalAlreadyStreamed(_finalReplyBody, ctx._turnStreamedText, process.env))) {
    // A later (possibly internal continuation/verification) round restated
    // the already-streamed body non-streamed. streamState was rebuilt for
    // that round (_streamedTextLen === 0) and loopIterations is NOT a
    // reliable gate — internal rounds may not bump it — so dedup relies
    // purely on turn-level accumulated text. Gate off → always false →
    // byte-identical legacy fallback.
    // Same stdout-visibility guard: only suppress if text actually reached terminal.
    if ((ctx._turnStreamedText || '').replace(/\s/g, '').length >= 2 && ctx._streamFlushedToTerminal) {
      _markStreamedReplyDelivered();
    }
  }
  return {
    __replReturn: false
  };
}

module.exports = { runToolLoopPath };
