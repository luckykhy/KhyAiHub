'use strict';

/**
 * PreviewLayout — 对齐 layout-preview.html 的终端主体布局。
 *
 * 结构（严格对齐预览图）:
 *   <column height:100%>
 *     <Topbar />                          ← 标题栏
 *     <banner />                          ← 横幅 (固定)
 *     <row flex:1>                        ← 主分割区
 *       <column flex:1>                   ← 左侧 MAIN (对话+工具+任务)
 *         <Static />                      ← 对话历史 (scrollback)
 *         <live tools />                  ← 流式工具调用
 *         <task panel />                  ← 任务清单
 *       </column>
 *       <Sidebar />                       ← 右侧 SIDEBAR (看板)
 *     </row>
 *     <bottom-fixed>                      ← 底部固定层
 *       <streaming spinner />
 *       <prompt />
 *       <footer />
 *     </bottom-fixed>
 *   </column>
 *
 * 复用所有现有叶组件，零业务逻辑重写。
 */

const React = require('react');

const inkRuntime = require('../inkRuntime');
const { Static } = inkRuntime.get();

const Topbar = require('./Topbar');
const Transcript = require('./Transcript');
const ToolLines = require('./toolLinesHybrid');
const TaskListPanel = require('./TaskListPanel');
const CompletionMenu = require('./CompletionMenu');
const Spinner = require('./Spinner');
const CompactionProgress = require('./CompactionProgress');
const PromptFrame = require('./PromptFrame');
const FooterBar = require('./FooterBar');
const Viewport = require('./Viewport');
const ScrollProgressBar = require('./ScrollProgressBar');
const ErrorBoundary = require('./ErrorBoundary');
const MemoMessageBlock = Transcript.MessageBlock;
// 行宽截断复用 legacy 看板的导出叶子 —— 截断规则（CJK 感知 + 尾部 '…'）只有一份，
// 右栏两个分支不各造一套。
const { truncateToWidth } = require('./SidebarPanel');
const previewSidebar = require('../previewSidebar');

function _topbarProps(titleBar, width, topbarSummary, yoloBadge) {
  return {
    ...titleBar,
    width: Number(width) > 0 ? Number(width) : 0,
    summary: topbarSummary || (titleBar && titleBar.summary) || '',
    badge: yoloBadge || (titleBar && titleBar.badge) || '',
  };
}

function _previewPromptProps(p) {
  // 菜单（命令面板 / 补全框）开着 → 输入行退成一行安静的「› + 输入 + 光标」：
  // MIC 徽标与框内提示清空。与 App 的 legacy 分支同一口径（宽/窄两条布局分支
  // 在「菜单开着时输入行长什么样」上不分叉）。
  const menuOpen = !!p.menuOpen;
  const mic = menuOpen ? null : p.mic;
  const micLabel = mic ? (mic.active ? '[mic on]' : '[mic off]') : '';
  return {
    value: p.value,
    offset: p.offset,
    busy: p.busy,
    placeholder: /^输入消息/.test(String(p.placeholder || '')) ? '输入…' : p.placeholder,
    accent: p.accent,
    vimMode: p.vimEnabled ? p.vimMode : null,
    mic,
    width: Number(p.width) > 0 ? Number(p.width) : undefined,
    borderless: true,
    menuOpen,
    hints: menuOpen
      ? ''
      : `${micLabel}${mic ? '   ' : ''}[/] 命令  [Tab] 侧栏`,
  };
}

function _completionMenuPropsFor(c) {
  if (!c.completion || !c.completion.active || !c.completion.items || c.completion.items.length === 0) {
    return null;
  }
  return {
    completion: c.completion,
    selectedIndex: c.selectedIndex,
    page: c.completionPage,
    marginLeft: c.completionMarginLeft,
    cols: c.completionCols,
    maxRows: c.completionMaxRows,
    query: c.completionQuery,
    onItemPress: c.onCompletionItemPress,
    onItemHover: c.onCompletionItemHover,
  };
}

function _sepColsFor(width, sidebar) {
  let n = Math.floor(Number(width));
  const sw = sidebar && Number(sidebar.width) > 0 ? Math.floor(Number(sidebar.width)) : 0;
  if (sw > 0) n = Math.max(1, n - sw);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function _sidebarNode(h, sidebar, height, scroll, onScroll) {
  if (!sidebar) return null;
  return h(ErrorBoundary, { name: '侧栏' }, h(Sidebar, { data: sidebar, height, scroll, onScroll }));
}

function _taskPanelNode(h, inlineTranscript, taskProps, nowTick) {
  if (!inlineTranscript || !taskProps || !Array.isArray(taskProps.lines) || taskProps.lines.length === 0) {
    return null;
  }
  return h(TaskListPanel, { key: 'task-panel', tick: nowTick, ...taskProps });
}

function PreviewLayout(props) {
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;

  const {
    titleBar = {},
    banner = null,
    staticItems = [],
    bannerElement = null,
    expanded = false,
    streaming = null,
    status = 'idle',
    // 压缩过程显示（规则 2.6）：query.compaction 在场时，忙态块挂 CompactionProgress
    // 进度条替代 spinner（压缩进度有自己的 UI，不叠加）。App 的 chrome 账本在压缩期间
    // 按 3 行记账，与本组件的条块行数（paddingY 0 + 条 2 行 + marginTop 1）一致。
    compaction = null,
    onToolErrorClick,
    taskProps = {},
    tasksHidden = false,
    // 结构化工具执行输出面板([DESIGN-ARCH-157] 区域④b,三级区域)。**元素由 App 造好再递
    // 进来**——与 `bannerElement` 同款约定:本组件不 require sink、不自己判门控,宽/窄两条
    // 布局分支因此不可能在「门开没开」上分叉。null → 不画、不加行。
    // 行数已由 App 的**同一本** chrome 账本从 viewportHeight 里扣掉(见 App.js 的
    // `_toolExecRows`),不会把 live 区顶过 rows。
    toolExecutionPanel = null,
    nowTick = 0,
    value = '',
    offset = 0,
    placeholder = '',
    accent = null,
    vimEnabled = false,
    vimMode = 'INSERT',
    mic = null,
    completion = { active: false, items: [] },
    selectedIndex = 0,
    completionPage = 0,
    completionMarginLeft = 0,
    // App 的 chrome 账本给补全框留的行数预算。0/undefined = 不受高度约束。
    completionMaxRows = 0,
    // 补全框可用列数 —— 与 legacy 区域⑤ 同一口径(`_overlayCols`):rail 激活时
    // 是收窄后的宽度,否则全宽。undefined → 组件走 legacy 不钳列。
    completionCols,
    // 过滤词 + 鼠标回调（2026-10-10 与 legacy 区域⑤ 同形转发）：缺省 = 不加粗、
    // 不挂命中区，组件逐字节回退旧渲染。
    completionQuery = '',
    onCompletionItemPress,
    onCompletionItemHover,
    hint = '',
    footer = {},
    sidebar = {},
    overlays = null,
    width = 80,
    viewportHeight = 10,
    viewportScroll = 0,
    onViewportScroll,
    scrollProgress = null,
    sidebarScroll = 0,
    onSidebarScroll,
    // 转录行投影(门控 KHY_INLINE_TRANSCRIPT,默认开)。null → 回退旧的「转录走 <Static>」
    // 行为,Viewport 里只放 live 工具 + 任务面板。
    lines = null,
    // 与 `lines` 同长同序的角色数组(供逐行着色);null → 不着色(逐字节回退)。
    lineRoles = null,
    // 与 `lines` 同长同序的折叠锚点数组(给思维链块上底色);null → 不着色(逐字节回退)。
    lineFolds = null,
    // 折叠行逐条点击的命中回调(与 lineRoles 同源同帧);null → 不挂任何 handler。
    lineClickAt = null, selection = null,
    topbarSummary = '',
    yoloBadge = false,
    emptyText = '',
  } = props;

  const busy = status !== 'idle' && status !== 'done';

  const completionMenuProps = _completionMenuPropsFor({
    completion,
    selectedIndex,
    completionPage,
    completionMarginLeft,
    completionCols,
    completionMaxRows,
    completionQuery,
    onCompletionItemPress,
    onCompletionItemHover,
  });

  // 自适应分隔线生成器(避免硬编码长度导致折行)。
  // `dim` = 走 dimColor 而非亮色 —— 分隔线是**结构线**不是内容,不该抢眼。
  const sep = (color, len, dim = false) =>
    h(Text, dim ? { dimColor: true } : { color }, '─'.repeat(Math.max(1, len)));

  // 底部固定层顶上的分隔线宽度（主区宽 = 全宽 − 侧栏宽）。
  const sepCols = _sepColsFor(width, sidebar);

  // 内联转录模式:转录进应用内 Viewport(可滚、不被 fullscreen 清屏擦掉)。
  // 关 → 逐字节回退:Viewport 只放 live 工具 + 任务面板,转录仍走 <Static>。
  const inlineTranscript = Array.isArray(lines);

  // The bar must share the viewport's row: as a sibling of the whole main
  // column it started one row below the viewport and overlapped the task panel.
  const _scrollBarEl = h(ScrollProgressBar, {
    height: viewportHeight,
    totalLines: scrollProgress ? scrollProgress.totalLines : 0,
    visibleLines: scrollProgress ? scrollProgress.visibleLines : 1,
    scrollOffset: scrollProgress ? scrollProgress.scrollOffset : 0,
  });

  return h(
    Box,
    { flexDirection: 'column' },
    // ── 标题栏 ──
    h(
      ErrorBoundary,
      { name: '顶栏' },
      h(Topbar, _topbarProps(titleBar, width, topbarSummary, yoloBadge))
    ),
    // 全局第 1 条分隔线：顶栏下（第 2 条在输入区上，第 3 条是侧栏竖线）。
    sep(null, width, true),
    // ── 主分割区 ──
    // 横幅作为 Static 第一个元素(scrollback 顶部固定)。内联转录模式下 staticItems 只含
    // 横幅(转录由下方 Viewport 承载),不再依赖终端回滚缓冲。
    h(
      Box,
      { flexDirection: 'row', flexGrow: 1, minHeight: 0, overflow: 'hidden' },
      // 左侧 MAIN
      h(
        ErrorBoundary,
        { name: '主区' },
        h(
        Box,
        { flexDirection: 'column', flexGrow: 1, minWidth: 0 },
        // 横幅 (Static → scrollback,只画一次)
        h(Static, { items: staticItems }, (item) =>
          item.kind === 'banner'
            ? bannerElement
            : h(
                ErrorBoundary,
                { name: '消息' },
                h(MemoMessageBlock, { key: item.key, msg: item.msg, expanded })
              )
        ),
        // 内容区:内联转录模式下是**整段对话**;回退模式下是 live 工具 + 任务面板。
        // 固定高度 = App 的 chrome 账本预算,内容在视口内滚动,输入框不动。
        h(
          Box,
          { flexDirection: 'row', height: viewportHeight, flexShrink: 0 },
          h(
            Box,
            { flexGrow: 1, minWidth: 0 },
            inlineTranscript
            ? h(Viewport, {
              height: viewportHeight,
              lines,
              // 逐行角色(与 lines 同长同序),让用户自己那几行与 AI 答复在形态上分开。
              // 不传 → Viewport 逐字节回退(见 Viewport.js 的硬承诺)。
              lineRoles,
              // 思维链折叠块底色(与 lineRoles 同源同帧)。不传 → Viewport 逐字节回退。
              lineFolds,
              // 折叠行逐条点击(与 lineRoles 同源同帧)。不传 → 一行 handler 都不挂。
              lineClickAt, selection,
              scroll: viewportScroll,
              onScroll: onViewportScroll,
              autoScroll: true,
              showIndicator: true,
              emptyText: emptyText || '暂无任务',
            })
          : h(
              Viewport,
              {
                height: viewportHeight,
                scroll: viewportScroll,
                onScroll: onViewportScroll,
                showIndicator: true,
              },
              // 子元素:工具调用
              streaming
                ? h(ToolLines, {
                    key: 'live-tools',
                    tools: streaming.tools,
                    expanded,
                    live: true,
                    onErrorClick: onToolErrorClick,
                  })
                : null,
              // 任务面板
              h(TaskListPanel, {
                key: 'task-panel',
                tick: nowTick,
                ...taskProps,
                ...(tasksHidden ? { lines: [], hidden: 0, hiddenLines: [] } : {}),
              }),
              // 区域④b 结构化工具执行面板 —— 与任务面板同在视口内容里(可滚),
              // 位置/算法与内联分支对齐(见下方 inlineTranscript 处的同款注释)。
              toolExecutionPanel
            ),
          ),
          _scrollBarEl
        ),
        // 任务面板:内联转录模式下移到视口**之外**(全宽常驻,与 legacy 布局同款)。
        // 高度已由 App 的 chrome 账本从 viewportHeight 里扣掉,不会把 live 区顶过 rows。
        // 空清单不保留空白块（让对话区占满）；空态由 Viewport 的一行灰字「暂无任务」承担。
        _taskPanelNode(h, inlineTranscript, taskProps, nowTick),
        // 区域④b 结构化工具执行面板([DESIGN-ARCH-157])。位置**跟随任务面板**:内联分支
        // 两者都在 Viewport 外(全宽常驻),回退分支两者都在 Viewport 内(可滚内容)。
        // 刻意不搞「面板恒在 Viewport 外」——那样回退分支会出现「任务面板在视口内、工具
        // 面板在视口外」,同一本账本两种算法。行数由 App 的同一本账本从 viewportHeight
        // 扣掉(_toolExecRows),两个分支都不重复扣。
        inlineTranscript ? toolExecutionPanel : null,
      )
      ),
      // 右侧 SIDEBAR (可滚动) —— Tab 收起时不渲染，主区自动占满 100%。
      _sidebarNode(h, sidebar, viewportHeight, sidebarScroll, onSidebarScroll)
    ),
    // ── 底部固定层 ──
    h(
      Box,
      { flexDirection: 'column', flexShrink: 0 },
      // 顶部分隔线 —— 宽度保持全宽(见 `sepCols` 的说明:它是底部固定层的上边界),
      // 只把配色从亮蓝 `#58a6ff` 降为 **dim**。用户报「输入框上多一条线」的直接
      // 成因就是这条线亮蓝且比周围任何元素都跳(输入框边框 cyan、页脚 dim)。
      // chrome 账本(App.js `sepH`)已按 1 行给它记账,行数不变。
      sep(null, sepCols, true),
      busy
        ? h(
            Box,
            { paddingX: 2, paddingY: compaction ? 0 : 1 },
            compaction
              ? h(CompactionProgress, { compaction })
              : h(Spinner, { label: '执行计划中…' })
          )
        : null,
      // ── 补全下拉(/命令 · @文件)────────────────────────────────────────────
      // 缺陷修复:此前 PreviewLayout 解构了 completion/completionPage/
      // completionMarginLeft 却**从不渲染** —— 宽终端(>=122 列,即最大化)走的就是
      // 这条 early-return 分支,于是 legacy 渲染树里的区域⑤连同整棵树一起被丢弃,
      // 用户侧表现是「最大化后 / 菜单失效」。补全逻辑(useCompletions /
      // computeSlash / 键盘导航)一直都在,只是没人消费这份 props。
      // 位置与 legacy 一致:在输入框**上方**。
      // maxRows 必须与 App 的 chrome 账本同源 —— 窄屏画不下时组件整框让位
      // (`frameFits`),`menuRowCount` 归零,不会把 live 区顶过 rows(触发 ink
      // fullscreen 清屏)。故这里由 App 传入 `completionMaxRows`,缺省 0 = 不受
      // 高度约束(逐字节保持组件今日形态)。
      completionMenuProps ? h(CompletionMenu, completionMenuProps) : null,
      hint ? h(Text, { dimColor: true }, hint) : null,
      h(
        ErrorBoundary,
        { name: '输入框' },
        h(
          PromptFrame,
          _previewPromptProps({
            value,
            offset,
            busy,
            placeholder,
            accent,
            vimEnabled,
            vimMode,
            mic,
            width,
            menuOpen: !!(completion && completion.active),
          })
        )
      ),
      h(
        ErrorBoundary,
        { name: '状态栏' },
        h(FooterBar, Object.assign({}, footer, { compactStatus: true, cols: width }))
      )
    ),
    // 覆盖层
    overlays || null
  );
}

/**
 * Sidebar — 右侧看板，对齐预览图 .right-col 内容。
 * 工作目录 / 待办 / MCP / LSP / 工具 / 队列 / 通知 / 输入回显。
 */
function Sidebar({ data = {}, height = 10, scroll = 0 }) {
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;

  const lines = Array.isArray(data.lines) ? data.lines : buildSidebarLines(data);
  const width = data.width || 30;
  const headerLines = lines.filter((ln) => ln && ln.section === 'process-header');
  const footerLines = lines.filter((ln) => ln && ln.section === 'footer');
  const processLines = lines.filter(
    (ln) => !ln || (ln.section !== 'footer' && ln.section !== 'process-header')
  );
  const footerBudget = Math.max(0, Math.min(footerLines.length, Math.max(0, height - 1)));
  const footerShown = footerBudget > 0 ? footerLines.slice(footerLines.length - footerBudget) : [];
  const headerBudget = Math.max(
    0,
    Math.min(headerLines.length, Math.max(0, height - footerShown.length - 1))
  );
  const headerShown = headerLines.slice(0, headerBudget);
  const bodyHeight = Math.max(1, height - footerShown.length - headerShown.length);
  const overflow = processLines.length > bodyHeight;
  const indicatorShown = overflow && bodyHeight > 1;
  const viewH = Math.max(1, bodyHeight - (indicatorShown ? 1 : 0));
  const maxScroll = Math.max(0, processLines.length - viewH);
  const offset = Math.max(0, Math.min(Number(scroll) || 0, maxScroll));
  const visible = processLines.slice(offset, offset + viewH);
  const filler = Math.max(0, bodyHeight - visible.length - (indicatorShown ? 1 : 0));
  const renderLine = (ln, key) =>
    h(
      Text,
      {
        key,
        color: ln && ln.color,
        dimColor: ln && ln.dim,
        bold: ln && ln.bold,
      },
      (ln && ln.text) || ' '
    );

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      flexShrink: 0,
      overflow: 'hidden',
      borderStyle: 'single',
      borderLeft: true,
      borderTop: false,
      borderRight: false,
      borderBottom: false,
      borderColor: 'gray',
      paddingX: 2,
    },
    ...headerShown.map((ln, i) => renderLine(ln, 'sbh-' + i)),
    ...visible.map((ln, i) => renderLine(ln, 'sb-' + i)),
    indicatorShown
      ? h(
          Text,
          { key: 'sb-ind', color: '#8b949e' },
          `  ↑${offset} ↓${Math.max(0, maxScroll - offset)}`
        )
      : null,
    ...Array.from({ length: filler }, (_, i) => h(Text, { key: 'sbfill-' + i }, ' ')),
    ...footerShown.map((ln, i) => renderLine(ln, 'sbf-' + i))
  );
}

/**
 * 构建右栏行列表（纯函数，对齐预览图内容顺序）。
 */
function buildSidebarLines(data = {}) {
  if (Array.isArray(data.lines)) {
    return data.lines;
  }
  const rec = previewSidebar.buildPreviewSidebarLines({
    ...data,
    totalCols: Number(data.totalCols) > 0 ? Number(data.totalCols) : 160,
  });
  return rec.lines;
}

/** 紧凑 token 数（与页脚同口径，失败时回退原值）。 */
function fmtK(n) {
  const v = Number(n) || 0;
  try {
    return require('../../ccFormat').ccFormatTokens(v);
  } catch {
    return v >= 1000 ? `${Math.round(v / 1000)}k` : String(v);
  }
}

module.exports = PreviewLayout;
module.exports.Sidebar = Sidebar;
module.exports.buildSidebarLines = buildSidebarLines;
