"use strict";
function renderApp(ctx) {
  // ── KHY_THREE_COLUMN / three-column mode: RETIRED 2026-11-22 ───────────────
  // Verdict [DESIGN-ARCH-223] (human): retire, do not wire. The flag was only
  // computed here and never consumed; `previewLayoutMode` (:7049) is the live
  // wide-screen split (≥122 cols) — this was a 2nd impl of the same need.
  // `ink-components/ThreeColumnLayout.js` + `ChatColumn.js` lose their entry
  // point with it: kept as unwired/design-backed code, disposal in 222 batch.

  // Overlay nodes — extracted so both layout paths can render them on top.
  const overlayNodes = ctx.h(ctx.Box, {
    flexDirection: 'column'
  }, ctx.query.controlRequest ? ctx.h(ctx.CollaborationPrompt, {
    request: ctx.query.controlRequest.request,
    onResolve: ctx.query.resolveControl,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.messageCenterOpen ? ctx.h(require('./MessageCenterPanel').MessageCenterPanel, {
    snapshot: ctx.messageCenterSnapshot || {
      sessions: [],
      messages: [],
      notifications: [],
      preferences: []
    },
    view: ctx.messageCenterView,
    search: ctx.messageCenterSearch,
    scroll: ctx.messageCenterScroll,
    cols: ctx._overlayCols,
    rows: ctx._resRows,
    composer: ctx.messageCenterComposer,
    statusLine: ctx.messageCenterStatus
  }) : null, ctx.modelPicker ? ctx.h(ctx.ModelPicker, {
    choices: ctx.modelPicker.choices,
    defaultValue: ctx.modelPicker.defaultValue,
    onResolve: ctx.resolveModelPicker,
    recent: ctx.modelPicker.recent,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.gatewayProgress && !ctx.modelPicker ? ctx.h(ctx.ProgressBar, {
    ...ctx.gatewayProgress
  }) : null, ctx.rewindPicker ? ctx.h(ctx.RewindPicker, {
    targets: ctx.rewindPicker.targets,
    onResolve: ctx.resolveRewindPicker,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.rollbackPicker ? ctx.h(ctx.RewindPicker, {
    targets: ctx.rollbackPicker.targets,
    title: '选择要回滚到的检查点（↑/↓ 选择，回车确认）',
    onResolve: ctx.resolveRollbackPicker,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.formFlow ? ctx.h(ctx.FormFlow, {
    fields: ctx.formFlow.fields,
    title: ctx.formFlow.title,
    onResolve: ctx.resolveFormFlow
  }) : null,
  // /命令的参数面板(↑↓ 选参数 · ←→ 调值 · 回车执行 · Esc 返回)。
  ctx.paramPanel ? ctx.h(ctx.ParamPanel, {
    cmd: ctx.paramPanel.cmd,
    specs: ctx.paramPanel.specs,
    onResolve: ctx.resolveParamPanel
  }) : null, ctx.khyosOpen ? ctx.h(ctx.KhyOsView, {
    onExit: () => ctx.setKhyosOpen(false)
  }) : null, ctx.topologyView ? ctx.h(ctx.Box, {
    flexDirection: 'column'
  }, ctx.h(ctx.TopologyPanel, {
    forest: ctx.topologyView.forest,
    currentId: ctx.topologyView.currentId,
    degraded: ctx.topologyView.degraded
  }), ctx.h(ctx.Text, {
    dimColor: true
  }, '（Esc / 回车 关闭)')) : null);

  // ── Preview 布局 (对齐 layout-preview.html) ──────────────────────────────
  // 结构: 标题栏 + 横幅 + 分割(左 MAIN + 右 SIDEBAR) + 底部固定层。
  // 无左会话栏。门控 KHY_PREVIEW_LAYOUT (默认宽终端 ≥122 列自动开)。
  // 判定**必须在 `_viewportHeight` 之前**(该账本要按布局扣 topbar/分隔线);
  // 而 `previewLayoutActiveRef`(还要看 inputActive/_overlayOwnsLive)留在原位。
  // 同步到 ref,供 useInput 键盘处理器读取。
  ctx.previewLayoutActiveRef.current = !!(ctx.previewLayoutMode && ctx.inputActive && !ctx._overlayOwnsLive);
  // 鼠标行 → 行数组下标还要减掉「视口上方的 live chrome」。两套布局不同:
  //   · PreviewLayout:Topbar 1 行画在分割区之上 ⇒ 视口首行 = 帧首行 + 1;
  //   · legacy:Static 横幅被 ink 提升出树,live 帧的第一个节点就是视口所在行 ⇒ 0。
  // 行数取自 chrome 账本本身(topbarRows),不在此处重复写数字。
  ctx._viewportTopChromeRef.current = ctx.previewLayoutActiveRef.current ? Number(ctx._viewportHeightShares.topbarRows) || 0 : 0;

  // [diag] KHY_TUI_DIAG_H=1 → 把本帧的高度账本打到 stderr,用于核对 chrome 是否漏项
  // (与 KHY_TUI_DIAG 同族:都是真终端排查用的 stderr 开关,默认关、不参与行为分支)。
  // 排「输出回显看不见」时先开它,再把实测帧行数与 rows 对比 —— 帧行数 ≥ rows 就会
  // 触发 ink 的 fullscreen 清屏,备用缓冲区下等于把转录整片抹掉。
  if (process.env.KHY_TUI_DIAG_H === '1') {
    try {
      process.stderr.write(`[diagH] rows=${ctx._resRows} preview=${ctx.previewLayoutActiveRef.current} viewport=${ctx._viewportHeight}` + ` input=${ctx._viewportHeightShares.inputRows} status=${ctx._viewportHeightShares.statusRows}` + ` spinner=${ctx._viewportHeightShares.streamingRows} extra=${ctx._viewportHeightShares.extraRows}` + ` slack=${ctx._viewportHeightShares.slack}` + ` topbar=${ctx._viewportHeightShares.topbarRows} sep=${ctx._viewportHeightShares.sepRows}` + ` panel=${ctx._toolExecRows}\n`);
    } catch {
      /* diag only */
    }
  }

  // Pre-compute topologyView overlay element outside h() call args to avoid nested ternary
  // parser ambiguity that causes "missing ) after argument list" at the closing paren.
  const _topologyViewEl = ctx.topologyView ? ctx.h(ctx.Box, {
    flexDirection: 'column'
  }, ctx.h(ctx.TopologyPanel, {
    forest: ctx.topologyView.forest,
    currentId: ctx.topologyView.currentId,
    degraded: ctx.topologyView.degraded
  }), ctx.h(ctx.Text, {
    dimColor: true
  }, '（Esc / 回车 关闭)')) : null;

  // Spinner 的三个数（stalled / elapsedSec / tokens）走**单一真源** _spinnerProgress
  // （纯函数，appHostHelpersLeaf.test.js 锁着 3s 阈与各字段语义）。此前这里手写过一份等价
  // 副本，漂出三个可见错误：毫秒差与字面量 3 比较（应为 3000ms）→ 忙碌中几乎恒显「⏳ 等待中」；
  // elapsedSec 直接传 Date.now()（时间戳当秒数）→ meta 渲染成「 · 20719231d」；
  // tokens 取 query.tokenEstimate —— 该字段在 TUI 查询层**没有生产者**，恒为 0，于是
  // 「~N tok」永不显示。文案要按实际数据渲染，前提是这三个数得真是实际数据。
  //
  // ⚠ 位置是根因级的（2026-09-23 用户截图「Ink TUI init failed: Cannot access
  // '_spin' before initialization」）：_liveRegionEl 的 h() 参数**急切求值**，其
  // STREAMING_STATUS 分支（busy && …）在 6701 处读 `_spin` —— 声明若留在原来的
  // 6855（首个 return 之前），首个 busy 渲染走到 _liveRegionEl 时 `_spin` 还在
  // TDZ，整棵 TUI 崩溃降级。故声明必须上移到首个使用点（_liveRegionEl）之前；
  // 其依赖（query/nowTick/lastActivityRef/busy）在 6565 前均已就绪，移动零语义差。
  const _spin = ctx._spinnerProgress(ctx.query.turnStartedAt || 0, ctx.nowTick, ctx.lastActivityRef.current, ctx.query.streaming);

  // ── T-048 项3:决策行悬浮高亮的 1003 追踪运行时开闭 ──────────────────────
  // ⚠ 位置是根因级的（2026-11-23 用户实测「Ink TUI init failed: _menuHoverOn is
  // not defined」）：本 effect 原在组件层（约 :8033），deps 数组急切求值
  // `_menuHoverOn/_menuHoverWanted` —— 而这两个 const 声明在**上方条件块内**
  //（菜单/面板挂载期那段，:7499-7500），组件层看不见 ⇒ 每次渲染 TUI 必崩，
  // 靠"降级经典命令行"把 crash 藏住了，单测没渲染到这条路径所以全绿。
  // 修法：effect 本体下移到与菜单 consts **同一个块内**、紧挨菜单 effect 之后
  // （effect 声明序即运行序：菜单 effect 先跑、本 effect 收尾重申联合口径，
  // 与原设计一致）。主体在模块级 _runDecisionHoverBytes；门控关 ⇒ 整体不跑
  // ⇒ 一个字节都不写，鼠标事件流量逐字节回退今日。

  // Pre-compute the live region element outside h() args. The inline ternary
  // `inputActive ? h(innerBox, ...) : null` confuses the parser when nested
  // inside h(outerBox, props, child1, ternary, child3, child4) because the
  // closing ) of h(innerBox, ...) is mistaken for the end of h(outerBox, ...)'s
  // argument list, producing "missing ) after argument list".
  const _liveRegionEl = ctx.inputActive ? ctx.h(ctx.Box, {
    key: 'live',
    flexDirection: 'column'
  }, ctx.h(ctx.Box, {
    flexDirection: 'row',
    alignItems: 'flex-start',
    height: ctx._viewportHeight,
    flexShrink: 0
  },
  // ── 左列:可滚动消息视口 ──────────────────────────────────────────
  // 内容 = committed messages + streaming + activity → 统一投影为 _mainContentLines
  // Viewport 只渲染可见行,高度固定 = 终端高度 - 输入框 - 页脚 - 余量
  // ── 区域② MAIN 左列 — 可滚动视口 ────────────────────────────────
  //   全部内容(committed + streaming + activity)投影为 _mainContentLines,
  //   Viewport 只渲染可见行,高度固定,内容滚动不带动输入框。
  //   特殊视图(Transcript/Shell/Plan/Help)有独立视口,此处跳过。
  ctx.transcriptOpen && ctx._transcriptView ? ctx.h(ctx.TranscriptView, {
    lines: ctx._transcriptView.lines,
    scroll: ctx.transcriptScroll,
    showAll: ctx.expanded,
    rows: ctx._resRows
  }) : ctx.shellViewOpen ? ctx.h(ctx.ShellView, {
    streaming: ctx.query.streaming,
    scroll: ctx.shellScroll
  }) : ctx.showHelp ? ctx.h(ctx.HelpMenu, {
    cols: ctx._overlayCols,
    rows: ctx._viewportHeight
  }) : ctx.planPhase === 'generating' ? ctx.h(ctx.PlanApproval, {
    generating: true,
    genText: ctx.planGenText
  }) : ctx.planPhase === 'reviewing' ? ctx.h(ctx.PlanApproval, {
    plan: ctx.currentPlan
  }) : ctx.h(ctx.Viewport, {
    key: 'main-viewport',
    height: ctx._viewportHeight,
    lines: ctx._mainContentLines,
    // 逐行角色(与 lines 同长同序);null → 不着色,逐字节回退。
    lineRoles: ctx._mainContentRoles,
    // 思维链折叠块底色(与 lineRoles 同长同帧的 folds 数组);
    // null → 不加底色,逐字节回退。
    lineFolds: ctx._mainContentFolds,
    // T-048 项3:悬浮行下标 + per-row hover handler。两者都自带
    // 门控 ⇒ 门控关时 Viewport 一个 prop 都不挂(逐字节回退)。
    hoveredLine: ctx.hoveredLine,
    lineHoverAt: ctx.lineHoverAt,
    // 折叠行逐条点击;null → 一行 handler 都不挂,逐字节回退。
    lineClickAt: ctx.lineClickAt,
    scroll: ctx.mainViewportScroll,
    onScroll: ctx.setMainViewportScroll,
    autoScroll: true,
    emptyText: '  暂无对话，输入消息开始……',
    // 空对话时左列也要撑满 flex 行(flexGrow:1),否则树内看板
    // (flexShrink:0)贴着空态文字后面画,浮在正文中间 —— 2026-09-24
    // 用户截图实证。非空分支的根 Box 本就带 flexGrow,这里只是把
    // 空分支拉齐;仅本 flex row 调用方开(PreviewLayout 列式父容器不开)。
    grow: true,
    // ⚠ **死 prop(别再照它做宽度推断)**:Viewport **从不读 `width`**
    //   (全文件 0 命中)。折行一律发生在上面 `_mainContentLines` 的
    //   `cols` 计算里,这里传的宽度不参与布局。保留仅为不破坏历史 shape,
    //   它会造成「宽度已受控」的假象 —— 若据此以为渲染层会按它折行,
    //   会与 `selection.js` 的「屏幕行 == 数组下标」不变量冲突。
    //   见 [DESIGN-ARCH-119] §4.2.1。
    width: ctx._railCols(0) || Number(ctx._resCols) || 80,
    // 自绘选择的反色渲染。门控关 / 无选区 → null → Viewport 走
    // 原来的单 <Text> 分支,**逐字节不变**(硬承诺,见 Viewport.js)。
    selection: ctx._selectOn ? ctx.selectRegion : null
  }),
  // Right-column board (任务#8/#11) — always inside the flex row:
  ctx._sidebarOn && !ctx._railOut ? ctx._bannerInLive ? ctx.h(ctx.Box, {
    flexDirection: 'column',
    flexShrink: 0,
    justifyContent: 'flex-start',
    marginTop: ctx._bannerVersionOffset
  }, ctx.h(ctx.SidebarPanel, {
    ...ctx._sidebarProps,
    stableRows: ctx._sidebarStableRowsV,
    fitContent: false,
    selectedTool: ctx.selectedTool
  })) : ctx.h(ctx.Box, {
    flexDirection: 'column',
    flexShrink: 0,
    justifyContent: 'flex-start',
    alignSelf: 'flex-start'
  }, ctx.h(ctx.SidebarPanel, {
    ...ctx._sidebarProps,
    stableRows: ctx._sidebarFillRowsV,
    fitContent: false,
    selectedTool: ctx.selectedTool
  })) : null),
  // end upper row — everything below stays full terminal width

  // ── 区域④ TASK_PANEL(全宽任务看板)─────────────────────────────────
  ctx.h(ctx.TaskListPanel, {
    key: 'task-panel',
    tick: ctx.nowTick,
    ...ctx._taskProps,
    ...(ctx.tasksHidden ? {
      lines: [],
      hidden: 0,
      hiddenLines: []
    } : {})
  }),
  // ── 区域④b TOOL_EXECUTION_PANEL(结构化工具执行输出·三级区域)─────────
  // 第 1 区用户指令 / 第 2 区过程 / 第 3 区总结,次序由 toolExecutionReport 的
  // REPORT_ZONES 决定(组件只按 zones 下标画)。opts 与账本**同一份**
  // （_toolExecOpts，含 maxRows 预算）——各写一份就会「账本记 7 行、面板画 12 行」。
  // 门关 → sink 返 null → 此处不画、账本加 0。
  ctx.h(ctx.ToolExecutionPanel, {
    key: 'tool-exec-panel',
    ...ctx._toolExecOpts
  }),
  // ── 区域⑤ COMPLETION_MENU(斜杠命令补全菜单)────────────────────────
  // props 来自账本（`_completionMenuProps`）：`maxRows` 决定一页画几条，
  // 与 `completionH` 同源 ⇒ 账本扣的行数 == 这里画出的行数(BUG-60)。
  ctx._completionMenuProps ? ctx.h(ctx.CompletionMenu, ctx._completionMenuProps) : null,
  // Reverse-incremental history search prompt (Ctrl+R).
  ctx.revSearch && ctx._HistorySearchOverlay ? ctx.h(ctx._HistorySearchOverlay, {
    state: ctx.revSearch
  }) : null, ctx.hint ? ctx.h(ctx.Text, {
    dimColor: true
  }, ctx.hint) : null,
  // ── 区域⑤b STREAMING_STATUS(输入框正上方)──────────────────────────
  // ⚠ 这里**刻意不画边框**(2026-09-24 用户截图:「spinner 旁边有白框,不美观」)。
  // 曾经的写法是 `borderBottom: true` + `borderStyle: 'single'`,注释以为只画一条下边线,
  // 但 ink 的语义是「设了 borderStyle 就四边全画」—— 实际渲染成一个把状态行整个框住
  // 的白色矩形(上/下/左/右四边),而且白框是亮色、状态文案是灰/黄,视觉上框比内容还重。
  // 状态行不是需要「框起来」的卡片,它是一行瞬态提示,与上方流式区靠**空行**分隔即可。
  // 记两笔账(同一处改动,必须一起改,否则 H1 会破):
  //   · 行数:见下方 `spinnerH`(3 → 1);
  //   · 视觉:由 Spinner 自己用颜色做层级(状态语义暗 / 动作白 / meta 更暗),不靠边框。
  // 压缩过程显示（规则 2.6）：status==='compacting' 时 query.compaction 携带
  // 真实阶段/地板 → 挂 CompactionProgress 进度条替代 spinner（压缩进度有自己的
  // UI，不叠加——interruptHint 同一约定）。此前该组件在 App 里是**死 import**，
  // 压缩期间 TUI 只显示 spinner 文案，用户无法区分「在压缩」与「卡住」。
  ctx.busy && !ctx.awaitingUserChoice && !ctx._overlayOwnsLive ? ctx.h(ctx.Box, {
    flexDirection: 'column',
    paddingX: 2,
    paddingY: 0
  }, ctx.query.compaction ? ctx.h(ctx.CompactionProgress, {
    compaction: ctx.query.compaction
  }) : ctx.h(ctx.Box, null, ctx.h(ctx.Spinner, {
    label: ctx._turnPhaseLabel(ctx.query.turnPhase, ctx._getStatusLabel(ctx.query.status, ctx._liveActivity(ctx.query.status, ctx.query.streaming, ctx.query.statusDetail) || ctx._taskActivity())),
    dimColor: false,
    // 状态透明(102 §6.4):detail 优先于 label(更具体,如「读取 src/x.js」);
    // 这三个数来自 _spinnerProgress(单一时钟源,turnStartedAt + nowTick +
    // lastActivityRef),不再在渲染体里手算 —— 手算副本正是文案与实际状态脱节的成因。
    detail: ctx.query.statusDetail || '',
    stalled: ctx.busy && _spin.stalled,
    stalledSec: ctx.busy ? _spin.stalledSec : 0,
    elapsedSec: _spin.elapsedSec,
    tokens: _spin.tokens
  }))) : null,
  // Control-request overlay
  ctx.query.controlRequest ? ctx.h(ctx.CollaborationPrompt, {
    request: ctx.query.controlRequest.request,
    onResolve: ctx.query.resolveControl,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.modelPicker ? ctx.h(ctx.ModelPicker, {
    choices: ctx.modelPicker.choices,
    defaultValue: ctx.modelPicker.defaultValue,
    onResolve: ctx.resolveModelPicker,
    recent: ctx.modelPicker.recent,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.gatewayProgress && !ctx.modelPicker ? ctx.h(ctx.ProgressBar, {
    ...ctx.gatewayProgress
  }) : null, ctx.rewindPicker ? ctx.h(ctx.RewindPicker, {
    targets: ctx.rewindPicker.targets,
    onResolve: ctx.resolveRewindPicker,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.rollbackPicker ? ctx.h(ctx.RewindPicker, {
    targets: ctx.rollbackPicker.targets,
    title: '选择要回滚到的检查点（↑/↓ 选择，回车确认）',
    onResolve: ctx.resolveRollbackPicker,
    cols: ctx._overlayCols,
    rows: ctx._resRows
  }) : null, ctx.formFlow ? ctx.h(ctx.FormFlow, {
    fields: ctx.formFlow.fields,
    title: ctx.formFlow.title,
    onResolve: ctx.resolveFormFlow
  }) : null,
  // /命令的参数面板(与 legacy 区域同一对 props,宽窄终端不分叉)。
  ctx.paramPanel ? ctx.h(ctx.ParamPanel, {
    cmd: ctx.paramPanel.cmd,
    specs: ctx.paramPanel.specs,
    onResolve: ctx.resolveParamPanel
  }) : null, ctx.khyosOpen ? ctx.h(ctx.KhyOsView, {
    onExit: () => ctx.setKhyosOpen(false)
  }) : null, _topologyViewEl) : null;

  // Preview layout — early return when wide terminal + input active.
  if (ctx.previewLayoutMode && ctx.inputActive && !ctx._overlayOwnsLive) {
    const PreviewLayout = require('./PreviewLayout');
    return ctx.h(PreviewLayout, {
      titleBar: {
        title: 'khy-os TUI'
      },
      banner: null,
      staticItems: ctx._staticItemsForStatic,
      bannerElement: ctx._liveBannerElement,
      // 转录行投影 + 预算内高度:PreviewLayout 把它放进**应用内** Viewport。
      // 旧实现只把 live 工具/任务面板塞进 Viewport,整段转录走 <Static> → 备屏(非 CC 默认开)
      // 没有回滚缓冲 → 转录永远看不见(用户报「输出回显不可见」的直接成因)。
      lines: ctx._inlineTranscript ? ctx._mainContentLines : null,
      // 逐行角色,随 lines 一起进应用内 Viewport(见 PreviewLayout 的 lineRoles)。
      lineRoles: ctx._inlineTranscript ? ctx._mainContentRoles : null,
      // 思维链折叠块底色,与 lineRoles 同生死(同一份行投影、同一帧)——
      // 两侧必须同进同退,否则会出现「窄屏有底色、宽屏没有」的分叉。
      lineFolds: ctx._inlineTranscript ? ctx._mainContentFolds : null,
      // 折叠行逐条点击的命中回调,与 lineRoles 同生死(同一份行投影、同一帧)。
      lineClickAt: ctx._inlineTranscript ? ctx.lineClickAt : null,
      emptyText: '  暂无对话，输入消息开始……',
      expanded: ctx.expanded,
      streaming: ctx.query.streaming,
      status: ctx.query.status,
      // 压缩过程显示：压缩期间宽终端分支同样挂进度条（与 legacy 分支同一约定）。
      compaction: ctx.query.compaction || null,
      onToolErrorClick: ctx.handleToolErrorClick,
      taskProps: {
        ...ctx._taskProps,
        ...(ctx.tasksHidden ? {
          lines: [],
          hidden: 0,
          hiddenLines: []
        } : {})
      },
      tasksHidden: ctx.tasksHidden,
      // 区域④b 结构化工具执行面板（[DESIGN-ARCH-157]）。此前这里**漏了**：宽终端
      // （previewLayoutMode，≥122 列）在这段早退里 return，而面板的渲染点在下方 legacy
      // 分支 —— 于是宽终端上门开着、投影收着、账本扣着行，用户却一个字节都看不到。
      // 元素由本文件造好递进去（PreviewLayout 不 require sink，与 bannerElement 同款约定）。
      // opts 与账本同一份（_toolExecOpts，含 maxRows）⇒ 面板画几行，账本就是几行；
      // 行数也已前馈进 liveRegionBudget，viewportHeight 已扣掉它，PreviewLayout 不重复扣。
      toolExecutionPanel: ctx.h(ctx.ToolExecutionPanel, {
        key: 'tool-exec-panel',
        ...ctx._toolExecOpts
      }),
      nowTick: ctx.nowTick,
      value: ctx.value,
      offset: ctx.offset,
      placeholder: ctx.placeholder,
      accent: ctx.accent,
      vimEnabled: ctx.vimEnabled,
      vimMode: ctx.vimMode,
      mic: ctx._voiceInput && typeof ctx._voiceInput.triggerWinH === 'function' ? {
        active: ctx.dictating,
        onClick: ctx.toggleDictation
      } : null,
      completion: ctx.completion,
      selectedIndex: ctx.selectedIndex,
      completionPage: ctx._completionPage,
      completionMarginLeft: ctx._completionMarginLeft,
      // 补全框的行/列预算 —— 与 legacy 区域⑤ 的 `_completionMenuProps` 同一对真源
      // (`_cmBudget` / `_overlayCols`)。此前 PreviewLayout 收下 completion 却从不
      // 渲染它,宽终端(>=122 列)下 /菜单整棵不挂载(用户报「最大化后 / 菜单失效」)。
      completionMaxRows: ctx._completionMaxRowsRef.current,
      completionCols: ctx._overlayCols,
      // 过滤词 + 鼠标回调：与 legacy 区域⑤ 的 `_completionMenuProps` 同一对值
      // （ PreviewLayout 只转发，不自己造），宽终端与窄终端的菜单交互不分叉。
      completionQuery: ctx._completionMenuProps ? ctx._completionMenuProps.query : '',
      onCompletionItemPress: ctx._completionMenuProps ? ctx._completionMenuProps.onItemPress : undefined,
      onCompletionItemHover: ctx._completionMenuProps ? ctx._completionMenuProps.onItemHover : undefined,
      hint: ctx.hint,
      footer: {
        ...ctx.footer,
        contextTokens: ctx.query.contextTokens || 0,
        contextPlan: ctx.query.contextPlan,
        permissionMode: ctx.permissionMode,
        localMode: ctx.localMode,
        fastMode: ctx.fastMode,
        voiceMode: ctx.voiceMode,
        autoRedPass: ctx.autoRedPass,
        goalActive: ctx.goalActive,
        cooldownUntilMs: ctx.query.cooldownUntilMs || 0,
        modelStatus: ctx.footer.modelStatus
      },
      sidebar: {
        width: 45,
        workDir: process.cwd(),
        // 首帧后分帧填充（B4）：启动屏期/首帧不构建侧栏数据（buildSidebarTodos 走
        // taskStore.snapshot 扫盘），填充帧起每帧照旧 —— 见 _panelsFilled effect 注释。
        todos: ctx._panelsFilled ? ctx.buildSidebarTodos() : [],
        mcp: ctx._panelsFilled ? ctx.buildSidebarMcp() : [],
        lsp: ctx._panelsFilled ? ctx.buildSidebarLsp() : [],
        tools: ctx._panelsFilled ? ctx.buildSidebarTools(ctx.query.streaming) : [],
        queueLen: ctx.query.queueLen || 0,
        notifications: ctx.notifications,
        inputEcho: ctx.value || ''
      },
      width: Number(ctx._resCols) > 0 ? Number(ctx._resCols) : 80,
      // 高度走同一本 chrome 账本(_viewportHeight,已扣掉 topbar/分隔线/输入框/页脚/任务清单/
      // 忙态 spinner)——旧值 rows-8 没扣 topbar(1)+分隔线(1)与忙态 spinner(3),忙起来必触顶。
      viewportHeight: ctx._viewportHeight,
      viewportScroll: ctx.previewViewportScroll,
      onViewportScroll: ctx.setPreviewViewportScroll,
      sidebarScroll: ctx.previewSidebarScroll,
      onSidebarScroll: ctx.setPreviewSidebarScroll,
      overlays: overlayNodes
    });
  }

  // Boot screen: render BootScreen during init, then switch to main UI.
  if (ctx._bootScreenEl) {
    return ctx._bootScreenEl;
  }

  // (`_spin` 已上移到 _liveRegionEl 之前 —— TDZ 修复,见该处注释与上面的时钟真源说明。)

  return ctx.h(ctx.Box, {
    flexDirection: 'column',
    width: ctx._railContentCols || undefined
  },
  // ── 区域① BANNER(只画一次)──────────────────────────────────────────────
  // 默认:转录**不再**走 <Static>。理由见 _viewportHeight 上方注释 —— 本 TUI 跑在备用
  // 缓冲区,没有回滚缓冲,<Static> 写进去的行一旦滚出视口或被 fullscreen 清屏擦掉就
  // 永久消失(scrollbackPreserve 第三层还会把 fullStaticOutput 从全屏帧里剥掉 → 擦掉后
  // 不重画)。转录的唯一展示位是应用内 Viewport(_mainContentLines),滚轮/键盘都驱动它。
  // <Static> 只留横幅:它必须只画一次,不能每帧重发。
  // KHY_INLINE_TRANSCRIPT=0 → items 回退为 query.staticItems,整段转录仍由 <Static> 承载
  // (与修改前逐字节一致)。
  ctx.h(ctx.Static, {
    items: ctx._staticItemsForStatic
  }, item => {
    if (item.kind === 'banner') {
      return ctx._liveBannerElement;
    }
    return ctx.h(ctx.Transcript.MessageBlock, {
      key: item.key,
      msg: item.msg,
      expanded: ctx.expanded
    });
  }),
  // Live region (computed above to avoid nested ternary parser ambiguity).
  _liveRegionEl,
  // ── 区域⑥ PROMPT(输入框) — 固定底部 ─────────────────────────────────
  // props 在账本上方一次性构造（`_promptFrameProps`）：账本量的必须是**这一个**框。
  ctx._overlayOwnsLive ? null : ctx.h(ctx.PromptFrame, ctx._promptFrameProps),
  // ── 区域⑦ FOOTER(状态栏) — 固定底部 ─────────────────────────────────
  ctx._overlayOwnsLive ? null : ctx.h(ctx.FooterBar, {
    ...ctx.footer,
    cols: ctx._resCols,
    contextTokens: ctx.query.contextTokens || 0,
    contextPlan: ctx.query.contextPlan,
    permissionMode: ctx.permissionMode,
    localMode: ctx.localMode,
    fastMode: ctx.fastMode,
    voiceMode: ctx.voiceMode,
    autoRedPass: ctx.autoRedPass,
    goalActive: ctx.goalActive,
    cooldownUntilMs: ctx.query.cooldownUntilMs || 0,
    modelStatus: ctx.footer.modelStatus
  }));
}

module.exports = { renderApp };
