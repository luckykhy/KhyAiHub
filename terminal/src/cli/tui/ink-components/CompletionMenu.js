'use strict';

/**
 * CompletionMenu — inline dropdown for slash-command and @file completion.
 *
 * 两条渲染路径（门控 `KHY_MENU_PANEL`，默认开）：
 *   ① 面板路（开）——「命令面板」：按类目分组、顶部「最近使用」、四列固定布局、
 *      选中行浅灰底、底栏给出键位与选中项的完整说明、**无分页**。
 *   ② 候选列表路（关）—— 改造前的「模糊匹配候选列表」，逐字节不变。
 *
 * 路径②的每一个函数（几何、账本、页脚、高亮）都原样保留；路径①是**并排**的第二套，
 * 不复用路径②的字段（labelWidth/descMax/badgeWidth 那套是给「一条命令两列」用的，
 * 面板是四列，语义不同）。
 *
 * 账本纪律（见 tui/AGENTS.md §0.9.2）：`menuRowCount()` 扣的行数必须 == 画出的行数。
 * 面板路的行数由「窗口起点 + 可见行数」两个**纯函数**决定（commandPanelModel），
 * 画与账共用同一份入参 ⇒ 天然同源。
 */
const React = require('react');

const inkRuntime = require('../inkRuntime');
// 折叠/裁剪的计费口径与另两个选择器同源：视觉行 = wrapCell.visualRows。
const { clipCell, visualRows, visWidth } = require('../wrapCell');
// 面板的纯模型（行 / 窗口 / 分组跳转）——渲染与账本共用同一份。
const panelModel = require('../commandPanelModel');

const MAX_VISIBLE = 10;
const ITEMS_PER_PAGE = MAX_VISIBLE;
// 圆角边框 2 + paddingX 1×2：框内可用列 = cols − marginLeft − 本常量。
const BOX_CHROME_COLS = 4;
// 圆角边框 2 + 页脚 1：一页至少占 3 视觉行 ⇒ 高度预算先减它才得到「能画几条」。
const BOX_CHROME_ROWS = 3;
// 一个框最低 4 行（边框 2 + 1 条 + 页脚 1）。预算低于它就不是「少画几条」而是
// 「画不下」—— 那时整框让位（渲染 null、账本 0 行），把行留给转录与输入框：
// 补全看不见还能重敲，转录被 ink 的 fullscreen 清屏抹掉才是真丢了东西。
const MIN_FRAME_ROWS = BOX_CHROME_ROWS + 1;

/**
 * 页脚那一行的文案 —— 也是**账本**的一部分：它在 40 列下会从 1 行折成 2 行，
 * 少扣一行就等于主内容槽多报一行(BUG-59 同族，见 BUG-60)。
 * 退档阶梯照 BUG-58 的做法：整句 → 去种类前缀 → 去选择键 → 只剩退出键 → 按显示列截断。
 * 「Esc 取消」永远优先留在屏上，页码次之（用户先看怎么退，再看自己在第几页）。
 *
 * 2026-10-10 起补三路入口的广告位：左右键（斜杠=翻页 / 文件=目录）与鼠标点击。
 *  Glyph 一律避开 ↑↓←→：它们的东亚宽度是 Ambiguous，中文终端下可能按 2 列画，
 *  而账本按 1 列记 → 页脚折行、帧高失真（BUG-60 同族）。用「左右键」三个汉字
 *  （width 2，可度量）表达同一件事。
 */
function footerLabel(kind, page, totalPages, innerCols) {
  const kindName = kind === 'slash' || kind === 'slash-sub' ? '斜杠命令' : '文件';
  const navKey = kind === 'file' ? '左右键目录' : '左右键翻页';
  const pg = `${page + 1}/${totalPages}`;
  const cands = [
    `  ${kindName} · 第 ${pg} 页 · 回车执行 · ${navKey} · Esc 取消 · 点击选中`,
    `  第 ${pg} 页 · 回车执行 · ${navKey} · Esc 取消`,
    `  第 ${pg} 页 · Esc 取消`,
    `  Esc 取消`,
  ];
  const cap = Number(innerCols) > 0 ? Math.floor(Number(innerCols)) : 0;
  if (!cap) return cands[0];
  for (const t of cands) if (visWidth(t) <= cap) return t;
  return clipCell(cands[cands.length - 1], cap);
}

/**
 * 过滤词在标签里的高亮区间（显示列口径由调用方按字符切）。
 * 斜杠菜单的 query 形如 `/col`（含前导 `/`），@文件菜单形如 `@src/cl`；两者都先剥
 * 触发符再取最后一段（文件路径只拿末段名比）。大小写折叠若改变长度（个别语种）
 * → 放弃高亮也不算错列。找不到 → null（描述命中的候选就不高亮，绝不假装）。
 */
function matchRange(label, query) {
  const q = String(query == null ? '' : query).replace(/^[/@]/, '');
  const seg = q.includes('/') ? q.slice(q.lastIndexOf('/') + 1) : q;
  if (!seg) return null;
  const l = String(label == null ? '' : label);
  const ll = l.toLowerCase();
  const ql = seg.toLowerCase();
  if (ll.length !== l.length || ql.length !== seg.length) return null;
  const at = ll.indexOf(ql);
  if (at < 0) return null;
  return { start: at, end: at + ql.length };
}

// Category → ink named color. Keys are the commandSchema category vocabulary,
// values are chalk-form names: ink's colorize matches via `color in chalk`, so
// the brightBlue spelling renders no SGR at all — bright variants must be
// spelled blueBright/magentaBright.
const CATEGORY_COLORS = {
  model: 'magenta',
  data: 'white',
  security: 'red',
  dev: 'green',
  workflow: 'blueBright',
  system: 'cyan',
  analysis: 'magentaBright',
  default: 'gray',
};

// Off-switch parsing mirrors menuHover.js (0/false/off/no).
const CATEGORY_COLOR_OFF = ['0', 'false', 'off', 'no'];

/**
 * Unselected-row foreground color for one completion item.
 * Gate KHY_MENU_CATEGORY_COLOR defaults on; explicit falsy values, a missing
 * category key (slash-sub/@file items) and unknown tokens all fall back to the
 * legacy cyan so second-level menus keep rendering byte-identical.
 */
function categoryColor(item) {
  const raw = process.env.KHY_MENU_CATEGORY_COLOR;
  if (raw !== undefined && CATEGORY_COLOR_OFF.includes(String(raw).trim().toLowerCase())) {
    return 'cyan';
  }
  return (item && CATEGORY_COLORS[item.category]) || 'cyan';
}

/**
 * 一页能画几条 —— 宽度与**高度**双约束。改前只按 `ITEMS_PER_PAGE=10` 定页，
 * 于是 10 行高的终端里一个框 = 边框 2 + 10 + 页脚 1 = 13 行，比屏还高：
 * ink 走 fullscreen 清屏，用户敲 `/` 后连输入框一起看不见(BUG-60 的矮屏分支)。
 * `maxRows` 是账本给这个框留出的行数；未知(0/undefined)→ 逐字节保持今日 10 条一页。
 */
function perPageFor(maxRows) {
  const cap = Number(maxRows) > 0 ? Math.floor(Number(maxRows)) : 0;
  if (!cap) return ITEMS_PER_PAGE;
  return Math.max(1, Math.min(ITEMS_PER_PAGE, cap - BOX_CHROME_ROWS));
}

/**
 * 「这个预算画得下框吗」—— 账本与 paint 共用同一判据(见 `MIN_FRAME_ROWS`)。
 * 预算未知(0/undefined)→ 视作不受高度约束，逐字节保持今日形态。
 */
function frameFits(maxRows) {
  const cap = Number(maxRows) > 0 ? Math.floor(Number(maxRows)) : 0;
  return !cap || cap >= MIN_FRAME_ROWS;
}

/**
 * 横向下预算 —— 账本与 paint 的**唯一**几何来源。一条形如
 * `marker(2) + label + gap(2) + desc + gap(2) + badge`，五者相加必须 ≤ 框内宽，
 * 否则 ink 把这条折成 2 视觉行：帧高就成了宽度的函数，而 `menuRowCount` 按
 * 「一条 = 一行」记账会当场失真(BUG-60 在 20 列实测 28 画 / 4 记)。
 *
 * 三档横向预算（2026-10-10 视觉细化，全部仍在本叶子里算，paint 与账本同源）：
 *   labelWidth —— 命令名/文件名列，钳到 28（长路径必须裁而不是撑爆预算）；
 *   descMax    —— 描述列，剩余不足 8 列整栏让位；
 *   badgeWidth —— 右对齐的「⚙ 可调」徽标列（只有带参数面板的命令才有），
 *                 最窄那档下它第一个被挤掉（描述比徽标重要）。
 * `descMax`：null = 宽度未知走 legacy 不钳；0 = 整栏消失；>0 = 钳到该列数。
 * `badges`：visible 里各行的徽标文本（无徽标 = 空串），由调用方经
 * `badgeOf` 注入 —— 几何叶子不认命令语义。
 */
function menuGeom({ completion, page = 0, cols, marginLeft = 0, maxRows = 0, badgeOf } = {}) {
  const items = (completion && Array.isArray(completion.items) && completion.items) || [];
  const total = items.length;
  const perPage = perPageFor(maxRows);
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const currentPage = Math.max(0, Math.min(Math.floor(Number(page)) || 0, totalPages - 1));
  const pageStart = currentPage * perPage;
  const visible = items.slice(pageStart, Math.min(total, pageStart + perPage));
  const inner =
    Number.isFinite(cols) && Number(cols) > 0
      ? Math.max(1, Math.floor(Number(cols)) - (Math.max(0, Number(marginLeft) || 0) + BOX_CHROME_COLS))
      : 0;
  const widestLabel = visible.reduce((w, it) => Math.max(w, visWidth(it.label || '')), 0);
  if (!inner) {
    return {
      visible,
      currentPage,
      totalPages,
      perPage,
      inner: 0,
      labelWidth: Math.min(28, widestLabel),
      descMax: null,
      badgeWidth: 0,
      badges: [],
    };
  }
  const labelWidth = Math.max(1, Math.min(28, widestLabel, inner - 2));
  const badges =
    typeof badgeOf === 'function'
      ? visible.map((it) => String(badgeOf(it) || ''))
      : visible.map(() => '');
  const widestBadge = badges.reduce((w, b) => Math.max(w, visWidth(b)), 0);
  // 徽标列最多吃掉 1/3 内宽：它是提示不是主角，绝不允许把描述挤没。
  const badgeWidth = Math.min(widestBadge, Math.max(0, Math.floor(inner / 3)));
  const budget = inner - 4 - labelWidth - (badgeWidth ? badgeWidth + 2 : 0);
  // 一栏至少 8 显示列才读得出东西，不如整栏让位给条目本身。
  return {
    visible,
    currentPage,
    totalPages,
    perPage,
    inner,
    labelWidth,
    descMax: budget >= 8 ? budget : 0,
    badgeWidth,
    badges,
  };
}

/**
 * 头一行（匹配数 + 页码）—— 与页脚同一本宽度账：它在 20 列会从 1 行折成 2 行，
 * 少扣一行就等于主内容槽多报一行(BUG-59 同族)。退档阶梯：整句 → 只留匹配数 →
 * 按显示列截断。空串 = 不画（账本 0 行）。
 */
function headerLabel(total, page, totalPages, innerCols) {
  const paged = totalPages > 1;
  const cands = paged
    ? [
        `  匹配 ${total} 条 · 第 ${page + 1}/${totalPages} 页`,
        `  匹配 ${total} 条`,
        `  ${total} 条`,
      ]
    : [`  ${total} 条`];
  const cap = Number(innerCols) > 0 ? Math.floor(Number(innerCols)) : 0;
  if (!cap) return cands[0];
  for (const t of cands) if (visWidth(t) <= cap) return t;
  return clipCell(cands[cands.length - 1], cap);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 面板路（KHY_MENU_PANEL 默认开）
 * ────────────────────────────────────────────────────────────────────────── */

// 面板的四列固定宽度（显示列口径，CJK 按 2 列）。列与列之间留 2 列空隙。
const PANEL_COL = { shortcut: 4, cmd: 22, arg: 12, gap: 2 };
// 面板的框内 chrome：边框 2 + 说明行 1 + 底栏 1。
const PANEL_CHROME_ROWS = 4;
// 面板内容行的上限（不含说明行与底栏）。
const PANEL_MAX_ROWS = panelModel.PANEL_MAX_ROWS;
// 说明文案在数据侧就截到 30 显示列 —— 面板的说明列在 80 列终端上正好 30 列，
// 数据侧同口径才不会「格子里截一次、底栏又截一次」两套长度。
const PANEL_DESC_COLS = 30;

/**
 * 面板的列宽方案 —— 窄终端下逐列让位（参数提示 → 快捷键 → 命令名）。
 * 让位的顺序按「信息密度」排：说明最重要（最后让），命令名次之。
 * @param {number} inner 框内可用列
 */
function panelColumnPlan(inner) {
  const cap = Math.max(1, Math.floor(Number(inner) || 1));
  let shortcut = PANEL_COL.shortcut;
  let cmd = PANEL_COL.cmd;
  let arg = PANEL_COL.arg;
  const gap = PANEL_COL.gap;
  const fixed = () => shortcut + gap + cmd + gap + (arg ? arg + gap : 0);
  let desc = cap - fixed();
  if (desc < 8 && arg) {
    arg = 0;
    desc = cap - fixed();
  }
  if (desc < 8 && cmd > 8) {
    cmd = Math.max(8, cap - shortcut - gap - 8 - gap);
    desc = cap - fixed();
  }
  if (desc < 8 && shortcut) {
    shortcut = 0;
    desc = cap - fixed();
  }
  if (desc < 1) desc = Math.max(1, cap - fixed());
  return { shortcut, cmd, arg, gap, desc };
}

/**
 * 面板的可见行 —— 窗口起点由「选中项所在的组头」锚定。
 * 账本与 paint 共用这一份，故两者必然画出同样的行数。
 */
function panelWindow(completion, selectedIndex, maxRows) {
  const rows = (completion && completion.panelRows) || [];
  const budget = Number(maxRows) > 0 ? Math.floor(Number(maxRows)) : 0;
  const visibleRows = budget
    ? Math.max(1, Math.min(PANEL_MAX_ROWS, budget - PANEL_CHROME_ROWS))
    : PANEL_MAX_ROWS;
  const start = panelModel.windowStartFor(rows, selectedIndex, visibleRows);
  return { rows, visibleRows, start, slice: rows.slice(start, start + visibleRows) };
}

/**
 * 面板底栏 —— 固定键位行。
 *
 * Glyph 一律避开 ↑↓←→（东亚宽度 Ambiguous，账本按 1 列记而终端可能画 2 列 →
 * 页脚折行、帧高失真，BUG-60 同族）。用「上下选择」表达同一件事。
 *
 * 两种形态：命令列表（slash）与参数取值列表（slash-sub）。
 */
function panelFooterLabel(total, kind = 'slash') {
  if (kind === 'slash-sub') {
    return `  取值 · ${total} 个   上下选择   Enter 填入   Tab 循环   Esc 返回`;
  }
  return `  命令 · ${total} 条   上下选择   Enter 执行   Tab 补全参数   Esc 关闭`;
}

/**
 * 面板框内可用列 —— 画与账本共用这一把尺。
 * 框宽 = 终端宽 − 2（边框 2），内区再减 paddingX 2。
 */
function panelInner(cols) {
  const termCols = Number(cols) > 0 ? Math.floor(Number(cols)) : 0;
  return termCols > 0 ? Math.max(8, termCols - 2 - BOX_CHROME_COLS) : 0;
}

/**
 * 面板的「说明行」文本 —— 选中项的**完整**说明（格子里是截断版）。
 * @returns {string} 空串 = 没有选中项
 */
function panelDetailText(completion, selectedIndex) {
  const items = (completion && completion.items) || [];
  const sel = items[selectedIndex] || null;
  if (!sel) return '';
  // fullDesc = 清洗过但未截断的说明（数据侧给的）；旧路径没有这个字段 → 退回 desc。
  return String(sel.fullDesc || sel.desc || '');
}

/**
 * 面板的帧高（视觉行）—— 与画出的行数同源。
 *
 * 底栏在窄终端会从 1 行折成 2 行（BUG-59/60 同族）：少扣一行 = 主内容槽多报一行。
 * 故底栏按 `visualRows(footer, inner)` 计，说明行同理（它被 clipCell 截到 1 行，
 * 但宽度变化时仍按同一把尺量一次，不靠「它一定是 1 行」的想当然）。
 */
function panelRowCount(completion, selectedIndex, cols, maxRows) {
  const w = panelWindow(completion, selectedIndex, maxRows);
  const detail = panelDetailText(completion, selectedIndex);
  const inner = panelInner(cols);
  const total = Number(completion && completion.totalCount) > 0
    ? Number(completion.totalCount)
    : (completion && completion.items ? completion.items.length : 0);
  const footer = panelFooterLabel(total, completion && completion.kind);
  const detailRows = detail && inner ? visualRows(clipCell(detail, inner), inner) : detail ? 1 : 0;
  const footerRows = inner ? visualRows(footer, inner) : 1;
  return w.slice.length + detailRows + footerRows + 2; // 说明行 + 底栏 + 边框 2
}

function CompletionMenu({
  completion,
  selectedIndex,
  marginLeft = 0,
  page = 0,
  cols,
  maxRows = 0,
  query = '',
  badgeOf,
  onItemPress,
  onItemHover,
}) {
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;
  if (!completion || !completion.active || completion.items.length === 0) {
    return null;
  }
  if (!frameFits(maxRows)) return null;

  // 面板路：completion 上带着 panelRows 才走 —— 门控关时旧路径逐字节不变。
  if (Array.isArray(completion.panelRows) && completion.panelRows.length > 0) {
    return renderPanel({ completion, selectedIndex, cols, maxRows, query, onItemPress, onItemHover });
  }

  // Both columns of a row must be budgeted in **display columns** (CJK = 2), not
  // UTF-16 units, and each column must be clamped to its own budget. `padEnd`
  // counts units, so a Chinese @file label was under-padded (description column
  // drifted per row) and inflated the description budget by the same amount —
  // re-introducing exactly the wrap-and-misalign the clamp below exists to
  // prevent. A label wider than the cap likewise escaped clamping. (BUG-47)
  let fmt = null;
  try {
    fmt = require('../../formatters');
  } catch {
    fmt = null; // fail-soft: fall back to the legacy unit-based accounting
  }
  const _clip = (s, w) => (fmt && fmt.displayWidth(s) > w ? fmt.truncateToWidth(s, w) : s);
  const _pad = (s, w) => (fmt ? fmt.padToWidth(s, w) : String(s).padEnd(w));

  // Geometry comes from the same pure function the ledger bills with: page clamping,
  // visible slice, label column width, the description budget, the badge column and
  // the height-budgeted page size (BUG-60).
  const g = menuGeom({ completion, page, cols, marginLeft, maxRows, badgeOf });
  const { visible, currentPage, totalPages, labelWidth, descMax, badgeWidth, badges } = g;
  const pageStart = currentPage * g.perPage;

  // A long description overflows the row and Ink wraps it onto a continuation
  // line that starts at the box's left edge — misaligned under the description
  // column (visible for e.g. `/advisor`). When a real terminal width is known,
  // clamp each description to one display line so rows never wrap; when even the
  // clamped column would not fit, the description is dropped for that frame
  // rather than buying height with it. Without `cols` the old behavior is
  // preserved byte-for-byte (`descMax === null`).
  const rows = visible.map((it, i) => {
    const idx = pageStart + i;
    const selected = idx === selectedIndex;
    const label = _pad(_clip(it.label || '', labelWidth), labelWidth);
    let desc = it.desc;
    if (descMax === 0) desc = null;
    else if (fmt && descMax > 0 && desc && fmt.displayWidth(desc) > descMax) {
      desc = fmt.truncateToWidth(desc, descMax);
    }
    // 过滤词高亮：把(已裁剪补齐的)标签按命中区间切成 normal/match 两段。
    // 总显示宽度不变 ⇒ 描述列起点与账本都不动（BUG-47 的对齐不变量保住）。
    // 无 query / 未命中 → 整段一个 child，字节与旧行为一致（旧行为锁测试靠这条）。
    const range = matchRange(label, query);
    const segs = range
      ? [
          { text: label.slice(0, range.start), match: false },
          { text: label.slice(range.start, range.end), match: true },
          { text: label.slice(range.end), match: false },
        ].filter((s) => s.text !== '')
      : [{ text: label, match: false }];
    const marker = selected ? '› ' : '  ';
    // 右对齐徽标（2026-10-10）：带参数面板的命令挂「⚙ 可调」，让用户在按回车前
    // 就知道这条会开面板而不是直接执行。徽标列宽由 menuGeom 统一算，paint 只摆位。
    const badge = badges[i] || '';
    const badgeCell = badgeWidth && badge ? _pad(badge, badgeWidth) : (badgeWidth ? ' '.repeat(badgeWidth) : '');
    return h(
      Box,
      {
        key: it.value || idx,
        // 鼠标层（mouseButtons.collectLayout 按 props 收命中区）：单击 = 对该条目
        // 走与回车相同的接受逻辑；悬停高亮只在 1003 全开时才有事件，默认点击档
        // 下这两个 handler 挂着也不产事件（零成本）。不传 → 一个都不挂，逐字节回退。
        onClick: typeof onItemPress === 'function' ? () => onItemPress(idx) : undefined,
        onMouseOver: typeof onItemHover === 'function' ? () => onItemHover(idx) : undefined,
      },
      h(
        Text,
        { color: selected ? 'black' : categoryColor(it), backgroundColor: selected ? 'cyan' : undefined },
        marker,
        ...segs.map((s, j) =>
          h(Text, { key: j, bold: s.match || undefined }, s.text)
        )
      ),
      desc ? h(Text, { dimColor: true }, '  ' + desc) : null,
      badgeCell ? h(Text, { dimColor: !selected, color: selected ? 'black' : 'yellow' }, '  ' + badgeCell) : null
    );
  });

  // marginLeft 让下拉横向对齐输入光标列(Fix 1b,门控 KHY_COMPLETION_FOLLOW_CURSOR
  // 在 App.js 侧判定;关时传 0 → 贴左=逐字节 legacy)。Math.max 防负值兜底。
  const margin = Math.max(0, Number(marginLeft) || 0);
  // 头一行：匹配数 + （多页时）页码。没有它，用户看着 10 行不知道「一共匹配了
  // 多少、现在在哪一页」—— 页脚只给键位。宽度退档与账本共用 headerLabel。
  const headerText = headerLabel(completion.items.length, currentPage, totalPages, g.inner);
  return h(
    Box,
    {
      flexDirection: 'column',
      borderStyle: 'round',
      borderColor: 'gray',
      paddingX: 1,
      marginLeft: margin,
    },
    headerText ? h(Text, { dimColor: true }, headerText) : null,
    ...rows,
    h(Text, { dimColor: true }, footerLabel(completion.kind, currentPage, totalPages, g.inner))
  );
}

/**
 * 面板路的渲染。
 *
 * 四列固定布局：快捷键(4) / 命令(22，左对齐) / 参数提示(12，灰) / 说明(剩余宽，灰)。
 * 选中行 = 整行浅灰底 + 命令名加粗白字（**不是**蓝底反色）；未选中命令名用主题
 * 前景色白，参数提示与说明用灰 —— 面板里不再按类目着色（紫色命令名是旧病灶）。
 */
function renderPanel({ completion, selectedIndex, cols, maxRows, query, onItemPress, onItemHover }) {
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;
  const items = completion.items || [];
  const total = Number(completion.totalCount) > 0 ? Number(completion.totalCount) : items.length;

  // 框内可用列：面板固定占「终端宽 − 2」（边框 2 + paddingX 2），不跟随光标列。
  const termCols = Number(cols) > 0 ? Math.floor(Number(cols)) : 0;
  const inner = panelInner(cols);
  const plan = panelColumnPlan(inner || 74);

  const w = panelWindow(completion, selectedIndex, maxRows);
  const selRow = panelModel.rowIndexOfItem(w.rows, selectedIndex);
  const selItem = items[selectedIndex] || null;
  const selGroup = (() => {
    for (let i = selRow; i >= 0; i--) {
      if (w.rows[i] && w.rows[i].type === 'group') return w.rows[i];
    }
    return null;
  })();

  const pad = (s, width) => {
    const text = String(s == null ? '' : s);
    if (!width) return '';
    return visWidth(text) >= width ? clipCell(text, width) : text + ' '.repeat(width - visWidth(text));
  };

  const rows = w.slice.map((row, i) => {
    const rowKey = `p${w.start + i}`;
    if (row.type === 'group') {
      // 组头：灰色（当前组高亮成白色）。整行大写不适用于中文组头，
      // 这里的「大写」等价于「比命令名更醒目的一层标题」。
      const isCurrent = selGroup && selGroup.groupKey === row.groupKey;
      return h(
        Box,
        { key: rowKey },
        h(Text, { color: isCurrent ? 'white' : 'gray', bold: !!isCurrent }, row.header)
      );
    }
    if (row.type === 'more') {
      return h(
        Box,
        { key: rowKey },
        h(
          Text,
          { dimColor: true },
          ' '.repeat(plan.shortcut + plan.gap) + `…更多 ${row.count} 条`
        )
      );
    }
    if (row.type === 'hint') {
      return h(
        Box,
        { key: rowKey },
        h(Text, { dimColor: true }, ' '.repeat(plan.shortcut + plan.gap) + row.text)
      );
    }
    // 命令行
    const item = items[row.index] || {};
    const selected = row.index === selectedIndex;
    const rawLabel = String(item.label || item.value || '');
    // 先裁到列宽再切命中段 —— 命中区间在**裁剪后**的串上算，段宽之和恒等于列宽
    // ⇒ 说明列的起点逐行对齐（BUG-47 的对齐不变量）。
    const clipped = plan.cmd ? clipCell(rawLabel, plan.cmd) : rawLabel;
    const label = pad(clipped, plan.cmd);
    const range = matchRange(label, query);
    const segs = range
      ? [
          { text: label.slice(0, range.start), match: false },
          { text: label.slice(range.start, range.end), match: true },
          { text: label.slice(range.end), match: false },
        ].filter((s) => s.text !== '')
      : [{ text: label, match: false }];

    const shortcutCell = pad(item.shortcut || '', plan.shortcut);
    const argText = item.deprecated ? '[已弃用]' : (item.argValues || []).join(' ');
    const argCell = plan.arg ? pad(argText, plan.arg) : '';
    const descText = String(item.desc || '');
    const descCell = plan.desc ? pad(clipCell(descText, plan.desc), plan.desc) : '';

    const nameProps = selected ? { color: 'white', bold: true } : { color: 'white' };
    const dimProps = selected ? { color: 'white' } : { dimColor: true };

    return h(
      Box,
      {
        key: rowKey,
        // 选中行 = 整行浅灰底（不是蓝底反色）。Box 的 backgroundColor 通过 ink 的
        // backgroundContext 被行内 Text 继承 ⇒ 整行同一个底色。
        backgroundColor: selected ? 'gray' : undefined,
        onClick: typeof onItemPress === 'function' ? () => onItemPress(row.index) : undefined,
        onMouseOver: typeof onItemHover === 'function' ? () => onItemHover(row.index) : undefined,
      },
      shortcutCell ? h(Text, { dimColor: !selected }, shortcutCell) : null,
      plan.shortcut ? h(Text, null, ' '.repeat(plan.gap)) : null,
      h(
        Text,
        nameProps,
        ...segs.map((s, j) =>
          // 命中字符只加下划线（亮色/下划线，不加背景）—— 命中段在白字上要看得见，
          // 又不能像旧实现那样整行反色。
          h(Text, { key: j, underline: s.match || undefined }, s.text)
        )
      ),
      plan.cmd ? h(Text, null, ' '.repeat(plan.gap)) : null,
      argCell ? h(Text, dimProps, argCell) : null,
      plan.arg ? h(Text, null, ' '.repeat(plan.gap)) : null,
      descCell ? h(Text, dimProps, descCell) : null
    );
  });

  // 说明行：选中项的完整说明（格子里是截断版，这里给全的）。
  const detailRaw = panelDetailText(completion, selectedIndex);
  const detailText = detailRaw ? clipCell(detailRaw, inner || PANEL_DESC_COLS) : '';
  // 底栏：固定键位行（无页码 —— 面板不分页）。
  const footer = panelFooterLabel(total, completion.kind);

  return h(
    Box,
    {
      flexDirection: 'column',
      borderStyle: 'round',
      borderColor: 'gray',
      paddingX: 1,
      width: termCols > 0 ? Math.max(20, termCols - 2) : undefined,
    },
    ...rows,
    detailText ? h(Text, { dimColor: true }, detailText) : null,
    h(Text, { dimColor: true }, footer)
  );
}

/**
 * 帧高（视觉行）单一真源：`App.js` 的 `_viewportHeight` 用它扣行，
 * 组件用它画行。入参形状与 CompletionMenu 的 props 一致。
 * 每条 item 恰好 1 视觉行（`menuGeom` 已保证一条 ≤ 框内宽），头/页脚都按 `inner`
 * 计折行 —— 三处共用同一把尺，账本才等于画出的行数。
 */
const HEADER_ROWS = 1;

function menuRowCount({ completion, page = 0, cols, marginLeft = 0, maxRows = 0, badgeOf, selectedIndex = 0 } = {}) {
  if (!completion || !completion.active || !Array.isArray(completion.items) || completion.items.length === 0) {
    return 0;
  }
  // 画不下 = 一帧都不占（组件同一判据 return null），账本随之归零。
  if (!frameFits(maxRows)) return 0;
  // 面板路：行数 = 窗口切片 + 说明行 + 底栏 + 边框 2。切片与画共用同一纯函数。
  if (Array.isArray(completion.panelRows) && completion.panelRows.length > 0) {
    return panelRowCount(completion, Number(selectedIndex) || 0, cols, maxRows);
  }
  const g = menuGeom({ completion, page, cols, marginLeft, maxRows, badgeOf });
  const headerText = headerLabel(
    completion.items.length,
    g.currentPage,
    g.totalPages,
    g.inner
  );
  const headerRows = g.inner ? visualRows(headerText, g.inner) : 1;
  const footerRows = g.inner ? visualRows(footerLabel(completion.kind, g.currentPage, g.totalPages, g.inner), g.inner) : 1;
  return g.visible.length + headerRows + footerRows + 2;
}

CompletionMenu.menuRowCount = menuRowCount;
CompletionMenu.footerLabel = footerLabel;
CompletionMenu.menuGeom = menuGeom;
CompletionMenu.perPageFor = perPageFor;
CompletionMenu.frameFits = frameFits;
CompletionMenu.matchRange = matchRange;
CompletionMenu.CATEGORY_COLORS = CATEGORY_COLORS;
CompletionMenu.categoryColor = categoryColor;
CompletionMenu.HEADER_ROWS = HEADER_ROWS;
CompletionMenu.BADGE = '⚙ 可调';
CompletionMenu.ITEMS_PER_PAGE = ITEMS_PER_PAGE;
CompletionMenu.BOX_CHROME_COLS = BOX_CHROME_COLS;
CompletionMenu.BOX_CHROME_ROWS = BOX_CHROME_ROWS;
CompletionMenu.MIN_FRAME_ROWS = MIN_FRAME_ROWS;
CompletionMenu.PANEL_COL = PANEL_COL;
CompletionMenu.PANEL_CHROME_ROWS = PANEL_CHROME_ROWS;
CompletionMenu.PANEL_MAX_ROWS = PANEL_MAX_ROWS;
CompletionMenu.panelColumnPlan = panelColumnPlan;
CompletionMenu.panelFooterLabel = panelFooterLabel;
CompletionMenu.panelWindow = panelWindow;
CompletionMenu.panelInner = panelInner;

module.exports = CompletionMenu;
