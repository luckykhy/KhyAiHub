'use strict';

const _OFF_VALUES = new Set(['0', 'false', 'off', 'no']);
let _selectGates = null;
try { _selectGates = require('../utils/selectGates'); } catch { _selectGates = null; }
let _cardClick = null;
try { _cardClick = require('./cardClick'); } catch { _cardClick = null; }
let _mouse = null;
try { _mouse = require('../mouseButtons'); } catch { _mouse = null; }


/**
 * 转录内联门控:转录由应用内 Viewport 承载(默认开)。显式 falsy → <Static> 承载整段转录。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function _inlineTranscriptEnabled(env) {
  try {
    const raw = (env || process.env).KHY_INLINE_TRANSCRIPT;
    const v = String(raw === undefined || raw === null ? '' : raw)
      .trim()
      .toLowerCase();
    return !_OFF_VALUES.has(v);
  } catch {
    return true;
  }
}

/**
 * 滚轮接管门控:滚轮驱动应用内视口(默认开)。显式 falsy → 回退「交还终端原生滚动」。
 * 备用缓冲区里后者会把滚轮变成合成的 ↑/↓(→ 输入历史回溯),仅在主屏幕下才有意义。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function _wheelScrollEnabled(env) {
  try {
    const raw = (env || process.env).KHY_MOUSE_WHEEL;
    const v = String(raw === undefined || raw === null ? '' : raw)
      .trim()
      .toLowerCase();
    return !_OFF_VALUES.has(v);
  } catch {
    return true;
  }
}

// ── 应用内自绘选择门控(`[DESIGN-ARCH-119]` §4.2 第二层)──────────────────────
//
// 为什么需要「自己画」而不是「把拖选还给终端」:鼠标追踪一旦开启,事件就被 ink 从
// stdin 读走,`use-input.js:112-114` 把 handler 返回值直接丢弃 —— `return false` 物理
// 上回不到终端(§4.2.1b)。所以拖选只能在**本进程内**完成:开 1002 收位移、反色画选区、
// 松手自己写剪贴板。
//
// 默认值的选择是**权衡后的保守值**,不是「安全默认」:
//   开  → 复制可用(用户报的诉求),但会**替换**原生拖选(1002 吃掉了 press 起点);
//   关  → 保留原生拖选(未开追踪的终端下真的能用),但用户报的问题依旧。
// 既然「无法复制」是已确认的用户可见故障、且备屏下原生拖选本就被追踪吃掉,这里选 **开**。
// 显式 `KHY_SELECT=0` 可退回旧行为(逐字节保留,给「我的终端原生拖选好好的」的用户)。
//
// 三个子开关的存在理由各不相同(别合并):
//   KHY_SELECT        总闸。关掉 = 不接管拖选、不开 1002、Viewport 不画反色。
//   KHY_SELECT_CLIP   松手自动写剪贴板。关掉 = 能选中能看,但不自动复制(手动按 Ctrl+C 走既有路径)。
//   KHY_SELECT_DRAG   1002 位移追踪。关掉 = 只支持「按下-松开」两点式选择,不跟手(诊断用)。
/**
 * 自绘选择总闸(默认开)。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function _selectEnabled(env) {
  if (_selectGates && typeof _selectGates.selectEnabled === 'function') {
    return _selectGates.selectEnabled(env);
  }
  // 叶子缺失(不该发生)时的逐字节回退:与原先的实现完全一致。
  try {
    const raw = (env || process.env).KHY_SELECT;
    const v = String(raw === undefined || raw === null ? '' : raw)
      .trim()
      .toLowerCase();
    return !_OFF_VALUES.has(v);
  } catch {
    return true;
  }
}

// 菜单悬停预览闸(KHY_MENU_HOVER,默认开):补全菜单/参数面板挂载期追加 1003,
// 让 onMouseOver 能触发 —— 没有它鼠标与界面没有任何对照(2026-10-10 用户报)。
let _menuHoverLeaf = null;
function _menuHoverEnabled(env) {
  if (_menuHoverLeaf === null) {
    try {
      _menuHoverLeaf = require('../menuHover');
    } catch {
      _menuHoverLeaf = false;
    }
  }
  if (_menuHoverLeaf && typeof _menuHoverLeaf.menuHoverEnabled === 'function') {
    return _menuHoverLeaf.menuHoverEnabled(env);
  }
  return true; // 叶子缺失时的保守默认:开(与门控默认一致)
}

// ── T-048 项3:决策行悬浮高亮的运行时开关(门控 KHY_DECISION_LINE_HOVER 默认开)────
// 两条同时成立才真:
//   ① 门控未显式 falsy(cardClick.decisionLineHoverEnabled);
//   ② 鼠标档位允许按键(_mouse.mouseButtonsEnabled)—— 主屏 / 未识别终端 / 用户显式
//      关掉鼠标档位时追踪本就没开,此时**静默无高亮**(点击展开不受影响)。
// 抽成模块级函数(与 _menuHoverEnabled 同款)是为了让单测能离线求值;渲染期只调一次。
function _decisionHoverWanted(env) {
  if (!_cardClick || typeof _cardClick.decisionLineHoverEnabled !== 'function') {
    return false; // 叶子缺失 ⇒ 不开(逐字节回退今日事件流量)
  }
  if (!_cardClick.decisionLineHoverEnabled(env)) {
    return false;
  }
  if (!_mouse || typeof _mouse.mouseButtonsEnabled !== 'function') {
    return false;
  }
  return _mouse.mouseButtonsEnabled(env);
}

// T-048 项3:决策行的 per-row 悬浮 handler(纯装配,无闭包外状态)。判据只有一条 ——
// 该行带 decision 折叠锚点(folds 是行类型的唯一真源,不靠文本前缀反推)。无锚点 ⇒
// null ⇒ Viewport 一个 prop 都不挂(collectLayout 不收它,逐字节回退)。
// onMouseOut 用「只清自己那一行」的谓词:指针从 A 行直接跳到 B 行时 out(A) 与
// over(B) 的到达顺序不定,无条件清会把 B 的高亮抹掉。
function _decisionHoverHandler(rowIdx, folds, setHoveredLine) {
  const anchor = Array.isArray(folds) ? folds[rowIdx] : null;
  if (!anchor || anchor.kind !== 'decision') {
    return null;
  }
  return {
    onMouseOver: () => setHoveredLine(rowIdx),
    onMouseOut: () => setHoveredLine((cur) => (cur === rowIdx ? null : cur)),
  };
}

// T-048 项3:1003 追踪的运行时开闭(照补全菜单 KHY_MENU_HOVER 先例)。
// 为什么必须自己写字节:启动流程(app.js)与 _reEnableTrackingBytes 都只按
// mouseHoverEnabled(full 档)决定写不写 1003,默认 click 档没有 motion 事件 ⇒
// dispatcher 的 onMouseOver 一次都不触发。门控开且档位允许按键时**追加** 1003
// (只此一个 bit,1000/1002 不动 —— tui/AGENTS.md §0.9.4 同档纪律)。
// 与菜单悬停的协调:菜单 effect 在菜单关闭那一帧会 setHover(false)(它只看自己的
// 门控);App 里调用本 runner 的 effect 定义在它**之后**、deps 又含两个菜单量 ⇒
// 每轮菜单状态跳变后,联合口径(菜单悬停或决策行悬停)都由本 runner 收尾重申,
// 菜单关掉不会带走决策行的 1003。写 1003h 是同比特冗余,零副作用。
// 返回 cleanup(空):门控关时调用方整体不调本函数 ⇒ 一个字节都不写、一次 setHover
// 都不调 ⇒ 鼠标事件流量逐字节回退今日(点击展开不受影响)。
function _runDecisionHoverBytes(disp) {
  if (!disp || typeof disp.setHover !== 'function') {
    return undefined;
  }
  if (!process.stdout || !process.stdout.isTTY) {
    return undefined;
  }
  disp.setHover(true);
  try {
    process.stdout.write('\x1b[?1003h');
  } catch {
    /* fail-soft — 终端已消失时不该让渲染崩 */
  }
  return undefined;
}

/**
 * 松手自动写剪贴板(默认开)。关掉 → 只画反色不复制。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function _selectClipEnabled(env) {
  if (_selectGates && typeof _selectGates.selectClipEnabled === 'function') {
    return _selectGates.selectClipEnabled(env);
  }
  // 叶子缺失(不该发生)时的逐字节回退:与原先的实现完全一致。
  try {
    const raw = (env || process.env).KHY_SELECT_CLIP;
    const v = String(raw === undefined || raw === null ? '' : raw)
      .trim()
      .toLowerCase();
    return !_OFF_VALUES.has(v);
  } catch {
    return true;
  }
}

/**
 * 拖动位移追踪(默认开)。关掉 → 不开 1002,只认按下/松开两点(诊断用:用于区分
 * 「是 1002 没收到位移」还是「选区模型算错了」)。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function _selectDragEnabled(env) {
  if (_selectGates && typeof _selectGates.selectDragEnabled === 'function') {
    return _selectGates.selectDragEnabled(env);
  }
  // 叶子缺失(不该发生)时的逐字节回退:与原先的实现完全一致。
  try {
    const raw = (env || process.env).KHY_SELECT_DRAG;
    const v = String(raw === undefined || raw === null ? '' : raw)
      .trim()
      .toLowerCase();
    return !_OFF_VALUES.has(v);
  } catch {
    return true;
  }
}

// ── 选区锚点的内容指纹（[DESIGN-ARCH-132] 第二期接线）──────────────────────
//
// 为什么需要：锚点存的是**行号**，而取文发生在**松手那一帧** —— 一个数字、两个时刻。
// 手势期间只要行数组重排（流式插入 / 折行重排），同一行号就指向别的内容，
// 表现为「复制出来的比选中的少一截 / 整段错位」。
//
// 修法（第一期已落地 `selection.js` 的 `relocateLine` / `relocateSelection` /
// `extractTextRelocated`）：锚点与活动端各带一份**行原文指纹**，松手时按指纹在当帧
// 行数组里重定位，再切片 ⇒「用户看到什么就复制到什么」。
//
// 本文件（调用方）负责算出指纹 —— 叶子 `selection.js` 零 IO、不自己读 lines
// （[DESIGN-ARCH-132] §3.1 契约要点 1）。
//
// 不传指纹 → 行为与改造前**逐字节相同**（第一期的向后兼容承诺），
// 故本次接线是纯增量：回滚 = 把下面三处调用改回不传 fp，无需新 env 门。

/**
 * 取某一行在**指定行数组**里的原文（指纹来源）。
 *
 * 越界 / 不是数组 → `undefined`（=「无指纹」→ 重定位诚实降级为纯行号）。
 * 注意这里取的是 **T0（按下那一帧）** 的行数组 —— 指纹的意义就是「用户当时看到的那行」。
 *
 * @param {string[]} lines
 * @param {number} line
 * @returns {string|undefined}
 */
function _lineFpAt(lines, line) {
  if (!Array.isArray(lines)) return undefined;
  const i = Number(line);
  if (!Number.isFinite(i) || i < 0 || i >= lines.length) return undefined;
  return lines[i];
}

// Notification TTL single source: entries older than this disappear at render
// time (filtered against the existing nowTick heartbeat — zero new timers).
// KHY_NOTIFY_TTL_MS overrides the default, clamped to the floor.
const DEFAULT_NOTIFY_TTL_MS = 30000;
const NOTIFY_TTL_FLOOR_MS = 1000;
const NOTIFY_TTL_ENV = 'KHY_NOTIFY_TTL_MS';
function _notifyTtlMs(env) {
  const raw = parseInt(String((env || {})[NOTIFY_TTL_ENV] || ''), 10);
  if (Number.isFinite(raw)) {
    return Math.max(NOTIFY_TTL_FLOOR_MS, raw);
  }
  return DEFAULT_NOTIFY_TTL_MS;
}
// Transcript 视图门控(KHY_TRANSCRIPT_VIEW,default-on)。关掉或两个叶子任一 require
// 失败 → Ctrl+O 逐字节回退为旧的「就地展开上一步详情」,Transcript context 分支整段
// 不参与判定。FALSY 词表 = flagRegistry 的 CANON off-words(仅作 registry 不可用时的兜底)。
const _TRANSCRIPT_FALSY = new Set(['0', 'false', 'off', 'no']);
function _transcriptViewEnabled(env) {
  // flagRegistry 优先(集中真源),不可用再退本地 CANON 解析。绝不抛 —— 门控自身出错
  // 绝不能把 Ctrl+O 打没,所以最终兜底是 true(默认开)。
  try {
    return require('../../../../../core/runtime/node/backend/src/services/flagRegistry').isFlagEnabled(
      'KHY_TRANSCRIPT_VIEW',
      env || process.env
    );
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env).KHY_TRANSCRIPT_VIEW;
    const v = String(raw === undefined || raw === null ? 'true' : raw)
      .trim()
      .toLowerCase();
    return !_TRANSCRIPT_FALSY.has(v);
  } catch {
    return true;
  }
}

module.exports = {
  _inlineTranscriptEnabled,
  _wheelScrollEnabled,
  _selectEnabled,
  _menuHoverEnabled,
  _decisionHoverWanted,
  _decisionHoverHandler,
  _runDecisionHoverBytes,
  _selectClipEnabled,
  _selectDragEnabled,
  _lineFpAt,
  _notifyTtlMs,
  _transcriptViewEnabled,
};
