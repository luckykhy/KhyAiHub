"use strict";
function useAppCommands(ctx) {
  // ── Native model picker (/model) ───────────────────────────────────────
  // 「最近模型」对账剪枝(单一入口,ModelPicker 与 openModelPickerForVendor 共用):
  // 以本次构建出的真实 catalog 为准,把 recent_models.json 里已不存在的 (adapter, model)
  // 忘掉,并同步 React 状态。返回剪枝后的列表供 immediate 使用。
  // fail-soft:store 不可用 → 原样返回当前状态,绝不因剪枝失败影响选择器。
  const pruneRecentAgainst = ctx.React.useCallback(choices => {
    try {
      const keys = new Set((Array.isArray(choices) ? choices : []).filter(c => c && c.value && c.value.adapter && c.value.model).map(c => `${String(c.value.adapter).trim().toLowerCase()}/${String(c.value.model).trim().toLowerCase()}`));
      if (keys.size === 0) {
        return ctx.recentModels;
      }
      const store = require('../../../../../core/runtime/node/backend/src/services/gateway/recentModelsStore');
      const pruned = store.pruneRecentModels(keys);
      if (pruned && pruned.removed > 0) {
        ctx.setRecentModels(pruned.list);
      }
      return pruned && Array.isArray(pruned.list) ? pruned.list : ctx.recentModels;
    } catch {
      return ctx.recentModels;
    }
  }, [ctx.recentModels]);

  // Probe adapters and open the ModelPicker overlay. Replaces the inquirer
  // prompt, which cannot coexist with ink's managed raw-mode input (the reason
  // `/model` exited immediately inside the TUI). Probe progress/diagnostics are
  // pushed into the transcript via the build callbacks.
  const openModelPicker = ctx.React.useCallback(require('./appModelPickerCallbacks').createOpenModelPicker(() => ({
    _resolvePickerDefault: ctx._resolvePickerDefault,
    pendingGatewayNoticeRef: ctx.pendingGatewayNoticeRef,
    progressFromGateway: ctx.progressFromGateway,
    pruneRecentAgainst,
    query: ctx.query,
    setGatewayProgress: ctx.setGatewayProgress,
    setModelPicker: ctx.setModelPicker,
    tuiErrorOf: ctx.tuiErrorOf
  })), [ctx.query, ctx.recentModels, pruneRecentAgainst]);

  // Resolve the model picker: apply the selection (persist + sync + refresh) and
  // mirror the new model/adapter into the footer, or report cancellation.
  // choicesSnapshot（第二参，可选）：自然语言直选路径（openModelPickerForVendor 的
  // directPick）不挂 ModelPicker、modelPicker 状态为 null，调用方把刚构建的 catalog
  // 透传进来，通知标签才能查到「选择器里展示的那个标签」；ModelPicker 的 onResolve
  // 只传 value（第二参缺省 → 用 modelPicker 闭包里的 choices）。
  const resolveModelPicker = ctx.React.useCallback(require('./appModelPickerCallbacks').createResolveModelPicker(() => ({
    _footerModelFromLive: ctx._footerModelFromLive,
    _pickerPrimaryLabel: ctx._pickerPrimaryLabel,
    _selectionNoticeDualEnabled: ctx._selectionNoticeDualEnabled,
    _selectionNoticeLabel: ctx._selectionNoticeLabel,
    _selectionNoticeText: ctx._selectionNoticeText,
    _storedRecentLabel: ctx._storedRecentLabel,
    modelPicker: ctx.modelPicker,
    pendingGatewayNoticeRef: ctx.pendingGatewayNoticeRef,
    query: ctx.query,
    recentModels: ctx.recentModels,
    refreshFooter: ctx.refreshFooter,
    setFooter: ctx.setFooter,
    setGatewayProgress: ctx.setGatewayProgress,
    setModelPicker: ctx.setModelPicker,
    setRecentModels: ctx.setRecentModels
  })),
  // T-054 项①②：modelPicker 与 recentModels 进 deps——选择器开着时 onResolve 传来的
  // 闭包里带着本次构建的 choices，通知才能查到「选择器里展示的那个标签」；关闭/未开
  // （F2、自然语言直选）时 choices 走 choicesSnapshot 透传或 recent_models.json 存档
  // 标签反查（_selectionNoticeLabel 的回退链）。这两个依赖不改变回调的调用点，只保证
  // 闭包里的快照是新的。
  [ctx.query, ctx.refreshFooter, ctx.modelPicker, ctx.recentModels]);

  // Natural-language model switch ("切换模型到 deepseek"): reuse the SAME catalog
  // /model uses, filtered to one vendor. If the user named a model that uniquely
  // matches, apply it directly; otherwise open the picker over the vendor's models.
  // Driven by the pure leaf nlModelSwitchResolver (gated KHY_NL_MODEL_SWITCH); the
  // handleSubmit interceptor only calls this when resolve() returned a vendor hit.
  const openModelPickerForVendor = ctx.React.useCallback(require('./appModelPickerCallbacks').createOpenModelPickerForVendor(() => ({
    _resolvePickerDefault: ctx._resolvePickerDefault,
    pendingGatewayNoticeRef: ctx.pendingGatewayNoticeRef,
    progressFromGateway: ctx.progressFromGateway,
    pruneRecentAgainst,
    query: ctx.query,
    resolveModelPicker,
    setGatewayProgress: ctx.setGatewayProgress,
    setModelPicker: ctx.setModelPicker,
    tuiErrorOf: ctx.tuiErrorOf
  })), [ctx.query, resolveModelPicker, ctx.recentModels, pruneRecentAgainst]);

  // Open a FormFlow overlay and resolve with the collected answers (or null on
  // cancel). Returns a promise so command handlers can `await` the input the
  // same way they awaited inquirer, without inquirer fighting ink for stdin.
  const askForm = ctx.React.useCallback(spec => new Promise(resolve => {
    ctx.setFormFlow({
      ...spec,
      resolve
    });
  }), []);
  const resolveFormFlow = ctx.React.useCallback(answers => {
    ctx.setFormFlow(cur => {
      if (cur && typeof cur.resolve === 'function') {
        cur.resolve(answers);
      }
      return null;
    });
  }, []);

  // Register askForm with the process-wide uiPrompt bridge so inquirer-style
  // command handlers (review/cloud/pool/app/docs/publish/…) collect input
  // through this native overlay instead of toppling Ink with real inquirer.
  // Registered only while <App/> is mounted; cleared on unmount so a stale
  // closure is never invoked after the TUI exits (handlers then see
  // isTuiActive()===false and use real inquirer in the classic REPL).
  ctx.React.useEffect(() => {
    let uiPrompt;
    try {
      uiPrompt = require('../../uiPrompt');
    } catch {
      uiPrompt = null;
    }
    if (!uiPrompt) {
      return undefined;
    }
    uiPrompt.register(askForm);
    return () => uiPrompt.unregister();
  }, [askForm]);

  // Session-watchdog notices (BUG-17). The watchdog holds a diagnostic the user
  // must see (a hang is reported honestly — governance Rule 3), but it must not
  // print it itself: a raw `process.stderr.write` while ink owns the terminal is
  // outside the frame ledger, lands one row below the status bar and no repaint
  // can ever erase it (repro: .khy/feedback/tui-ux-audit-20260919/U/repro-before.txt).
  // So the TUI subscribes and the line becomes a transcript notice — the same
  // partition every other system message uses. Returning false once unmounted
  // makes push() report "not taken", so the watchdog falls back to its historical
  // stderr write instead of losing the diagnosis.
  ctx.React.useEffect(() => {
    let active = true;
    let unsubscribe = null;
    try {
      unsubscribe = require('../noticeInbox').subscribe(line => {
        if (!active || !line) {
          return false;
        }
        ctx.query.setMessages(messages => [...messages, {
          role: 'notice',
          content: String(line),
          timestamp: Date.now()
        }]);
        return true;
      });
    } catch {
      /* inbox optional — watchdog keeps its own sink */
    }
    return () => {
      active = false;
      try {
        if (typeof unsubscribe === 'function') {
          unsubscribe();
        }
      } catch {
        /* ignore */
      }
    };
  }, [ctx.query.setMessages]);

  // Start the same post-first-frame background jobs as the classic REPL. Update
  // artifacts are downloaded and verified in the background; FormFlow asks for
  // the explicit install choice only after the active turn has settled.
  // update-blocked 去重:classic 引导与 ink App 各跑一次 deferredPrefetch,两条
  // 通知链都会 emit update-blocked → 同一条横幅印两遍(2026-09-19 实测)。进程内
  // 只展示第一条,并按规则 2.2 附修复建议。
  const _updateBlockedShownRef = ctx.React.useRef(false);
  ctx.React.useEffect(() => {
    let timers = [];
    let active = true;
    const pushNotice = content => {
      if (!active || !content) return;
      ctx.query.setMessages(messages => [...messages, {
        role: 'notice',
        content: String(content),
        timestamp: Date.now()
      }]);
    };
    const handleOutput = async message => {
      if (!active) return;
      if (!message || typeof message !== 'object' || !message.type) {
        pushNotice(message);
        return;
      }
      const state = message.state;
      if (message.type === 'update-blocked') {
        if (_updateBlockedShownRef.current) {
          return;
        }
        _updateBlockedShownRef.current = true;
        const reason = state?.blockedReason || state?.error || 'unknown';
        // Older persisted state files predate `blockedHint`; recompute from the code.
        const remedy = state?.blockedHint || require('../../../../../core/runtime/node/backend/src/services/updateCoordinator').describeBlockedReason(state?.blockedReason, state || {});
        pushNotice(`KhyOS 更新已阻止（${reason}）：${remedy}`);
        return;
      }
      if (message.type !== 'update-available') return;
      if (!state || state.state !== 'staged') {
        pushNotice(`更新预取失败: ${state?.error || '更新尚未完成校验'}`);
        return;
      }
      const target = state.target && (state.target.version || state.target.commit);
      const sourceType = state.source && state.source.type ? state.source.type : 'unknown';
      pushNotice(`发现 KhyOS 更新 (${sourceType}: ${target || '新版本'})`);
      const answer = await askForm({
        fields: [{
          name: 'choice',
          label: `接受 KhyOS 更新 ${target || ''}?`,
          type: 'select',
          choices: [{
            name: '现在安装',
            value: 'apply'
          }, {
            name: '稍后',
            value: 'later'
          }, {
            name: '跳过此版本',
            value: 'skip'
          }]
        }]
      });
      if (!active) return;
      const coordinator = require('../../../../../core/runtime/node/backend/src/services/updateCoordinator');
      if (answer && answer.choice === 'apply') {
        const result = await coordinator.applyUpdate({
          state
        });
        pushNotice(result.state === 'applied' ? 'KhyOS 更新已接受，请重启以载入新版本。' : `更新失败，当前版本保持运行: ${result.error || '未知错误'}`);
      } else if (answer && answer.choice === 'skip') {
        coordinator.skipUpdate({
          state
        });
        pushNotice('已跳过此版本。');
      } else {
        pushNotice('已暂存更新，稍后可运行 khy update 接受。');
      }
    };
    try {
      const {
        deferredPrefetch
      } = require('../../../../../core/runtime/node/backend/src/bootstrap/prefetch');
      timers = deferredPrefetch({
        mode: ctx.options.mode === 'khy' ? 'khy' : 'khyquant',
        isBusy: () => {
          const status = ctx._queryStatusRef.current;
          return status !== 'idle' && status !== 'done';
        },
        onOutput: handleOutput
      });
    } catch {
      timers = [];
    }
    return () => {
      active = false;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [askForm, ctx.options.mode, ctx.query.setMessages]);

  // Drive the auth commands (login/register/passwd/user) through the native form
  // instead of the inquirer prompts baked into router.js's switch. The auth
  // service (cliAuthService) is the same one the readline REPL calls; only the
  // input-collection layer differs. Returns true if the command was consumed.
  const runAuthForm = ctx.React.useCallback(require('./appAuthCallbacks').createRunAuthForm(() => ({
    _bannerElementRef: ctx._bannerElementRef,
    askForm,
    query: ctx.query,
    tuiErrorOf: ctx.tuiErrorOf
  })), [ctx.query, askForm]);

  // /apikey (gateway config) common paths — add a provider API key and configure
  // the network proxy — driven by native FormFlow overlays. The full settings
  // tree (ollama / relay / routing-policy / key-strategy / subscriptions / custom
  // providers …) stays in the classic inquirer flow; the entry menu routes there
  // with a notice when an advanced action is chosen.
  const runApiKeyConfig = ctx.React.useCallback(require('./appAuthCallbacks').createRunApiKeyConfig(() => ({
    askForm,
    query: ctx.query,
    tuiErrorOf: ctx.tuiErrorOf
  })), [ctx.query, askForm]);

  // Handle a `{ route: null, flag }` slash command that toggles TUI/session
  // state in-process. Returns true if consumed (caller must NOT fall through to
  // route(), which would forward the command to the AI as plain text). State
  // toggles reuse the same ai() setters the readline REPL uses.
  const handleFlag = ctx.React.useCallback(require('./appSubmitCallbacks').createHandleFlag(() => ({
    _settingNoticeBuffer: ctx._settingNoticeBuffer,
    _settingNoticeTimer: ctx._settingNoticeTimer,
    applyPermissionMode: ctx.applyPermissionMode,
    fastSavedRef: ctx.fastSavedRef,
    query: ctx.query,
    refreshFooter: ctx.refreshFooter,
    setAutoRedPass: ctx.setAutoRedPass,
    setFastMode: ctx.setFastMode,
    setLocalMode: ctx.setLocalMode,
    setPermissionMode: ctx.setPermissionMode,
    setVimEnabled: ctx.setVimEnabled,
    setVimMode: ctx.setVimMode,
    setVoiceMode: ctx.setVoiceMode
  })), [ctx.query, ctx.refreshFooter]);

  // Route a slash command through the shared router, yielding the terminal to
  // any interactive handler. The committed <Static> region stays mounted so
  // scrollback is not reprinted; only the transient live UI is suspended.
  const runRouted = ctx.React.useCallback(require('./appRoutedCommand').createRoutedCommand(() => ({
    _bannerElementRef: ctx._bannerElementRef,
    _runRoutedCaptured: ctx._runRoutedCaptured,
    _suspendSettleMs: ctx._suspendSettleMs,
    autoRedPass: ctx.autoRedPass,
    buildResumedTranscript: ctx.buildResumedTranscript,
    commandOutputSink: ctx.commandOutputSink,
    exit: ctx.exit,
    handleFlag,
    inkRuntime: ctx.inkRuntime,
    localMode: ctx.localMode,
    openModelPicker,
    openRewindPicker,
    openRollbackPicker,
    permissionMode: ctx.permissionMode,
    query: ctx.query,
    refreshGoalActive: ctx.refreshGoalActive,
    runApiKeyConfig,
    runAuthForm,
    setInputActive: ctx.setInputActive,
    setKhyosOpen: ctx.setKhyosOpen,
    setTopologyView: ctx.setTopologyView,
    sidebarRail: ctx.sidebarRail,
    topicBar: ctx.topicBar,
    tuiUnsupportedReason: ctx.tuiUnsupportedReason
  })), [ctx.query, ctx.exit, ctx.permissionMode, handleFlag, openModelPicker, runAuthForm, runApiKeyConfig, ctx.localMode, ctx.refreshGoalActive]);

  // Run a `!`-prefixed line as a shell command, reusing the shared shellCommand
  // tool (same execution path / Windows patching the AI uses). The command and
  // its output are committed to the transcript; nothing is sent to the model.
  const runBash = ctx.React.useCallback(async text => {
    const command = text.replace(/^!\s*/, '').trim();
    if (!command) {
      return;
    }
    ctx.query.setMessages(m => [...m, {
      role: 'bash-command',
      content: command,
      timestamp: Date.now()
    }]);
    let tool;
    try {
      tool = require('../../../../../core/runtime/node/backend/src/tools/shellCommand');
    } catch {
      tool = null;
    }
    if (!tool || typeof tool.execute !== 'function') {
      ctx.query.setMessages(m => [...m, {
        role: 'error',
        content: 'shell 工具不可用',
        timestamp: Date.now()
      }]);
      return;
    }
    let res;
    let caught = null;
    try {
      res = await tool.execute({
        command
      }, {});
    } catch (err) {
      caught = err;
      res = {
        success: false,
        error: err && err.message
      };
    }
    if (res && res.success) {
      ctx.query.setMessages(m => [...m, {
        role: 'bash-output',
        content: res.output || '',
        timestamp: Date.now()
      }]);
    } else {
      // 红线：错误必须含真实原因 + 解决方向，绝不只是「命令执行失败」。
      let content;
      try {
        const {
          formatCliErrorLine
        } = require('../../cliErrorReporter');
        content = formatCliErrorLine(caught || res, {
          context: command,
          stderr: res && res.stderr
        });
      } catch {
        content = res && res.error || '命令执行失败（未能解析具体原因，请以 KHY_VERBOSE=1 重跑）';
      }
      ctx.query.setMessages(m => [...m, {
        role: 'error',
        content,
        timestamp: Date.now()
      }]);
    }
  }, [ctx.query]);

  // Run a `#`-prefixed line as a quick instruction-file add (Claude Code `#`
  // behaviour): append it to khy.md's `## Memories` section via the SAME path as
  // the classic REPL (`#`) and `/remember` — instructionFileService.appendQuickMemory —
  // so the `#` entry has ONE consistent target across both front-ends. (Structured
  // personal memories go through SaveMemory / the proactive capture pipeline.)
  // The content is injection-scanned before write. Nothing is sent to the model.
  const runMemory = ctx.React.useCallback(require('./appSubmitCallbacks').createRunMemory(() => ({
    query: ctx.query
  })), [ctx.query]);

  // ── Plan mode (stage 3) ────────────────────────────────────────────────
  // No-op renderer so planModeService.executePlanSteps (which is written for the
  // readline REPL and writes step progress straight to stdout via a
  // TaskPlanTracker) does not leak into ink's managed frame. Progress is
  // surfaced through the onStepStart/onStepResult callbacks into the transcript.
  const makeStubRenderer = () => ({
    TaskPlanTracker: function StubTracker() {
      return {
        addTask() {},
        render() {},
        start() {},
        complete() {},
        fail() {}
      };
    },
    printStepLine: () => {},
    printStepDetail: () => {}
  });
  const restorePermissionDefault = ctx.React.useCallback(() => {
    ctx.setPermissionMode('default');
    ctx.applyPermissionMode('default');
  }, []);

  // Run the approved plan step-by-step. Each step's start and result is pushed
  // to the transcript; the model runs inside planModeService (bypassing the
  // query bridge), so its streaming is suppressed and only final replies show.
  const executePlan = ctx.React.useCallback(require('./appPlanCallbacks').createExecutePlan(() => ({
    makeStubRenderer,
    query: ctx.query,
    restorePermissionDefault,
    setCurrentPlan: ctx.setCurrentPlan,
    setPlanGenText: ctx.setPlanGenText,
    setPlanPhase: ctx.setPlanPhase
  })), [ctx.query, restorePermissionDefault]);

  // Generate a plan from a plain request (driven on submit while in plan mode).
  const startPlan = ctx.React.useCallback(require('./appPlanCallbacks').createStartPlan(() => ({
    query: ctx.query,
    setCurrentPlan: ctx.setCurrentPlan,
    setPlanGenText: ctx.setPlanGenText,
    setPlanPhase: ctx.setPlanPhase
  })), [ctx.query]);

  // CC 对齐计划模式:真·循环里模型调 ExitPlanMode(plan) 后经 bridge 回调至此——把编号计划串
  // 解析成 steps 进 reviewing 复用既有 PlanApproval + 批准语法 + executePlan。解析不出步骤时
  // 兜底成单步(至少可批准执行),绝不因空计划把用户卡死。executePlanSteps 不依赖 planModeService
  // 的 reviewing 内部态(它自置 executing),故这里只驱动 UI 态即可,fail-soft 绝不崩 Ink。
  const handleLoopExitPlan = ctx.React.useCallback(p => {
    try {
      const planModeService = require('../../../../../core/runtime/node/backend/src/services/planModeService');
      const raw = p && typeof p.plan === 'string' ? p.plan : '';
      let plan = null;
      try {
        plan = planModeService.parsePlanFromResponse(raw);
      } catch {
        plan = null;
      }
      if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
        const desc = (raw.trim() || '按上述调研结论执行').slice(0, 100);
        plan = {
          steps: [{
            id: 1,
            description: desc,
            status: 'pending',
            stepType: 'flexible',
            blocks: [],
            blockedBy: []
          }]
        };
      }
      ctx.setPlanGenText('');
      ctx.setCurrentPlan(plan);
      ctx.setPlanPhase('reviewing');
    } catch {
      /* fail-soft:计划评审装配绝不崩 UI */
    }
  }, []);
  ctx.React.useEffect(() => {
    ctx.planExitRef.current = handleLoopExitPlan;
  }, [handleLoopExitPlan]);

  // Parse a submitted line as a plan-approval command (mirrors the readline
  // presentForApproval grammar). Empty/y → approve+execute; n → cancel;
  // skip/edit/add → mutate the plan and keep reviewing; ? → show examples.
  const handlePlanCommand = ctx.React.useCallback(require('./appPlanCallbacks').createHandlePlanCommand(() => ({
    currentPlan: ctx.currentPlan,
    executePlan,
    parseInt: ctx.parseInt,
    query: ctx.query,
    restorePermissionDefault,
    setCurrentPlan: ctx.setCurrentPlan,
    setPlanGenText: ctx.setPlanGenText,
    setPlanPhase: ctx.setPlanPhase
  })), [ctx.currentPlan, executePlan, ctx.query, restorePermissionDefault]);
  const handleSubmit = ctx.React.useCallback(require('./appSubmitCallbacks').createHandleSubmit(() => ({
    _submitModules: ctx._submitModules,
    handlePlanCommand,
    localMode: ctx.localMode,
    openModelPickerForVendor,
    pendingImageAttachments: ctx.pendingImageAttachments,
    pendingImages: ctx.pendingImages,
    permissionMode: ctx.permissionMode,
    planPhase: ctx.planPhase,
    query: ctx.query,
    runBash,
    runMemory,
    runRouted,
    setPendingImages: ctx.setPendingImages,
    startPlan
  })), [runBash, runMemory, runRouted, ctx.query, ctx.permissionMode, ctx.pendingImages, ctx.planPhase, handlePlanCommand, startPlan, ctx.localMode, openModelPickerForVendor]);
  const textInput = ctx.useVimInput({
    onSubmit: handleSubmit,
    enabled: ctx.vimEnabled,
    onModeChange: ctx.setVimMode,
    onChange: ctx.handleInputChange,
    mouseModule: ctx._mouse,
    onShellModeChange: active => {
      // Placeholder is resolved once per render; setShellMode forces a re-render
      // with the updated placeholder when shell mode toggles.
      ctx.setShellMode(active);
    }
  });
  const {
    value,
    offset
  } = textInput;

  // ── 补全菜单条目的「接受」单一口径（回车与鼠标点击共用）────────────────────
  // 2026-10-10 鼠标层接入时抽出：此前只有 Enter 分支内联这份逻辑，点击若另写一份
  // 必然漂移（菜单两种 kind 的分支不一样）。斜杠命令 → 清空输入并直接执行；
  // 文件/子命令 → 补全进缓冲区继续编辑（与 Tab 同语义）。
  const acceptCompletionItem = ctx.React.useCallback((comp, item, menuValue) => {
    if (!item) return;
    if (comp && comp.kind === 'slash') {
      textInput.setText('', 0);
      ctx.setDismissedFor(null);
      handleSubmit(item.value);
      return;
    }
    const {
      applyCompletion
    } = require('../hooks/useCompletions');
    const {
      text,
      offset: off
    } = applyCompletion(menuValue, comp, item);
    textInput.setText(text, off);
    ctx.setDismissedFor(null);
  }, [textInput, handleSubmit]);

  // ── /命令的参数面板(2026-10-10)───────────────────────────────────────────
  // 必须放在 handleSubmit/textInput **之后**：useCallback 的依赖数组在渲染时
  //  eager 求值，写在它们之前就是一次 TDZ，整个 Ink 树每次都挂（实测
  //  react-reconciler: Cannot access 'handleSubmit' before initialization）。
  // openParamPanel(cmd, restoreText) → 有规格就开面板、由调用方清空输入并返回
  // true（不清就会把 `/gateway` 留在框里，下一条命令接上去变成
  // `/gateway/instructions` —— 2026-10-10 PTY 实测到的形态）；无规格返回 false，
  // 调用方按今天的样子直接执行(逐字节回退)。Esc 返回时把 restoreText 放回输入框。
  const _paramRestoreRef = ctx.React.useRef('');
  const openParamPanel = ctx.React.useCallback((cmd, restoreText) => {
    let specs = [];
    try {
      specs = require('../commandParamSpecs').specsFor(cmd, process.env);
    } catch {
      specs = [];
    }
    if (!Array.isArray(specs) || specs.length === 0) return false;
    _paramRestoreRef.current = String(restoreText == null ? '' : restoreText);
    ctx.setParamPanel({
      cmd,
      specs
    });
    return true;
  }, []);
  const resolveParamPanel = ctx.React.useCallback(line => {
    ctx.setParamPanel(null);
    if (line && String(line).trim()) {
      // 组装行交回既有提交正门（handleSubmit → route()，与手敲同一条路）。
      _paramRestoreRef.current = '';
      handleSubmit(String(line).trim());
      return;
    }
    // Esc 返回：把原命令文本放回输入框（菜单随之重新弹出），不执行。
    const back = _paramRestoreRef.current;
    _paramRestoreRef.current = '';
    if (back) textInput.setText(back, back.length);
  }, [handleSubmit, textInput]);

  // ── Conversation+code rewind (double-ESC, Claude Code alignment) ───────
  // Declared here (after `textInput`) so the callbacks can reference it without
  // hitting a temporal-dead-zone error: a useCallback dependency array is read
  // eagerly during render, so referencing `textInput` above its `const`
  // declaration crashed the whole Ink mount on every startup.
  // Phase 1: rewind to the most recent user turn (no picker). Delegates the
  // model-history + code-restore work to the bridge's query.rewind(), then
  // truncates the UI transcript and reloads the recalled text into the box for
  // editing/resend. Fail-soft: a missing/empty target or a bridge that predates
  // rewind() just hints and leaves everything untouched.
  const performRewind = ctx.React.useCallback(require('./appSelectionCallbacks').createPerformRewind(() => ({
    query: ctx.query,
    rewindControl: ctx.rewindControl,
    showHint: ctx.showHint,
    textInput
  })), [ctx.query, textInput, ctx.showHint]);

  // Phase 2: open the RewindPicker so the user chooses *which* earlier user turn
  // to rewind to (not just the last). Builds the newest-first target list from
  // the single-source leaf; an empty history just hints. Selection routes back
  // through performRewind, so both phases share one rewind pipeline.
  const openRewindPicker = ctx.React.useCallback(() => {
    let targets = [];
    try {
      targets = ctx.rewindControl.listUserTargets(ctx.query.messages);
    } catch {
      targets = [];
    }
    if (!targets || targets.length === 0) {
      ctx.showHint('无可回溯的对话');
      return;
    }
    // One turn only → skip the overlay; Phase-1 semantics with no extra keystroke.
    if (targets.length === 1) {
      performRewind(targets[0]);
      return;
    }
    ctx.setRewindPicker({
      targets
    });
  }, [ctx.query, ctx.showHint, performRewind]);
  const resolveRewindPicker = ctx.React.useCallback((target, scope) => {
    ctx.setRewindPicker(null);
    if (target) {
      performRewind(target, scope);
    }
  }, [performRewind]);

  // ── Native /rollback checkpoint picker (parity repl.js:3951-3975) ──────────
  // List recent checkpoints via the SAME checkpointService the classic REPL uses,
  // shape them into RewindPicker targets, and on selection restore the chosen
  // checkpoint. Empty history → honest notice (no overlay).
  const openRollbackPicker = ctx.React.useCallback(() => {
    const cwd = process.env.KHYQUANT_CWD || process.cwd();
    let list = [];
    try {
      list = require('../../../../../core/runtime/node/backend/src/services/domain/workspace/workspace/checkpointService').listCheckpoints(cwd) || [];
    } catch {
      list = [];
    }
    if (!list.length) {
      ctx.query.setMessages(m => [...m, {
        role: 'notice',
        content: '没有可用的检查点。用 /checkpoint 手动保存，或等待 AI 对话自动保存。',
        timestamp: Date.now()
      }]);
      return;
    }
    const recent = list.slice(-10).reverse();
    const targets = recent.map(ck => {
      let when = '';
      try {
        when = new Date(ck.timestamp).toLocaleString();
      } catch {
        when = '';
      }
      return {
        id: ck.id,
        checkpointId: ck.id,
        preview: `${ck.id}  ${ck.mode}  ${when}  ${String(ck.message || '').slice(0, 40)}`
      };
    });
    ctx.setRollbackPicker({
      targets,
      cwd
    });
  }, [ctx.query]);
  const resolveRollbackPicker = ctx.React.useCallback(target => {
    ctx.setRollbackPicker(cur => {
      const cwd = cur && cur.cwd || process.env.KHYQUANT_CWD || process.cwd();
      if (target && target.id) {
        try {
          require('../../../../../core/runtime/node/backend/src/services/domain/workspace/workspace/checkpointService').restoreCheckpoint(cwd, target.id);
          ctx.query.setMessages(m => [...m, {
            role: 'notice',
            content: `已回滚到检查点: ${target.id}`,
            timestamp: Date.now()
          }]);
        } catch (e) {
          ctx.query.setMessages(m => [...m, {
            role: 'error',
            content: `回滚失败: ${e && e.message ? e.message : String(e)}`,
            timestamp: Date.now()
          }]);
        }
      }
      return null;
    });
  }, [ctx.query]);
  const completionRaw = ctx.useCompletions(value, offset);
  const completion = completionRaw.active && ctx.dismissedFor !== value ? completionRaw : {
    active: false,
    items: []
  };

  // Render-phase on purpose: a passive effect flushes after the next commit and
  // used to wipe an arrow navigation typed right after the keystroke (BUG-63).
  const _candKey = String(value) + '|' + String(offset);
  const _candKeyRef = ctx.React.useRef(_candKey);
  // 「这次高亮导航属于哪个候选表」——同包连按两键时导航先于 value 的那次渲染发生，
  // 按字节顺序它才是最新的意图，故该次 value 变更不得再把它顶回第一条(BUG-64)。
  const _navClaimRef = ctx.React.useRef('');
  if (_candKeyRef.current !== _candKey) {
    _candKeyRef.current = _candKey;
    if (_navClaimRef.current === _candKey) _navClaimRef.current = '';else if (ctx.selectedIndex !== 0) ctx.setSelectedIndex(0);
  }

  // Keep the footer truthful: refresh on mount, whenever the adapter reports new
  // status (model/window resolved asynchronously after gateway init), and once a
  // turn settles to idle/done (the active model + real context window are
  // guaranteed resolved by then). Cheap — it only reads getters.
  const _querySettled = ctx.query.status === 'idle' || ctx.query.status === 'done';
  ctx.React.useEffect(() => {
    ctx.refreshFooter();
    // turnFailureAt 是「本回合失败过」的信号（query bridge 在失败结算时递增）。
    // 失败路径上 adapterInfo 与 status 都可能不变，仅靠原有依赖会让页脚停在
    // 失败前的乐观值 —— 那正是「页脚说 agnes、报错说 windsurf」得以长期存在的条件。
  }, [ctx.refreshFooter, ctx.query.adapterInfo, _querySettled, ctx.query.turnFailureAt]);

  // The gateway warms its per-model context-window cache asynchronously right
  // after init, and no adapter/turn event fires when that cache fills. A pair of
  // one-shot delayed refreshes lets the footer pick up the real window at
  // startup instead of staying frozen at the 128k default until the first turn.
  ctx.React.useEffect(() => {
    const timers = [3000, 10000].map(ms => setTimeout(() => ctx.refreshFooter(), ms));
    return () => {
      for (const t of timers) {
        clearTimeout(t);
      }
    };
  }, [ctx.refreshFooter]);
  const busy = ctx.query.status !== 'idle' && ctx.query.status !== 'done';
  // True while a user-selection overlay owns the screen (AskUserQuestion /
  // permission prompt / model picker / form flow). Used to freeze the ambient
  // spinner: its 80ms tick otherwise repaints the whole live region ~12x/second
  // underneath the overlay, which the terminal shows as flicker. A "thinking"
  // spinner is also misleading here — we are blocked waiting for the user, not
  // computing. The spinner returns automatically once the choice resolves.
  const awaitingUserChoice = !!ctx.query.controlRequest || !!ctx.modelPicker || !!ctx.formFlow || ctx.khyosOpen || !!ctx.paramPanel;

  // ── Resize handling (缩放时的线条残留) ──────────────────────────────────
  // On terminal resize/zoom the emulator reflows wrapped lines, but two things
  // go stale: (1) our terminal-capability cache still holds the PRE-resize
  // columns/rows — `invalidateCache()` existed for exactly this but was never
  // wired to the resize event, so capability-gated layout kept using old sizes;
  // (2) the live region needs a clean repaint at the new width. We debounce so a
  // drag-resize fires this once on settle rather than on every reflow tick, then
  // refresh the cache and nudge a re-render so the live region is laid out
  // against the correct, freshly-read dimensions.
  //
  // NOTE: Ink's own incremental eraser keys off LOGICAL line count, not visual
  // rows after reflow, so a perfectly residue-free repaint would require Ink's
  // internal overflow branch — unreachable from outside the package (its
  // instance is walled off by the `exports` map) without forking the dependency.
  // This handler is the safe mitigation that does not risk transcript
  // duplication or breaking an in-flight stream.
  return {
    state: {
      openModelPicker: openModelPicker,
      resolveModelPicker: resolveModelPicker,
      resolveFormFlow: resolveFormFlow,
      handleFlag: handleFlag,
      handlePlanCommand: handlePlanCommand,
      textInput: textInput,
      value: value,
      offset: offset,
      acceptCompletionItem: acceptCompletionItem,
      openParamPanel: openParamPanel,
      resolveParamPanel: resolveParamPanel,
      openRewindPicker: openRewindPicker,
      resolveRewindPicker: resolveRewindPicker,
      resolveRollbackPicker: resolveRollbackPicker,
      completion: completion,
      _navClaimRef: _navClaimRef,
      busy: busy,
      awaitingUserChoice: awaitingUserChoice
    }
  };
}

module.exports = { useAppCommands };
