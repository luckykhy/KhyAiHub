'use strict';

/**
 * commandPanelModel — 命令面板的**纯模型**：把「一组命令」变成「一屏行」。
 *
 * 面板要解决的是「260 条命令平铺成 26 页」的病，故本叶子只管三件事：
 *   ① 首页怎么分组（最近使用段 + 类目段，每组若干条预览）；
 *   ② 过滤后怎么排（相关度优先、类目次序次之）；
 *   ③ 键盘怎么在面板里走（上下移动 / 左右分组跳转 / 窗口锚定）。
 *
 * 契约：纯函数、零 IO、绝不抛。渲染与账本都不在这里做 —— 这里只产出**行**，
 * 行由谁画、画几行，由渲染层与高度账本决定（那是另一条轴）。
 *
 * 行形状：
 *   {type:'group', header, groupKey}  类目组头（灰色大写）
 *   {type:'item',  index, cmd}         一条命令（index = 它在 items 里的下标）
 *   {type:'more',  groupKey, count}    「…更多 n 条」
 *   {type:'hint',  text}               「…还有 n 条，继续输入以缩小范围」
 *
 * 「行」与「条目」分开是必须的：组头与提示行**不可选中**，若把它们塞进 items，
 * 键盘的 ↑↓ 就会停在组头上（那是最容易出的 bug），而账本也要按 items 记行数。
 */

const { PANEL_CATEGORY_GROUPS } = require('../../../../core/runtime/node/backend/src/constants/commandSchema');

/** 面板内容行上限（不含底栏与边框）。终端更矮时由高度账本再压。 */
const PANEL_MAX_ROWS = 14;
/** 首页每组预览几条（其余折叠成「…更多 n 条」）。 */
const PANEL_GROUP_PREVIEW = 4;
/** 首页「最近使用」段显示几条。 */
const PANEL_RECENT_SHOW = 3;
/** 过滤后最多显示几条（其余折叠成「…还有 n 条」）。 */
const PANEL_FILTER_LIMIT = 12;

const _OFF = new Set(['0', 'false', 'off', 'no']);

/**
 * 命令面板总闸。默认开；显式 0/false/off/no → 回到改造前的候选列表（逐字节回退）。
 * @param {object} [env]
 * @returns {boolean}
 */
function panelEnabled(env = process.env) {
  const raw = env && env.KHY_MENU_PANEL;
  return !(raw !== undefined && _OFF.has(String(raw).trim().toLowerCase()));
}

/**
 * 首页行：最近使用段 + 类目段。
 *
 * 「最近使用」里的命令**从它自己的类目里搬走**（不重复出现两次）—— 同一屏里
 * 出现两条一样的 `/model` 只会让人以为菜单坏了。
 *
 * 返回的 `items` 只含**预览出来**的那些命令（每组前几条 + 最近使用段），
 * 且顺序与行序一致 —— 键盘的 ↑↓ 走的就是它。组内其余命令折叠成「…更多 n 条」，
 * 用户打几个字就能精确命中（面板不做分页，故没有「第 N 页」）。
 *
 * @param {Array<{value:string,panelCategory?:string}>} items 全量命令（顺序不限）
 * @param {string[]} recents 最近用过的命令名（新的在前）
 * @returns {{items: Array, rows: Array}} 预览命令与面板行
 */
function buildHomeRows(items, recents) {
  const all = Array.isArray(items) ? items : [];
  const recentNames = Array.isArray(recents) ? recents : [];

  const recentItems = [];
  const seen = new Set();
  for (const name of recentNames) {
    if (recentItems.length >= PANEL_RECENT_SHOW) break;
    const hit = all.find((it) => it && it.value === name && !seen.has(it.value));
    if (!hit) continue;
    seen.add(hit.value);
    recentItems.push(hit);
  }

  const rest = all.filter((it) => it && !seen.has(it.value));
  const rows = [];
  const picked = [];
  const push = (it) => {
    picked.push(it);
    rows.push({ type: 'item', index: picked.length - 1, cmd: it.value });
  };

  if (recentItems.length) {
    rows.push({ type: 'group', header: '最近使用', groupKey: '__recent__' });
    for (const it of recentItems) push(it);
  }

  const byGroup = new Map();
  for (const it of rest) {
    const key = (it && it.panelCategory) || 'tool';
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(it);
  }
  for (const g of PANEL_CATEGORY_GROUPS) {
    const list = byGroup.get(g.key);
    if (!list || !list.length) continue;
    rows.push({ type: 'group', header: g.header, groupKey: g.key });
    const shown = list.slice(0, PANEL_GROUP_PREVIEW);
    for (const it of shown) push(it);
    if (list.length > shown.length) {
      rows.push({ type: 'more', groupKey: g.key, count: list.length - shown.length });
    }
  }
  return { items: picked, rows };
}

/**
 * 过滤后的行：一条命令一行，最多 limit 条；超出的折叠成一句提示。
 *
 * @param {Array<{value:string}>} items 已按相关度排好序的命中项
 * @param {number} limit 最多显示几条
 * @returns {{items: Array, rows: Array, hidden: number}}
 */
function buildFilteredRows(items, limit = PANEL_FILTER_LIMIT) {
  const all = Array.isArray(items) ? items : [];
  const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : PANEL_FILTER_LIMIT;
  const shown = all.slice(0, cap);
  const hidden = Math.max(0, all.length - shown.length);
  const rows = shown.map((it, i) => ({ type: 'item', index: i, cmd: it.value }));
  if (hidden > 0) {
    rows.push({ type: 'hint', text: `…还有 ${hidden} 条，继续输入以缩小范围` });
  }
  return { items: shown, rows, hidden };
}

/**
 * 选中条目在行列表里的行号。找不到 → -1。
 * @param {Array<object>} rows
 * @param {number} itemIndex
 * @returns {number}
 */
function rowIndexOfItem(rows, itemIndex) {
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (r && r.type === 'item' && r.index === itemIndex) return i;
  }
  return -1;
}

/**
 * 窗口起点：锚在**当前组头**上。
 *
 * 为什么锚组头而不是锚选中项：面板一次只放得下十几行，而 260 条命令分七个组，
 * 锚选中项会让下面的组头乱跳、用户失去「我在哪一组」的方位感。锚组头则
 * 「组头永远在窗口顶部」—— 组头高亮同时也是「当前组」的指示。
 *
 * @param {Array<object>} rows
 * @param {number} itemIndex 当前选中的条目下标
 * @param {number} visibleRows 窗口能放几行
 * @returns {number} 窗口起始行号
 */
function windowStartFor(rows, itemIndex, visibleRows) {
  const list = Array.isArray(rows) ? rows : [];
  const sel = rowIndexOfItem(list, itemIndex);
  if (sel < 0) return 0;
  let anchor = 0;
  for (let i = sel; i >= 0; i--) {
    if (list[i] && list[i].type === 'group') {
      anchor = i;
      break;
    }
  }
  const cap = Number(visibleRows) > 0 ? Math.floor(Number(visibleRows)) : list.length;
  const maxStart = Math.max(0, list.length - cap);
  let start = Math.max(0, Math.min(anchor, maxStart));
  // 矮屏时「组头 + 组内条目」装不下 → 选中项会被挤出窗口（高亮跑到屏外，用户
  // 以为按键失灵）。此时窗口跟着选中项走：**可见性优先于组头方位感**。
  if (sel >= start + cap) {
    start = Math.min(maxStart, sel - cap + 1);
  }
  return start;
}

/**
 * 分组跳转：← 上一组 / → 下一组。返回目标组第一条命令在 items 里的下标；没有则 -1。
 * @param {Array<object>} rows
 * @param {number} itemIndex 当前选中的条目下标
 * @param {number} dir -1 = 上一组，+1 = 下一组
 * @returns {number}
 */
function jumpGroup(rows, itemIndex, dir) {
  const list = Array.isArray(rows) ? rows : [];
  const sel = rowIndexOfItem(list, itemIndex);
  if (sel < 0) return -1;
  let header = -1;
  for (let i = sel; i >= 0; i--) {
    if (list[i] && list[i].type === 'group') {
      header = i;
      break;
    }
  }
  const firstItemAfter = (from) => {
    for (let j = from; j < list.length; j++) {
      if (list[j] && list[j].type === 'item') return list[j].index;
    }
    return -1;
  };
  if (dir > 0) {
    for (let i = header + 1; i < list.length; i++) {
      if (list[i] && list[i].type === 'group') return firstItemAfter(i + 1);
    }
    return -1;
  }
  for (let i = header - 1; i >= 0; i--) {
    if (list[i] && list[i].type === 'group') return firstItemAfter(i + 1);
  }
  return -1;
}

/**
 * 类目在面板里的次序（组头顺序）。未知类目排最后。
 * @param {string} key 类目 key
 * @returns {number}
 */
function groupOrderOf(key) {
  const idx = PANEL_CATEGORY_GROUPS.findIndex((g) => g.key === key);
  return idx >= 0 ? idx : PANEL_CATEGORY_GROUPS.length;
}

module.exports = {
  PANEL_MAX_ROWS,
  PANEL_GROUP_PREVIEW,
  PANEL_RECENT_SHOW,
  PANEL_FILTER_LIMIT,
  panelEnabled,
  buildHomeRows,
  buildFilteredRows,
  rowIndexOfItem,
  windowStartFor,
  jumpGroup,
  groupOrderOf,
};
