'use strict';

function computeViewportHeight(ctx) {
    
    const termRows = Number(ctx._resRows) > 0 ? Number(ctx._resRows) : 24;
    // PromptFrame 高度：向 PromptFrame 的帧高真源要行数（上边框 + 折行后的输入行
    // + 下边框）。此前这里写死 3 =「单行输入时」，而该前提在本 TUI 几乎从不成立：
    //   · 空态占位文案按 BUG-12 裁决整条折行、永不截断 ⇒ 60/40/30/20 列实测 4/5/6/9 行；
    //   · 多行输入（Ctrl+J / 粘贴）每行还各占一行 ⇒ 80 列四行即 6 行。
    // 账本恒扣 3 ⇒ 主内容槽**多报** 1~6 行，凡占用该槽的东西（? 浮层、补全菜单、
    // 转录视口）顶边框先掉出屏幕。叶子不可用 → 回落常量 3（= 改前形态）。
    let promptH = 3;
    try {
      const _pf = require('./PromptFrame');
      if (typeof _pf.frameRowCount === 'function') {
        const n = _pf.frameRowCount({
          value: ctx._promptFrameProps.value,
          offset: ctx._promptFrameProps.offset,
          placeholder: ctx._promptFrameProps.placeholder,
          cols: ctx._promptFrameProps.width,
          rows: ctx._promptFrameProps.rows,
          mic: ctx._promptFrameProps.mic,
        });
        if (Number.isFinite(n) && n >= promptH) promptH = Math.floor(n);
      }
    } catch {
      /* 叶子抛错 → 保持常量 3 */
    }
    // FooterBar 高度:1 行状态栏
    const footerH = 1;
    // TaskPanel 高度:头行(1) + 条目 + 尾切提示(0/1)。无清单 → 0(不占屏)。
    // 2026-10-02 移除 round 边框(DESIGN-ARCH-176 §3.1「去线条、用底色分层」)⇒ 2 行不再计入。
    // ⚠ 这里与 `chromeRegistry.js` 的 `taskPanel` 块是**同一公式的两份实现**(并行真源),
    //   两处必须同改;漏改其一会让 reserve 虚高 ⇒ StreamingBlock 每帧被压矮。
    // T-047 项①:空态占位行同样是画出来的 1 行(门控开且未被 tasksHidden/首帧隐藏),
    // 必须记进 taskH——漏记 ⇒ live 区多 1 行 ⇒ 触顶 ⇒ ink fullscreen 清屏(规则 4)。
    // chromeRegistry 的 taskPanel 块不在本批允许面内,它只服务 framePlan 诊断
    // (无 CI 门),空态那一行的分歧记在台账 T-047 遗留风险里。
    const taskLines = Array.isArray(ctx._taskProps.lines) ? ctx._taskProps.lines.length : 0;
    const taskPlaceholderH = taskLines === 0 && ctx._taskProps.placeholder === true ? 1 : 0;
    const taskH = taskLines > 0 ? 1 + taskLines + (ctx._taskProps.hidden > 0 ? 1 : 0) : taskPlaceholderH;
    // 忙态 spinner 块:两套布局都是 **1 行**。
    // · PreviewLayout:`Box{paddingX:2,paddingY:1}` 包一行 Spinner → 1+1+1 = 3;(历史形态)
    // · legacy:该处 Box 曾写 `borderBottom: true` + `borderStyle:'single'`,而 ink 的边框
    //   语义是「设了 borderStyle 就四边全画」→ 实际渲染成上/下两条边 + 1 行内容 = 3 行。
    //   历史账本据此按**实测**的 3 行记账(注释里写的「1 行内容 + borderBottom(1)」是错的)。
    // 2026-09-24 用户截图「spinner 旁边有白框」后,legacy 这条路**去掉了边框**(只留
    // paddingX:2 + 一行内容)→ 该块回到 **1 行**。账本必须跟着从 3 收到 1:那里多扣的
    // 2 行会白白矮化主内容视口(用户看到的直接后果就是消息区少两行)。
    // 忙态块高度:spinner 1 行;压缩进度条 CompactionProgress 3 行(marginTop 1 + 条行 +
    // 标签行,组件自身结构)。压缩期间账本必须按 3 记,否则 live 区被顶过 rows 触发 ink
    // fullscreen 清屏(见下方 chrome 注释的教训)。awaitingUserChoice 时该块不挂载 → 0。
    const _compactingNow = ctx.busy && !ctx.awaitingUserChoice && !!ctx.query.compaction;
    const spinnerH = ctx.busy && !ctx.awaitingUserChoice ? (_compactingNow ? 3 : 1) : 0;
    const hintH = ctx.hint ? 1 : 0;
    const revSearchH = ctx.revSearch && ctx._HistorySearchOverlay ? 1 : 0;
    // PreviewLayout 独有 chrome:标题栏 Topbar(1 行)+ 底部固定层顶上的分隔线(1 行)。
    // legacy 布局这两样都没有 → 0。**这是历史上唯一漏算的一对**,补上后 live 区才真正 < rows。
    const topbarH = ctx.previewLayoutMode ? 1 : 0;
    const sepH = ctx.previewLayoutMode ? 1 : 0;
    const slack = 1;
    // 除补全框以外的全部 chrome —— 下面的高度预算要它，`_otherChrome` 也要它。
    // ⚠ 这里**不含**面板行数：面板预算要扣 completionH 的真实值，而 completionH 到下方
    //   （menuRowCount 定稿处）才知道，那已经在 _cmBudget 之后 —— 在这里扣会成环。
    //   故 _chromeNoMenu 保持原样（门关时与改动前逐字节相同），面板预算在 completionH
    //   定稿后单独算（见下方「面板预算」块）。
    const _chromeNoMenu =
      footerH + spinnerH + taskH + hintH + revSearchH + topbarH + sepH + slack + 1 + ctx._approvalRows;
    // CompletionMenu 高度：一页最多 `ITEMS_PER_PAGE = 10` 条 + 页脚 1 + 圆角边框 2
    // = **13 行**。此前这里写 `Math.min(4, items + 1)`（注释「有补全时占 1-4 行」）——
    // 敲一个 `/` 就是 260 条候选，AO 分片实测改前「画 13/13/14/14/28 行 vs 记 4 行」
    // （80/60/40/30/20 列，`AO/repro-before.txt`）⇒ 主内容槽多报 9~24 行：输入行提示、
    // 帮助框、转录视口的顶边框一起掉出屏幕，live 区一旦 ≥ rows 还会触发 ink 的
    // fullscreen 清屏（80×24 原始字节流实测 `ESC[2J` × 1，`AO/insitu-before.txt`）。
    // 改为向组件的帧高真源要行数；叶子不可用 → 回落旧式。
    //
    // 行数还不够：13 行的框在 10 行高的分屏里比整屏还高，账本如实扣反而把 live 区推
    // 过 rows（同一台机器上 40×10 实测 `viewport=3 extra=13 ESC[2J ×1`）。所以账本先
    // 算「这个屏能给框几行」= 屏高 − 其余 chrome − 视口下限，作为 `maxRows` 交给组件；
    // 组件据此定一页画几条（画不下则整框让位、账本归零）。入参对象与区域⑤ 的渲染共用
    // 同一份（BUG-59 的 `_promptFrameProps` 手法）——两处各写一份，账本就量了另一个框。
    let _cmBudget = 0; // 0 = 不给预算（= 组件今日形态）
    try {
      const _liveMin = require('../chromeBudget').LIVE_MIN;
      _cmBudget = Number.isFinite(_liveMin) ? termRows - promptH - _chromeNoMenu - _liveMin : 0;
    } catch {
      /* 叶子不可用 → 不设预算，保持今日形态 */
    }
    let completionH = ctx.completion.active ? Math.min(4, (ctx.completion.items?.length || 0) + 1) : 0;
    // 页大小 = 预算的函数，页码 = 高亮下标的函数，**都只在这里算一次**：
    // 改前页码另存一份 `completionPage` state，由键盘处理用闭包里的 `selectedIndex`
    // 同步 —— 索引走函数式更新会前进，闭包读到的旧索引却让页码停在第 0 页，
    // 连按 ↓ 越过一页后高亮跑到框外（BUG-61，`AQ/repro-before-40x24.txt`）。
    let _cmPerPage = 10;
    try {
      const _cm = require('./CompletionMenu');
      if (typeof _cm.perPageFor === 'function') _cmPerPage = _cm.perPageFor(_cmBudget);
    } catch {
      /* 叶子不可用 → 保持今日页大小 10 */
    }
    ctx._completionPerPageRef.current = _cmPerPage; // 键盘翻页读它，不再各写一份常量
    // 外传给 PreviewLayout 分支(与 legacy 区域⑤ 共用同一份预算)。
    ctx._completionMaxRowsRef.current = _cmBudget;
    ctx._completionPage = ctx.completion.active
      ? Math.floor(Math.max(0, Number(ctx.selectedIndex) || 0) / _cmPerPage)
      : 0;
  // ── 菜单/面板挂载期开悬停追踪（2026-10-10 用户报「悬停和点击对照不清晰」）────
  // 默认档只开 1000/1002：1003(any-motion)是 60~120Hz 洪流，常开必然吞掉拖选。
  // 但补全菜单/参数面板开着的那几秒里，「鼠标悬在哪一行」比「在菜单上拖选文字」
  // 重要得多 —— 不开 1003 的话 onMouseOver 一次都不触发，用户完全无法预览会选中
  // 谁，点击自然「对不上」。所以这期间**追加** 1003（与 select 档正交，
  // tui/AGENTS.md §0.9.4），关闭时只撤 1003，不动 1000/1002。
  // 门控 KHY_MENU_HOVER 默认开；显式 0/false/off/no → 一个字节都不写。
  const _menuHoverOn = !!ctx.completion.active || !!ctx.paramPanel;
  const _menuHoverWanted = _menuHoverOn && ctx._menuHoverEnabled(process.env);
  ctx.React.useEffect(() => {
    const disp = ctx.mouseDispatcherRef.current;
    if (!disp || typeof disp.setHover !== 'function') return undefined;
    if (!process.stdout || !process.stdout.isTTY) return undefined;
    disp.setHover(_menuHoverWanted);
    if (!_menuHoverOn) return undefined; // 没开过就不写字节（保持初始档）
    try {
      // 只追加/撤销 1003：enableBytes({hover}) 会重写整组，这里要的是「正交追加」。
      process.stdout.write(_menuHoverWanted ? '\x1b[?1003h' : '\x1b[?1003l');
    } catch {
      /* fail-soft — 终端已消失时不该让渲染崩 */
    }
    return undefined;
  }, [_menuHoverOn, _menuHoverWanted]);

  // T-048 项3:决策行悬浮高亮的 1003 追踪运行时开闭。**必须与上方菜单 effect
  // 同块**（deps 急切求值 _menuHoverOn/_menuHoverWanted，这两个 const 只在本
  // 块内可见——组件层引用会 ReferenceError 崩掉整个 TUI，2026-11-23 实测）。
  // 声明序即运行序：菜单 effect 先跑（关闭帧可能 setHover(false)），本 effect
  // 收尾重申联合口径。门控关 ⇒ 整体不跑 ⇒ 一个字节都不写（逐字节回退今日）。
  ctx.React.useEffect(() => {
    if (!ctx._decisionHoverOn) return undefined;
    return ctx._runDecisionHoverBytes(ctx.mouseDispatcherRef.current);
  }, [ctx._decisionHoverOn, _menuHoverOn, _menuHoverWanted]);

    ctx._completionMenuProps = ctx.completion.active
      ? {
          completion: ctx.completion,
          selectedIndex: ctx.selectedIndex,
          marginLeft: ctx._completionMarginLeft,
          page: ctx._completionPage,
          cols: ctx._overlayCols,
          maxRows: _cmBudget,
          // 过滤词（触发符到光标处的那一段）→ 菜单按它把标签里的命中段加粗，
          // 「为什么列出这几条」一眼可见。取不到区间时退化为空串 = 不加粗。
          query: (() => {
            try {
              const s = Math.max(0, Number(ctx.completion.start) || 0);
              const e = Math.max(s, Number(ctx.completion.end) || 0);
              return ctx.value.slice(s, e);
            } catch {
              return '';
            }
          })(),
          // 右对齐徽标：这条命令带参数面板就挂「⚙ 可调」——用户在按回车前就知道
          // 会开面板而不是直接执行。hasSpecs 内部带缓存，逐帧问不贵。
          badgeOf: (it) => {
            try {
              const cmd = String((it && (it.value || it.label)) || '').replace(/^\//, '');
              if (!cmd || ctx.completion.kind !== 'slash') return '';
              return require('../commandParamSpecs').hasSpecs(cmd, process.env)
                ? require('./CompletionMenu').BADGE
                : '';
            } catch {
              return '';
            }
          },
          // 鼠标层：单击条目 = 对该条目走回车那套接受逻辑；悬停只在高亮（1003
          // 全开时才有事件）。两个 handler 都不挂时组件逐字节回退旧渲染。
          onItemPress: (idx) => {
            const item = ctx.completion.items[idx];
            // 与回车同一道闸：带可调参数的斜杠命令先开参数面板（openParamPanel
            // 无规格时返回 false，这里就逐字节落回 acceptCompletionItem）。
            // 同样先清空输入，Esc 会在面板里放回原文。
            if (ctx.completion.kind === 'slash' && item && ctx.openParamPanel(item.value, ctx.value)) {
              ctx.textInput.setText('', 0);
              return;
            }
            ctx.acceptCompletionItem(ctx.completion, item, ctx.value);
          },
          onItemHover: (idx) => ctx.setSelectedIndex(idx),
        }
      : null;
    if (ctx.completion.active) {
      try {
        const _cm = require('./CompletionMenu');
        if (typeof _cm.menuRowCount === 'function') {
          const n = _cm.menuRowCount(ctx._completionMenuProps);
          if (Number.isFinite(n)) completionH = Math.floor(n);
        }
      } catch {
        /* 叶子抛错 → 保持旧式 Math.min(4, …) */
      }
    }
    // 账本自带封顶：视口有 `Math.max(3, …)` 下限，屏幕太矮时「如实扣行」会让
    // live 区 ≥ rows —— 那会触发 ink 的 fullscreen 清屏分支（备用缓冲下等于抹掉
    // 转录），正是本账本存在的理由。故矮屏宁可退回少扣（= 改前行为），不破
    // `live < rows` 这条硬约束。
    const _otherChrome = _chromeNoMenu + completionH;
    promptH = Math.min(promptH, Math.max(3, termRows - _otherChrome - 3));

    // ── 面板预算（与 _cmBudget 同一手法，见其注释）──────────────────────────
    // 补全框「13 行的框在 10 行分屏里比整屏还高」的教训同样适用于结构化工具执行面板：
    // 按「它想要几行」如实记账，会把 live 区推过 rows（40×10 实测 `viewport=3 extra=13
    // ESC[2J ×1`）。故这里算「这个屏能给面板几行」= 屏高 − 账本里除面板以外的**全部**行
    // − 视口下限 − 1，再交给 sink；画不下则整块让位、账本归零。
    //
    // 为什么必须放在这里（completionH 定稿之后）：面板预算要扣 completionH 的**真实值**。
    // completionH 最终来自 `CompletionMenu.menuRowCount()`（可到 14 行，不是
    // `Math.min(4, items+1)` 的 4 行）—— 曾按 4 行预留，实测 35/360 种几何下帧行数 > rows。
    // 而 completionH 又依赖 _cmBudget，_cmBudget 依赖 _chromeNoMenu ⇒ 顺序只能是
    //   _chromeNoMenu → _cmBudget → completionH → 面板预算
    // 在 _chromeNoMenu 处一起算会成环，故面板那一项刻意不在 _chromeNoMenu 里。
    //
    // `_chromeExact` 与 `chromeRows(shares)` 逐项对应（**不含** _chromeNoMenu 里那个 +1：
    // 那是给 promptH 封顶用的保守余量，不是 chromeRows 的成员；多扣一行面板就少一行）。
    // 有了它，尾行纪律才是精确的：
    //   chromeRows(shares) = _chromeExact + completionH + _toolExecRows ≤ rows − LIVE_MIN − 1
    // ⇒ LIVE_MIN 地板永不被顶住 ⇒ painted = chrome + liveBudget 恒 < rows。
    // 门关 → sink 的 panelRows 返 0 ⇒ 面板一项恒 0，本预算算出来也无消费者画出行。
    const _chromeExact =
      promptH + footerH + spinnerH + taskH + completionH + hintH + revSearchH + ctx._approvalRows + slack + topbarH + sepH;
    let _panelBudget = 0; // 0 = 一块都不给（= 面板整块让位）
    try {
      const _liveMin = require('../chromeBudget').LIVE_MIN;
      _panelBudget = Number.isFinite(_liveMin)
        ? Math.max(0, termRows - _chromeExact - _liveMin - 1)
        : 0;
    } catch {
      /* 叶子不可用 → 不设预算，保持今日形态 */
    }
    // 面板的可用显示列数。**必须给**：Ink 的 <Text> 默认 wrap='wrap'，一行超宽就折成多行，
    // 于是「账本记 7 行、终端画 13 行」——少算的那几行又把 live 区顶过 rows，正是本账本要防的
    // 那类 fullscreen 清屏（本仓同一坑的明文记载见上方转录路径按 _mainContentCols 预折行）。
    //
    // 基准是 `_overlayCols` 而不是裸 `_resCols`：右栏 rail（KHY_SIDEBAR_RAIL，默认开）会把最右
    // 几列预留给带外画的看板，`_overlayCols` 就是仓里「全宽元素的可用列宽」真源（其注释与这里
    // 是同一条坑：「按全宽排版 → 软换行成没被高度账本数过的视觉行」）。漏算 rail 会欠钳十几列，
    // 宽字段在 ink 里折行、续行落到盒子左沿。
    // 宽屏(previewLayoutMode)分支还要再减掉固定侧栏 45 列（见下方 PreviewLayout 的 sidebar.width），
    // 再减 2 是面板 Box 自己的 paddingX:1x2。
    //
    // 判据用 `previewLayoutMode` 单独一项，**不是**渲染分支的完整条件
    // （previewLayoutMode && inputActive && !_overlayOwnsLive）：后者里的 inputActive /
    // _overlayOwnsLive 在本函数此处还读不到（_overlayOwnsLive 到 :7555 才声明，TDZ）。
    // 这与账本既有口径一致——topbarH/sepH 同样只按 previewLayoutMode 记，不叠那两个条件。
    // 代价仅是「宽终端 + 输入不活跃」时 legacy 分支多钳 45 列（ cosmetic：不折行、不溢出），
    // 换来的是不为列宽单开第三套布局判据。
    // 列宽只影响文本、不影响行数（sink 的 _clip 保证一行钳完还是一行），故高度账本不受影响。
    const _panelCols = Math.max(
      0,
      (Number(ctx._overlayCols) > 0 ? Number(ctx._overlayCols) : 80) - 2 - (ctx.previewLayoutMode ? 45 : 0)
    );
    // 权威面板行数：**只在这里算一次**。同一份 opts 也存到外层 _toolExecOpts，渲染处的
    // <ToolExecutionPanel> 读它 —— 否则「账本记的行数」与「面板画的行数」会漂移。
    // cols 与 maxRows/rows 同在同一个键里：sink 的报告缓存按 (投影, 指令, cap, cols) 缓存，
    // 账本与面板传不同的 cols 会每帧互相驱逐缓存（§0.3 渲染 < 16ms）。
    ctx._toolExecOpts = {
      messages: ctx.query.messages,
      rows: termRows,
      maxRows: _panelBudget,
      cols: _panelCols,
    };
    const _toolExecRows = ctx.toolExecutionSink.panelRows(ctx._toolExecOpts);
    // 结构化工具执行面板（[DESIGN-ARCH-157]）占的行数**必须进这个账本**，而不是只进
    // taskLineCount：taskLineCount 喂的是 resolveStreamReserve，而 _streamReserve  downstream
    // 没有读者（<StreamingBlock> 是死导入）——加在那儿等于没加。真正决定 live 区高度的是
    // 下面这个 shares → chromeBudget.liveBudget。少算一行，live 区就可能顶过 termRows，
    // 触发 ink 的 fullscreen `\x1B[2J`（会擦掉转录）。门关时 _toolExecRows 恒 0（sink 的
    // panelRows 门控返 0），故本行在默认行为下逐字节等价。
    const shares = {
      inputRows: promptH,
      statusRows: footerH,
      streamingRows: spinnerH,
      extraRows: taskH + completionH + hintH + revSearchH + ctx._approvalRows + _toolExecRows,
      slack,
    };
    ctx._viewportHeightShares = {
      ...shares,
      topbarRows: topbarH,
      sepRows: sepH,
      extraRows: shares.extraRows + topbarH + sepH,
    };
    try {
      const cb = require('../chromeBudget');
      const b = cb.liveBudget(termRows, ctx._viewportHeightShares);
      if (Number.isFinite(b) && b > 0) {
        return Math.max(3, Math.floor(b));
      }
    } catch {
      /* 叶子不可用 → 落到下面的算术兜底(与账本同式,便于比对) */
    }
    return Math.max(
      3,
      termRows -
        promptH -
        footerH -
        spinnerH -
        taskH -
        completionH -
        hintH -
        revSearchH -
        topbarH -
        sepH -
        slack -
        ctx._approvalRows -
        _toolExecRows -
        1
    );
  
}

module.exports = { computeViewportHeight };
