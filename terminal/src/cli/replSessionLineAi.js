"use strict";
async function runLineAi(ctx) {
  // Check for multi-agent trigger
  const agentRunner = require('../../../core/runtime/node/backend/src/services/cliAgentRunner');
  if (agentRunner.shouldUseMultiAgent(ctx.finalAiInput)) {
    ctx._currentOp = '多智能体协作';
    ctx._requestStart = Date.now();
    const agentDisplay = require('./agentRenderer');
    const renderer = require('./aiRenderer');

    // Decompose task into sub-tasks
    const subtasks = agentRunner.decomposeTask(ctx.finalAiInput);
    let renderedLines = 0;

    // Show initial agent display
    renderedLines = agentDisplay.renderAgentDisplay(subtasks.map(st => ({
      name: st.name,
      status: 'pending',
      toolCalls: 0,
      tokens: 0,
      elapsed: 0,
      detail: ''
    })));

    // Run agents with progress updates. handleControlRequest is defined in
    // startRepl's synchronous body before any line event fires, so passing
    // it here is the same wiring the main chat call uses (:10140 fallback).
    const agentResults = await agentRunner.runAgents(subtasks, {
      ai: ctx.ai(),
      onControlRequest: handleControlRequest,
      onProgress: states => {
        renderedLines = agentDisplay.rerenderAgentDisplay(states, renderedLines);
      }
    });

    // Show final state
    agentDisplay.rerenderAgentDisplay(agentResults, renderedLines, true);
    agentDisplay.renderAgentSummary(agentResults);

    // Synthesize results
    renderer.printToolCallStart('Synthesize', '综合分析');
    const synthStart = Date.now();
    const synthesized = await agentRunner.synthesizeResults(agentResults, ctx.finalAiInput, ctx.ai());
    renderer.printToolCallResult('Synthesize', '综合分析', 'success', '合成完成', Date.now() - synthStart);

    // Display synthesized result
    agentDisplay.renderSynthesisResult(synthesized, agentResults);
    console.log('');
    ctx._turnHadVisibleOutput = true;
    ctx._busy = false;
    if (ctx._replFsm) {
      ctx._replFsm.fire('done');
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Check for plan mode trigger
  const planService = require('../../../core/runtime/node/backend/src/services/planModeService');
  if (ctx.looksLikeUiEchoInput(ctx.aiInput)) {
    ctx.printInfo('检测到界面状态文本，已忽略该输入');
    ctx._turnHadVisibleOutput = true;
    return {
      __replReturn: true,
      value: undefined
    };
  }
  let needsPlan = false;
  const bypassPlan = ctx.shouldBypassPlanMode(ctx.aiInput);
  try {
    const {
      preprocess
    } = require('../../../core/runtime/node/backend/src/services/inputPreprocessor');
    const pp = preprocess(ctx.aiInput);
    needsPlan = bypassPlan ? false : pp.needsPlan || ctx._planMode;
  } catch {
    /* best effort */
  }
  if (bypassPlan && ctx._planMode) {
    ctx._planMode = false;
  }
  if (bypassPlan) {
    ctx.printInfo('已按请求跳过计划模式，直接执行任务');
  }
  if (needsPlan || ctx._planMode) {
    const renderer = require('./aiRenderer');
    ctx._planMode = false; // Reset after use
    ctx._currentOp = 'Planning';
    ctx._requestStart = Date.now();

    // Step 1: Generate plan
    renderer.printStepLine('active', '计划模式', '计划分解器', ctx.formatStatusMessage('生成', '执行计划', '拆解步骤中'));
    const {
      plan,
      rawResponse,
      provider,
      elapsed,
      errorType
    } = await planService.enterPlanMode(ctx.finalAiInput, ctx.ai());
    if (plan && plan.steps.length > 0) {
      if (process.stdout.isTTY) {
        process.stdout.write('\x1b[1A\r\x1b[K');
      }
      renderer.printStepLine('success', '计划模式', '计划分解器', `已生成 ${plan.steps.length} 步执行计划`);

      // Step 2: Present for approval
      const approval = await planService.presentForApproval(plan, renderer, ctx.rl);
      if (approval.approved) {
        // Step 3: Execute step by step
        console.log('');
        renderer.printStepLine('active', '执行计划', `${plan.steps.filter(s => s.status !== 'skipped').length} 步骤`);
        const results = await planService.executePlanSteps(plan, {
          ai: ctx.ai(),
          renderer,
          rl: ctx.rl,
          route: ctx.route,
          parseInput: ctx.parseInput,
          onStepResult: ({
            step,
            result
          }) => {
            const attempts = Number(result?._planAttempts || 0);
            if (step.status === 'error') {
              const reason = String(result?.error || '未知错误');
              renderer.printStepLine('error', `步骤 ${step.id}`, '失败', reason);
            } else {
              renderer.printStepLine('success', `步骤 ${step.id}`, `完成${attempts > 1 ? `（${attempts} 次尝试）` : ''}`);
            }
            if (result.reply) {
              console.log(ctx.c.dim(`  ${step.description}`));
              const rendered = renderer.renderAiResponse(result.reply);
              ctx.printLines(rendered, '  ');
            } else if (step.status === 'error' && result?.error) {
              console.log(ctx.c.red(`  ${String(result.error)}`));
            }
          }
        });
        if (process.stdout.isTTY) {
          process.stdout.write('\x1b[1A\r\x1b[K');
        }
        renderer.printStepLine('success', '计划执行完成', `${results.filter(r => r.step.status === 'completed').length}/${results.length} 成功`);
        // [IMPL-DOC-001 §12.7] 步骤锚点的**只读面**：报出已保存的步骤完成态。
        // S1 观察者 ⇒ 只报事实，不提供还原入口、也不自动还原。投影真源唯一
        // （planModeService.formatAnchorSummary），与 TUI 路径共用，避免两套漂移。
        try {
          const anchorLine = planService.formatAnchorSummary();
          if (anchorLine) {
            renderer.printStepLine('done', '步骤锚点', '', anchorLine);
          }
        } catch {
          /* best effort —— 摘要不得影响计划收尾 */
        }
        renderer.renderAgentDone({
          toolCalls: results.length,
          elapsedMs: elapsed
        });
      } else {
        ctx.printInfo('计划已取消');
      }
    } else {
      // Plan generation failed — fall through to normal AI
      if (process.stdout.isTTY) {
        process.stdout.write('\x1b[1A\r\x1b[K');
      }
      renderer.printStepLine('error', '计划模式', errorType || '未知错误', '生成执行计划失败，已停止进入计划链路');
      if (rawResponse) {
        const renderer2 = require('./aiRenderer');
        const rendered = renderer2.renderAiResponse(rawResponse);
        ctx.printLines(rendered, '  ');
      } else {
        ctx.printError('计划模式生成失败，且未返回具体错误信息');
      }
    }
    planService.reset();
    console.log('');
    ctx._turnHadVisibleOutput = true;
    ctx._busy = false;
    if (ctx._replFsm) {
      ctx._replFsm.fire('done');
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Load AI renderer for rich output
  const renderer = require('./aiRenderer');
  ctx.bindInteractiveInputGuard(renderer);
  const spinner = new renderer.DynamicSpinner();
  const tracker = new renderer.ProcessTracker();
  if (ctx._plainTerminalUi) {
    if (typeof spinner.setPromptMode === 'function') {
      spinner.setPromptMode('none');
    }
    spinner.start = () => {};
    spinner.stop = () => {};
  } else if (ctx._inputFrameEnabled && typeof spinner.setPromptMode === 'function') {
    spinner.setPromptMode('framed', {
      ruleColor: '#D77757',
      footer: ctx.c.hex('#FFFFFF').dim('(shift+tab to cycle)')
    });
  }

  // Claude Code style: no intent analysis step — go straight to AI

  // Step 1: Preprocessing — detect complexity for display
  let complexTask = false;
  try {
    const {
      preprocess
    } = require('../../../core/runtime/node/backend/src/services/inputPreprocessor');
    const pp = preprocess(ctx.aiInput);
    complexTask = pp.needsPlan;
  } catch {
    /* best effort */
  }
  if (complexTask) {
    tracker.start('Analyzing', ctx.aiInput.slice(0, 40), 'complex task detected');
    tracker.complete('AI will plan first');
  }

  // Step 2: AI request — Claude Code style: rich spinner with effort/tokens
  ctx._currentOp = 'Requesting AI';
  ctx._requestStart = Date.now();
  renderer.resetStepCounter(); // Reset "Step N" progress for new AI turn

  // Get current effort level for spinner display
  try {
    const aiModule = require('./ai');
    const effort = typeof aiModule.getEffort === 'function' ? aiModule.getEffort() : 'high';
    spinner.setEffort(effort);
  } catch {
    /* best effort */
  }
  let _streamTokenCount = 0;
  const streamedToolNames = new Map(); // tool_use_id -> tool name
  const streamedTaskStatus = new Map(); // task_id -> latest status
  // 过程叙述「不机械」:本回合每类工具已出现的次数(normalizeToolName→count),
  // 喂给共享 voice 让连续同类调用轮换续接句,而非每次复述同一句开场白。
  const _prefaceOccurrences = new Map();
  const _nextPrefaceOcc = toolLabel => {
    try {
      const key = String(toolLabel || '').toLowerCase().replace(/[\s_-]/g, '');
      const cur = _prefaceOccurrences.get(key) || 0;
      _prefaceOccurrences.set(key, cur + 1);
      return cur;
    } catch {
      return 0;
    }
  };
  let _lastRuntimeStatusSig = '';
  let _sharedStatusPhase = 'request';
  let _sharedStatusText = '准备请求模型';
  const _setStatusContext = (phase = '', text = '') => {
    if (phase) {
      _sharedStatusPhase = String(phase).trim() || _sharedStatusPhase;
    }
    const normalized = String(text || '').replace(/\s+/g, ' ').trim();
    if (normalized) {
      _sharedStatusText = normalized;
    }
  };

  // 统一的 status 输出 + prompt 重绘：
  // spinner._render 被 isRaw 拦截永远不执行，所以 spinner.start() 后
  // 唯一能画输入框的是 showBusyInterjectPrompt()。
  // 直接在每次输出后同步调用，不依赖 console.log patch 的间接触发。
  //
  // Transient status lines (adapter switching, probing, retries) overwrite
  // the previous transient line instead of appending, preventing the
  // "flooding" effect when the gateway cascade retries many adapters.
  // ── Transient in-place status ──────────────────────────────────
  // Uses a single \r\x1b[K line (no newline!) that the spinner,
  // busy-prompt keepalive, or the next real content will naturally
  // overwrite.  This completely sidesteps the console.log patch,
  // hint line, and prompt repaint chains that caused flooding.
  let _transientStatusOpen = false;
  function _writeTransientStatus(text) {
    if (!process.stdout.isTTY) {
      return;
    }
    spinner.stop();
    ctx._clearVisibleBusyPromptLine();
    const c2 = require('chalk');
    const line = (c2.default || c2).dim(`  · ${text}`);
    process.stdout.write(`\r\x1b[K${line}`);
    _transientStatusOpen = true;
    ctx._tstatus.active = true; // Block keepalive/prompt from overwriting this line
    // Do NOT restart spinner or call showBusyInterjectPrompt here.
    // The line stays in-place; the next status overwrites it via
    // \r\x1b[K, and real content clears it via _flushTransientStatus.
  }
  function _flushTransientStatus() {
    if (!_transientStatusOpen) {
      return;
    }
    _transientStatusOpen = false;
    ctx._tstatus.active = false;
    if (process.stdout.isTTY) {
      process.stdout.write('\r\x1b[K');
    }
  }

  // For non-transient (terminal) status lines that should remain
  // on screen — uses console.log so it scrolls up normally.
  function _printTerminalStatus(status, label, target, detail) {
    _flushTransientStatus();
    spinner.stop();
    renderer.printStepLine(status, label, target, detail);
    spinner.start('request');
    ctx.showBusyInterjectPrompt();
  }
  let _bridgeStatusShown = false; // Gate: show bridge handshake once, suppress repeats
  const emitRuntimeStatus = (text = '') => {
    const msg = String(text || '').trim();
    if (!msg) {
      return;
    }
    // Bridge handshake is one-shot informational — show once as a permanent
    // step line, then suppress.  This prevents ANY rendering path (spinner,
    // keepalive, transient overwrite) from causing flood.
    if (msg.includes('中转桥接')) {
      if (_bridgeStatusShown) {
        return;
      }
      _bridgeStatusShown = true;
      spinner.stop();
      ctx._clearVisibleBusyPromptLine();
      renderer.printStepLine('active', '中转桥接', '', msg.replace(/中转桥接[：:]\s*/g, ''));
      spinner.start('request');
      ctx.showBusyInterjectPrompt();
      return;
    }
    _setStatusContext('request', msg);
    const sig = `status:${msg}`;
    if (sig === _lastRuntimeStatusSig) {
      return;
    }
    _lastRuntimeStatusSig = sig;

    // Defer non-critical adapter statuses while streaming text/thinking
    // to avoid breaking the continuous output flow (same guard as onStatus).
    const lower = msg.toLowerCase();
    if (ctx._busyStreaming) {
      const isCritical = lower.includes('failed') || lower.includes('error') || lower.includes('异常') || lower.includes('失败') || lower.includes('封禁') || lower.includes('banned');
      if (!isCritical) {
        ctx._deferredStatuses.push({
          phase: 'request',
          text: msg
        });
        return;
      }
    }

    // Classify status messages for rich display.
    // Terminal statuses (connected, banned, failed) use _printTerminalStatus
    // which outputs a permanent line via console.log.
    // Transient statuses (retries, probing, generic) use _writeTransientStatus
    // which writes in-place via \r\x1b[K — no newline, no console.log, no
    // spinner restart.  This prevents the busy-prompt/spinner interference
    // that caused the "flooding" bug.
    if (lower.includes('重试') || lower.includes('retry')) {
      _printTerminalStatus('error', '请求重试', '', msg);
    } else if (lower.includes('responded') || lower.includes('成功')) {
      _printTerminalStatus('done', '模型已连接', '', msg);
    } else if (lower.includes('封禁') || lower.includes('banned') || lower.includes('suspended')) {
      _printTerminalStatus('error', '通道异常', '', msg);
    } else if (lower.includes('failed') || lower.includes('error') || lower.includes('异常') || lower.includes('失败')) {
      _printTerminalStatus('error', '请求异常', '', msg);
    } else {
      // Everything else: transient in-place line
      _writeTransientStatus(msg);
    }
  };

  // Bridge adapter-level status events (kiroAdapter etc.) into the TUI.
  // These fire on process because the adapter has no direct access to the
  // REPL's onStatus callback — process events are the simplest bridge.
  ctx._adapterStatusHandler = text => emitRuntimeStatus(text);
  process.on('khy:adapter:status', ctx._adapterStatusHandler);
  const handleControlRequest = async ({
    request,
    requestId
  }) => {
    const subtype = String(request?.subtype || '').trim().toLowerCase();
    if (subtype !== 'can_use_tool') {
      return {
        subtype: 'success',
        response: {}
      };
    }
    const toolName = String(request?.tool_name || request?.tool || 'tool');
    const normalizedTool = toolName.toLowerCase().replace(/[\s_-]/g, '');
    const input = request && typeof request.input === 'object' && request.input ? request.input : {};
    spinner.stop();
    try {
      if (normalizedTool === 'askuserquestion') {
        const questions = Array.isArray(input.questions) ? input.questions : [];
        const answers = {};

        // Question context note (injected by toolUseLoop via questionQuality fallback):
        // print one line of task context above the card so the user can answer against
        // the goal. Empty note → print nothing (byte-identical to today's output).
        const _contextNote = String(input.contextNote || '').trim();
        if (_contextNote) {
          console.log(ctx.c.dim(`  ${_contextNote.replace(/\n/g, ' ')}`));
        }
        for (const q of questions.slice(0, 4)) {
          const questionText = String(q?.question || '').trim() || 'Please choose an option';
          const qHeader = String(q?.header || '').trim().slice(0, 12);
          const qOptions = Array.isArray(q?.options) ? q.options : [];
          const renderedOptions = qOptions.map(opt => ({
            label: String(opt?.label || '').trim(),
            description: String(opt?.description || '').trim(),
            preview: String(opt?.preview || '').trim()
          })).filter(opt => opt.label);
          if (renderedOptions.length === 0) {
            continue;
          }
          const selection = await renderer.askInlineQuestion(questionText, renderedOptions, {
            multiSelect: !!q?.multiSelect,
            header: qHeader,
            rl: ctx.rl
          });
          if (selection === null || selection === undefined) {
            return {
              subtype: 'success',
              response: {
                behavior: 'deny',
                message: 'User declined to answer questions'
              }
            };
          }
          answers[questionText] = Array.isArray(selection) ? selection.join(', ') : String(selection);
        }

        // 持久回显(对齐 TUI role:'qa' / Claude Code):askInlineQuestion 的 cleanup 会
        // 擦除交互菜单(含问题),此处在擦除之后另打印一段问题+所选答案,落进滚动历史,
        // 让用户「选完仍看得见自己给的答案」。门控 KHY_QA_ECHO 关 → []→ 不打印(回退今日
        // 「选完即消失」)。纯叶子失败/打印失败均 fail-soft,绝不影响 behavior:'allow'。
        try {
          const _qaEcho = require('./qaEchoLines');
          const _echoLines = _qaEcho.buildQaEchoLines(answers, process.env);
          if (_echoLines.length > 0) {
            console.log(ctx.c.dim('\n  你的选择:'));
            for (const _l of _echoLines) {
              console.log(_l.startsWith('  ?') ? ctx.c.cyan(_l) : _l);
            }
            console.log('');
          }
        } catch {
          /* fail-soft:回显失败绝不影响返回答案 */
        }

        // [DESIGN-ARCH-164] QA 观察缝:本轮问答对交给需求固化层缓冲,轮末由
        // aiChatCore 确定性组装成需求单。S1 只记录,fail-soft,绝不影响返回答案。
        try {
          require('../../../core/runtime/node/backend/src/services/requirementArtifact').recordQaTurn({
            questions,
            answers
          });
        } catch {
          /* fail-soft:观察绝不影响返回答案 */
        }
        return {
          subtype: 'success',
          response: {
            behavior: 'allow',
            updatedInput: {
              ...input,
              answers
            }
          }
        };
      }

      // 面向小白的执行前说明（Part D）：在任何权限提示前，按操作的难易/重要
      // 程度打印深浅不同的中文说明。内容由网关 preExecutionExplainer 基于
      // khyos 已采集的数据生成并随 input 下发；此处只负责渲染，缺失则静默跳过。
      if (input.explanation && typeof input.explanation.text === 'string' && input.explanation.text.trim()) {
        try {
          console.log('\n' + input.explanation.text + '\n');
        } catch {
          /* best effort */
        }
      }

      // Syscall gateway L2 (red-line) confirmation. The gateway advertises
      // input.level === 'L2' + input.requireTyped and reads back
      // response.typed (must strictly equal the confirm word, default
      // 'YES'). A bare {behavior:'allow'} can never satisfy it, so a
      // genuine terminal approval would be dropped. Mirror the Ink TUI
      // (PermissionsPrompt.js): offer a single, differentiated high-risk
      // choice that, when selected, returns the typed confirm word.
      const isL2 = String(input.level || '').toUpperCase() === 'L2' || typeof input.requireTyped === 'string';
      if (isL2) {
        const confirmWord = typeof input.requireTyped === 'string' && input.requireTyped ? input.requireTyped : 'YES';
        const resourceText = String(input.resource || input.command || input.action || '').trim();
        const titleParts = [`⚠ CRITICAL — ${toolName}`];
        if (resourceText) {
          titleParts.push(resourceText);
        }
        const l2Choice = await renderer.askInlineQuestion(titleParts.join(': '), [{
          label: 'Yes, run this CRITICAL operation',
          description: '确认执行此高危操作（不可逆/系统级）'
        }, {
          label: 'Deny',
          description: 'Reject this critical operation'
        }], {
          rl: ctx.rl
        });
        if (l2Choice === 'Yes, run this CRITICAL operation') {
          return {
            subtype: 'success',
            response: {
              behavior: 'allow',
              typed: confirmWord
            }
          };
        }
        return {
          subtype: 'success',
          response: {
            behavior: 'deny',
            message: 'Critical operation denied'
          }
        };
      }

      // A dependency-install heal prompt may advertise a third decision via
      // input.options (discuss = 先一起讨论再决定). Offer it as a real choice so
      // the classic REPL is on par with the Ink TUI; other tools stay binary.
      const advertised = Array.isArray(input.options) ? input.options.map(o => String(o).toLowerCase()) : [];
      const offerDiscuss = advertised.includes('discuss');
      const permChoices = [{
        label: 'Allow',
        description: 'Approve this tool call once'
      }, ...(offerDiscuss ? [{
        label: 'Discuss',
        description: '先一起讨论再决定（不安装，让 AI 给方向）'
      }] : []), {
        label: 'Deny',
        description: 'Reject this tool call'
      }];
      const permissionChoice = await renderer.askInlineQuestion(`Allow ${toolName}?`, permChoices, {
        rl: ctx.rl
      });
      if (permissionChoice === 'Allow') {
        return {
          subtype: 'success',
          response: {
            behavior: 'allow'
          }
        };
      }
      if (permissionChoice === 'Discuss') {
        return {
          subtype: 'success',
          response: {
            behavior: 'discuss'
          }
        };
      }
      return {
        subtype: 'success',
        response: {
          behavior: 'deny',
          message: 'Permission denied'
        }
      };
    } finally {
      spinner.start('request');

      // 中途选项及时回应(承 OPS-136 首响应静默窗口守护):用户刚在 AskUserQuestion /
      // L2 确认 / 权限 Allow-Deny 里作出选择,模型即将据此恢复流式。这之间又是一段
      // raw-mode spinner 被抑制的静默窗口(和「提交 → 首 token」同构),而本回合首个
      // 提交守护早已被此前的 chunk markChunk 消费掉。故在此重新武装一个 selection 变体
      // 守护:先 disarm 任何残留句柄,再新建 arm——delay 内模型没恢复出 chunk → 甩一句
      // 「收到你的选择,正在据此继续…」;首个恢复 chunk 到达即 onChunk markChunk 取消,
      // 回合 finally disarm 兜底。子门 KHY_FIRST_RESPONSE_ACK_SELECTION(或父门)关 →
      // arm no-op、逐字节回退无提示。emit 置 _turnAckEmitted=true,与 turnAck 不叠话。
      try {
        if (ctx._firstResponseAckVoice && typeof ctx._firstResponseAckVoice.createFirstResponseAckScheduler === 'function') {
          try {
            if (ctx._firstResponseAckScheduler) {
              ctx._firstResponseAckScheduler.disarm();
            }
          } catch {
            /* ignore */
          }
          ctx._firstResponseAckScheduler = ctx._firstResponseAckVoice.createFirstResponseAckScheduler({
            turnIndex: ctx._turnAckIndex,
            variant: 'selection',
            env: process.env,
            deps: {
              emit: line => {
                if (!line) {
                  return;
                }
                try {
                  renderer.printStepDetail(line);
                } catch {
                  /* 渲染失败不影响主流程 */
                }
                ctx._turnAckEmitted = true; // 已代码级回应用户 → 抑制后续 turnAck,避免叠话
              }
            }
          });
          ctx._firstResponseAckScheduler.arm();
        }
      } catch {
        /* fail-soft:守护失败绝不影响控制请求返回 */
      }
    }
  };
  let _timerResetDone = false;
  let _briefRenderedLines = 0;
  let _briefCollapseOpts = {};
  // 本回合累计已流式输出的「原始」文本(跨工具循环迭代)。streamState 每迭代重建会丢
  // 这个跨迭代视角,故用回合作用域变量;供出口判「最终文本是否已展示过」去重。
  let _turnStreamedText = '';
  // Track whether streamed text actually reached stdout via chunker flush callback.
  // _turnStreamedText accumulates from onChunk unconditionally, but the chunker may
  // buffer without flushing to terminal (fast responses, iteration boundary rebuild).
  // Only set true when the chunker callback fires with real text → stdout.
  let _streamFlushedToTerminal = false;
  const _initTracker = new renderer.InitPhaseTracker();
  const _markDeliveryGapPending = () => {
    ctx.streamState._deliveryGapPending = true;
  };
  const _flushDeliveryGap = () => {
    if (!ctx.streamState._deliveryGapPending) {
      return;
    }
    console.log('');
    ctx.streamState._deliveryGapPending = false;
  };
  // 工具迭代间的静默窗口守护(resume 变体)。一个工具刚返回、模型将据此续跑,而本回合最初的
  // 「提交守护」(spinner.start('request') 处那次 arm)早被首 chunk markChunk 消费掉、turnAck 也
  // 一回合至多一次 → 「工具返回 → 模型下一 chunk」之间若模型迟迟不开口(交互 raw-mode 下 spinner
  // 被 render-suppress),又是一段像卡死的死寂。这里在每个「工具已收尾」信号处(tool_result /
  // tool_complete)重装一个 resume 变体守护:超阈值仍无下一 chunk → emit「工具已返回,正在继续
  // 处理…」;下一个 chunk 一到即由 onChunk 顶部的 markChunk 取消;回合 finally 的 disarm 兜底。
  // 门 KHY_FIRST_RESPONSE_ACK_RESUME(父门 KHY_FIRST_RESPONSE_ACK)关 → 逐字节回退无提示。绝不抛。
  function _rearmResumeAck() {
    try {
      if (!ctx._firstResponseAckVoice || typeof ctx._firstResponseAckVoice.createFirstResponseAckScheduler !== 'function') {
        return;
      }
      try {
        if (ctx._firstResponseAckScheduler) {
          ctx._firstResponseAckScheduler.disarm();
        }
      } catch {
        /* ignore */
      }
      ctx._firstResponseAckScheduler = ctx._firstResponseAckVoice.createFirstResponseAckScheduler({
        turnIndex: ctx._turnAckIndex,
        env: process.env,
        variant: 'resume',
        deps: {
          emit: line => {
            if (!line) {
              return;
            }
            try {
              renderer.printStepDetail(line);
            } catch {
              /* 渲染失败不影响主流程 */
            }
          }
        }
      });
      ctx._firstResponseAckScheduler.arm();
    } catch {
      /* 守护重装失败不影响主流程 */
    }
  }
  const onChunk = require('./replSessionChunk').createReplChunkHandler(() => ({
    ICON_BOT: ctx.ICON_BOT,
    _briefCollapseOpts,
    get _briefRenderedLines() {
      return _briefRenderedLines;
    },
    set _briefRenderedLines(value) {
      _briefRenderedLines = value;
    },
    _buildStreamingToolPreface: ctx._buildStreamingToolPreface,
    get _busyStreaming() {
      return ctx._busyStreaming;
    },
    set _busyStreaming(value) {
      ctx._busyStreaming = value;
    },
    _clearVisibleBusyPromptLine: ctx._clearVisibleBusyPromptLine,
    get _currentOp() {
      return ctx._currentOp;
    },
    set _currentOp(value) {
      ctx._currentOp = value;
    },
    _featureCapabilityMap: ctx._featureCapabilityMap,
    _firstResponseAckScheduler: ctx._firstResponseAckScheduler,
    _flushDeliveryGap,
    _flushTransientStatus,
    _markDeliveryGapPending,
    _nextPrefaceOcc,
    _printFeatureCapabilityCompact: ctx._printFeatureCapabilityCompact,
    _printTaskMindMapCompact: ctx._printTaskMindMapCompact,
    _rearmResumeAck,
    _replFsm: ctx._replFsm,
    get _sessionTokens() {
      return ctx._sessionTokens;
    },
    set _sessionTokens(value) {
      ctx._sessionTokens = value;
    },
    _setStatusContext,
    _simpleTokenEstimate: ctx._simpleTokenEstimate,
    get _streamFlushedToTerminal() {
      return _streamFlushedToTerminal;
    },
    set _streamFlushedToTerminal(value) {
      _streamFlushedToTerminal = value;
    },
    get _streamTokenCount() {
      return _streamTokenCount;
    },
    set _streamTokenCount(value) {
      _streamTokenCount = value;
    },
    _taskMindMap: ctx._taskMindMap,
    _taskMindMapAutoShow: ctx._taskMindMapAutoShow,
    get _timerResetDone() {
      return _timerResetDone;
    },
    set _timerResetDone(value) {
      _timerResetDone = value;
    },
    _toolResultReflection: ctx._toolResultReflection,
    _tuiCtrl: ctx._tuiCtrl,
    get _turnAckEmitted() {
      return ctx._turnAckEmitted;
    },
    set _turnAckEmitted(value) {
      ctx._turnAckEmitted = value;
    },
    _turnAckIndex: ctx._turnAckIndex,
    get _turnAckSawText() {
      return ctx._turnAckSawText;
    },
    set _turnAckSawText(value) {
      ctx._turnAckSawText = value;
    },
    _turnAckVoice: ctx._turnAckVoice,
    get _turnStreamedText() {
      return _turnStreamedText;
    },
    set _turnStreamedText(value) {
      _turnStreamedText = value;
    },
    _visionNoticeSeen: ctx._visionNoticeSeen,
    aiInput: ctx.aiInput,
    bufferTextChunk: ctx.bufferTextChunk,
    c: ctx.c,
    closeThinkingStream: ctx.closeThinkingStream,
    emitRuntimeStatus,
    flushTextBuffer: ctx.flushTextBuffer,
    formatStatusMessage: ctx.formatStatusMessage,
    mapToolToPhaseLabel: ctx.mapToolToPhaseLabel,
    maybeRenderInlineDiffFromToolOutput: ctx.maybeRenderInlineDiffFromToolOutput,
    maybeRenderWriteDiff: ctx.maybeRenderWriteDiff,
    renderer,
    showBusyInterjectPrompt: ctx.showBusyInterjectPrompt,
    spinner,
    streamState: ctx.streamState,
    streamThinkingChunk: ctx.streamThinkingChunk,
    streamedTaskStatus,
    streamedToolNames,
    updateTitlePhase: ctx.updateTitlePhase
  }));

  // Start dynamic spinner
  spinner.start('request');

  // 首响应静默窗口守护:请求已发出,若 KHY_FIRST_RESPONSE_ACK_MS(默认 1200ms)内一个 chunk 都没到,
  // 就甩一句「还在等模型响应」让用户知道 khy 收到了、正在处理(治交互 raw-mode 下 spinner 被抑制的静默)。
  // 首个 chunk 到达即 markChunk 取消;finally disarm 兜底。emit 时置 _turnAckEmitted=true,避免同回合与
  // turnAck 两处叠话。门控关/叶缺失 → arm no-op、逐字节回退无提示。
  try {
    if (ctx._firstResponseAckVoice && typeof ctx._firstResponseAckVoice.createFirstResponseAckScheduler === 'function') {
      ctx._firstResponseAckScheduler = ctx._firstResponseAckVoice.createFirstResponseAckScheduler({
        turnIndex: ctx._turnAckIndex,
        env: process.env,
        deps: {
          emit: line => {
            if (!line) {
              return;
            }
            try {
              renderer.printStepDetail(line);
            } catch {
              /* 渲染失败不影响主流程 */
            }
            ctx._turnAckEmitted = true; // 已代码级回应用户 → 抑制后续 turnAck,避免叠话
          }
        }
      });
      ctx._firstResponseAckScheduler.arm();
    }
  } catch {
    ctx._firstResponseAckScheduler = null;
  }
  let aiResult;
  let responseAlreadyRendered = false;
  let _lastMindMapSteerPayload = '';
  let _lastFeatureMapSteerPayload = '';
  ctx._initTaskMindMap(ctx.aiInput, ctx.finalAiInput);
  ctx._featureCapabilityMap.markAiTask(ctx.finalAiInput, true);
  if (ctx._taskMindMapAutoShow && ctx._currentStatusVerbosity === 'detailed') {
    ctx._renderTaskMindMap('start');
  } else if (ctx._currentStatusVerbosity === 'detailed') {
    ctx._printFeatureCapabilityCompact('Feature map initialized');
    ctx._printTaskMindMapCompact('Mind map initialized');
  }

  // ── QueryEngine path (KHY_QUERY_ENGINE=true) ────────────────
  let _useQueryEngine = false;
  try {
    _useQueryEngine = require('../../../core/runtime/node/backend/src/services/queryEngine').isEnabled();
  } catch {}
  if (_useQueryEngine) {
    try {
      const {
        QueryEngine
      } = require('../../../core/runtime/node/backend/src/services/queryEngine');
      if (!ctx._queryEngine) {
        ctx._queryEngine = new QueryEngine();
      }
      let _qePlanTracker = null; // P1: orchestration-driven task plan
      for await (const event of ctx._queryEngine.submitMessage(ctx.finalAiInput, {
        effort: ctx.ai().getEffort()
      })) {
        switch (event.type) {
          case 'thinking':
            onChunk({
              type: 'thinking',
              text: event.data
            });
            break;
          case 'text':
            onChunk({
              type: 'text',
              text: event.data
            });
            break;
          case 'assistant_message':
            // 用户可见的中间消息(如视觉路由说明)——桥到主 onChunk 的 assistant_message 分支渲染。
            onChunk({
              type: 'assistant_message',
              content: event.data
            });
            break;
          case 'reset':
            // Stream-reset event (responseDebounce protocol via queryEngine):
            // bridge to the main onChunk reset branch so the QueryEngine path
            // also drops the retracted draft instead of appending the retry.
            onChunk({
              type: 'reset',
              reason: event.data?.reason,
              retract: event.data?.retract
            });
            break;
          case 'tool_call':
            spinner.stop();
            {
              const toolName = event.data.name;
              // turn 级即时确认:QueryEngine 路径的首个工具同样先甩一句 khy 的回应,再渲染工具。
              // 与主 tool_use 分支共用同一批闭包哨兵,保证每回合至多一次(honor「仅跑工具轮次」)。
              if (!ctx._turnAckEmitted) {
                ctx._turnAckEmitted = true;
                let _ackLine = '';
                try {
                  if (ctx._turnAckVoice && typeof ctx._turnAckVoice.computeTurnAck === 'function') {
                    _ackLine = ctx._turnAckVoice.computeTurnAck({
                      turnIndex: ctx._turnAckIndex,
                      sawText: !!ctx._turnAckSawText,
                      userText: ctx.aiInput,
                      env: process.env
                    });
                  }
                } catch {
                  _ackLine = '';
                }
                if (_ackLine) {
                  renderer.printStepDetail(_ackLine);
                }
              }
              const activity = ctx._toolProgressStart(toolName, event.data.params || {});
              if (activity) {
                renderer.printStepLine('active', activity.label, activity.target || '');
              }
              // Claude Code style: ⏺ ToolName(params)
              renderer.printToolCallStart(toolName, event.data.params || {});
              // P1: Orchestration-driven plan — add tool as task
              if (!_qePlanTracker) {
                _qePlanTracker = new renderer.TaskPlanTracker({
                  rewriteInPlace: false
                });
              }
              _qePlanTracker.addTask((() => {
                const target = event.data.params?.file_path || event.data.params?.path || event.data.params?.pattern || event.data.params?.command || event.data.params?.query || '';
                return target ? `${toolName}: ${String(target).slice(0, 40)}` : toolName;
              })());
              if (ctx._taskMindMap) {
                ctx._taskMindMap.markToolCall(toolName, event.data.params || {});
                if (ctx._taskMindMapAutoShow) {
                  ctx._printTaskMindMapCompact('Mind map · tool call');
                }
              }
              ctx._featureCapabilityMap.markToolCall(toolName, event.data.params || {});
              if (ctx._taskMindMapAutoShow) {
                ctx._printFeatureCapabilityCompact('Feature map · tool call');
              }
            }
            spinner.start('tool');
            break;
          case 'tool_result':
            {
              spinner.stop();
              const ok = event.data.status ? event.data.status === 'success' : !!event.data.result?.success;
              const toolName = event.data.name;
              let progressDetail = '';
              if (ok) {
                const detail = ctx._formatToolResult(toolName, event.data.result || {}, event.data.params);
                progressDetail = detail;
                renderer.printToolCallResult(toolName, event.data.params || {}, 'success', detail, event.data.elapsed || 0);
              } else {
                const rawErr = event.data.result?.error || event.data.result || 'failed';
                const errStr = rawErr && typeof rawErr === 'object' ? rawErr.message || JSON.stringify(rawErr) : String(rawErr);
                progressDetail = String(errStr).slice(0, 120);
                renderer.printToolCallResult(toolName, event.data.params || {}, 'error', progressDetail, event.data.elapsed || 0);
              }
              const progressDone = ctx._toolProgressDone(toolName, ok, progressDetail);
              if (progressDone) {
                renderer.printStepLine(progressDone.status, progressDone.label, '', progressDone.detail || '');
              }
              if (ctx._taskMindMap) {
                ctx._taskMindMap.markToolResult(toolName, ok, progressDetail);
                if (ctx._taskMindMapAutoShow) {
                  ctx._printTaskMindMapCompact('Mind map · tool result');
                }
              }
              ctx._featureCapabilityMap.markToolResult(toolName, ok, progressDetail);
              if (ctx._taskMindMapAutoShow) {
                ctx._printFeatureCapabilityCompact('Feature map · tool result');
              }
              // P1: Update orchestration-driven plan from tool result
              if (_qePlanTracker) {
                _qePlanTracker.updateFromToolResult(toolName, ok);
              }
              ctx.maybeRenderWriteDiff(event.data.name, event.data.params || {}, event.data.result, ctx.c);
              ctx.maybeRenderInlineDiffFromToolOutput(event.data.name, event.data.result, ctx.c);
              break;
            }
          case 'cost':
            if (event.data?.totalTokens) {
              ctx._sessionTokens += event.data.totalTokens;
            }
            // Accumulate for printTurnCost at done
            ctx.streamState._qeCost = event.data;
            break;
          case 'done':
            // Flush remaining buffered text before rendering status/summary
            ctx.flushTextBuffer(ctx.streamState, ctx.c, true);
            aiResult = event.data;
            if (ctx._taskMindMap) {
              const success = !event.data?.errorType;
              ctx._taskMindMap.complete({
                success,
                reason: success ? '' : String(event.data?.errorType || 'query engine error')
              });
              if (ctx._currentStatusVerbosity === 'detailed' && (ctx._taskMindMapAutoShow || !success)) {
                ctx._renderTaskMindMap(success ? 'completed' : 'incomplete');
              } else {
                ctx._printTaskMindMapCompact('Mind map finalized');
              }
            }
            ctx._featureCapabilityMap.markAiCompletion(!event.data?.errorType, String(event.data?.errorType || 'query engine done'));
            if (ctx._currentStatusVerbosity === 'detailed' && (ctx._taskMindMapAutoShow || event.data?.errorType)) {
              ctx._printFeatureCapabilityCompact('Feature map finalized');
            }
            // Print turn cost/token transparency (matching legacy path)
            try {
              const qeCost = ctx.streamState._qeCost;
              if (qeCost) {
                const turnData = {
                  inputTokens: qeCost.inputTokens || qeCost.promptTokens || 0,
                  outputTokens: qeCost.outputTokens || qeCost.completionTokens || 0,
                  cacheReadTokens: qeCost.cacheReadTokens || 0,
                  model: event.data?.model || event.data?.provider || '',
                  adapter: event.data?.provider || event.data?.adapter || '',
                  durationMs: event.data?.elapsed || event.data?.elapsedMs || 0
                };
                try {
                  const tokenSvc = require('../../../core/runtime/node/backend/src/services/tokenUsageService');
                  const mp = require('../../../core/runtime/node/backend/src/services/modelPricing');
                  const detail = mp.estimateCostDetailed(turnData.inputTokens, turnData.outputTokens, turnData.model || turnData.adapter);
                  turnData.costState = detail.state;
                  if (detail.costUSD != null) {
                    turnData.costUSD = detail.costUSD;
                  } else if (detail.state === 'flat' || detail.state === 'assumed') {
                    // Rough display-only fallback; formatTurnCost marks it ~粗价.
                    turnData.costUSD = tokenSvc.estimateCost(turnData.inputTokens, turnData.outputTokens, turnData.model || turnData.adapter);
                  }
                } catch {
                  /* cost estimation not critical */
                }
                renderer.printTurnCost(turnData);
                if (event.data?.cascade && Array.isArray(event.data.cascade) && event.data.cascade.length > 1) {
                  renderer.printCascadeSteps(event.data.cascade);
                }
              }
            } catch {
              /* transparency is best-effort */
            }

            // ── P0: Completion panel for QE path (mirrors toolUseLoop path) ──
            try {
              const qeLog = (event.data?.toolCallLog || []).filter(t => t.tool !== '_legacy_cmd');
              const qeToolCount = qeLog.length;
              const qeIterations = event.data?.iterations || 0;
              if (qeIterations > 0 && qeToolCount > 0) {
                const qeSearches = qeLog.filter(t => /grep|glob|search|find/i.test(t.tool)).length;
                const qeReads = qeLog.filter(t => /read/i.test(t.tool)).length;
                const qeWebSearches = qeLog.filter(t => /websearch|webfetch/i.test(t.tool)).length;
                const qeSucceeded = qeLog.filter(t => {
                  if (typeof t?.result?.success === 'boolean') {
                    return t.result.success;
                  }
                  if (typeof t?.success === 'boolean') {
                    return t.success;
                  }
                  return false;
                }).length;
                const qeFailed = qeToolCount - qeSucceeded;
                const qeTotalElapsed = qeLog.reduce((sum, t) => sum + (t.elapsed || 0), 0);
                const qeElapsedStr = qeTotalElapsed > 1000 ? require('./ccFormat').ccFormatDurationOr(qeTotalElapsed, `${(qeTotalElapsed / 1000).toFixed(1)}s`, process.env) : `${qeTotalElapsed}ms`;

                // Build file changes
                const qeFileChanges = [];
                const qeSeenPaths = new Map();
                for (const t of qeLog) {
                  const tool = String(t.tool || '').toLowerCase().replace(/[\s_-]/g, '');
                  const fp = t.params?.file_path || t.params?.filePath || t.params?.path || '';
                  if (!fp) {
                    continue;
                  }
                  if (/^(write|writefile|createfile|filewrite)$/.test(tool)) {
                    if (!qeSeenPaths.has(fp)) {
                      const diff = t.result?._khyWriteDiff;
                      const isNew = diff && !diff.beforeContent;
                      const lines = diff?.afterContent ? diff.afterContent.split('\n').length : 0;
                      qeSeenPaths.set(fp, true);
                      qeFileChanges.push({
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
                    const existing = qeSeenPaths.get(fp);
                    if (existing && typeof existing === 'object') {
                      existing.added = (existing.added || 0) + added;
                      existing.removed = (existing.removed || 0) + removed;
                    } else if (!qeSeenPaths.has(fp)) {
                      const entry = {
                        path: fp,
                        operation: 'modify',
                        diff: `+${added}/-${removed}`,
                        added,
                        removed
                      };
                      qeSeenPaths.set(fp, entry);
                      qeFileChanges.push(entry);
                    }
                  }
                }
                for (const fc of qeFileChanges) {
                  if (fc.added !== undefined) {
                    fc.diff = `+${fc.added}/-${fc.removed}`;
                  }
                }

                // Build commands
                const qeCommands = [];
                for (const t of qeLog) {
                  const tool = String(t.tool || '').toLowerCase().replace(/[\s_-]/g, '');
                  if (/^(bash|shell|shellcommand)$/.test(tool)) {
                    const cmd = String(t.params?.command || '').trim();
                    if (cmd && !/^\s*(ls|dir|cat|head|tail|find|tree|pwd|whoami|echo)\b/i.test(cmd)) {
                      qeCommands.push({
                        cmd: cmd.length > 40 ? cmd.slice(0, 37) + '...' : cmd,
                        success: t.result?.success !== false
                      });
                    }
                  }
                }

                // Build summary
                const qeSummary = [];
                if (qeFileChanges.length > 0) {
                  const creates = qeFileChanges.filter(f => f.operation === 'create').length;
                  const mods = qeFileChanges.filter(f => f.operation === 'modify').length;
                  const parts = [];
                  if (mods > 0) {
                    parts.push(`修改了 ${mods} 个文件`);
                  }
                  if (creates > 0) {
                    parts.push(`新建了 ${creates} 个文件`);
                  }
                  if (parts.length > 0) {
                    qeSummary.push(parts.join('，'));
                  }
                }
                if (qeCommands.length > 0) {
                  const allOk = qeCommands.every(cmd => cmd.success !== false);
                  qeSummary.push(allOk ? '所有命令执行成功' : `${qeCommands.filter(cmd => cmd.success === false).length} 条命令失败`);
                }
                const qePanelSuccess = qeFailed === 0;
                renderer.printCompletionPanel({
                  success: qePanelSuccess,
                  iterations: qeIterations,
                  totalCalls: qeToolCount,
                  succeeded: qeSucceeded,
                  elapsed: qeElapsedStr,
                  fileChanges: qeFileChanges,
                  commands: qeCommands.slice(0, 5),
                  searches: qeSearches + qeWebSearches,
                  reads: qeReads,
                  summary: qeSummary.length > 0 ? qeSummary : undefined
                });
                _markDeliveryGapPending();
              }
            } catch {
              /* completion panel is best-effort */
            }
            break;
        }
      }
      spinner.stop();
    } catch (qeErr) {
      spinner.stop();
      // Fall through to legacy path on QueryEngine error
      _useQueryEngine = false;
      console.log(ctx.c.hex('#FFC107')(`  QueryEngine error: ${qeErr.message} — falling back to legacy`));
    }
  }
  if (!_useQueryEngine) {
    const _toolLoopResult = await require('./replSessionToolLoop').runToolLoopPath({
      AbortController: ctx.AbortController,
      AdaptiveChunker: ctx.AdaptiveChunker,
      AgentTreeController: ctx.AgentTreeController,
      LineBuffer: ctx.LineBuffer,
      READ_SEARCH_TOOLS: ctx.READ_SEARCH_TOOLS,
      get _activeToolLoopAbort() {
        return ctx._activeToolLoopAbort;
      },
      set _activeToolLoopAbort(value) {
        ctx._activeToolLoopAbort = value;
      },
      get _briefCollapseOpts() {
        return _briefCollapseOpts;
      },
      set _briefCollapseOpts(value) {
        _briefCollapseOpts = value;
      },
      get _briefRenderedLines() {
        return _briefRenderedLines;
      },
      set _briefRenderedLines(value) {
        _briefRenderedLines = value;
      },
      _buildFeatureCapabilitySteerMessage: ctx._buildFeatureCapabilitySteerMessage,
      _buildIntentAssuranceDebugSnapshot: ctx._buildIntentAssuranceDebugSnapshot,
      _buildTaskMindMapSteerMessage: ctx._buildTaskMindMapSteerMessage,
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
      _featureCapabilityMap: ctx._featureCapabilityMap,
      _flushDeferredStatuses: ctx._flushDeferredStatuses,
      _flushDeliveryGap,
      _flushTransientStatus,
      _formatToolResult: ctx._formatToolResult,
      _initTracker,
      _inlineImageOpts: ctx._inlineImageOpts,
      _intentAssuranceDebugEnabled: ctx._intentAssuranceDebugEnabled,
      _isDynamicProgressStatus: ctx._isDynamicProgressStatus,
      _isFailureMetricOnlyStatus: ctx._isFailureMetricOnlyStatus,
      _isFailureSignalStatus: ctx._isFailureSignalStatus,
      _isLowValueGatewayStatus: ctx._isLowValueGatewayStatus,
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
      get _lastFeatureMapSteerPayload() {
        return _lastFeatureMapSteerPayload;
      },
      set _lastFeatureMapSteerPayload(value) {
        _lastFeatureMapSteerPayload = value;
      },
      get _lastIntentAssuranceDebug() {
        return ctx._lastIntentAssuranceDebug;
      },
      set _lastIntentAssuranceDebug(value) {
        ctx._lastIntentAssuranceDebug = value;
      },
      get _lastMindMapSteerPayload() {
        return _lastMindMapSteerPayload;
      },
      set _lastMindMapSteerPayload(value) {
        _lastMindMapSteerPayload = value;
      },
      get _lastPrefixShape() {
        return ctx._lastPrefixShape;
      },
      set _lastPrefixShape(value) {
        ctx._lastPrefixShape = value;
      },
      _localMode: ctx._localMode,
      _markDeliveryGapPending,
      _normalizeProgressKey: ctx._normalizeProgressKey,
      _normalizeStatusDedupKey: ctx._normalizeStatusDedupKey,
      _phaseActionLabel: ctx._phaseActionLabel,
      _phaseStageLabel: ctx._phaseStageLabel,
      _printFeatureCapabilityCompact: ctx._printFeatureCapabilityCompact,
      _printIntentAssuranceDebugSnapshot: ctx._printIntentAssuranceDebugSnapshot,
      _printTaskMindMapCompact: ctx._printTaskMindMapCompact,
      _recentToolSigs: ctx._recentToolSigs,
      _recordFoldedStatus: ctx._recordFoldedStatus,
      _renderDedup: ctx._renderDedup,
      _renderTextBlock: ctx._renderTextBlock,
      _replFsm: ctx._replFsm,
      get _sessionCache() {
        return ctx._sessionCache;
      },
      set _sessionCache(value) {
        ctx._sessionCache = value;
      },
      _shouldBypassStartSilent: ctx._shouldBypassStartSilent,
      _steerQueue: ctx._steerQueue,
      get _streamFlushedToTerminal() {
        return _streamFlushedToTerminal;
      },
      set _streamFlushedToTerminal(value) {
        _streamFlushedToTerminal = value;
      },
      _stripInternalControlText: ctx._stripInternalControlText,
      _taskMindMap: ctx._taskMindMap,
      _taskMindMapAutoShow: ctx._taskMindMapAutoShow,
      _tkSpin: ctx._tkSpin,
      _toolProgressDone: ctx._toolProgressDone,
      _toolProgressReason: ctx._toolProgressReason,
      _toolProgressStart: ctx._toolProgressStart,
      _toolResultReflection: ctx._toolResultReflection,
      _tstatus: ctx._tstatus,
      _tuiCtrl: ctx._tuiCtrl,
      _turnChatOpts: ctx._turnChatOpts,
      get _turnStreamedText() {
        return _turnStreamedText;
      },
      set _turnStreamedText(value) {
        _turnStreamedText = value;
      },
      get _urgentSteerPending() {
        return ctx._urgentSteerPending;
      },
      set _urgentSteerPending(value) {
        ctx._urgentSteerPending = value;
      },
      _useQueryEngine,
      get agentTreeCtrl() {
        return ctx.agentTreeCtrl;
      },
      set agentTreeCtrl(value) {
        ctx.agentTreeCtrl = value;
      },
      ai: ctx.ai,
      get aiResult() {
        return aiResult;
      },
      set aiResult(value) {
        aiResult = value;
      },
      c: ctx.c,
      chalk: ctx.chalk,
      closeThinkingStream: ctx.closeThinkingStream,
      compactGatewayStatusText: ctx.compactGatewayStatusText,
      get finalAiInput() {
        return ctx.finalAiInput;
      },
      set finalAiInput(value) {
        ctx.finalAiInput = value;
      },
      flushTextBuffer: ctx.flushTextBuffer,
      handleControlRequest,
      mapToolToPhaseLabel: ctx.mapToolToPhaseLabel,
      maybeRenderInlineDiffFromToolOutput: ctx.maybeRenderInlineDiffFromToolOutput,
      maybeRenderWriteDiff: ctx.maybeRenderWriteDiff,
      onChunk,
      parseInt: ctx.parseInt,
      printError: ctx.printError,
      printLines: ctx.printLines,
      renderer,
      get responseAlreadyRendered() {
        return responseAlreadyRendered;
      },
      set responseAlreadyRendered(value) {
        responseAlreadyRendered = value;
      },
      showBusyInterjectPrompt: ctx.showBusyInterjectPrompt,
      spinner,
      get streamState() {
        return ctx.streamState;
      },
      set streamState(value) {
        ctx.streamState = value;
      },
      tracker,
      updateTitlePhase: ctx.updateTitlePhase
    });
    if (_toolLoopResult.__replReturn) return {
      __replReturn: true,
      value: _toolLoopResult.value
    };
  } // end if (!_useQueryEngine)

  // AI 请求完成，重置流式标志确保输入框可见
  ctx._busyStreaming = false;
  ctx._flushDeferredStatuses();

  // Close thinking block if it was still open
  if (ctx.streamState.phase === 'thinking') {
    ctx.closeThinkingStream(ctx.streamState);
    console.log('');
    ctx.streamState._deliveryGapPending = false;
  }

  // ── Render-boundary SafeResponse (zero-silent-failure) ────────────────
  // The render gate below prints nothing when aiResult.reply is empty. An
  // empty finalResponse after a tool run must NEVER reach the user as
  // silence ("为什么没有输出"). If nothing was streamed and the reply is
  // empty, degrade to the salvaged tool content (single source:
  // _salvageToolResults), else a precise E01 failsafe message.
  if (!aiResult.reply && !responseAlreadyRendered) {
    let _safe = '';
    // Priority: if errorType is set (all adapters failed, safety-net fired),
    // inject the standard fallback message directly.
    if (aiResult.errorType) {
      _safe = '抱歉，本轮未能完成请求处理。可能原因：AI 通道未配置或加载异常。\n\n建议：\n• 运行 khy gateway status 查看通道状态\n• 运行 khy gateway config 配置 AI 模型\n• 输入 /clear 后重试';
    }
    if (!_safe) {
      try {
        const {
          _salvageToolResults
        } = require('../../../core/runtime/node/backend/src/services/toolUseLoop');
        _safe = _salvageToolResults(ctx.loopResult && ctx.loopResult.toolCallLog) || '';
      } catch {
        /* salvage best-effort */
      }
    }
    if (!_safe) {
      try {
        const _fs = require('../../../core/runtime/node/backend/src/services/failsafe/index');
        const _att = _fs.classify({
          errorType: 'empty_reply',
          model: ctx.loopResult && ctx.loopResult.provider
        }, {
          kind: 'llm'
        });
        if (_att && _att.reason) {
          const _code = _att.error_code ? `[${_att.error_code}] ` : '';
          const _sugg = _att.suggestion ? `\n${_att.suggestion}` : '';
          _safe = `${_code}${_att.reason}${_sugg}`;
          aiResult.errorType = aiResult.errorType || 'empty_reply';
        } else {
          _safe = '抱歉，本轮未能生成有效回复（工具已执行但模型未产出文本）。请重试或换一个问法。';
        }
      } catch {
        _safe = '抱歉，本轮未能生成有效回复（工具已执行但模型未产出文本）。请重试或换一个问法。';
      }
    }
    aiResult.reply = _safe;
  }

  // Relay to outer scope for finally last-resort guard
  // (aiResult is let-scoped inside try, invisible to finally)
  ctx._lastAiReply = aiResult.reply || '';
  ctx._lastAiErrorType = aiResult.errorType || '';
  if (aiResult.reply && !responseAlreadyRendered) {
    if (aiResult.errorType) {
      // ── 模型失败 → 尝试本地降级（附失败原因）─────────────────
      let _localFallbackHandled = false;
      try {
        const _fallbackBrain = require('../../../core/runtime/node/backend/src/services/localBrainService');
        const _fb = await _fallbackBrain.tryFallback(ctx.aiInput, {
          cwd: process.cwd()
        });
        if (_fb && _fb.handled) {
          _localFallbackHandled = true;
          const _c = require('chalk');
          // 提取失败原因（从 aiResult.reply 或 errorType）
          const _errReason = (() => {
            const raw = String(aiResult.reply || '').replace(/[\r\n]+/g, ' ').trim();
            // 从错误消息中提取关键原因
            const match = raw.match(/(?:失败原因|Reason|error)[:\s]*(.{10,120})/i);
            if (match) {
              return match[1].trim();
            }
            if (aiResult.errorType && aiResult.errorType !== 'unknown') {
              return aiResult.errorType;
            }
            return raw.slice(0, 120) || '模型请求失败';
          })();
          console.log(_c.yellow(`  ⚠ 模型降级: ${_errReason}`));
          console.log(_c.dim(`    → 已切换到本地模式处理`));
          renderer.printStepLine('active', '本地处理', _fb.category || '', '');
          const _fbLines = String(_fb.response || '').split('\n');
          _fbLines.forEach(l => console.log(`  ${l}`));
          console.log('');
          responseAlreadyRendered = true;
        }
      } catch {
        /* local fallback best-effort */
      }
      if (!_localFallbackHandled) {
        // 本地也无法处理 → 展示结构化错误面板（含原因+针对性建议）
        const _errType = String(aiResult.errorType || 'unknown').toLowerCase();
        const _rawErr = String(aiResult.reply || '').trim();

        // 提取人类可读的失败原因
        const _humanReason = (() => {
          // 从错误消息中提取核心原因短语
          const patterns = [/tool_use.*ids.*without.*tool_result/i, /Bedrock error[:\s]+(.{10,150})/i, /失败原因[:\s]*(.{10,150})/, /Reason[:\s]*(.{10,150})/i, /Error[:\s]*(.{10,150})/i];
          for (const p of patterns) {
            const m = _rawErr.match(p);
            if (m) {
              return (m[1] || m[0]).replace(/[\r\n]+/g, ' ').trim().slice(0, 150);
            }
          }
          if (_errType === 'timeout') {
            return '请求超时 — 模型响应时间超过限制';
          }
          if (_errType === 'network') {
            return '网络连接失败 — 无法到达 AI 服务';
          }
          if (_errType === 'auth' || _errType === 'forbidden') {
            return '认证失败 — API 密钥无效或过期';
          }
          if (_errType === 'rate_limit') {
            return '请求频率超限 — 稍后重试';
          }
          return _rawErr.replace(/[\r\n]+/g, ' ').slice(0, 150) || '模型请求失败（原因未知）';
        })();

        // 基于错误类型给出针对性建议
        const _suggestions = [];
        if (/tool_use.*tool_result|配对/i.test(_rawErr)) {
          _suggestions.push('消息历史中工具调用记录损坏，输入 /clear 清空上下文后重试');
        }
        if (_errType === 'timeout' || /timeout|超时/i.test(_rawErr)) {
          _suggestions.push('当前网络到 AI 服务延迟较高，检查代理设置或稍后重试');
        }
        if (_errType === 'auth' || /401|403|expired|认证/i.test(_rawErr)) {
          _suggestions.push('运行 khy gateway config 重新配置 API 认证信息');
        }
        if (_errType === 'rate_limit' || /429|rate.?limit|频率/i.test(_rawErr)) {
          _suggestions.push('等待 30 秒后重试，或切换到其他模型: khy gateway model');
        }
        if (_suggestions.length === 0) {
          _suggestions.push('输入 /clear 清空上下文后重试');
          _suggestions.push('运行 khy gateway status 查看各通道状态');
        }
        ctx.printErrorPanel({
          title: '模型请求失败',
          message: _humanReason,
          reason: `错误类型: ${_errType}`,
          suggestions: _suggestions
        });
        console.log('');
        responseAlreadyRendered = true;
      }
    } else {
      // Safety net: if errorType was lost somewhere in the chain but the
      // reply contains gateway failure markers, treat it as an error so the
      // user is never silently shown a failure report as if it were a valid
      // AI response (root cause: multiFreeService may not propagate errorType
      // through all paths, causing it to be null by the time it reaches here).
      const _replyText = String(aiResult.reply || '');
      const _looksLikeGatewayFailure = /所有\s*AI\s*通道均不可用|All adapters failed|AI 请求失败|失败原因[:：]/.test(_replyText) || /真实失败原因/.test(_replyText);
      if (_looksLikeGatewayFailure) {
        ctx.printErrorPanel({
          title: 'AI 请求失败',
          message: _replyText.replace(/[\r\n]+/g, ' ').slice(0, 150) || '模型请求失败（原因未知）',
          reason: 'errorType 未传播 — 底层通道已返回失败但未携带分类信息',
          suggestions: ['输入 /clear 清空上下文后重试', '运行 khy gateway status 查看各通道状态', '运行 khy gateway model 切换到可用模型']
        });
        console.log('');
      } else {
        // Update terminal title with conversation topic
        ctx.updateTitleFromConversation(ctx.aiInput);

        // Update session tokens for prompt frame display
        if (aiResult.tokenUsage?.totalTokens) {
          ctx._sessionTokens += aiResult.tokenUsage.totalTokens;
        }

        // Build meta info line (Claude Code style)
        const elapsedSec = aiResult.elapsed ? require('./ccFormat').ccFormatDurationOr(aiResult.elapsed, `${(aiResult.elapsed / 1000).toFixed(1)}s`, process.env) : '';
        const tokenCount = aiResult.tokenUsage ? `↑ ${aiResult.tokenUsage.totalTokens?.toLocaleString() || '?'} 令牌` : '';
        const thinkTime = ctx.streamState.thinkingStarted ? '已显示推理' : '';
        const toolSummaryText = ctx.formatToolSummary(aiResult.toolSummary);
        const metaParts = [elapsedSec, tokenCount, thinkTime].filter(Boolean);

        // Claude Code style: no "AI response" header — just render the response text directly

        // If text was already streamed incrementally to the terminal,
        // skip the final full render to avoid duplicate output.
        // Only re-render from aiResult.reply when no streaming happened
        // (e.g. adapter cascade or non-streaming response).
        if (ctx.streamState._streamedTextLen > 0) {
          // G1/G2: 使用 AdaptiveChunker flushAll 输出剩余内容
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
          // Flush streaming markdown state machine so any buffered block is committed
          if (ctx.streamState._streamingMd) {
            ctx.streamState._streamingMd.flush();
          }
          // 零静默失败（DESIGN-ARCH-028）：流式只输出了模型 token 散文，
          // 服务端在 finalText 末尾合成追加的「终端通知」（失败摘要/交付摘要/
          // 验证封顶）从未进入 token 流。此处补渲该尾巴，否则模型末轮为空且
          // 存在失败工具时，失败说明会被静默丢弃，违反「零静默失败」契约。
          const _notice = String(aiResult.terminalNotice || '').trim();
          if (_notice) {
            _flushDeliveryGap();
            const renderedNotice = renderer.renderAiResponse(_notice);
            renderedNotice.split('\n').forEach(l => console.log(`  ${l}`));
          }
          // Streaming path delivered text to user — mark reply as printed
          ctx._replyTextPrinted = true;
        } else {
          ctx.streamState._textBuffer = '';
          // Defensive: never reprint the reply if an earlier path (streamed
          // dedup / fallback) already delivered it to the terminal.
          if (aiResult.reply && !ctx._replyTextPrinted) {
            _flushDeliveryGap();
            const rendered = renderer.renderAiResponse(aiResult.reply);
            const lines = rendered.split('\n');
            lines.forEach(l => console.log(`  ${l}`));
            // Non-streaming path rendered reply — mark as printed
            ctx._replyTextPrinted = true;
          }
        }

        // 截断交付提示：模型输出被 max_tokens 截断且正文已附错误原因提示时，
        // 在回复下方额外给出一行醒目的黄色提示，避免用户误以为「卡住」。
        // 仅当 reply 本身已带截断标注时才触发（reply 文本内含提示，此为视觉增强）。
        if (aiResult && aiResult.truncated === true && ctx._replyTextPrinted) {
          try {
            const _c = require('chalk');
            console.log(_c.yellow('  ⚠ 以上回复因输出长度上限被截断，内容可能不完整。'));
            console.log(_c.yellow('    可调大 KHY 网关 maxTokens（本地模型对应 num_predict），或输入「继续」从断点补全。'));
          } catch {
            /* best effort */
          }
        }

        // Compacting notice — only when context is actually getting large (>80% of limit)
        try {
          const hud = require('./hudRenderer');
          const state = hud.getState();
          const usedPct = state.contextWindow.limit > 0 ? state.sessionTokens.total / state.contextWindow.limit * 100 : 0;
          if (usedPct > 80) {
            renderer.printCompactingNotice({
              tokens: state.sessionTokens.total?.toLocaleString() || '?'
            });
          }
        } catch {
          /* best effort */
        }

        // Extract and display task plan if AI response contains numbered steps
        try {
          const planPattern = /执行计划|分析步骤|操作步骤|回测计划|分步|plan|steps|implementation/i;
          if (planPattern.test(aiResult.reply) || needsPlan) {
            const planTracker = new renderer.TaskPlanTracker();
            if (planTracker.extractFromResponse(aiResult.reply)) {
              planTracker.render();
            }
          }
        } catch {
          /* best effort */
        }

        // Claude Code style: show random Tip after AI response (throttled)
        try {
          if (!ctx._lastTipShown || Date.now() - ctx._lastTipShown > 120000) {
            const tips = ['输入 /clear 切换话题时清空上下文', '按 Ctrl+C 中断当前 AI 请求', '↑/↓ 方向键浏览历史命令', '拖拽文件到终端可附带文件内容', '输入 /plan 让 AI 先规划再执行复杂任务', '输入 /btw 在 AI 工作时补充提示', '输入 /resume 恢复上次对话'];
            const tip = tips[Math.floor(Math.random() * tips.length)];
            console.log('');
            console.log(ctx.c.dim(`    提示: ${tip}`));
            ctx._lastTipShown = Date.now();
          }
        } catch {
          /* tips are best-effort */
        }

        // Detect inline options in AI response (numbered lists ending with ?)
        // Pattern: AI asks a question with numbered options like "1. xxx\n2. xxx\n请选择"
        try {
          const optionPattern = /(?:^|\n)\s*(\d)\.\s+(.+)/g;
          const questionPattern = /请选择|你想|哪个|选哪|怎么做|如何选/;
          const hasQuestion = questionPattern.test(aiResult.reply);
          if (hasQuestion) {
            const matches = [...aiResult.reply.matchAll(optionPattern)];
            if (matches.length >= 2 && matches.length <= 6) {
              const options = matches.map(m => ({
                label: m[2].trim()
              }));
              const selection = await renderer.askInlineQuestion('AI needs your choice:', options, {
                rl: ctx.rl
              });
              if (selection) {
                const selLabel = Array.isArray(selection) ? selection.join(', ') : selection;
                console.log(ctx.c.hex('#4EBA65')(`  ✓ ${selLabel}`));
                // 自动续接：将选择作为下一轮用户输入触发 AI 继续执行
                ctx._queuedInputs.unshift(`我选择了: ${selLabel}，请根据我的选择继续执行`);
              }
            }
          }
        } catch (e) {
          // B4: AI 内联选择失败日志，便于诊断"选择无响应"问题
          try {
            console.error('[repl] AI 内联选择失败:', e?.message);
          } catch {}
        }
      }
    } // end inner else (safety-net wrapper)

    console.log('');
    ctx._turnHadVisibleOutput = true;
  } else if (aiResult.reply && responseAlreadyRendered) {
    // Diagnostic: dedup guard skipped rendering but reply exists
    try {
      if (process.env.KHY_DEBUG || process.env.DEBUG) {
        console.error('[diag] render skipped: responseAlreadyRendered=true, _streamedTextLen=%d, _turnStreamedText.len=%d', ctx.streamState._streamedTextLen || 0, (_turnStreamedText || '').length);
      }
    } catch {}
  } else if (!aiResult.reply && !responseAlreadyRendered) {
    // Truly empty reply — try local fallback before giving up
    let _emptyFallbackHandled = false;
    try {
      const _fallbackBrain2 = require('../../../core/runtime/node/backend/src/services/localBrainService');
      const _fb2 = await _fallbackBrain2.tryFallback(ctx.aiInput, {
        cwd: process.cwd()
      });
      if (_fb2 && _fb2.handled) {
        _emptyFallbackHandled = true;
        const _c2 = require('chalk');
        const _emptyReason = aiResult.errorType && aiResult.errorType !== 'unknown' ? aiResult.errorType : '模型未返回结果（可能超时或连接中断）';
        console.log(_c2.yellow(`  ⚠ 模型降级: ${_emptyReason}`));
        console.log(_c2.dim(`    → 已切换到本地模式处理`));
        renderer.printStepLine('active', '本地处理', _fb2.category || '', '');
        String(_fb2.response || '').split('\n').forEach(l => console.log(`  ${l}`));
        console.log('');
      }
    } catch {
      /* best-effort */
    }
    if (!_emptyFallbackHandled) {
      // 精准归因优先：不再吐模糊的"未返回有效回复"。若结果带了 errorType/续接
      // 提示就如实展示，并告知可说「继续」推进（单一真源 continuation 策略）。
      let _emptyLine = 'AI 未返回有效回复 — 请重试或检查连接';
      try {
        const _cont = require('../../../core/runtime/node/backend/src/services/query/index').continuation;
        const _et = aiResult && aiResult.errorType;
        if (_et && _et !== 'unknown' && _et !== 'empty_reply') {
          _emptyLine = `AI 未返回内容（原因类型: ${_et}）`;
        }
        const _hint = aiResult && aiResult.continueHint || (_cont.isResumableError(_et) ? _cont.CONTINUE_HINT : null);
        if (_hint) {
          _emptyLine += `\n${_hint}`;
        }
      } catch {
        /* fail-soft: keep default line */
      }
      ctx.printInfo(_emptyLine);
      ctx._turnHadVisibleOutput = true;
    }
    console.log('');
  }

  // Last-resort fallback: if errorType is set but nothing was rendered
  // to the user (e.g. responseAlreadyRendered was already true before
  // entering the render branches, or some edge case skipped output),
  // force a visible message so the user never gets a blank prompt.
  if (aiResult.errorType && !responseAlreadyRendered) {
    // reply was set by the line-9030 fallback but render branches
    // somehow didn't fire — force output via printErrorPanel.
    try {
      ctx.printErrorPanel({
        title: 'AI 请求失败',
        message: aiResult.reply || '抱歉，本轮未能完成请求处理。可能原因：AI 通道未配置或加载异常。',
        reason: `错误类型: ${aiResult.errorType}`,
        suggestions: ['运行 khy gateway status 查看通道状态', '运行 khy gateway config 配置 AI 模型', '输入 /clear 后重试']
      });
      responseAlreadyRendered = true;
      ctx._turnHadVisibleOutput = true;
    } catch {
      try {
        console.log('\n  ✗ 抱歉，本轮未能完成请求处理。AI 通道可能未配置或加载异常。');
        console.log('     建议: 运行 khy gateway status 查看通道状态\n');
        responseAlreadyRendered = true;
        ctx._turnHadVisibleOutput = true;
      } catch {
        /* truly fatal */
      }
    }
  }

  // ═══ Last-resort render: dedup false-positive safety net ═══════════════
  // When responseAlreadyRendered was set true by the dedup heuristic above
  // but text never actually reached stdout, the user never saw any AI output.
  // Force-render aiResult.reply so the turn is never silent.
  // Removed !aiResult.errorType restriction — error replies must also be shown.
  if (aiResult.reply && !responseAlreadyRendered) {
    const _visibleStreamed = (_turnStreamedText || '').replace(/\s/g, '').length;
    // Fire if: (a) _turnStreamedText is trivial, OR (b) chunker never flushed to stdout
    if (_visibleStreamed < 2 || !_streamFlushedToTerminal) {
      try {
        spinner.stop();
        _flushDeliveryGap();
        const _lrRendered = renderer.renderAiResponse(aiResult.reply);
        if (_lrRendered && _lrRendered.trim()) {
          _lrRendered.split('\n').forEach(l => console.log(`  ${l}`));
        }
      } catch (_lrErr) {
        // Last-resort must never throw — plain fallback
        try {
          console.log(`  ${aiResult.reply}`);
        } catch {
          /* terminal-fatal */
        }
      }
      ctx._turnHadVisibleOutput = true;
      ctx._replyTextPrinted = true;
    }
  }

  // Execute any embedded commands with Claude Code-style tool call display
  // Also handle <tool_call> tags via the new tool-use loop
  if (aiResult.commands && aiResult.commands.length > 0) {
    console.log('');
    const toolCallStats = {
      toolCalls: 0,
      startTime: Date.now()
    };
    for (const cmd of aiResult.commands) {
      const cmdParts = cmd.split(/\s+/);
      const cmdLabel = cmdParts[0] || cmd;
      const cmdTarget = cmdParts.slice(1).join(' ') || '';
      toolCallStats.toolCalls++;

      // Show Claude Code-style tool call start
      renderer.printToolCallStart(cmdLabel, cmdTarget || cmd);
      const cmdStart = Date.now();
      try {
        const cmdParsed = ctx.parseInput(cmd);
        if (cmdParsed) {
          // Capture output by temporarily redirecting console.log
          const origLog = console.log;
          const output = [];
          console.log = (...args) => {
            const line = args.map(a => typeof a === 'string' ? a : String(a)).join(' ');
            output.push(line);
          };
          try {
            await ctx.route(cmdParsed);
          } finally {
            console.log = origLog;
          }
          const cmdElapsed = Date.now() - cmdStart;

          // Show condensed result via tool call result display
          const condensed = output.filter(l => l.trim()).slice(0, 5);
          const cleanLines = condensed.map(l => ctx.fmt().stripAnsi(l).trim().slice(0, 80));
          const detail = cleanLines.length > 0 ? cleanLines[0] : `${cmdLabel} completed`;
          const moreLines = output.filter(l => l.trim()).length;
          renderer.printToolCallResult(cmdLabel, cmdTarget || cmd, 'success', moreLines > 1 ? `${detail} (+${moreLines - 1} more lines)` : detail, cmdElapsed);
        } else {
          renderer.printToolCallResult(cmdLabel, cmd, 'error', 'Cannot parse command', 0);
        }
      } catch (cmdErr) {
        renderer.printToolCallResult(cmdLabel, cmd, 'error', cmdErr.message || 'Execution failed', Date.now() - cmdStart);
      }
    }
    // Show completion summary
    renderer.renderAgentDone({
      toolCalls: toolCallStats.toolCalls,
      elapsedMs: Date.now() - toolCallStats.startTime
    });
  }

  // ── [T-054 三值分裂·第二部分/块1] 回合末「实际应答」补充 ──────────────────
  // 落点在主 try 块末尾：无论成败，本回合渲染已全部收尾，此处补一条独立 notice
  // 行（与 T-050 模块三的 auto 选择播报同一呈现通道，不注入回复正文）。
  // 判据全在纯函数 buildActualResponseSupplement 里：值只读 aiResult.routeFact
  // （finishResult 挂载的路由事实单一真源，与当轮失败/成功信封同一个对象），
  // 绝不做二次解析；仅当实际应答与初始选择不一致时补，失败轮必补；门控
  // KHY_SELECTION_NOTICE_DUAL 关 → 整块不执行（逐字节回退今日）。
  // best-effort：任何异常都不得影响回合收尾。
  try {
    const _actual = ctx.buildActualResponseSupplement(aiResult && aiResult.routeFact, process.env);
    if (_actual) {
      renderer.printStepLine('active', '实际应答', _actual.adapter, _actual.model);
    }
  } catch {
    /* 披露 best-effort：失败绝不影响回合 */
  }
  return {
    __replReturn: false,
    state: {
      _streamFlushedToTerminal: _streamFlushedToTerminal
    }
  };
}

module.exports = { runLineAi };
