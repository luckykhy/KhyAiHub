"use strict";
// Same rule as App.js: mouse-mode bytes bypass the command-output sink patch.
function _writeTerminalBytes(bytes) {
  try {
    if (process.stdout && process.stdout.isTTY) {
      require('fs').writeSync(1, bytes);
      return;
    }
  } catch { /* fall through */ }
  try { process.stdout.write(bytes); } catch { /* terminal already gone */ }
}
function useAppSessionState(ctx) {
  const [footer, setFooter] = ctx.React.useState({});
  // 启动横幅的「更新时间 + 来源」行。由 mount 后的一次性 effect 异步取回，
  // 渲染路径绝不碰 git：同步 spawn 会把 Ink 事件循环堵死（卡死根因）。
  const [bannerUpdateLine, setBannerUpdateLine] = ctx.React.useState('');
  ctx.React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const coordinator = require('../../../../../core/runtime/node/backend/src/services/updateCoordinator');
        const line = coordinator.formatProvenance(await coordinator.getSourceProvenanceAsync());
        if (!cancelled) setBannerUpdateLine(line);
      } catch {
        /* 探测不可用时不展示更新行，横幅整行省略而非卡死 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const _queryStatusRef = ctx.React.useRef(ctx.query.status);
  _queryStatusRef.current = ctx.query.status;

  // CC 对齐:页脚 `◎ /goal active (Nm)` 指示器状态。读活动持久目标 + 纯叶子 formatGoalElapsed
  // 算已持续时长标签。goalStore.getActiveGoal 走文件(非缓存),故不在每帧读——由下方一个低频
  // (30s)心跳 + 目标设定/清除后的显式刷新驱动(分钟级粒度足够)。异常/无目标 → null → 不渲。
  const [goalActive, setGoalActive] = ctx.React.useState(null);
  // Status mirror for the goal poll short-circuit below. Read through a ref so
  // refreshGoalActive keeps its [] dependency list — putting query.status in
  // the deps would tear down and rebuild the 30s interval on every status
  // change. Render-time ref assignment (same pattern as _sidebarVisibleRef).
  const _goalStatusRef = ctx.React.useRef(null);
  _goalStatusRef.current = ctx.query.status;
  // Lets the FIRST call (mount) through the short-circuit unconditionally so
  // the initial indicator state is always read.
  const _goalFirstReadRef = ctx.React.useRef(true);
  const refreshGoalActive = ctx.React.useCallback(() => {
    // Low-power short-circuit: the 30s poll skips the goalStore file IO when
    // the sidebar/rail is hidden AND no turn is active (idle/done/unset — the
    // same activity predicate as the busy heartbeat). The mount-time call
    // always proceeds (first-read latch) so the initial state stays correct.
    if (!_goalFirstReadRef.current) {
      const _st = _goalStatusRef.current;
      const _active = !!(_st && _st !== 'idle' && _st !== 'done');
      if (_sidebarVisibleRef.current === false && !_active) {
        return;
      }
    }
    _goalFirstReadRef.current = false;
    try {
      const goal = require('../../../../../core/runtime/node/backend/src/services/goalStore').getActiveGoal(process.cwd());
      if (!goal || !goal.text) {
        setGoalActive(g => g == null ? g : null);
        return;
      }
      const label = require('../../../../../core/runtime/node/backend/src/services/goalKickoff').formatGoalElapsed(goal.createdAt, Date.now());
      setGoalActive(g => g && g.elapsedLabel === label && g.id === goal.id ? g : {
        id: goal.id,
        elapsedLabel: label
      });
    } catch {
      setGoalActive(g => g == null ? g : null);
    }
  }, []);
  // 挂载即读一次,并每 30s 刷新一次已持续时长(分钟级粒度,低频足够,idle 时也保持推进)。
  ctx.React.useEffect(() => {
    refreshGoalActive();
    const id = setInterval(refreshGoalActive, 30000);
    return () => clearInterval(id);
  }, [refreshGoalActive]);

  // LAN collaboration bridge status, surfaced PERSISTENTLY in the footer so the
  // pairing URL / PIN / live client count never scroll away after the one-shot
  // startup banner (the banner lands in scrollback and is buried once a turn
  // streams). Lazy-initialized from the snapshot, then kept live by subscribing
  // to bridge events (connect/disconnect/presence/rename). Opt out with
  // KHY_BRIDGE_FOOTER=0. Renders nothing when no bridge is running.
  // PERFORMANCE: bridgeServer.getStatusSnapshot() is synchronous and includes
  // JSON.parse of config files. Moved from useState initializer (blocks first
  // paint) to a lazy ref populated on first mount effect tick (post-paint).
  const bridgeFooterOff = String(process.env.KHY_BRIDGE_FOOTER ?? '').trim().toLowerCase() === '0';
  const [bridgeStatus, setBridgeStatus] = ctx.React.useState(null);
  const _bridgeStatusRef = ctx.React.useRef(null);
  ctx.React.useEffect(() => {
    if (bridgeFooterOff) {
      return undefined;
    }
    let bridge;
    try {
      bridge = require('../../../../../core/runtime/node/backend/src/bridge/bridgeServer');
    } catch {
      return undefined;
    }
    // Lazy populate: deferred to post-paint so it never blocks first frame.
    if (!_bridgeStatusRef.current) {
      try {
        _bridgeStatusRef.current = bridge.getStatusSnapshot();
      } catch {}
      setBridgeStatus(_bridgeStatusRef.current);
    }
    const refresh = () => {
      try {
        _bridgeStatusRef.current = bridge.getStatusSnapshot();
      } catch {}
      setBridgeStatus(_bridgeStatusRef.current);
    };
    refresh(); // reconcile against the live server once mounted
    let unsubscribe = null;
    try {
      unsubscribe = bridge.onBridgeEvent ? bridge.onBridgeEvent(refresh) : null;
    } catch {}
    return () => {
      try {
        if (unsubscribe) {
          unsubscribe();
        }
      } catch {
        /* ignore */
      }
    };
  }, [bridgeFooterOff]);

  // 自维护顾问 · 外部编辑器监视器(§3):当会话 cwd 位于某 khy monorepo 内,监视 khy 源码
  // 被外部编辑器(VS Code/vim 等)直改,主动向人(notice)与 AI(下一轮 btw 注记)反馈。
  // 非 khy 工程 / 门控关 → start 直接 no-op。挂载起、卸载停。fail-open,绝不影响会话。
  ctx.React.useEffect(() => {
    let watcher = null;
    try {
      const svc = require('../../../../../core/runtime/node/backend/src/services/selfEditAdvisoryService');
      watcher = require('../../../../../core/runtime/node/backend/src/services/selfEditWatcher');
      const root = svc.detectKhyRepoRoot(process.env.KHYQUANT_CWD || process.cwd());
      if (!root) {
        return undefined;
      } // 非 khy monorepo → 不监视
      watcher.start({
        root,
        onAdvisory: adv => {
          if (!adv) {
            return;
          }
          // 人面:notice 追加(闲时可见)。
          try {
            if (adv.humanLine) {
              ctx.query.setMessages(m => [...m, {
                role: 'notice',
                content: adv.humanLine,
                timestamp: Date.now()
              }]);
            }
          } catch {
            /* best-effort */
          }
          // AI 下一轮:btw 注记(提交时 mergeHints 排空)。
          try {
            if (adv.aiNote) {
              require('../../../../../core/runtime/node/backend/src/services/domain/session/conversation/btwNoteQueue').enqueue(adv.aiNote);
            }
          } catch {
            /* best-effort */
          }
        }
      });
    } catch {
      /* watcher is best-effort; never disturbs the session */
    }
    return () => {
      try {
        if (watcher) {
          watcher.stop();
        }
      } catch {
        /* ignore */
      }
    };
  }, []);

  // Recompute the footer from LIVE sources (active adapter + ai.js getters),
  // not mount-time defaults. Two real bugs this fixes: (1) getContextLimit() was
  // called with NO model hint, so it couldn't resolve the active model's real
  // window and fell back to a generic 128k; we now pass the active model so the
  // gateway/static table reports the true window. (2) The footer was loaded once
  // on mount, before the gateway had async-resolved the model — so it froze at
  // the unresolved defaults; refreshFooter is re-run on adapter changes, on turn
  // settle, and after a model switch so model/effort/context stay truthful.
  const refreshFooter = ctx.React.useCallback(require('./appSubmitCallbacks').createRefreshFooter(() => ({
    UNKNOWN_MODEL_CONTEXT_WINDOW: ctx.UNKNOWN_MODEL_CONTEXT_WINDOW,
    _footerRouteMismatch: ctx._footerRouteMismatch,
    _resolveFooterFromActive: ctx._resolveFooterFromActive,
    footersEqual: ctx.footersEqual,
    setFooter
  })), []);
  // Initial badge reflects the REAL booted permission mode (KHY_PERMISSION_MODE,
  // normalized by toolCalling) so the displayed mode never lies about the actual
  // tool-gating. Lazy + guarded: falls back to 'default' if toolCalling is
  // unavailable. getPermissionMode() returns the same vocabulary as
  // PERMISSION_MODES, so no extra normalization is needed here.
  const [permissionMode, setPermissionMode] = ctx.React.useState('default');
  const _permissionModeRef = ctx.React.useRef('default');
  // Lazy-resolve the real permission mode post-paint: toolCalling require +
  // getPermissionMode() involve filesystem IO and would block the synchronous
  // render path during initial mount.
  ctx.React.useEffect(() => {
    try {
      const tc = require('../../../../../core/runtime/node/backend/src/services/toolCalling');
      const mode = tc.getPermissionMode ? tc.getPermissionMode() : 'default';
      _permissionModeRef.current = mode;
      setPermissionMode(mode);
    } catch {
      /* default is fine */
    }
    // Load recent models for the picker
    try {
      const store = require('../../../../../core/runtime/node/backend/src/services/gateway/recentModelsStore');
      setRecentModels(store.readRecentModels());
    } catch {
      /* store unavailable */
    }
    // Connect unified UI bridge to App overlay setters.
    // Payload must only contain identifiers actually declared in this scope —
    // the former phantom `setPermissionRequest` key (no such state exists here)
    // threw a ReferenceError on EVERY mount, swallowed by this try/catch, so
    // setAppRefs never ran and every confirm/list/form silently degraded to the
    // stdin fallbacks (BUG-010). Confirm is intentionally NOT wired: the native
    // PermissionsPrompt consumes the unified-protocol request shape
    // (request.tool_name/request.input), not uiBridge's {toolName,action,risk};
    // bridging those shapes is a separate piece of work. uiBridge.showConfirmNative
    // detects the absent setter and falls back explicitly — behavior unchanged.
    try {
      const bridge = require('../uiBridge');
      bridge.setAppRefs({
        setModelPicker,
        setFormFlow
      });
    } catch {
      /* bridge unavailable */
    }
  }, []);
  const [selectedIndex, setSelectedIndex] = ctx.React.useState(0);
  // 补全菜单的「第几页」不是状态而是派生值：`_completionPage = floor(selectedIndex / 页大小)`
  // （见下方 chrome 账本）。曾另存一份 `completionPage` 并靠键盘处理同步，闭包读旧索引
  // 会让它和高亮脱钩 —— 同一份事实存两处就是 BUG-61 的成因。
  const [showHelp, setShowHelp] = ctx.React.useState(false);
  const [messageCenterOpen, setMessageCenterOpen] = ctx.React.useState(false);
  const [messageCenterSnapshot, setMessageCenterSnapshot] = ctx.React.useState(null);
  const [messageCenterView, setMessageCenterView] = ctx.React.useState('sessions');
  const [messageCenterSearch, setMessageCenterSearch] = ctx.React.useState('');
  const [messageCenterSearching, setMessageCenterSearching] = ctx.React.useState(false);
  const [messageCenterScroll, setMessageCenterScroll] = ctx.React.useState(0);
  const [messageCenterComposer, setMessageCenterComposer] = ctx.React.useState('');
  const [messageCenterStatus, setMessageCenterStatus] = ctx.React.useState('');
  const messageCenterProviderRef = ctx.React.useRef(null);
  ctx.React.useEffect(() => {
    let active = true;
    let provider = null;
    try {
      const {
        createMessageCenterProvider,
        isMessageCenterEnabled
      } = require('../messageCenterProvider');
      if (!isMessageCenterEnabled()) return;
      provider = createMessageCenterProvider({
        deviceId: `legacy-${process.pid}`,
        onChange: snapshot => {
          if (!active) return;
          setMessageCenterSnapshot(snapshot);
          const event = snapshot.lastEvent;
          if (event && event.type === 'message.created' && event.payload && event.payload.message) {
            const message = event.payload.message;
            const preview = String(message.body_text || '').replace(/\s+/g, ' ').slice(0, 120);
            ctx.query.setMessages(prev => [...prev, {
              id: Date.now(),
              timestamp: Date.now(),
              role: 'notice',
              content: `Message from @${message.sender_name || message.sender_id || 'Khy'}: ${preview} (Ctrl+X 打开消息中心)`
            }]);
          }
        }
      });
      messageCenterProviderRef.current = provider;
      provider.start();
    } catch (error) {
      setMessageCenterStatus(error.message || String(error));
    }
    return () => {
      active = false;
      if (provider) provider.stop();
      messageCenterProviderRef.current = null;
    };
  }, []);
  // Ctrl+R reverse-incremental history search (CC parity). null = inactive;
  // active = { query, matches, index, current } as returned by the pure leaf
  // historyReverseSearch. The overlay is a thin read-only renderer; all decision
  // logic lives in the leaf. Gated by KHY_HISTORY_REVERSE_SEARCH (default on).
  const [revSearch, setRevSearch] = ctx.React.useState(null);
  const [dismissedFor, setDismissedFor] = ctx.React.useState(null);
  const [expanded, setExpanded] = ctx.React.useState(false);
  // 逐条展开的思维链 key 集合(`transcriptLines` 的 folds 锚点给的 `${msgKey}:${segIdx}`)。
  // 与 `expanded`(Ctrl+O 全局展开)**互不干涉**:全局态展开一切,这里只放开点中的那一条。
  // 只存 key、不存内容 —— 内容由投影函数从 messages 现算,展开态因此不可能与正文漂移。
  const [expandedThinking, setExpandedThinking] = ctx.React.useState(() => new Set());
  // 逐条展开的**工具摘要** key 集合(`transcriptLines` folds 的 `kind:'overflow'` 锚点)。
  // 摘要被裁成 `…` 时那一行可点,展开态换成不裁剪的同一份摘要真源 —— 与
  // expandedThinking 完全同构(只存 key、内容现算),两条互不干涉。
  const [expandedOverflow, setExpandedOverflow] = ctx.React.useState(() => new Set());
  // 逐条展开的**决策行** key 集合(T-048 项2,folds 的 `kind:'decision'` 锚点,门控
  // KHY_DECISION_LINE_EXPAND 默认开):被裁的决定行可点,展开态换成数据层透传的完整
  // input(argFull,缩进多行)。与上面两条同构(只存 key、内容现算),三条互不干涉。
  const [expandedDecision, setExpandedDecision] = ctx.React.useState(() => new Set());
  // T-048 项3:被悬浮的行下标(只驱动**被 hover 那一行**的 Viewport props)。
  const [hoveredLine, setHoveredLine] = ctx.React.useState(null);
  // A committed <Static> row cannot re-render, so its Ctrl+O detail lives in the
  // removable live region. null = folded; an expansion view model = open.
  const [committedExpansion, setCommittedExpansion] = ctx.React.useState(null);
  // Any transcript mutation makes the temporary detail stale (new turn, clear,
  // resume, rewind). Clear it through one identity-based rule instead of wiring
  // every command path separately.
  ctx.React.useEffect(() => {
    setCommittedExpansion(null);
    // 同一判据管住逐条展开的 key:锚点 key 用的是消息在数组里的**下标**(`i{mi}:段号`
    // —— TUI 的 messages 不带 uuid),而 clear/resume/rewind 会让下标整体位移。
    // 位移后旧 key 会指到**另一条**思考上,正是「点这条展开那条」。清空 = 宁可收起,
    // 不可错展开。代价:新一轮 commit 会把你上一轮点开的收回去,这是有意的。
    setExpandedThinking(prev => prev.size === 0 ? prev : new Set());
    // T-048:决策行展开键(同为消息下标 key)与悬浮行下标走同一条判据 —— messages
    // 位移后旧 key/旧行号会指到别条上,一并清空(宁可收起/无高亮,不可错展开)。
    setExpandedDecision(prev => prev.size === 0 ? prev : new Set());
    setHoveredLine(prev => prev === null ? prev : null);
  }, [ctx.query.messages]);
  // 流式思考合成 key 的清空点。上面那条 effect 的 dep 是 `query.messages`,而中断 /
  // 报错收尾的那一轮**不产生新 message**(useQueryBridge 的 interrupt 路径只
  // `setStreamingBoth(null)`)⇒ 合成 key 残留 ⇒ 下一轮流式思考一出现就是展开态。
  // 这里改守「本段思考由空转非空的那一跳」:只在跳变帧检查并清,跳变之外每帧都是
  // 两次布尔读取,不触发 setState(否则点完展开会被下一个 chunk 立刻收起)。
  ctx.React.useEffect(() => {
    const live = !!(ctx.query.streaming && ctx.query.streaming.thinking);
    if (live === _streamThinkingSeenRef.current) {
      return;
    }
    _streamThinkingSeenRef.current = live;
    if (!live) {
      // 段已空 ⇒ 思考块本帧不渲染 ⇒ 此刻收 key 零视觉代价,而且必须在下一段思考
      // 出现前收完。旧实现在非空那一跳才收,而 render 先于 effect,于是被中断轮次
      // 残留的 key 会让下一轮第一帧仍按展开态渲染(闪一帧)。
      setExpandedThinking(prev => prev.has(ctx._STREAM_THINKING_KEY) ? new Set([...prev].filter(k => k !== ctx._STREAM_THINKING_KEY)) : prev);
      return;
    }
    // 兜底:空帧从未渲染过(首轮就直接有思考)时上面收不到,这里补收。key 已不在 ⇒
    // 返回 prev,React bail out,零重渲。
    setExpandedThinking(prev => prev.has(ctx._STREAM_THINKING_KEY) ? new Set([...prev].filter(k => k !== ctx._STREAM_THINKING_KEY)) : prev);
  }, [ctx.query.streaming]);
  // Ctrl+T (CC app:toggleTodos) toggles the task checklist panel's visibility.
  // When hidden, the coordination block forces zero task lines so the live region
  // shrinks and StreamingBlock reclaims the rows.
  const [tasksHidden, setTasksHidden] = ctx.React.useState(false);
  // 网关探测状态折叠（默认折叠，按 Ctrl+G 展开/收起）。检测到不可用通道时
  // buildGatewayModelChoices 会推送多条 notice（检测进度、隐藏数量、
  // 各通道详情、首选通道不可用），折叠为单条摘要减少视觉噪音。
  const [gatewayCollapsed, setGatewayCollapsed] = ctx.React.useState(true);
  // 测量反馈钳制(KHY_LIVE_HEIGHT_CLAMP 默认开):额外叠加到前馈 reserve 的行数,由 ink 实测
  // 的上一帧 live 高度驱动(见下方 useLayoutEffect)。一轮内单调非降,轮次边界复位 0。
  const [extraReserve, setExtraReserve] = ctx.React.useState(0);
  const _extraTurnKey = ctx.React.useRef(null);
  // When false, the live UI region is unmounted and ink's input is released so
  // an interactive command handler (e.g. inquirer-driven `/model`) can own the
  // terminal. Restored to true once the handler resolves.
  const [inputActive, setInputActive] = ctx.React.useState(true);
  // Pass through gateway progress events — they already use the correct
  // differentiated format (kind: stage | count | pulse).
  const progressFromGateway = ctx.React.useCallback(p => p, []);

  // Gateway progress bar state — shown while buildGatewayModelChoices /
  // buildVendorModelChoices is probing adapters, cleared once the picker mounts.
  const [gatewayProgress, setGatewayProgress] = ctx.React.useState(null);

  // Native model selection overlay (replaces inquirer-driven `/model`). When set
  // to { choices, defaultValue } the ModelPicker is mounted and owns input.
  const [modelPicker, setModelPicker] = ctx.React.useState(null);
  // Recent models for the picker (persisted via recentModelsStore).
  const [recentModels, setRecentModels] = ctx.React.useState([]);
  // Deferred gateway probe notice for /model. Pushing static (transcript) output
  // right before mounting the picker made ink write static lines AND grow the
  // live region in the same frame; past the terminal height this desyncs
  // log-update's previousLineCount (same scroll-desync family as the bug
  // documented in tui/topicBar.js), leaving a stale duplicated PromptFrame
  // behind. So the notice is stashed here and flushed when the picker closes.
  const pendingGatewayNoticeRef = ctx.React.useRef(null);
  // Native rewind-target overlay (Phase 2 of the double-ESC 回溯). When set to
  // { targets } the RewindPicker is mounted and owns input; selecting a row runs
  // the same performRewind pipeline Phase 1 uses.
  const [rewindPicker, setRewindPicker] = ctx.React.useState(null);
  // Native /rollback checkpoint picker (classic-REPL parity repl.js:3951-3975).
  // When set to { targets, cwd } a RewindPicker is reused to choose a checkpoint;
  // selecting a row restores it via checkpointService. Distinct from rewindPicker
  // (conversation rewind) so the two pipelines never conflate.
  const [rollbackPicker, setRollbackPicker] = ctx.React.useState(null);
  // Native sequential-form overlay (replaces inquirer-driven `/login`,
  // `/register`, `/passwd`). When set to { fields, title, resolve } the FormFlow
  // is mounted and owns input; `resolve` is the pending promise resolver.
  const [formFlow, setFormFlow] = ctx.React.useState(null);
  // KHY OS kernel terminal overlay (/khyos). When true the KhyOsView is mounted
  // and owns input: it boots a KhyOsRunner under QEMU and bridges the bare-metal
  // kernel's serial console. Esc returns to the AI chat.
  const [khyosOpen, setKhyosOpen] = ctx.React.useState(false);
  // 会话拓扑「森林」只读面板(/topology view·学自 Stello「把线性对话炸开成一张网」)。
  // 设为 { forest, currentId, degraded } 时挂 TopologyPanel 覆盖层;Esc/Enter 关闭。
  // 只读、不拥有导航,故主 useInput 仅在面板挂载时拦 Esc/Enter 关闭即可(无双重处理)。
  const [topologyView, setTopologyView] = ctx.React.useState(null);
  // /命令的参数面板(2026-10-10):{ cmd, specs, resolve }。挂载期间自管 useInput,
  // App 顶层 yield(与 formFlow 同档,见 regionLayout.OWNING_OVERLAYS)。
  const [paramPanel, setParamPanel] = ctx.React.useState(null);
  // Transient affordance line ("再按一次 Ctrl-C 退出" / "Esc again to clear"),
  // mirroring Claude Code's double-press hints.
  const [hint, setHint] = ctx.React.useState('');
  // Images attached to the next turn (Ctrl+V from clipboard). Stable UI ids
  // allow deleting one item without disturbing the remaining image payloads.
  const [pendingImages, setPendingImages] = ctx.React.useState([]);
  const pendingImageIdRef = ctx.React.useRef(0);
  // Local mode toggle (/local). When true, turns skip the AI model and are
  // handled by the Tier 1 + Tier 2 local brain (forceLocal) — same semantics as
  // the classic REPL's _localMode. Threaded into query.submit as `forceLocal`.
  const [localMode, setLocalMode] = ctx.React.useState(false);
  // Fast mode toggle (/fast). On → disable extended thinking + effort 'low' for
  // quicker responses; off → restore the thinking/effort captured at enable
  // time. fastSavedRef holds the pre-fast settings so the toggle is reversible.
  const [fastMode, setFastMode] = ctx.React.useState(false);
  const fastSavedRef = ctx.React.useRef(null);
  // Auto-RedPass toggle. When on, if the model refuses a request, automatically
  // switch to RedPass mode and retry with adversarial prompts.
  const [autoRedPass, setAutoRedPass] = ctx.React.useState(false);
  // Voice mode toggle (/voice). Mirrors the persisted voiceService flag; when on
  // the query bridge speaks each assistant reply via TTS. State here only drives
  // the footer badge — the persisted setting is the single source of truth.
  const [voiceMode, setVoiceMode] = ctx.React.useState(false);
  // Vim modal editing toggle (/vim). When true the prompt uses useVimInput.
  const [vimEnabled, setVimEnabled] = ctx.React.useState(false);
  // Current vim mode ('INSERT' | 'NORMAL'), surfaced for the indicator + caret.
  const [vimMode, setVimMode] = ctx.React.useState('INSERT');
  // Plan-mode workflow (Shift+Tab→plan or /plan). planPhase:
  //   null         — not in a plan flow (cosmetic 'plan' permission may still be set)
  //   'generating' — enterPlanMode() streaming a plan from the model
  //   'reviewing'  — plan rendered, awaiting approval grammar via the text input
  //   'executing'  — executePlanSteps() running the approved steps
  const [planPhase, setPlanPhase] = ctx.React.useState(null);
  const [currentPlan, setCurrentPlan] = ctx.React.useState(null);
  const [planGenText, setPlanGenText] = ctx.React.useState('');
  // Shell peek panel (块4 SUBVIEW): opened with ↓ while a turn is executing to
  // inspect the current/recent tool's output; ← returns to the main flow, ↑/↓
  // scroll within it. `shellScroll` is the line offset into the tool output.
  const [shellViewOpen, setShellViewOpen] = ctx.React.useState(false);
  const [shellScroll, setShellScroll] = ctx.React.useState(0);
  // Shell mode (gated KHY_PROMPT_SHELL_MODE): true when the input text starts
  // with `!`. Drives the placeholder swap to "Run a command…" and the visual
  // indicator. Off → shellMode stays false → byte-identical legacy placeholder.
  const [shellMode, setShellMode] = ctx.React.useState(false);
  // ── 启动板块（[DESIGN-ARCH-115]）─────────────────────────────────────────
  // 本组件**不持有**启动状态，只订阅 `cli/startupBeats` 的模块级单例。
  // 三条硬规则（[DESIGN-ARCH-115] §4.2）：
  //   1. 完成信号必须是本拍自己的 resolve —— 禁止引用其它功能的副作用。
  //      （历史病 D1：曾用 banner 的 git 来源探测 `bannerUpdateLine` 当「会话就绪」
  //       的信号，于是一个与启动无关的探测决定了启动时长，起步就固定 1.9s。）
  //   2. 就绪 = 最后一拍完成；超时只用于**降级并告知**，绝不用来判定完成。
  //   3. 状态单调推进，不回退。
  const beats = ctx.startupBeats.beats;

  // 预热起点（**兜底**，不是主来源）：env / auth / workspace / session 四拍的真实工作
  // 全部发生在 Ink 挂载**之前**，所以现在由真实工作点上报 ——
  //   env/auth/session  → bin/khy.js 的引导各阶段
  //   workspace         → replSession 的信任闸门之后
  // 这里保留 preload 是 liveness 保证：这四拍结构上不可能在 Ink 之后才完成，
  // 万一某条分支漏报，首帧仍显示 ✓ 而不是让用户看着已完成的工作转圈。
  // preload 幂等（已终态的拍跳过），StrictMode 双渲染安全。
  const _bootPrimedRef = ctx.React.useRef(false);
  if (!_bootPrimedRef.current) {
    _bootPrimedRef.current = true;
    beats.preload(['env', 'auth', 'workspace', 'session']);
  }
  const [_bootComplete, setBootComplete] = ctx.React.useState(() => beats.isReady());
  ctx.React.useEffect(() => beats.subscribe(() => setBootComplete(beats.isReady())), [beats]);

  // 拍 3 `render`：Ink 首帧 commit 之后才算渲染就绪（effect 在 commit 后跑）。
  ctx.React.useEffect(() => {
    beats.done('render');
  }, [beats]);

  // ── 首帧后分帧填充任务面板/侧栏（[DESIGN-PERF-007] B4）─────────────────────────
  // _readMergedTaskLines（taskStore.snapshot 扫盘，历史 profile 占一帧 45%）与
  // buildSidebar* 四连调原本每帧同步跑在 render 体内 —— App 首帧（冷机 10s+，主线程
  // 被占死、BootScreen spinner 拿不到调度）与启动屏期都在白付这笔钱，而那两段里任务
  // 面板/侧栏根本不显示。改为：启动就绪（_bootComplete）后的下一个事件循环分帧填充
  // 一次，此后每帧照旧（TTL memo / streaming 依赖语义不变）。首帧到填充帧之间面板
  // 数据为空 —— chrome 行数会二次变化，帧账比对走 KHY_DIAG_H。
  const [_panelsFilled, setPanelsFilled] = ctx.React.useState(false);
  ctx.React.useEffect(() => {
    if (_panelsFilled || !_bootComplete) return undefined;
    const id = setImmediate(() => setPanelsFilled(true));
    return () => clearImmediate(id);
  }, [_panelsFilled, _bootComplete]);

  // 拍 5 `gateway`：真实完成信号 = 页脚解析出活动模型（refreshFooter 在 mount 时即执行，
  // 网关就绪才会写出 footer.model），或 query bridge 离开初始 idle。
  // ⚠️ 不能用 `query.status !== 'idle'` 单独判定：无 turn 时它会一直停在 'idle'，
  //    那会让启动**永久挂起** —— 旧实现正是靠 1.5s 超时兜底才没暴露这个问题。
  ctx.React.useEffect(() => {
    const g = beats.get('gateway');
    if (!g || g.status === 'done') return;
    if (ctx.query.status !== 'idle' || footer && footer.model) {
      beats.done('gateway');
    }
  }, [beats, ctx.query.status, footer]);

  // 降级看门狗 —— 全模块**唯一**允许的超时用法，且它走 fail()（可见的降级）而非 done()。
  // 理由：网关不可达本就不阻断启动（TUI 首条消息才会提示 401/429），
  // 所以等不到确认就该降级继续，而不是假装就绪、更不是无限等待。
  ctx.React.useEffect(() => {
    const id = setTimeout(() => {
      const g = beats.get('gateway');
      if (g && g.status !== 'done') {
        beats.fail('gateway', '网关未就绪，已降级启动');
      }
    }, ctx.GATEWAY_DEGRADE_MS);
    return () => clearTimeout(id);
  }, [beats]);
  // 主内容视口滚动偏移(页面内滚动,不带动输入框)。
  // 消息区(committed + streaming)在固定高度视口内滚动,PromptFrame 始终钉在底部。
  // 主内容视口滚动偏移。**初值 null = 贴底**(见 Viewport.js 的 resolveViewportOffset):
  // 转录默认停在最新一条,新内容进来继续跟随;用户一旦往上滚就变成具体数字,
  // 再滚回最底自动回写 null 恢复跟随。
  const [mainViewportScroll, setMainViewportScroll] = ctx.React.useState(null);
  const _mainViewportScrollRef = ctx.React.useRef(0);
  // 视口几何:高度 + 内容总行数(供键盘滚动 handler 读取,避免每次 render 重算)。
  const _viewportHeightRef = ctx.React.useRef(10);
  const _viewportTotalLinesRef = ctx.React.useRef(0);
  // 补全框一页画几条(高度预算的函数,见 `_viewportHeight` 的 completionH 分支)。
  // 键盘翻页必须用同一个数,否则矮屏上「下一页」会翻到框外(BUG-60 高度分支)。
  const _completionPerPageRef = ctx.React.useRef(10);
  // 补全框的行预算 —— `_viewportHeight` 的账本在 IIFE 内算出 `_cmBudget`,但
  // PreviewLayout 分支(宽终端 >=122 列)也要用它,而那个分支在 IIFE **之后**。
  // 故经 ref 外传(与 `_viewportHeightRef` 同一手法),两个布局分支拿到同一份预算:
  // 窄屏整框让位(`frameFits` false)时宽屏也一致,不会一边画一边不画。
  const _completionMaxRowsRef = ctx.React.useRef(0);
  // ── 应用内自绘选择(§4.2 第二层)────────────────────────────────────────────
  // 选区形状与操作 API 的**真源是 `selection.js`**,不要自己发明:
  //   形状   `{anchor:{line,col}, head:{line,col}, dragging}` —— anchor = 按下点(不动),
  //          head = 当前指针点(拖动时变)。
  //   操作   `beginSelection(sel, line, col)` / `extendSelection(sel, line, col)` /
  //          `endSelection(sel)` / `normalizeSelection(sel)` —— 注意前两个是
  //          **(sel, line, col) 三参**,line/col 分开传。
  // ⚠ 踩过的坑(端到端探针抓的,三层单测都发现不了):
  //    ① 把形状写成 `{start,end}` → normalizeSelection 静默返回 null,链路断;
  //    ② 把 `beginSelection(sel, pt)` 传成点对象 → col 归零,选区永远从第 0 列起。
  //   两层单测都自洽,只有串起来跑才暴露。
  //
  // 为什么是 React state:反色要触发重渲才能画出来。而 selection.js 保持纯叶子、
  // 只做算术 —— 这个分工是刻意的(ref 存不住「要重渲」这件事)。
  const [selectRegion, setSelectRegion] = ctx.React.useState(null);
  // 选区对象的 ref 镜像。**必须维护**:`onSelectEvent` 是 useCallback 闭包,
  // 读 state 会拿到上一帧的值 → 每次 extend 都从旧的 anchor 重算,选区「跳回起点」。
  const _selectRegionRef = ctx.React.useRef(null);
  // 手势状态放 ref 而非 state —— 它只影响「下一帧要不要上报」,不影响渲染,
  // 进 state 会让每个位移点都多一次无谓的 re-render。
  const _selectingRef = ctx.React.useRef(false);
  // BUG-18(2026-09-19):复制完成后选区反色曾永久残留,既挡内容又让人误以为
  // 选区仍活动。复制成功后延时自动清除(用户可在延时内继续操作选区),
  // Esc/任意键的 cancel 分支与新的拖选均可提前撤销定时器。
  const _selectClearTimerRef = ctx.React.useRef(null);
  // 选区原文缓存:松手时用它写剪贴板(异步副作用,读 state 可能读到旧帧)。
  const _selectTextRef = ctx.React.useRef('');
  // 行投影的 ref 镜像。useInput/onSelectEvent 在 render 早期闭包,读 state 会拿到
  // 上一帧的值 —— 而 extractText 必须用**松手那一帧**的行数组,否则刚流式进来的一行
  // 会被漏掉。与 _viewportTotalLinesRef 同一范式(见下方同步点)。
  const _mainContentLinesRef = ctx.React.useRef([]);
  // **按下那一帧**的行数组快照（[DESIGN-ARCH-132] 第二期接线）。
  // 用途：算出锚点/活动端的**内容指纹**，松手时按指纹在当帧行数组里重定位锚点 ——
  // 「用户看到什么就复制到什么」。没有它就退化成纯行号 → 手势期间一有行插入就整段错位。
  // 不传指纹时行为与改造前逐字节相同，故这个 ref 只是**多存一份引用**，不改既有语义。
  const _selectFromLinesRef = ctx.React.useRef(null);
  // 流式正文增量折行的续扫状态(上一次折到哪、跨行 SGR 开着什么)。放 ref:它是**缓存**
  // 而不是 UI 状态,进 state 会让每帧多一次无谓 re-render。换 turn / rewind / 缩窗时
  // 前缀校验不过,wrapCellIncremental 自己退回全量,不需要在这里手动清理。
  const _streamWrapRef = ctx.React.useRef(null);
  // 流式思考段**展开态**的增量折行续扫状态。与上面那份分开存:wrapCellIncremental 的
  // state 是一次性的(原地消费),两支推演共用一份会互相污染。折叠态根本不折行,所以
  // 这个 ref 只在用户点开之后推进;再收起 → 停下 → 再点开继续续扫,前缀校验自动兜住
  // 换 turn / 缩窗 / rewind。
  const _streamThinkWrapRef = ctx.React.useRef(null);
  // 流式思考段各行的**最终**(CAP 之后)行下标数组,无流式思考 → []。
  // `_mainContentRecords` 靠它给「还没 commit 的思考行」补 thinking 锚点(底色 +
  // 可点),与 committed 侧的 folds 汇合进同一个平行数组。范式与
  // `_mainContentFoldsRef` 一致:由 `_mainContentLines` 同帧写入、同帧被读。
  // **必须在 CAP 之后才算下标** —— CAP 把最老的行从前面切掉,提前记的下标会整体
  // 错位,那正是本文件反复强调的「按错位下标涂错行」(给别的行涂上紫底)。
  const _streamThinkingRowsRef = ctx.React.useRef([]);
  // 展开态下流式思考段的**正文行**下标数组(同样 CAP 之后)。与上面那个 ref 一对:
  // anchor 行可点(切换折叠),正文行不可点但同样带底色 —— `lineClickAt` 靠
  // `anchor.body` 区分两者,所以两套下标必须分开记、分开平移,漏记任一套都会让
  // 展开态的底色涂到别的行上,或让正文行变成收起按钮。
  const _streamThinkingBodyRowsRef = ctx.React.useRef([]);
  // T-045 主动线分区:live 区(流式思考预览 / 流式工具行 / 活动指示)dim **标签行**
  // 的行下标(CAP 之后,与上面两个 ref 同一口径)。committed 侧的分区标签由投影层
  // (transcriptLines.buildTranscriptLineRecords)放在第四个平行数组 `zones` 里
  // (刻意不进 folds —— 那会污染「可折叠锚点」口径),由 _mainContentRecords 转成
  // folds 的 {kind:'zone'};而这三类 live 行不在投影里,故在此记下标、同一处转换
  // —— Viewport 于是对两处标签用同一套 dim 样式。标签行不带 key ⇒ lineClickAt
  // 不认(不可点),hover 也只认 decision。
  const _liveZoneRowsRef = ctx.React.useRef([]);
  // 本轮流式思考段是否已经出现过(`query.streaming.thinking` 由空转非空的**一次**跳变)。
  // 用途见下面的清空 effect:中断/报错未产生新 message 的那轮不会触发 messages 清空,
  // 合成 key 会残留到下一轮,于是下一轮的流式思考一出现就是展开态(sticky)。
  const _streamThinkingSeenRef = ctx.React.useRef(false);
  // 折叠行 → 思维链锚点的 ref 镜像(与行投影同一帧)。点击 handler 是长生命周期闭包,
  // 读 state 会拿到上一帧的投影 —— 而锚点数组必须与**被点那一帧**的行数组严格同下标,
  // 差一帧就是「点这条展开那条」。范式与 _mainContentLinesRef 完全一致。
  const _mainContentFoldsRef = ctx.React.useRef(null);
  // Preview 布局滚动偏移的 ref 镜像,供坐标换算读(同上:state 在闭包里是旧值)。
  const _previewViewportScrollRef = ctx.React.useRef(null);
  // live 帧内、主内容视口**上方**的 chrome 行数(= Preview 布局的 Topbar;legacy
  // 布局没有)。鼠标行 → 行数组下标要减掉它,否则 preview 用户整体偏 1 行。
  // 与 `_viewportHeightRef` 同一处同步(见 chrome 账本),口径单一真源。
  const _viewportTopChromeRef = ctx.React.useRef(0);
  // live 帧在终端里的首行(ink 的 `<Static>` 先占掉若干行)。每次鼠标事件重算。
  const _viewportScreenTopRef = ctx.React.useRef(0);
  // 上一帧的 chrome 账本明细(仅 KHY_DIAG_H=1 时被读取,用于核对是否漏项)。
  let _viewportHeightShares = {};
  // Preview 布局 · 主内容视口滚动偏移(页面内滚动,不带动输入框)。null = 贴底。
  const [previewViewportScroll, setPreviewViewportScroll] = ctx.React.useState(null);
  // Preview 布局 · 右栏看板滚动偏移。
  const [previewSidebarScroll, setPreviewSidebarScroll] = ctx.React.useState(0);
  // Preview 布局激活态 ref(useInput 处理器在 render 早期定义,无法直接读取 previewLayoutMode)。
  const previewLayoutActiveRef = ctx.React.useRef(false);
  // Transcript 视图(对齐 CC 的 `app:toggleTranscript`):Ctrl+O 打开全量会话的可滚动
  // 视图,在里面能回到**任意**早前段落并展开它 —— 这是旧的「就地展开最后一条」做不到
  // 的事。`transcriptScroll` 是行偏移,`showAll` 对应 CC 的 `transcript:toggleShowAll`,
  // 复用全局 `expanded` state(它已同时驱动 <Static> 的 MessageBlock 与 StreamingBlock,
  // 所以视图里按 Ctrl+E 全展开,退出后 live/committed 两区也保持展开态)。
  const [transcriptOpen, setTranscriptOpen] = ctx.React.useState(false);
  const [transcriptScroll, setTranscriptScroll] = ctx.React.useState(0);
  // 门控 + 两个叶子都在 ⇔ Transcript 视图这条路可用。任一不满足 → Ctrl+O 与箭头
  // 路由整段回退到今天的行为(字节级回退,不留半开状态)。
  const _transcriptOn = ctx._transcriptViewEnabled(process.env) && !!ctx._transcriptLines && !!ctx._scrollActions;
  // Spinner heartbeat: a 1s tick drives elapsed-time + stall detection while a
  // turn is in flight. lastActivityRef stamps the last time streamed output
  // changed, so a gap > 3s flags the turn as "等待响应…" (stalled).
  const [nowTick, setNowTick] = ctx.React.useState(0);
  const lastActivityRef = ctx.React.useRef(0);
  // Recent background notifications for the sidebar (notificationPort entries,
  // oldest first, capped at DEFAULT_NOTIFY_MAX). Expiry is filtered at render
  // time (nowTick heartbeat repaints) — zero new timers.
  const [notifications, setNotifications] = ctx.React.useState([]);
  // Render-scope sidebar-visibility mirror for the port callback (which fires
  // outside render) + dedupe set for the narrow-terminal inline degrade path.
  const _sidebarVisibleRef = ctx.React.useRef(false);
  const _notifyInlinedRef = ctx.React.useRef(new Set());
  // 设置项变更通知防抖(1.5s):连续切换设置时合并为一条 notice，避免每条
  // 切换都留下独立行污染 transcript。缓冲期内的后续变更会更新待发内容；
  // 静默期超过 1.5s 后推送最终摘要。
  const _settingNoticeTimer = ctx.React.useRef(null);
  const _settingNoticeBuffer = ctx.React.useRef([]);

  // Cleanup: clear the debounced setting-notice timer on unmount to avoid
  // dangling timers firing into an unmounted component.
  ctx.React.useEffect(() => {
    return () => {
      if (_settingNoticeTimer.current) {
        clearTimeout(_settingNoticeTimer.current);
      }
      _settingNoticeTimer.current = null;
      _settingNoticeBuffer.current = [];
    };
  }, []);

  // Session-max terminal dims (monotonic, 任务#18): the sidebar only renders
  // when the CURRENT size is within tolerance of the LARGEST size seen this
  // session — the closest terminal-side proxy for "window maximized", since
  // the OS maximize signal is unreadable from inside a terminal app. Updated
  // idempotently at render top; resize repaints ride the existing resizeNonce
  // debounce, so no extra listener is needed.
  // Seeded with the single-source fallback size (NOT {0,0}): a zero seed made
  // the first frame's fullscreen verdict disagree with every later frame, and
  // the 1s heartbeat re-render turned that disagreement into board flicker.
  const _maxDims = ctx.React.useRef({
    cols: ctx.sidebarLayout.fallbackCols(process.env),
    rows: ctx.sidebarLayout.fallbackRows(process.env)
  });

  // Zoom-immunity state (任务#24): the last EFFECTIVE terminal size and the
  // last sidebar verdict. Ctrl+wheel font zoom rescales cols/rows nearly
  // proportionally; classifyResize (pure leaf) detects that and the verdict
  // is kept sticky instead of being re-derived from the shifted grid.
  const _prevDims = ctx.React.useRef(null);
  const _lastSidebarVerdict = ctx.React.useRef(false);
  // Same sticky mechanism for the wide-terminal gate (inline task panel):
  // a font zoom shifts the column count and would otherwise flip _wideOn.
  const _lastWideVerdict = ctx.React.useRef(false);
  // Memoized size-derived layout decisions (sidebar width / stable rows /
  // fill rows / main cols): recomputed ONLY when the resolved size actually
  // changes, so the 1s heartbeat re-render can never thrash layout math.
  const _dimsDecision = ctx.React.useRef(null);
  // Sticky ROWS cache (根因 B): columns' sticky cache lives in effectiveCols
  // (shared with the deep components); rows have no deep readers, so App owns
  // this one. Same pure rule (sidebarLayout.stickyDim), same env gate.
  const _stickyRowsRef = ctx.React.useRef(null);

  // 排队编辑提示计数(CC queuedCommandUpHintCount):用户按 ↑ 取回排队消息 N 次后
  // 不再提示(cap = promptPlaceholder.QUEUE_HINT_MAX_SHOWS)。见占位符阶梯 wiring。
  const queueHintUsesRef = ctx.React.useRef(0);

  // Double-press tracking + hint timer (CC's useDoublePress mechanism inlined).
  const ctrlCAt = ctx.React.useRef(0);
  const ctrlDAt = ctx.React.useRef(0);
  const escAt = ctx.React.useRef(0);
  const hintTimer = ctx.React.useRef(null);
  const DOUBLE_PRESS_MS = 1000;
  // 忙碌态 Ctrl+C 逃生阀计数(对齐 classic 的 busyInterruptEscalation:优雅取消
  // 不落地时,3s 窗口内第 3 次强杀)。ink 分支此前永不升级 → 用户按多少次都退不出。
  const ctrlCBusyEsc = ctx.React.useRef(0);
  const showHint = ctx.React.useCallback(text => {
    setHint(text);
    clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(''), 1500);
  }, []);
  ctx.React.useEffect(() => () => clearTimeout(hintTimer.current), []);

  // ── 语音听写(mic 按钮 / Alt+M 共用)───────────────────────────────────────
  // dictating 只反映「Win+H 听写面板是否开着」,与 /voice 的 voiceMode
  // (TTS/STT 会话模式)正交。静音自动停止 = **活动重置**空闲超时(AGENTS.md 规则 3):
  // 听写期间输入框每收到新内容(用户说话 → 系统落入文本)就重置计时,连续
  // VOICE_SILENCE_TIMEOUT_MS 无新内容 → 视为停止说话,自动再触发 Win+H 关闭面板。
  const [dictating, setDictating] = ctx.React.useState(false);
  const dictatingRef = ctx.React.useRef(false);
  const dictationTimerRef = ctx.React.useRef(null);
  const stopDictation = ctx.React.useCallback(byUser => {
    if (!dictatingRef.current) {
      return;
    }
    dictatingRef.current = false;
    setDictating(false);
    if (dictationTimerRef.current) {
      clearTimeout(dictationTimerRef.current);
      dictationTimerRef.current = null;
    }
    // 关闭面板:再发一次 Win+H(与开启同源,用户要求的「对接 win+h 键」)。
    if (ctx._voiceInput && typeof ctx._voiceInput.triggerWinH === 'function') {
      ctx._voiceInput.triggerWinH().then(res => {
        if (res && res.success) {
          showHint(byUser ? '已停止语音听写' : '检测到静音，已自动停止听写');
        } else if (byUser) {
          showHint('语音停止失败：' + (res && res.error || '未知错误'));
        }
      });
    }
  }, [showHint]);
  const armSilenceTimer = ctx.React.useCallback(() => {
    if (!dictatingRef.current) {
      return;
    }
    if (dictationTimerRef.current) {
      clearTimeout(dictationTimerRef.current);
    }
    let ms = 6000;
    try {
      ms = require('../../../../../core/runtime/node/backend/src/constants/serviceDefaults').VOICE_SILENCE_TIMEOUT_MS || 6000;
    } catch {
      /* default */
    }
    dictationTimerRef.current = setTimeout(() => stopDictation(false), ms);
  }, [stopDictation]);
  const toggleDictation = ctx.React.useCallback(() => {
    if (!ctx._voiceInput || typeof ctx._voiceInput.triggerWinH !== 'function') {
      showHint('语音输入不可用：voiceInputService 模块缺失');
      return;
    }
    if (dictatingRef.current) {
      stopDictation(true);
      return;
    }
    dictatingRef.current = true;
    setDictating(true);
    armSilenceTimer();
    ctx._voiceInput.triggerWinH().then(res => {
      if (res && res.success) {
        showHint('语音听写中：内容将进入输入框（再次点击 MIC 或静音自动停止）');
        armSilenceTimer();
      } else {
        dictatingRef.current = false;
        setDictating(false);
        if (dictationTimerRef.current) {
          clearTimeout(dictationTimerRef.current);
          dictationTimerRef.current = null;
        }
        showHint('语音输入不可用：' + (res && res.error || '未知错误'));
      }
    });
  }, [showHint, stopDictation, armSilenceTimer]);
  // 听写文本经系统落入输入框时重置静音计时(活动重置);未在听写时不做事。
  const handleInputChange = ctx.React.useCallback(() => {
    if (dictatingRef.current) {
      armSilenceTimer();
    }
  }, [armSilenceTimer]);
  ctx.React.useEffect(() => () => {
    if (dictationTimerRef.current) {
      clearTimeout(dictationTimerRef.current);
    }
  }, []);

  // 原生透传的两个 ref:是否正处于透传态 + 恢复追踪的定时器。这两个**曾经整个缺失**:
  // enterNativePassthrough 第一行 `mouseNativeRestoreTimer.current` 就 ReferenceError,
  // 而 dispatcher 的 fireNative() 把 onNative 包在 fail-soft 的 try/catch 里 —— 异常被
  // 静默吞掉,于是「关掉追踪、把这次滚轮/拖选交还终端」这一步一次都没有真正执行过。
  // 用户侧的表现就是彻底「滚不动、选不中」,而不是偶尔失灵:每一个滚轮事件都进了
  // stdin、被 dispatcher 吃掉,终端一个都没收到。
  const mouseNativeRef = ctx.React.useRef(false);
  const mouseNativeRestoreTimer = ctx.React.useRef(null);

  // Native passthrough. Tracking is exclusive: the wheel notch that got us here was
  // already delivered to stdin, so the terminal never saw it and there is no way to
  // hand it back — that first notch is simply lost. What we CAN do is get out of the
  // way for everything after it, by resetting tracking and staying out until the user
  // shows they want the buttons again.
  //
  // Only the wheel reaches here. Tracking is 1000 (X11 basic — see mouseButtons.js),
  // which reports press and release and nothing in between, so a drag never becomes
  // an event in this process at all and native selection works untouched. There used
  // to be a drag branch here compensating for 1002's motion reports; it could not
  // recover the swallowed press either way, and it went away with the downgrade.
  //
  // The window used to be 250ms, which made slow reading-speed scrolling (one notch
  // every few hundred ms) lose EVERY notch: each one re-armed tracking before the
  // next arrived. 1500ms covers a normal scroll-and-read cadence; each event
  // re-arms the timer, so a continuous scroll never re-enables mid-gesture.
  // exitNativePassthrough (below) is the other half: any keystroke means the user is
  // back at the prompt, so tracking returns immediately instead of waiting out the
  // idle window.
  // 重新接管追踪时**必须与初始开启同档**:漏了 select 会退回 1000,拖动位移从此
  // 不再上报 → 用户看到的是「滚一下滚轮之后拖选就失灵了」,这种间歇性故障最难查。
  // 抽成一个函数就是为了让它只有一处真源。
  const _reEnableTrackingBytes = () => {
    const opts = {
      hover: ctx._mouse.mouseHoverEnabled(process.env)
    };
    if (ctx._selectOn && ctx._selectDragEnabled(process.env)) {
      opts.select = true;
    }
    return ctx._mouse.enableBytes(opts);
  };
  const enterNativePassthrough = ctx.React.useCallback(() => {
    if (!ctx._mouse || !process.stdout || !process.stdout.isTTY) {
      return;
    }
    if (mouseNativeRestoreTimer.current) {
      clearTimeout(mouseNativeRestoreTimer.current);
    }
    if (!mouseNativeRef.current) {
      mouseNativeRef.current = true;
      try {
        _writeTerminalBytes(ctx._mouse.disableBytes());
      } catch {
        /* fail-soft */
      }
    }
    // 原生滚轮回调窗口:1500ms 覆盖常规「滚动-阅读」节奏,每个滚轮事件重置
    // 计时器(连续滚动不会在中途重新接管追踪)。键入 = 用户回到输入框 →
    // exitNativePassthrough 立即交还追踪,无需等窗口耗尽。
    const ms = 1500;
    mouseNativeRestoreTimer.current = setTimeout(() => {
      mouseNativeRestoreTimer.current = null;
      mouseNativeRef.current = false;
      try {
        _writeTerminalBytes(_reEnableTrackingBytes());
      } catch {
        /* fail-soft */
      }
    }, ms);
  }, []);
  // Keystroke = the user is typing at the prompt again, not reading scrollback →
  // reclaim tracking now rather than waiting out the idle window. No-op when we are
  // not currently in passthrough, so it is safe to call on every key.
  const exitNativePassthrough = ctx.React.useCallback(() => {
    if (!mouseNativeRef.current) {
      return;
    }
    if (mouseNativeRestoreTimer.current) {
      clearTimeout(mouseNativeRestoreTimer.current);
      mouseNativeRestoreTimer.current = null;
    }
    mouseNativeRef.current = false;
    if (!ctx._mouse || !process.stdout || !process.stdout.isTTY) {
      return;
    }
    try {
      _writeTerminalBytes(_reEnableTrackingBytes());
    } catch {
      /* fail-soft */
    }
  }, []);
  ctx.React.useEffect(() => () => {
    if (mouseNativeRestoreTimer.current) {
      clearTimeout(mouseNativeRestoreTimer.current);
    }
  }, []);

  // ── 滚轮 → 应用内视口滚动(单一入口,legacy / preview 两布局共用)──────────────
  // 为什么必须自己吃掉滚轮:备用缓冲区(非 CC 模式默认开)没有回滚缓冲,「把滚轮交还
  // 终端」会被终端(Windows Terminal / xterm 的 alternate-scroll)合成 ↑/↓ 送进来,而
  // arrowRouting 把 ↑/↓ 无条件绑到 `history:previous`/`history:next` —— 于是滚一下滚轮
  // 就召回一条输入历史。滚轮在应用内消化后,终端一个字节都收不到,方向键无从合成。
  // 一格的步长 3 行(终端惯例;与 scroll:lineUp 同族)。
  const WHEEL_LINES_PER_NOTCH = 3;
  const onWheelScroll = ctx.React.useCallback(dir => {
    if (dir !== 'up' && dir !== 'down') {
      return;
    }
    const vp = require('./Viewport');
    // `viewH` 必须是**内容行数**,不是盒子高 —— 指示器占掉的那一行不归内容。
    // 传盒子高会让这里的 maxScroll 比渲染侧小 1,贴底时会少滚一行(见 Viewport
    // 的 viewportContentRows 注释)。
    const total = Number(_viewportTotalLinesRef.current) || 0;
    const viewH = vp.viewportContentRows(Math.max(3, Number(_viewportHeightRef.current) || 3), total);
    if (total <= viewH) {
      return; // 内容不超视口 → 无滚动空间,不消耗这一格
    }
    const step = dir === 'up' ? 'lineUp' : 'lineDown';
    // 逐格累加:每一格都从**上一格的落点**继续,且共用贴底语义
    // (滚到底自动回写 null → 恢复跟随)。
    const apply = s => {
      let next = s;
      for (let i = 0; i < WHEEL_LINES_PER_NOTCH; i++) {
        next = vp.applyStickyViewportAction(step, next, viewH, total);
      }
      return next;
    };
    if (previewLayoutActiveRef.current) {
      setPreviewViewportScroll(apply);
    } else {
      setMainViewportScroll(apply);
    }
  }, []);

  // ── 拖选「按住边缘持续滚动」的定时器(hold-to-scroll)────────────────────────
  //
  // 为什么必须有:1002 只在指针**位置发生变化**时上报位移。用户把指针拖到窗口下沿
  // (或拖出窗口)之后就不再有事件 —— 于是「每个位移事件滚一格」这条实现只能滚最后
  // 那一次移动对应的一格,之后彻底停住。用户看到的是「选区被一屏封顶、跨页内容选不
  // 到」,想继续只能不停抖动鼠标(用户原话:「我需要流畅的[单]选滚动页面复制」)。
  // 定时器把这件事反过来:**指针停在边缘区**这个事实本身就足以持续滚动。
  //
  // 设计上刻意不做第二套算术:定时器只是把**最后一次**位移事件重放进同一条 `move`
  // 路径(`onSelectEvent('move', lastEv)`)。那条路径每次都从 ref 重算 offset / 行号,
  // 所以「指针行不变、视口继续滚」自然成立;边缘判据的唯一真源仍是
  // `Viewport.dragAutoScroll`,连「滚到底了要停」也是它返回 0 之后由定时器自己停表。
  const _lastDragEvRef = ctx.React.useRef(null);
  const _holdScrollerRef = ctx.React.useRef(null);
  // 定时器要能调到**最新**的 handler(useCallback 闭包是稳定的,但 ref 更明确)。
  const _selectEventRef = ctx.React.useRef(null);
  const _holdScroller = ctx.React.useCallback(() => {
    if (_holdScrollerRef.current) {
      return _holdScrollerRef.current;
    }
    if (!ctx._dragScrollTimer || typeof ctx._dragScrollTimer.createHoldScroller !== 'function') {
      return null;
    }
    _holdScrollerRef.current = ctx._dragScrollTimer.createHoldScroller({
      onRepeat: () => {
        const ev = _lastDragEvRef.current;
        const handler = _selectEventRef.current;
        if (ev && typeof handler === 'function') {
          handler('move', ev);
        }
      }
    });
    return _holdScrollerRef.current;
  }, []);
  /** 停表 + 丢掉指针位置:任何「手势结束」的分支(down/up/cancel)都必须走它。 */
  const _stopHoldScroll = ctx.React.useCallback(() => {
    _lastDragEvRef.current = null;
    const hold = _holdScrollerRef.current;
    if (hold) {
      hold.stop();
    }
  }, []);

  // T-048:决策行悬浮开关,渲染期求值一次。dispatcher 初始悬停档、lineHoverAt 门控、
  // 1003 字节 effect 三处共用这一个结论 —— 门控关时三者同时静默(逐字节回退)。
  const _decisionHoverOn = ctx._decisionHoverWanted(process.env);

  // Single mouse-dispatcher instance for the session (holds hover state).
  //
  // 折叠行逐条点击展开。**行下标由闭包携带,不做任何坐标反查** —— 与 cardClick.js
  // 同一判据(hitTest 的 row 是物理屏幕行,而这里是预折好的视觉行下标,两者在软换行处
  // 必然错位)。不可点的行返回 null,Viewport 因此**完全不挂** handler。
  const lineClickAt = ctx.React.useCallback(rowIdx => {
    const folds = _mainContentFoldsRef.current;
    if (!Array.isArray(folds)) {
      return null;
    }
    const anchor = folds[rowIdx];
    // 三类可点行:思维链折叠行(thinking)、被裁成 `…` 的工具摘要行(overflow)、
    // T-048 新增的被裁决策行(decision)。`anchor.body` 是展开后的**正文行** ——
    // 它同样带底色,但**不可点**(否则展开态每一行都变成折叠按钮,点正文会误收起)。
    const kind = anchor && (anchor.kind === 'thinking' || anchor.kind === 'overflow' || anchor.kind === 'decision') && !anchor.body ? anchor.kind : '';
    if (!kind || !anchor.key) {
      return null;
    }
    // 复用卡片点击的总闸(含「鼠标档位是否允许按键」那条),不新开环境变量:
    // check-tui-gates 实测 232 > 227,门预算已透支,任何新门都不许再加。
    if (!ctx._cardClick || !ctx._cardClick.cardClickEnabled(process.env)) {
      return null;
    }
    const key = anchor.key;
    const toggle = kind === 'thinking' ? setExpandedThinking : kind === 'decision' ? setExpandedDecision : setExpandedOverflow;
    return () => {
      toggle(prev => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
    };
  }, []);

  // T-048 项3:决策行悬浮的 per-row handler(与 lineClickAt 同一范式 —— 行下标由闭包
  // 携带)。判据/谓词在模块级 _decisionHoverHandler;门控关 ⇒ 每行返 null。
  const lineHoverAt = ctx.React.useCallback(rowIdx => _decisionHoverOn ? ctx._decisionHoverHandler(rowIdx, _mainContentFoldsRef.current, setHoveredLine) : null, [_decisionHoverOn]);

  // ── onSelectEvent:把物理鼠标事件翻译成选区操作(§4.2 第二层核心接线)────────
  // 坐标换算的关键不变量:**屏幕行 == `_mainContentLines` 的下标**。
  // Viewport 的 lines 模式按 `height` 直接 `slice(start, end)` 渲染,只有一个加性
  // 偏移 `clampedScroll`;所以「屏幕 row」减掉视口偏移就是数组下标。这条不变量是
  // `selection.js` 头部写明的、也是选这个数据结构的原因 —— 不需要任何布局反查。
  //
  // 为什么不用 `hitTest` 做坐标反查:那是 yoga 树的**实时**几何,而这里的行数组是
  // 按列宽预折好的**视觉行**投影。两者在软换行处不一致,拿 hitTest 的结果去索引
  // lines 数组会整体错位。所以选择层走「视口偏移」这条算术路径,与滚轮同源。
  //
  // ── 选区锚点的内容指纹（[DESIGN-ARCH-132] 第二期接线）────────────────────────
  // 锚点存的是**行号**,而取文发生在**松手那一帧** —— 一个数字、两个时刻。手势期间
  // 只要行数组重排(流式插入 / 折行重排),同一行号就指向别的内容,表现为「复制出来的
  // 比选中的少一截 / 整段错位」。
  // 修法:锚点与活动端各带一份**行原文指纹**,松手时按指纹在当帧行数组里重定位再切片
  // ⇒「用户看到什么就复制到什么」。第一期已在 `selection.js` 落地
  // `relocateLine` / `relocateSelection` / `extractTextRelocated`(纯函数、零 IO)；
  // 本文件(调用方)只负责**算出指纹**并把 T0 快照留下来 —— 叶子不自己读 lines
  // ([DESIGN-ARCH-132] §3.1 契约要点 1)。
  // 不传指纹 → 行为与改造前**逐字节相同**(第一期的向后兼容承诺),故本次接线是纯增量:
  // 回滚 = 把下面三处调用改回不传 fp,无需新 env 门。
  //
  // ⚠ 本段说明刻意放在**守卫窗口之外**:`viewportDragEdgeScroll.test.js` 的 T6 会刮
  //   `onSelectEvent` 起的 6000 字符窗口,并要求 `kind === 'move'` 与 `dragAutoScroll`
  //   的间距 ≤900 字符。把大段注释写进窗口内部会挤掉那条间距断言 —— 那条守卫的
  //   本意是抓**接线错误**,不是限制注释长度,故说明放这里(窗口之前)。
  const onSelectEvent = ctx.React.useCallback(require('./appSelectionCallbacks').createOnSelectEvent(() => ({
    _SELECT_CLEAR_DELAY_MS: ctx._SELECT_CLEAR_DELAY_MS,
    _holdScroller,
    _lastDragEvRef,
    _lineFpAt: ctx._lineFpAt,
    _mainContentLinesRef,
    _mainViewportScrollRef,
    _previewViewportScrollRef,
    _selectClearTimerRef,
    _selectClipEnabled: ctx._selectClipEnabled,
    _selectFromLinesRef,
    _selectMod: ctx._selectMod,
    _selectRegionRef,
    _selectTextRef,
    _selectingRef,
    _stopHoldScroll,
    _viewportHeightRef,
    _viewportScreenTopRef,
    _viewportTotalLinesRef,
    previewLayoutActiveRef,
    setMainViewportScroll,
    setPreviewViewportScroll,
    setSelectRegion
  })), []);

  // 定时器回调要能调到最新 handler(在渲染期赋 ref,与下方 `_selectRegionRef.current
  // = selectRegion` 同一范式)。
  _selectEventRef.current = onSelectEvent;

  // BUG-18: 卸载时撤销未触发的选区清除定时器(fail-soft,绝不抛)。
  // 一并停掉边缘滚动定时器 —— 不停会让 ink 的渲染循环被一个已卸载组件的
  // setState 拖着走(且进程可能因此不退)。
  ctx.React.useEffect(() => () => {
    clearTimeout(_selectClearTimerRef.current);
    _stopHoldScroll();
  }, []);

  // Single mouse-dispatcher instance for the session (holds hover state).
  const mouseDispatcherRef = ctx.React.useRef(null);
  if (!mouseDispatcherRef.current && ctx._mouse && typeof ctx._mouse.createMouseDispatcher === 'function') {
    mouseDispatcherRef.current = ctx._mouse.createMouseDispatcher({
      // T-048 项3:默认 click 档没有 motion 事件 ⇒ onMouseOver 不触发;门控开且档位
      // 允许按键时,dispatcher 初始即带悬停状态机(1003 字节由下方 effect 照菜单先例
      // 写)。门控关 / 终端探测不支持 ⇒ 不并这个条件,与今日逐字节一致。
      hover: ctx._mouse.mouseHoverEnabled(process.env) || _decisionHoverOn,
      onNative: enterNativePassthrough,
      onWheel: ((ctx._mouse && ctx._mouse.altScreenEnabled(process.env)) || ctx._wheelScrollEnabled(process.env)) ? onWheelScroll : undefined,
      // 门控关 → 不传 onSelectEvent → dispatcher 连 selectEnabled 都是 false,
      // 拖动位移走原来的 hover/吞掉路径(逐字节老行为)。
      onSelectEvent: ctx._selectEnabled(process.env) ? onSelectEvent : undefined
    });
  }

  // G-A: reflect the TRUE context-window fill in the footer. contextTokens is
  // the latest turn's reported usage (≈ current occupancy); contextLimit is the
  // resolved model window. Previously contextPct was pinned to 0 → a fake 0%.
  ctx.React.useEffect(() => {
    const limit = footer.contextLimit;
    const used = ctx.query.contextTokens || 0;
    if (!limit || limit <= 0) {
      return;
    }
    const pct = Math.min(100, Math.round(used / limit * 100));
    setFooter(f => f.contextPct === pct ? f : {
      ...f,
      contextPct: pct
    });
  }, [ctx.query.contextTokens, footer.contextLimit]);

  // G-B: 1s heartbeat while a turn is busy so the spinner can show elapsed time
  // and detect a stall. Stops when the turn settles (idle/done) to avoid an
  // always-on timer. Also runs during cooldown to update the countdown display.
  //
  // ⚠ 这里用 setTimeout **自校正**而不是 setInterval(2026-09-24 用户报「时间应该
  // 1s、1s 的跳,而不是一下跳几秒」):
  //   · 固定相位的 interval 与回合起点无关。回合若在 t=3.4s 起跑,读数在 4.0s 才从
  //     0→1、4.4s→2、5.4s→3 —— 用户看到的节奏是「一秒跳两格 / 卡一下再跳」,
  //     而且每次进位都**晚于**真实整秒;
  //   · 加长到 2s 更糟:每个 tick 直接跨 2 秒(2→4→6),与「已 Ns」的真实值脱节。
  // 自校正的做法:每次 tick 后按 `heartbeatAlignDelayMs` 重算到**下一个整秒边界**
  // 的等待时长(叶子是纯函数、有单测),让 tick 恰好落在 started+1s/+2s/… 上。
  // delay 恒 ≤ cadence,故最坏情况不比原 cadence 慢;回合未起跑时叶子回落 cadence。
  // 依赖数组保持 [status, cooldownUntilMs]:turnStartedAt 变化必然伴随 status 变化
  // (同一个 query 快照一起更新),不会漏重建;而把它放进依赖会在回合中途反复重建
  // 定时器 —— 那正是「跳秒」的另一种成因。
  ctx.React.useEffect(() => {
    const cooldownActive = ctx.query.cooldownUntilMs && ctx.query.cooldownUntilMs > Date.now();
    const active = ctx.query.status && ctx.query.status !== 'idle' && ctx.query.status !== 'done';
    if (!active && !cooldownActive) {
      return undefined;
    }
    setNowTick(Date.now());
    // Cadence via the perfTunables leaf (default 1000ms, env KHY_HEARTBEAT_MS /
    // KHY_TUI_LOW_POWER override). Fail-soft: leaf unavailable → legacy 1000ms.
    let _tunables = null;
    try {
      _tunables = require('../perfTunables');
    } catch {
      _tunables = null;
    }
    const _hbMs = _tunables && _tunables.heartbeatMs ? _tunables.heartbeatMs(process.env) : 1000;
    // 整秒对齐只在**回合钟**上做:cooldown 倒计时是另一条时间轴,对齐到它没有意义。
    const _hbStartedAt = Number(ctx.query.turnStartedAt) || 0;
    let timer = null;
    const scheduleNext = () => {
      const now = Date.now();
      const delay = _tunables && _tunables.heartbeatAlignDelayMs ? _tunables.heartbeatAlignDelayMs(now, _hbStartedAt, _hbMs) : _hbMs;
      timer = setTimeout(() => {
        setNowTick(Date.now());
        scheduleNext();
      }, delay);
      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }
    };
    scheduleNext();
    return () => {
      if (timer) {
        clearTimeout(timer);
      }
      timer = null;
    };
  }, [ctx.query.status, ctx.query.cooldownUntilMs]);

  // Notification port wiring: register the renderer once on mount, seed from
  // the buffered entries (emits that happened before mount), unregister on
  // unmount. Narrow-terminal degrade: warn/error entries print inline ONCE
  // (dedup by timestamp+title) when the sidebar is not visible; info stays
  // silent to avoid flooding the transcript.
  ctx.React.useEffect(() => {
    if (!ctx._notificationPort) {
      return undefined;
    }
    const max = ctx._notificationPort.DEFAULT_NOTIFY_MAX;
    const push = entry => {
      if (!entry || typeof entry !== 'object') {
        return;
      }
      // B5：驻留/体积自检合并通知（type 'residency'，settleTimer 一次性发射）。
      // 低档机（~/.khyquant/tui.json perf.tier 覆盖，否则静态定档 lean/minimal）
      // 降级为页脚单槽瞬显（showHint，1.5s 自清），不占常驻通知槽；高档机进
      // 侧栏通知槽（渲染时按 TTL 过期淡出）。两者都不落 transcript —— 消除
      // 随 nowTick 心跳重绘的常驻百分比样行（被探针读成伪进度）。
      if (entry.type === 'residency') {
        try {
          const cfg = require('../tuiConfig').loadTuiConfig();
          const tier = require('../../../../../core/runtime/node/backend/src/services/perfTier').detectTier({
            override: cfg && cfg.perf ? cfg.perf.tier : undefined
          });
          if (tier && tier.tier && tier.tier !== 'full') {
            showHint(entry.detail ? `${entry.title} ${entry.detail}` : entry.title);
            return;
          }
        } catch {
          /* 定档失败 → 按高档进通知槽 */
        }
      }
      setNotifications(prev => {
        // Mirror the port's adjacent same-type merge: a merged emit REPLACES
        // the previous entry instead of stacking a duplicate line.
        const last = prev[prev.length - 1];
        const merged = last && last.type === entry.type && Number(entry.count) > 1;
        const next = (merged ? prev.slice(0, -1) : prev).concat([entry]);
        return next.length > max ? next.slice(next.length - max) : next;
      });
      if (!_sidebarVisibleRef.current && (entry.level === 'warn' || entry.level === 'error')) {
        const key = `${entry.timestamp}|${entry.title}`;
        if (!_notifyInlinedRef.current.has(key)) {
          _notifyInlinedRef.current.add(key);
          try {
            const fmt = require('../../formatters');
            const text = entry.detail ? `${entry.title} · ${entry.detail}` : entry.title;
            if (entry.level === 'error') {
              fmt.printError(text);
            } else {
              fmt.printWarn(text);
            }
          } catch {
            /* aux output only — never throw */
          }
        }
      }
    };
    try {
      const seed = ctx._notificationPort.getRecentNotifications();
      if (Array.isArray(seed) && seed.length > 0) {
        setNotifications(seed.slice(-max));
      }
      ctx._notificationPort.registerNotificationRenderer(push);
    } catch {
      /* aux UI — never break mount */
    }
    return () => {
      try {
        ctx._notificationPort.registerNotificationRenderer(null);
      } catch {
        /* ignore */
      }
    };
  }, []);

  // G-B: stamp the last time streamed output changed (throttled ~40ms upstream).
  // The stall check compares now − this stamp; a fresh turn resets it.
  ctx.React.useEffect(() => {
    lastActivityRef.current = Date.now();
  }, [ctx.query.streaming]);

  // `khy os` (no subcommand) launches straight into the kernel terminal: open
  // the KhyOsView overlay once on mount when the option is set.
  ctx.React.useEffect(() => {
    if (ctx.options.khyosDirect) {
      setKhyosOpen(true);
    }
    // `khy resume <id>` restored the transcript into ai._messages at the process
    // level (startRepl skipped clearHistory). Replay those messages into the
    // visible <Static> region so the user actually SEES "the previous
    // conversation window" instead of an empty shell. Purely visual — the model
    // context already lives in _messages; this seeding is independent of it.
    if (ctx.options.resumed) {
      try {
        const aiMod = require('../../ai');
        const source = typeof aiMod.getConversation === 'function' ? aiMod.getConversation() : [];
        const restored = ctx.buildResumedTranscript(source);
        if (restored.length > 0) {
          ctx.query.setMessages(() => restored);
        }
      } catch {
        /* visual replay only — a failure must not affect loaded context */
      }
      // Interrupted-build continuation: auto-submit the original goal so the user
      // need not retype it (the bare-resume aiForward contract).
      if (ctx.options.resumeForward && typeof ctx.options.resumeForward === 'string') {
        try {
          ctx.query.submit(ctx.options.resumeForward, {});
        } catch {
          /* best effort */
        }
      }
    }
    // Sync the voice badge with the persisted voiceService flag on mount, so a
    // previously-enabled session shows the indicator without a re-toggle.
    try {
      const vs = require('../../../../../core/runtime/node/backend/src/services/voiceService');
      if (vs.getVoiceSettings().enabled) {
        setVoiceMode(true);
      }
    } catch {
      /* voiceService unavailable */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ctrl+V image paste (Claude Code `chat:imagePaste`). Terminals deliver an
  // image on the system clipboard, not through stdin, so we read it explicitly
  // via the shared imageService (same cross-platform path the readline REPL
  // uses) and stage it as an attachment for the next turn. Nothing is sent yet.
  const attachClipboardImage = ctx.React.useCallback(() => {
    let imageService;
    try {
      imageService = require('../../../../../core/runtime/node/backend/src/services/imageService');
    } catch {
      imageService = null;
    }
    if (!imageService || typeof imageService.readImageFromClipboard !== 'function') {
      showHint('图片粘贴不可用');
      return;
    }
    try {
      // Image-first, then clipboard file-path fallback (Claude Code model): a
      // bitmap is read directly; otherwise a copied/bridge-produced image path
      // is loaded. Falls back to the bitmap-only reader on older builds.
      const reader = typeof imageService.readImageFromClipboardOrPath === 'function' ? imageService.readImageFromClipboardOrPath : imageService.readImageFromClipboard;
      const img = reader();
      if (!img || !img.base64) {
        showHint('剪贴板没有图片（也不是图片路径）');
        return;
      }
      setPendingImages(list => {
        const id = `pending-image-${++pendingImageIdRef.current}`;
        const next = ctx.pendingImageAttachments.appendAttachment(list, img, id);
        showHint(`已附加图${next.length}（Enter 发送，Esc 清除）`);
        return next;
      });
    } catch (err) {
      showHint('读取剪贴板图片失败：' + (err.message || err));
    }
  }, [showHint]);
  const removePendingImage = ctx.React.useCallback(id => {
    setPendingImages(list => {
      const currentLabels = ctx.pendingImageAttachments.labels(list);
      const target = currentLabels.find(item => item.id === id);
      const next = ctx.pendingImageAttachments.removeAttachment(list, id);
      if (next !== list && next.length !== list.length) {
        showHint(`${target ? target.label : '图片'}已删除，剩余 ${next.length} 张`);
      }
      return next;
    });
  }, [showHint]);

  // ── Native model picker (/model) ───────────────────────────────────────
  // 「最近模型」对账剪枝(单一入口,ModelPicker 与 openModelPickerForVendor 共用):
  // 以本次构建出的真实 catalog 为准,把 recent_models.json 里已不存在的 (adapter, model)
  // 忘掉,并同步 React 状态。返回剪枝后的列表供 immediate 使用。
  // fail-soft:store 不可用 → 原样返回当前状态,绝不因剪枝失败影响选择器。
  return {
    state: {
      setFooter: setFooter,
      footer: footer,
      bannerUpdateLine: bannerUpdateLine,
      _queryStatusRef: _queryStatusRef,
      goalActive: goalActive,
      refreshGoalActive: refreshGoalActive,
      bridgeStatus: bridgeStatus,
      refreshFooter: refreshFooter,
      setPermissionMode: setPermissionMode,
      permissionMode: permissionMode,
      selectedIndex: selectedIndex,
      setSelectedIndex: setSelectedIndex,
      setShowHelp: setShowHelp,
      showHelp: showHelp,
      messageCenterOpen: messageCenterOpen,
      setMessageCenterOpen: setMessageCenterOpen,
      messageCenterSnapshot: messageCenterSnapshot,
      messageCenterView: messageCenterView,
      setMessageCenterView: setMessageCenterView,
      messageCenterSearch: messageCenterSearch,
      setMessageCenterSearch: setMessageCenterSearch,
      messageCenterSearching: messageCenterSearching,
      setMessageCenterSearching: setMessageCenterSearching,
      messageCenterScroll: messageCenterScroll,
      setMessageCenterScroll: setMessageCenterScroll,
      messageCenterComposer: messageCenterComposer,
      setMessageCenterComposer: setMessageCenterComposer,
      setMessageCenterStatus: setMessageCenterStatus,
      messageCenterStatus: messageCenterStatus,
      messageCenterProviderRef: messageCenterProviderRef,
      revSearch: revSearch,
      setRevSearch: setRevSearch,
      setDismissedFor: setDismissedFor,
      dismissedFor: dismissedFor,
      setExpanded: setExpanded,
      expanded: expanded,
      expandedThinking: expandedThinking,
      expandedOverflow: expandedOverflow,
      expandedDecision: expandedDecision,
      hoveredLine: hoveredLine,
      committedExpansion: committedExpansion,
      setCommittedExpansion: setCommittedExpansion,
      setTasksHidden: setTasksHidden,
      tasksHidden: tasksHidden,
      gatewayCollapsed: gatewayCollapsed,
      setGatewayCollapsed: setGatewayCollapsed,
      extraReserve: extraReserve,
      setExtraReserve: setExtraReserve,
      _extraTurnKey: _extraTurnKey,
      setInputActive: setInputActive,
      inputActive: inputActive,
      progressFromGateway: progressFromGateway,
      setGatewayProgress: setGatewayProgress,
      gatewayProgress: gatewayProgress,
      setModelPicker: setModelPicker,
      modelPicker: modelPicker,
      recentModels: recentModels,
      setRecentModels: setRecentModels,
      pendingGatewayNoticeRef: pendingGatewayNoticeRef,
      setRewindPicker: setRewindPicker,
      rewindPicker: rewindPicker,
      setRollbackPicker: setRollbackPicker,
      rollbackPicker: rollbackPicker,
      setFormFlow: setFormFlow,
      formFlow: formFlow,
      setKhyosOpen: setKhyosOpen,
      khyosOpen: khyosOpen,
      setTopologyView: setTopologyView,
      topologyView: topologyView,
      setParamPanel: setParamPanel,
      paramPanel: paramPanel,
      setHint: setHint,
      hint: hint,
      pendingImages: pendingImages,
      setPendingImages: setPendingImages,
      setLocalMode: setLocalMode,
      localMode: localMode,
      setFastMode: setFastMode,
      fastMode: fastMode,
      fastSavedRef: fastSavedRef,
      setAutoRedPass: setAutoRedPass,
      autoRedPass: autoRedPass,
      setVoiceMode: setVoiceMode,
      voiceMode: voiceMode,
      setVimEnabled: setVimEnabled,
      vimEnabled: vimEnabled,
      setVimMode: setVimMode,
      vimMode: vimMode,
      setPlanPhase: setPlanPhase,
      planPhase: planPhase,
      setCurrentPlan: setCurrentPlan,
      currentPlan: currentPlan,
      setPlanGenText: setPlanGenText,
      planGenText: planGenText,
      shellViewOpen: shellViewOpen,
      setShellViewOpen: setShellViewOpen,
      setShellScroll: setShellScroll,
      shellScroll: shellScroll,
      setShellMode: setShellMode,
      shellMode: shellMode,
      _bootComplete: _bootComplete,
      _panelsFilled: _panelsFilled,
      setMainViewportScroll: setMainViewportScroll,
      mainViewportScroll: mainViewportScroll,
      _mainViewportScrollRef: _mainViewportScrollRef,
      _viewportHeightRef: _viewportHeightRef,
      _viewportTotalLinesRef: _viewportTotalLinesRef,
      _completionPerPageRef: _completionPerPageRef,
      _completionMaxRowsRef: _completionMaxRowsRef,
      selectRegion: selectRegion,
      _selectRegionRef: _selectRegionRef,
      _mainContentLinesRef: _mainContentLinesRef,
      _streamWrapRef: _streamWrapRef,
      _streamThinkWrapRef: _streamThinkWrapRef,
      _streamThinkingRowsRef: _streamThinkingRowsRef,
      _streamThinkingBodyRowsRef: _streamThinkingBodyRowsRef,
      _liveZoneRowsRef: _liveZoneRowsRef,
      _mainContentFoldsRef: _mainContentFoldsRef,
      _previewViewportScrollRef: _previewViewportScrollRef,
      _viewportTopChromeRef: _viewportTopChromeRef,
      _viewportScreenTopRef: _viewportScreenTopRef,
      _viewportHeightShares: _viewportHeightShares,
      setPreviewViewportScroll: setPreviewViewportScroll,
      previewViewportScroll: previewViewportScroll,
      setPreviewSidebarScroll: setPreviewSidebarScroll,
      previewSidebarScroll: previewSidebarScroll,
      previewLayoutActiveRef: previewLayoutActiveRef,
      setTranscriptOpen: setTranscriptOpen,
      transcriptOpen: transcriptOpen,
      setTranscriptScroll: setTranscriptScroll,
      transcriptScroll: transcriptScroll,
      _transcriptOn: _transcriptOn,
      nowTick: nowTick,
      lastActivityRef: lastActivityRef,
      notifications: notifications,
      _sidebarVisibleRef: _sidebarVisibleRef,
      _settingNoticeTimer: _settingNoticeTimer,
      _settingNoticeBuffer: _settingNoticeBuffer,
      _maxDims: _maxDims,
      _prevDims: _prevDims,
      _lastSidebarVerdict: _lastSidebarVerdict,
      _lastWideVerdict: _lastWideVerdict,
      _dimsDecision: _dimsDecision,
      _stickyRowsRef: _stickyRowsRef,
      queueHintUsesRef: queueHintUsesRef,
      ctrlCAt: ctrlCAt,
      ctrlDAt: ctrlDAt,
      escAt: escAt,
      ctrlCBusyEsc: ctrlCBusyEsc,
      showHint: showHint,
      dictating: dictating,
      toggleDictation: toggleDictation,
      handleInputChange: handleInputChange,
      exitNativePassthrough: exitNativePassthrough,
      _decisionHoverOn: _decisionHoverOn,
      lineClickAt: lineClickAt,
      lineHoverAt: lineHoverAt,
      mouseDispatcherRef: mouseDispatcherRef,
      attachClipboardImage: attachClipboardImage
    }
  };
}

module.exports = { useAppSessionState };
