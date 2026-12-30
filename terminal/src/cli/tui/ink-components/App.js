'use strict';

/**
 * App — root component for the Ink TUI (official `ink` package).
 *
 * Editing is delegated to useTextInput (Cursor-backed, CC-aligned keymap);
 * top-level useInput only handles routing concerns: permission prompts,
 * completion-menu navigation, global chords (Ctrl+C/O/L, Shift+Tab), and the
 * help overlay. Everything else falls through to the text input's onInput.
 */
const React = require('react');

const WelcomeBanner = require('./WelcomeBanner');
// 启动横幅只在「显示字段变化」时重渲。启动期间 footer 会因模型/上下文窗口/网关反复
// 落值而多次就位，每次都是一帧全屏重绘；在个别终端（win32 的 ED2 清屏语义）上每次
// 重绘都会在 scrollback 里多留一份横幅副本（即用户报「横幅重复一堆」）。用 React.memo
// + 值上的 useMemo 保证：横幅内容没变 → 不重渲 → 少出一帧，配合 scrollbackPreserve
// 的 ED2→ED0 就地擦除，把重复缓解到最低。
const MemoWelcomeBanner = React.memo(WelcomeBanner);
// 斜杠命令输出收集叶(2026-10-10「/ 命令一闪即过」):命令执行期收编 console 与
// 直接 stdout 写,跑完落成 transcript notice。门控 KHY_TUI_COMMAND_CAPTURE。
const commandOutputSink = require('../commandOutputSink');
const Transcript = require('./Transcript');
// Viewport — 有界视口,消息区内滚动不带动输入框(Bubble Tea viewport 范式)
const Viewport = require('./Viewport');
const ScrollProgressBar = require('./ScrollProgressBar');
// TranscriptView 的工具行摘要复用 ToolLines 的 summarizeArgs,视图里的
// `✓ readFile(src/a.js)` 与 committed 区逐字一致(含相对路径/中间截断门控)。
const ToolLines = require('./ToolLines');
const StreamingBlock = require('./StreamingBlock');
const PromptFrame = require('./PromptFrame');
const KhyOsView = require('./KhyOsView');
const PlanApproval = require('./PlanApproval');
const Spinner = require('./Spinner');
const CompactionProgress = require('./CompactionProgress');
const ProgressBar = require('./ProgressBar');
const CompletionMenu = require('./CompletionMenu');
const { wrapCellIncremental } = require('../wrapCell');
// Three-card live projection helpers (ThinkCard / tool / SystemEventCard).
const _liveCards = require('../liveCards');
const _processSteps = require('../processSteps');
const _sysEvents = require('../systemEvents');
const _notificationPolicy = require('../notificationPolicy');
const _tuiEventLog = require('../tuiEventLog');
const _previewSidebar = require('../previewSidebar');
const _vpMetrics = require('../viewportMetrics');
const _mouseMode = require('../mouseMode');
const _draftStash = require('../draftStash');
const { buildPreviewSidebarData } = require('../previewSidebarData');
// 流式思维链预览行的跟随尾部窗口(纯叶子,与 wrapCell 同族)。
const { tailWindow: _thinkingTailWindow } = require('../thinkingMarquee');
// 逐条点击展开的提示文案。刻意与 SSOT 默认值(浮层侧的 Ctrl+O)不同:内联转录区
// 上鼠标可直接点这一行,提示就必须说「点它」而不是「按 Ctrl+O」。
const _THINKING_CLICK_HINT = '（点击展开）';
// 流式(尚未 commit)思考段的折叠锚点 key。committed 侧的 key 域是
// `${msg.uuid}:${seg}` 或 `i{mi}:${seg}`(见 transcriptLines.js 的 keyBase),而
// `expandedThinking` 是与 committed **共用同一个 Set** ⇒ key 一旦碰撞,「点流式
// 思考行」就会顺手展开某条已提交的思考。`__stream__:` 前缀落在该取值域之外。
const _STREAM_THINKING_KEY = '__stream__:thinking';
const HelpMenu = require('./HelpMenu');
const ShellView = require('./ShellView');
const TranscriptView = require('./TranscriptView');
const TaskListPanel = require('./TaskListPanel');
// 结构化工具执行输出（[DESIGN-ARCH-157]）的显示端：sink 持有最新投影、面板画三级区域。
// 门控 KHY_TUI_TOOL_GROUPS（与 S4/S5 两个生产者同一个 env），门关时 ingest no-op /
// snapshot null / panelRows 0 ⇒ 本文件渲染树与高度账本逐字节回退。
const toolExecutionSink = require('../toolExecutionSink');
const ToolExecutionPanel = require('./ToolExecutionPanel');
// Boot screen — first-frame loading animation (gated KHY_BOOT_SCREEN, default on).
// Fail-soft require; missing module → _BootScreen stays null → main UI renders directly.
const BootScreen = require('./BootScreen');
// 启动板块的节拍真源（模块级单例，纯叶子）。pre-mount 阶段（replSession.js）与
// Ink 内共享同一份进度 —— 见 [DESIGN-ARCH-115] §4。
const startupBeats = require('../../startupBeats');

// 网关拍的降级看门狗时限。超时**不是**完成，只是「不再等」：网关不可达本就不阻断启动
// （TUI 首条消息才会提示 401/429），所以等不到确认就该降级继续，而不是无限等待。
// [DESIGN-ARCH-115] §4.2 规则 2：超时只用于降级并告知，绝不用来判定完成。
//
// 1500ms 不是拍脑袋：旧实现的固定开销是 1.5s(超时) + 0.4s(ready 停顿) = 1.9s。
// 取 1500 保证**最坏情况也不回归**旧行为；而健康路径下 footer.model 在 mount 那一帧
// 就解析出来，启动从「固定 1.9s」降到「几乎是 0」。
const GATEWAY_DEGRADE_MS = 1500;
// 独占输入的全屏覆盖层(/model·/khyos)期间隐藏输入框/页脚的判定单一真源。
const overlayLiveBudget = require('./overlayLiveBudget');
const TopologyPanel = require('./TopologyPanel');
const SidebarPanel = require('./SidebarPanel');
const { useQueryBridge, buildResumedTranscript } = require('../hooks/useQueryBridge');
const { useCardUiState } = require('../hooks/useCardUiState');
const { useVimInput } = require('../hooks/useVimInput');
const { useCompletions, applyCompletion, computeCompletions } = require('../hooks/useCompletions');
const { useTopic } = require('../hooks/useTopic');
const { useSidebarNav } = require('../hooks/useSidebarNav');
const { tuiErrorOf } = require('../tuiErrorAdapter');
const topicBar = require('../runtime/topicBar');
const sidebarRail = require('../runtime/sidebarRail');
// 有效列宽单一真源:右栏激活时 ink 只能画到 cols - 栏宽。门控关 → 真实列宽 → legacy。
// 注意:resize 分类(classifyResize)、sidebarWidth/shouldShowSidebar 的入参、以及 Ctrl+T
// 窄屏提示里给用户看的列数要的是物理终端宽度 —— 现在统一经 stickyCols 读:仍是物理
// 宽度,只是 Windows conpty 帧间震荡(120 → undefined → 120)时沿用上一帧合法值,
// 不再跌回 fallback 导致整棵树反复重排(看板抖动/重影根因 B)。
const { effectiveCols: _railCols, stickyCols: _stickyCols } = require('../effectiveCols');
// Terminal-size fallback single source (zero-hardcode): Windows PowerShell /
// conpty can leave process.stdout.columns/rows undefined. Every dimension
// fallback below resolves through sidebarLayout.fallbackCols/fallbackRows so
// all frames agree on ONE assumed size — disagreeing local `|| 80` literals
// are what made the task board flicker between show and hide.
const sidebarLayout = require('../sidebarLayout');
const rewindControl = require('../rewindControl');
const pendingImageAttachments = require('../pendingImageAttachments');
const interruptHint = require('../interruptHint');
// 未知模型上下文窗口回退值的单一真源(纯常量叶) —— 显示分母与压缩预算共用同一个数。
const { UNKNOWN_MODEL_CONTEXT_WINDOW } = require('../../../../../core/runtime/node/backend/src/constants/contextWindowDefaults');
const _sessionColorLeaf = require('../../sessionColor');
const _sessionColorState = require('../../sessionColorState');
// ↑/↓ history-browse decision while editing (pure leaf, single source + gate).
// footer identity equality (pure, single source of truth) — lets refreshFooter's
// setFooter return the SAME ref when nothing changed, so an adapterInfo churn can
// no longer force an unconditional re-render (the render-storm "loaded gun").
const { footersEqual } = require('../footerStability');
const imeCommitGuard = require('../imeCommitGuard');
const inkRuntime = require('../inkRuntime');
// 失败严重度三档的呈现词汇单一真源(notice = 可预期的边界情况,黄 • 而非红 ✗)。
const { NOTICE_GLYPH } = require('../../../../../core/runtime/node/backend/src/services/tool/toolOutcomeSeverity');
// 主区最小高度 SSOT:MAIN 左列 Box 的 minHeight 消费此处。
const { MAIN_MIN_HEIGHT } = require('./regionLayout');

// Live-region height coordinator (anti scroll-jump). Pure leaf; fail-soft require
// so a missing module byte-reverts to legacy reserves. Gate KHY_LIVE_HEIGHT_BUDGET.
let _liveBudget = null;
try {
  _liveBudget = require('./liveRegionBudget');
} catch {
  _liveBudget = null;
}
// CC-aligned chat/global key chords → action name (pure leaf, fail-soft require).
// Gate KHY_CHAT_CHORDS. Missing module / gate off → resolveChatChord yields null
// so the keys byte-revert to falling through to the text input. See chatChords.js.
let _chatChords = null;
try {
  _chatChords = require('../chatChords');
} catch {
  _chatChords = null;
}
// CC-aligned Ctrl+R reverse-incremental history search (pure leaf, fail-soft
// require). Gate KHY_HISTORY_REVERSE_SEARCH. Missing module / gate off →
// isEnabled false → the Ctrl+R branch never activates and the key byte-reverts
// to falling through to the text input. See services/keybindings/historyReverseSearch.js.
let _revSearch = null;
try {
  _revSearch = require('../../../../../core/runtime/node/backend/src/services/keybindings/index').historyReverseSearch;
} catch {
  _revSearch = null;
}
// Windows Win+H voice dictation trigger (fail-soft require). Alt+M dispatches
// triggerWinH() so dictated text lands in the focused terminal input. F4 was
// rejected by measurement: ink 6.x useInput surfaces function keys as
// (input='', key all-false) — indistinguishable from F1–F3. Alt+M arrives as
// key.meta + 'm' (probe: \x1bm), reliable in Windows Terminal.
let _voiceInput = null;
try {
  _voiceInput = require('../../../../../core/runtime/node/backend/src/services/voiceInputService');
} catch {
  _voiceInput = null;
}
// Mouse-button layer (tui/mouseButtons.js): parses SGR mouse sequences, hit-tests
// the ink tree and dispatches to <Box onClick/onMouseUp/onMouseOver/…> — the mic
// voice button on the prompt is the first consumer (learned from opencode's
// opentui buttons). Fail-soft require; missing module → mouse seqs fall through
// to text editing (guarded by the same module's isMouseSequence in consumers).
let _mouse = null;
try {
  _mouse = require('../mouseButtons');
} catch {
  _mouse = null;
}
// App-mode tracking is only enabled on a recognised terminal; unknown terminals
// must never receive X10 mouse bytes (they would land as literal input text).
// Module-level so App()'s line ratchet stays flat.
function _appMouseAllowed(mode) {
  return mode === _mouseMode.MODES.APP && !!_mouse &&
    _mouse.mouseButtonsEnabled(process.env, process.platform, { hasWheelConsumer: true });
}

// Unknown terminals cannot receive app-mode tracking (autoDetect says no), so
// their EFFECTIVE default is terminal — report that in the footer instead of an
// "app" label whose wheel is still terminal-owned.
function _initialMouseMode() {
  const wanted = _mouseMode.initialMouseMode(process.env);
  return wanted === _mouseMode.MODES.APP && !_appMouseAllowed(wanted)
    ? _mouseMode.MODES.TERMINAL
    : wanted;
}

// Mouse-mode bytes must reach the terminal even while a routed command has the
// stdout write sink installed (process.stdout.write is patched then, and an
// enable/disable captured into the sink never lands → footer says app while
// tracking is off → wheel becomes alternate-scroll arrows → history recall).
function _writeTerminalBytes(bytes) {
  try {
    if (process.stdout && process.stdout.isTTY) {
      require('fs').writeSync(1, bytes);
      return;
    }
  } catch { /* fall through */ }
  try { process.stdout.write(bytes); } catch { /* terminal already gone */ }
}

// KHY_TUI_DIAG=1 diagnostics for the arrow/history chain (stderr; redirect to a
// file while hunting "Up does nothing"): [key] = reached useInput, [arrow] =
// reached arrowRouting.js with its resolved action/context.
// Temporary live key trace (always appended under the data home; remove once
// the Up-under-Windows-Terminal diagnosis is closed). Never records plain text:
// only arrow/escape diagnostics that already exist here.
function _keyTrace(line) {
  try {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const base = process.env.KHY_DATA_HOME || os.tmpdir();
    fs.appendFileSync(path.join(base, 'khy-key-trace.log'), `${Date.now()} pid=${process.pid} ${line}\n`);
  } catch { /* diag only */ }
}

function _keyDiag(input, key) {
  if (!key || (!key.upArrow && !key.downArrow)) return;
  const line = `[key] ${JSON.stringify(input)} up=${!!key.upArrow} down=${!!key.downArrow} meta=${!!key.meta} ctrl=${!!key.ctrl} shift=${!!key.shift}`;
  _keyTrace(line);
  if (String(process.env.KHY_TUI_DIAG || '').trim() === '1') {
    try { process.stderr.write(line + '\n'); } catch { /* diag only */ }
  }
}

// Context dump for arrow keys that never reach arrowRouting (an earlier guard
// consumed them). Shows which overlay/focus/state owns the key.
function _keyCtxDiag(input, key, s) {
  if (!key || (!key.upArrow && !key.downArrow)) return;
  try {
    const flags = Object.keys(s).map((k) => `${k}=${s[k]}`).join(' ');
    const line = `[keyctx] up=${!!key.upArrow} down=${!!key.downArrow} input=${JSON.stringify(input)} ${flags}`;
    _keyTrace(line);
    if (String(process.env.KHY_TUI_DIAG || '').trim() === '1') process.stderr.write(line + '\n');
  } catch { /* diag only */ }
}

// Menu hover toggles 1003 (any-motion). Never write plain `?1003l` when turning
// hover off: Windows Terminal treats DECRST of any tracking mode as "reset ALL
// tracking modes" (terminalInput.cpp), which killed the base 1000/1002 tracking
// right after mount and silently disabled wheel/click/drag for the whole
// session. Restore the full base bytes instead; skip writes entirely if hover
// was never enabled.
let _menuHoverTrackingOn = false;
function _syncMenuHoverTracking(wanted, baseBytesFn) {
  if (!wanted && !_menuHoverTrackingOn) return;
  _menuHoverTrackingOn = !!wanted;
  try {
    if (wanted) {
      _writeTerminalBytes('\x1b[?1003h');
    } else if (typeof baseBytesFn === 'function') {
      _writeTerminalBytes(baseBytesFn());
    }
  } catch { /* fail-soft — terminal already gone */ }
}

function _arrowActDiag(act, s) {
  const line = `[arrow] act=${String(act)} empty=${!!s.empty} busy=${!!s.busy} value=${JSON.stringify(s.value)} completion=${!!s.completionActive} showHelp=${!!s.showHelp} plan=${s.planPhase || ''} vim=${!!s.vimEnabled} msgCenter=${!!s.messageCenterOpen}`;
  _keyTrace(line);
  if (String(process.env.KHY_TUI_DIAG || '').trim() === '1') {
    try { process.stderr.write(line + '\n'); } catch { /* diag only */ }
  }
}
// 卡片点击的门控与命中纯逻辑(点击转录折叠行复用它同一份总闸判据,不新开 env 门)。
let _cardClick = null;
try {
  _cardClick = require('./cardClick');
} catch {
  _cardClick = null;
}
// 应用内自绘选择的模型层(§4.2 第二层)。**必须与 _mouse 同时在位**才能开选择:
// 没有 dispatcher 就收不到拖动事件,没有 selection 就没法把坐标算成区间。
// fail-soft require:任一缺失 → onSelectEvent 不接线 → 逐字节回退到老行为。
let _selectMod = null;
try {
  _selectMod = require('../selection');
} catch {
  _selectMod = null;
}
// 三个门控(KHY_SELECT / _CLIP / _DRAG)的真源已提到 `utils/selectGates.js`,
// CC 模式(CcApp)读的是同一个叶子 —— 两个模式的开关必须是同一个开关,抄一份
// 就会静默漂移([DESIGN-ARCH-124] §3.1)。这里只做转发,语义与原先逐字节一致。
let _selectGates = null;
try {
  _selectGates = require('../utils/selectGates');
} catch {
  _selectGates = null;
}
// 拖选「按住边缘持续滚动」的定时器(hold-to-scroll)。1002 只在指针**位置变化**时
// 上报,指针停在窗口下沿就一个事件都不来 —— 只靠位移事件滚一格的实现会当场停住,
// 跨页选择于是要么做不到、要么靠抖鼠标。fail-soft require:缺失 → 回退「每个位移
// 事件滚一格」的老行为(逐字节)。
let _dragScrollTimer = null;
try {
  _dragScrollTimer = require('../dragAutoScrollTimer');
} catch {
  _dragScrollTimer = null;
}
// Anchor-mode single source for mouse Y mapping (bottom vs top anchored).
let _startupAnchor = null;
try {
  _startupAnchor = require('../startupAnchor');
} catch {
  _startupAnchor = null;
}
// Transcript 视图的两个纯叶子(对齐 CC 的 `Transcript` context):scrollActions 是
// `scroll:*` 动作族的偏移算术,transcriptLines 把 messages 投影成可切片的文本行。
// fail-soft require:任一缺失 → _transcriptReady 为假 → Ctrl+O 逐字节回退为旧的
// 「就地展开上一步详情」,与 KHY_TRANSCRIPT_VIEW 关掉时同路径。
let _scrollActions = null;
try {
  _scrollActions = require('../scrollActions');
} catch {
  _scrollActions = null;
}
let _transcriptLines = null;
try {
  _transcriptLines = require('../transcriptLinesHybrid');
} catch {
  _transcriptLines = null;
}
// <Static> 只承载横幅(模块级常量 → 数组 identity 永久稳定,ink 不会误判为「新增项」)。
// 转录改由应用内 Viewport 承载,原因见 App() 内 _viewportHeight 上方注释。
// 门控 KHY_INLINE_TRANSCRIPT(默认开)关闭 → 回退到「<Static> 承载整段转录」的旧行为,
// 逐字节与修改前一致(仓库纪律:每条行为改动都要留字节级回退路径)。
const _STATIC_BANNER_ONLY = Object.freeze([Object.freeze({ kind: 'banner', key: 'banner' })]);
const _OFF_VALUES = new Set(['0', 'false', 'off', 'no']);

// BUG-18: 拖选复制成功后,反色选区延时自动清除的毫秒数(对齐 Claude Code
// 「复制完成即消失」直觉;此前选区永久残留,挡内容且误示仍活动)。env 可调,
// 0 = 立即清除;清除前任意 cancel/down 手势可提前撤销(见 onSelectEvent)。
const _SELECT_CLEAR_DELAY_MS = (() => {
  const n = Number(process.env.KHY_SELECT_CLEAR_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1500;
})();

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
    _writeTerminalBytes('\x1b[?1003h');
  } catch {
    /* fail-soft — 终端已消失时不该让渲染崩 */
  }
  return undefined;
}

// SGR 鼠标序列的不完整前缀判定(ConPTY 会把一次上报拆成两次读,碎片会掉进输入框)。
let _sgrHold = null;
try {
  _sgrHold = require('../sgrHold');
} catch {
  _sgrHold = null;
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

// ── 视口偏移的「贴底」语义 ────────────────────────────────────────────────────
// 真源是 `ink-components/Viewport.js` 的 `resolveViewportOffset` /
// `applyStickyViewportAction`(与 `applyViewportScroll` 同处,是纯叶子、可单测)。
// 这里不重复实现 —— 之前 App 里另抄一份是同一个 bug 的温床。
// 语义摘要:`null` / `undefined` / 负数 = **贴底**(追随最新内容);数字 = 固定偏移;
// 滚回最底时回写 `null` 自动恢复跟随。
// 为什么需要哨兵值:转录默认就该停在最新一条。历史实现把 state 初值写成 0,再用
// `scroll >= maxScroll` 判「之前在底部」—— 内容一旦长过视口,`0 >= maxScroll` 恒假,
// 视口就永远停在**顶部**,用户看到的仍是最早那几行。
// 方向键归属判定叶子(CC context → bindings)。require 失败 → 块 4.7 的 switch 落到
// default,方向键一律转发给 textInput —— 退化但不瘫痪(子视图滚动会失效,输入不会丢)。
let _arrowRouting = null;
try {
  _arrowRouting = require('../arrowRouting');
} catch {
  _arrowRouting = null;
}
// Thin read-only Ink overlay for the reverse-search prompt line. Fail-soft; if the
// component is unavailable the search state simply renders nothing.
let _HistorySearchOverlay = null;
try {
  _HistorySearchOverlay = require('./HistorySearchOverlay');
} catch {
  _HistorySearchOverlay = null;
}
// Single-slot memo for the completion dropdown's caret margin (skips full-buffer
// re-layout while arrowing through the open menu). Fail-soft require; gate off /
// absent → compute every render (byte-identical). See promptCaretMarginMemo.
let _caretMarginMemo = null;
try {
  _caretMarginMemo = require('./promptCaretMarginMemo');
} catch {
  _caretMarginMemo = null;
}
// Background-notification port (fail-soft require): the CLI layer registers a
// renderer so services-level events (background task done/failed, turn
// complete) surface in the sidebar. Missing module → notifications never appear.
let _notificationPort = null;
try {
  _notificationPort = require('../../../../../core/runtime/node/backend/src/services/notificationPort');
} catch {
  _notificationPort = null;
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
// ── T-054 项①：模型选择通知的双标注（门控 KHY_SELECTION_NOTICE_DUAL，默认开）──────────
//
// 背景（2026-11-23 用户实测「三处三个值」）：启动通知打「已选择: step-5-preview (claude)」，
// 同一屏页脚是「opencode-zen:minimax-m3.1-flash-free」，错误信封证明请求实际走
// api→opencode-zen 免费池。病因是通知只打 picker value 的一次性快照、且只打裸 adapter key：
//   · agentModelProjection 把 claudecode 固定映射 adapter:'claude'，模型名 step-5-preview
//     又在 api 池与 claude 投影间撞名 → 「阶跃模型标了 claude 通道」的错觉；
//   · 通知与页脚各解析各的，分裂被藏到用户面前才暴露。
// 修法（本批只做通知侧；回合结束补「实际应答: Y」要动 replSession/aiChatCore，留给批26 交还）：
//   ①「已选择」后面跟**选择器里展示的那个标签**（投影行含 (来源·池) 后缀），不是裸 adapter key；
//   ② 值与页脚解析值不一致时追加「· 当前活跃: {footer 解析值}」——footer 解析值走
//     footerModelIntent.resolveFooterModel **同一叶子**（与 FooterBar 同源），两显示位
//     从此不许静默分叉；
//   ③ 门控 KHY_SELECTION_NOTICE_DUAL 默认开；显式 0/false/off/no 关 → 逐字节回退今日单标注。
const _SELECTION_NOTICE_FALSY = new Set(['0', 'false', 'off', 'no']);
function _selectionNoticeDualEnabled(env) {
  // flagRegistry 优先(集中真源)，不可用再退本地 CANON 解析。绝不抛——门控自身出错
  // 不能把通知打没，所以最终兜底是 true(默认开)。
  try {
    return require('../../../../../core/runtime/node/backend/src/services/flagRegistry').isFlagEnabled(
      'KHY_SELECTION_NOTICE_DUAL',
      env || process.env
    );
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env).KHY_SELECTION_NOTICE_DUAL;
    const v = String(raw === undefined || raw === null ? 'true' : raw)
      .trim()
      .toLowerCase();
    return !_SELECTION_NOTICE_FALSY.has(v);
  } catch {
    return true;
  }
}
/**
 * T-054 项①：选择器显示标签的**命中部分**——在最近一次构建出的 choices 里按
 * (adapter, model) 找回原条目，取其 primary（投影行即
 * `step-5-preview(claudecode·api.stepfun.com)` 这种带来源·池消歧的形态）。
 * 与 _pickerDisplayLabel 的区别：找不到 → null（不带旧形态兜底），好让调用方
 * 继续走下一级回退。纯叶子，绝不抛。
 * @param {{adapter?:string, model?:string|null}} value
 * @param {Array<object>} [choices] ModelPicker 的 choices 快照
 * @returns {string|null}
 */
function _pickerPrimaryLabel(value, choices) {
  const adapter = String((value && value.adapter) || '')
    .trim()
    .toLowerCase();
  const model = String((value && value.model) || '').trim();
  if (!model || !Array.isArray(choices)) {
    return null;
  }
  for (const c of choices) {
    if (!c || !c.value) {
      continue;
    }
    if (
      String(c.value.adapter || '')
        .trim()
        .toLowerCase() === adapter &&
      String(c.value.model || '').trim() === model
    ) {
      const primary = String(c.primary || (c.display && c.display.primary) || '').trim();
      if (primary) {
        return primary;
      }
    }
  }
  return null;
}
/**
 * T-054 项①：选择器显示标签回填——通知用「选择器里展示的那个标签」，不是裸 adapter key。
 * 纯叶子：命中 choices → 投影行 primary；找不到（F2/自然语言直选不经过选择器，
 * recent_models.json 旧条目也不存标签）→ 保持旧的 `${model} (${adapter})` 形态：
 * 只加信息、不减信息，也保证门控关时逐字节可回退。
 * @param {{adapter?:string, model?:string|null}} value
 * @param {Array<object>} [choices] ModelPicker 的 choices 快照
 * @returns {string}
 */
function _pickerDisplayLabel(value, choices) {
  const model = String((value && value.model) || '').trim();
  if (!model) {
    return '默认模型';
  }
  return _pickerPrimaryLabel(value, choices) || `${model} (${(value && value.adapter) || ''})`;
}
/**
 * T-054 项② 收尾：recent_models.json 存档标签反查——F2/自然语言直选路径没有
 * choices 快照，就从最近模型列表里按 (adapter, model) 找回该条目**存档的展示
 * 标签**（pushRecentModel 时随条目落盘的那个）。旧文件无 label 字段 → null
 * （调用方回退旧形态，只加信息不减信息）。匹配口径与 store 的 recordKey 一致
 * （adapter/model 都小写）。纯叶子，绝不抛。
 * @param {Array<{adapter?:string, model?:string|null, label?:string}>} [recentList]
 * @param {{adapter?:string, model?:string|null}} value
 * @returns {string|null}
 */
function _storedRecentLabel(recentList, value) {
  if (!Array.isArray(recentList)) {
    return null;
  }
  const adapter = String((value && value.adapter) || '')
    .trim()
    .toLowerCase();
  const model = String((value && value.model) || '')
    .trim()
    .toLowerCase();
  if (!adapter || !model) {
    return null;
  }
  for (const rec of recentList) {
    if (!rec) {
      continue;
    }
    if (
      String(rec.adapter || '')
        .trim()
        .toLowerCase() === adapter &&
      String(rec.model || '')
        .trim()
        .toLowerCase() === model
    ) {
      const label = String(rec.label || '').trim();
      if (label) {
        return label;
      }
    }
  }
  return null;
}
/**
 * T-054 项② 收尾：选择通知的展示标签三级回退（纯叶子，供单测）——
 *   ① 选择器 choices 里的投影行标签（最新 catalog，(来源·池) 后缀）；
 *   ② recent_models.json 里该条目存档的展示标签（F2/自然语言直选的同源反查）；
 *   ③ 旧形态 `${model} (${adapter})`（model 为空 → '默认模型'）。
 * 前两级都拿不到才落第三级：只加信息、不减信息；门控关时调用方整体不走这里，
 * 逐字节回退今日单标注。
 * @param {{adapter?:string, model?:string|null}} value
 * @param {Array<object>} [choices]
 * @param {Array<object>} [recentList]
 * @returns {string}
 */
function _selectionNoticeLabel(value, choices, recentList) {
  const model = String((value && value.model) || '').trim();
  if (!model) {
    return '默认模型';
  }
  return (
    _pickerPrimaryLabel(value, choices) ||
    _storedRecentLabel(recentList, value) ||
    `${model} (${(value && value.adapter) || ''})`
  );
}
/**
 * T-054 项①：模型选择通知文案（纯叶子，供单测；footerModel 由调用方经
 * footerModelIntent.resolveFooterModel 同一叶子算出，与 FooterBar 同源）。
 *   · dual=true（门控开）：`已选择: {picker 标签} · Token: {src} → {detail}`，且当页脚
 *     解析出的活跃模型与所选模型不一致时追加 ` · 当前活跃: {活跃模型}`；
 *   · dual=false（门控关）：与今日单标注逐字节一致。
 * 'auto' 是页脚的兜底显示而非「另一个具体值」，不算分歧，不追加。
 * @returns {string}
 */
function _selectionNoticeText({ value, tokenInfo, pickerLabel, footerModel, dual }) {
  const model = (value && value.model) || '默认模型';
  if (!dual) {
    // 门控关 → 与今日单标注逐字节一致（value.adapter 缺省时同样打 undefined，不粉饰）。
    return `已选择: ${model} (${value && value.adapter}) · Token: ${tokenInfo.source} → ${tokenInfo.detail}`;
  }
  const label = pickerLabel || `${model} (${(value && value.adapter) || ''})`;
  let text = `已选择: ${label} · Token: ${tokenInfo.source} → ${tokenInfo.detail}`;
  const active = typeof footerModel === 'string' ? footerModel.trim() : '';
  if (active && active !== 'auto' && active !== model) {
    text += ` · 当前活跃: ${active}`;
  }
  return text;
}
/**
 * T-054 项①：页脚模型名 + Auto 意图的**唯一**活解析（FooterBar 与选择通知共用一次输出）。
 *
 * 旧形态：refreshFooter 内联算 autoIntent、再调 footerModelIntent.resolveFooterModel；
 * 通知侧自己又算一遍——两处代码逐字相同（check-file-ratchet 的 dupBlock 正是抓这个），
 * 且任一处漂移都会让「通知说的模型」与「页脚显示的模型」静默分叉（T-054 的病根）。
 * 现在两边都走这一个函数：refreshFooter 传它已取到的 active，通知侧经
 * _footerModelFromLive 自取 active 后再调同一个函数。叶子仍是
 * footerModelIntent.resolveFooterModel（与 FooterBar 同源），输入仍是同一组
 * （active.activeModel / preferredModel / autoIntent）。
 *
 * @param {object|null} active gateway.getActiveAdapter() 的结果
 * @returns {{model:string, autoIntent:boolean}|null} 解析失败 → null（调用方按旧行为放弃）
 */
function _resolveFooterFromActive(active) {
  try {
    let autoIntent = false;
    try {
      const autoSelect = require('../../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect');
      autoIntent =
        autoSelect.isEnabled() &&
        autoSelect.isAutoSelection({
          adapter: process.env.GATEWAY_PREFERRED_ADAPTER,
          model: process.env.GATEWAY_PREFERRED_MODEL,
        });
    } catch {
      /* fail-soft: 叶子不可用 → 保持旧口径 */
    }
    const model = require('../../footerModelIntent').resolveFooterModel({
      activeModel: active && active.activeModel,
      preferredModel: process.env.GATEWAY_PREFERRED_MODEL,
      autoIntent,
    });
    try {
      const fact = require('../lastRouteFactStore').get().fact;
      const served = require('../../footerModelIntent').resolveServedModel({
        fact,
        preferredAdapter:
          String(process.env.GATEWAY_PREFERRED_ADAPTER || '').trim() || (active && active.key) || '',
        preferredModel: process.env.GATEWAY_PREFERRED_MODEL,
        autoIntent,
      });
      if (served) {
        return { model: served, autoIntent };
      }
    } catch {
      /* fail-soft: 真实模型解析不可用 → 沿用偏好链 */
    }
    return { model, autoIntent };
  } catch {
    return null;
  }
}
/**
 * 上一回合的路由 mismatch（供页脚渲染「本轮实际打 X，非 Y」）。
 * 判据全在纯叶子 footerRouteMismatch 里；这里只负责取事实 + 喂当前显示值。
 * 绝抛不了：任一层缺失 → null（页脚不渲该段）。
 * @param {string} displayedModel 页脚当前显示的模型名
 * @returns {object|null}
 */
function _footerRouteMismatch(displayedModel) {
  try {
    const store = require('../lastRouteFactStore');
    return require('../footerRouteMismatch').buildRouteMismatch(store.get().fact, {
      displayedModel,
    });
  } catch {
    return null;
  }
}

/**
 * T-054 项①：通知侧取页脚同源解析值。与 refreshFooter 的差别只是**时机**——这里在
 * applyGatewayModelSelection 落定之后自取 active 再走 _resolveFooterFromActive，拿到
 * 「这一下选择之后」的真实活跃模型；FooterBar 每次 refreshFooter 重算。绝抛不了：
 * 任一环缺失 → null（调用方据此不追加「当前活跃」，而不是编一个值）。
 * @returns {string|null}
 */
function _footerModelFromLive() {
  try {
    const gateway = require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
    const active = gateway.getActiveAdapter ? gateway.getActiveAdapter() : null;
    const live = _resolveFooterFromActive(active);
    return live ? live.model : null;
  } catch {
    return null;
  }
}
/**
 * T-054 项②：F2「最近模型」key 的拆分——只按**第一道**斜杠拆。recent key 形如
 * `adapter/model`，而 opencode 投影的 model 本身就是 `provider/model`
 * （agentModelProjection 的 callableModel），整串 split('/') 会把模型名截成半截，
 * apply 出去的就是一个被改写的 (adapter, model)。返回 [adapter, model]；无斜杠 → model 为 ''。
 * 纯叶子、绝不抛。
 * @param {string} key
 * @returns {[string, string]}
 */
function _splitRecentKey(key) {
  const k = String(key == null ? '' : key);
  const i = k.indexOf('/');
  if (i === -1) {
    return [k, ''];
  }
  return [k.slice(0, i), k.slice(i + 1)];
}
/**
 * T-054 项②：F2「最近模型」轮换的下一项 + 对账闸判定（纯叶子，供单测）。
 *
 * 为什么在 F2 站点上再过一道闸：recent_models.json 记的是「用户曾选过什么」，不是
 * 「什么现在还存在」。F2 不经过列表构建，会把陈旧投影/撞名/池不可见的 (adapter, model)
 * 直接 apply 并覆写偏好——用户看到「TUI 莫名跳到不存在的模型，下一次生成才报
 * model_not_found」。这里只读调用 isSelectableNow（gatewayModelChoices.js:109-128 的
 * 快照对账；那文件正被批26 修改，本批只读不写）：
 *   · 不在快照 → { ok:false, reason:'stale' }，调用方播说明、不应用、不落盘；
 *   · 无快照/无闸函数/闸抛 → 放行（fail-open，与 resolveModelPicker 内同一道闸同口径）。
 * key 拆分只按第一道斜杠（opencode 投影的 model 自带 `provider/model`），整串 split('/')
 * 会把模型名截成半截、apply 出一个被改写的 (adapter, model)。
 *
 * @param {{recentModels?:Array<{adapter:string,model:string|null}>, footer?:{adapter?:string,model?:string}, isSelectableNow?:(selected:{adapter:string,model:string})=>boolean}} input
 * @returns {{ok:true, adapter:string, model:string} | {ok:false, reason:'too-few'|'stale', adapter?:string, model?:string}}
 */
function _f2NextSelection({ recentModels, footer, isSelectableNow } = {}) {
  const list = Array.isArray(recentModels) ? recentModels : [];
  if (list.length < 2) {
    return { ok: false, reason: 'too-few' };
  }
  const fa = String((footer && footer.adapter) || '').toLowerCase();
  const fm = String((footer && footer.model) || '').toLowerCase();
  const keys = list.map((m) => `${m.adapter}/${m.model}`);
  let currentIdx = -1;
  for (let i = 0; i < keys.length; i++) {
    const kv = _splitRecentKey(keys[i]);
    if (kv[0].toLowerCase() === fa && (kv[1] || '').toLowerCase() === fm) {
      currentIdx = i;
      break;
    }
  }
  const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % keys.length;
  const pair = _splitRecentKey(keys[nextIdx]);
  const adapter = pair[0];
  const model = pair[1];
  let selectable = true;
  if (typeof isSelectableNow === 'function') {
    try {
      selectable = isSelectableNow({ adapter, model }) !== false;
    } catch {
      selectable = true; // fail-open: 对账层故障不阻断轮换
    }
  }
  if (!selectable) {
    return { ok: false, reason: 'stale', adapter, model };
  }
  return { ok: true, adapter, model };
}
/**
 * T-054 遗留①（批38 收官）：F2 闸判定陈旧后的清理动作。
 *
 * 批30 只做「拒绝应用并播说明」——陈旧条目仍躺在 recent_models.json 里，用户连按
 * F2 会反复看到同一条说明（它永远排在下一站）。这里经 recentModelsStore 的**正规
 * 写口** removeRecentModel 把该条清出去（绝不直写文件），并给出播报文案：
 *   · 清理成功 → {removed:true, list:剪枝后的列表, notice:'已移除失效的最近模型…'}，
 *     调用方据此更新 React 状态（同轮生效：F2 列表立即不含它）并落一条耐久通知
 *     （清用户数据不许静默）；
 *   · store 不可用 / 无此条 / 写盘失败 → {removed:false, list:null, notice:'已跳过…'}，
 *     调用方照旧只播说明，与批30 行为逐字节一致。
 * 绝不抛。
 *
 * @param {string} adapter
 * @param {string|null} model
 * @returns {{removed:boolean, list:Array|null, notice:string}}
 */
function _f2StaleCleanup(adapter, model) {
  const label = `「${model}」(${adapter})`;
  const skipNotice = `已跳过${label}：它不在当前可用模型列表中（陈旧投影或池已不可见）。请用 /model 重新选择。`;
  let store = null;
  try {
    store = require('../../../../../core/runtime/node/backend/src/services/gateway/recentModelsStore');
  } catch {
    store = null;
  }
  if (!store || typeof store.removeRecentModel !== 'function') {
    return { removed: false, list: null, notice: skipNotice };
  }
  let res = null;
  try {
    res = store.removeRecentModel({ adapter, model });
  } catch {
    res = null;
  }
  if (res && res.removed > 0) {
    return {
      removed: true,
      list: Array.isArray(res.list) ? res.list : null,
      notice: `已移除失效的最近模型${label}：它已不在当前可用模型列表中，F2 不再轮换到它。请用 /model 重新选择。`,
    };
  }
  return { removed: false, list: null, notice: skipNotice };
}
// ── App.js 模块作用域助手（已抽取为叶子 ./appHostHelpers.js）────────────────────────
// 权限模式应用 + 任务面板行 + 状态行/spinner/队列面板派生,皆 React 闭包无关。完整实现见该
// 叶子(降上帝文件·DESIGN-ARCH-051 lineage,范式同 queryBridgeTimeline)。此处以 **同名
// re-import** 接回:App() 体、_renderQueuePanel 内部调用与 module.exports 均按原名消费,契约
// 字节不变。_caretMarginMemo(App() 专用,非本簇)保留于上方模块作用域。
const {
  _readMergedTaskLines,
  PERMISSION_MODES,
  applyPermissionMode,
  _normToolName,
  isQuestionRequest,
  _learnNeedsClassic,
  tuiUnsupportedReason,
  _taskActivity,
  _getStatusLabel,
  _turnPhaseLabel,
  _liveActivity,
  _spinnerCcTokensEnabled,
  _estimateTok,
  _spinnerProgress,
  _queuePanelLines,
  _renderQueuePanel,
  _liveClampBoundaryDecision,
} = require('./appHostHelpers');

// ── T-047 项②:任务面板版本化拉取（门控 KHY_TASK_PANEL_VERSIONED_POLL 默认开）─────────
//
// 背景:_readMergedTaskLines() 每个 heartbeat(1s)都重扫 _taskStore(snapshot→list→
// statSync + readdir,实测占一帧 45%),而任务状态在绝大多数帧里根本没变。appHostHelpers
// 的 250ms TTL memo 把扫盘率压到 ≤4/s,但按**时间窗**粗粒度缓存:写入后最多迟钝 250ms,
// 且窗口内每次渲染仍要跑一遍 snapshot 字符串构建 + merge 解析。
//
// 本刀换成**版本号**精确失效:_taskStore.snapshotVersion() 是写入时自增的内存计数器,
// 计划侧(taskPanelState)用一份 cheap 签名覆盖(updateTask 原地改状态,引用不变)。
//  - 版本 + 签名都不变且未过新鲜度窗 → 直接复用上帧 lines(零扫盘、零合并);
//  - 任一变化 → 本函数**自己扫**(不经 appHostHelpers 的 TTL memo——那层会在版本已变时
//    仍旧吐旧行,把「写入下一帧立即可见」拖成永久陈旧),保证同进程写入即时反映;
//  - 版本不变但过了新鲜度窗 → 照旧全量读一次:另一进程直写 large_task_runtime.json
//    (Web 看板)不 bump 我们的版本号,靠这个窗兜底(≤ taskSnapshotTtlMs 反映),
//    与今日行为一致,不引入新的永久陈旧面。
// 门控关 / 旧 store 无 snapshotVersion → 直接走 _readMergedTaskLines()(逐字节回退今日)。
//
// ⚠ 缓存是模块级单槽:TUI 全局只有一个 App / 一个任务面板,任务状态是进程级单例,
// 与 taskLinesMemo 的单槽假设同族。
let _taskPollCache = null; // { storeVersion, planSig, at, lines }

function _taskPanelVersionedPollEnabled(env) {
  const flag = String((env && env.KHY_TASK_PANEL_VERSIONED_POLL) || '')
    .trim()
    .toLowerCase();
  return !(flag === '0' || flag === 'false' || flag === 'off' || flag === 'no');
}

/** 新鲜度窗(ms):复用 perfTunables 的 taskSnapshotTtlMs(SSOT),取不到回落 250。 */
function _taskPollTtlMs(env) {
  try {
    const tunables = require('../perfTunables');
    if (tunables && typeof tunables.taskSnapshotTtlMs === 'function') {
      const n = Number(tunables.taskSnapshotTtlMs(env));
      if (Number.isFinite(n) && n >= 0) {
        return n;
      }
    }
  } catch {
    /* 叶子不可用 → 回落默认 */
  }
  return 250;
}

/**
 * 计划侧 cheap 签名:无计划 → 'n';否则 长度 + 逐条 status。
 * taskPanelState.updateTask 原地改状态(数组引用不变),故必须展开 status;
 * description 仅在 setTasks 换数组时变,签名不覆盖它——计划步骤文案在执行期不动。
 * @param {Array<{description:string,status:string}>|null} planTasks
 * @returns {string}
 */
function _planTasksSignature(planTasks) {
  if (!Array.isArray(planTasks) || planTasks.length === 0) {
    return 'n';
  }
  return `${planTasks.length}:${planTasks.map((t) => (t && t.status) || '').join(',')}`;
}

/**
 * 版本化拉取:见上方块注释。输出与 _readMergedTaskLines() 逐字节一致
 * (mergeTaskLines 是同一纯函数;taskLinesMemo 只是它的记忆层,绕过不改变值)。
 * @returns {string[]}
 */
function _readMergedTaskLinesPolled() {
  try {
    if (process.env.KHY_TASK_PANEL === '0') {
      return [];
    }
    if (!_taskPanelVersionedPollEnabled(process.env)) {
      return _readMergedTaskLines();
    }
    const taskStore = require('../../../../../core/runtime/node/backend/src/tools/_taskStore');
    const version =
      taskStore && typeof taskStore.snapshotVersion === 'function'
        ? taskStore.snapshotVersion()
        : null;
    if (!Number.isFinite(version)) {
      return _readMergedTaskLines(); // 旧 store 无版本号 → 逐字节回退今日
    }
    const _planOn = process.env.KHY_PLAN_TASK_PANEL !== '0';
    let planTasks = null;
    if (_planOn) {
      const panelState = require('../../../../../core/runtime/node/backend/src/services/taskPanelState');
      planTasks =
        panelState && typeof panelState.getTasks === 'function'
          ? panelState.getTasks()
          : null;
    }
    const planSig = _planTasksSignature(planTasks);
    const now = Date.now();
    if (
      _taskPollCache &&
      _taskPollCache.storeVersion === version &&
      _taskPollCache.planSig === planSig &&
      now - _taskPollCache.at < _taskPollTtlMs(process.env)
    ) {
      return _taskPollCache.lines;
    }
    const snap = typeof taskStore.snapshot === 'function' ? taskStore.snapshot() : '';
    const { mergeTaskLines } = require('./taskPanelLines');
    const lines = mergeTaskLines(snap, planTasks);
    _taskPollCache = { storeVersion: version, planSig, at: now, lines };
    return lines;
  } catch {
    return [];
  }
}

const caretGeometry = require('./caretGeometry');
const FooterBar = require('./FooterBar');
const ErrorBoundary = require('./ErrorBoundary');
const FormFlow = require('./FormFlow');
// /命令的参数面板(2026-10-10):规格真源同目录 commandParamSpecs.js。
const ParamPanel = require('./ParamPanel');
const ModelPicker = require('./ModelPicker');
const CollaborationPrompt = require('./CollaborationPrompt');
const RewindPicker = require('./RewindPicker');

/**
 * 「挂起 live UI → app.clear()」的沉降等待(ms)。必须 > ink 的 34ms 节流窗口,否则 clear()
 * 与迟到的 trailing 渲染竞态,导致输入框 chrome 残影。fail-soft:叶子不可用 → 历史 16ms。
 */
function _suspendSettleMs() {
  try {
    return require('../perfTunables').suspendSettleMs(process.env);
  } catch {
    return 16;
  }
}

// Pre-resolved modules for handleSubmit (eliminates per-submit require() calls).
// Module scope: loaded once at process init, cached for the session.
const _submitModules = (() => {
  const m = {};
  try {
    m.aliases = require('../../aliases');
  } catch {}
  try {
    m.nlModelSwitchResolver = require('../../nlModelSwitchResolver');
  } catch {}
  try {
    m.btwNote = require('../../../../../core/runtime/node/backend/src/services/domain/session/conversation/btwNote');
  } catch {}
  try {
    m.btwNoteQueue = require('../../../../../core/runtime/node/backend/src/services/domain/session/conversation/btwNoteQueue');
  } catch {}
  try {
    m.atMentionInject = require('../../atMentionInject');
  } catch {}
  try {
    m.inlineImageSubmit = require('../inlineImageSubmit');
  } catch {}
  try {
    m.imageRecognitionIntent = require('../../repl/imageRecognitionIntent');
  } catch {}
  try {
    m.planModeDirective = require('../../../../../core/runtime/node/backend/src/services/planModeDirective');
  } catch {}
  return m;
})();

/**
 * 纯函数：计算 WelcomeBanner 的 props（含「更新」行），供启动横幅渲染。
 *
 * 从 App 体内抽出来是因为它只依赖 footer + package.json，不接触组件状态/终端，
 * 于是能在 node:test 里直接断言——App 的 banner 包在 <Static> 的 staticItems 里，
 * 需要一个完整的挂载环境才会渲染，测试没法走到那一步。
 *
 * 一切按 fail-soft 处理：模型名/窗口/更新行各自 try，后端不可用时字段为空字符串，
 * 横幅整行省略而不是显示占位值。绝不抛、绝不联网、绝不 spawn 包管理器。
 *
 * @param {object} [footer] 底部状态对象（{ model?, contextLimit?, adapter? }）
 * @param {object} [overrides] 测试注入用（{ pkg?, updateLine?, bridge? }）
 * @returns {object} bannerProps
 */
/**
 * 右栏 · 待办树形 (对齐预览图 .sb-tree)。数据源 _taskStore。fail-soft → []。
 */
function buildSidebarTodos() {
  try {
    const store = require('../../../../../core/runtime/node/backend/src/tools/_taskStore');
    const snap = typeof store.snapshot === 'function' ? store.snapshot() : '';
    if (!snap) return [];
    const lines = String(snap).split('\n').filter(Boolean).slice(0, 6);
    return lines.map((ln) => {
      const done = /✓/.test(ln);
      const running = /◐|→|●/.test(ln);
      const text = ln.replace(/^[✓◐→●○\s]+/, '').replace(/\|/g, '').replace(/├│└─/g, '').trim();
      return { text, done, running };
    });
  } catch {
    return [];
  }
}

/**
 * 右栏 · MCP 服务器列表 (轻量,仅名称)。fail-soft → []。
 */
function buildSidebarMcp() {
  try {
    const reg = require('../../../../../core/runtime/node/backend/src/services/domain/messaging/mcp/mcpEcosystemRegistry');
    const list = (reg && reg.listServers && reg.listServers()) || reg || [];
    return Array.isArray(list) ? list.slice(0, 4) : [];
  } catch {
    return [];
  }
}

/**
 * 右栏 · LSP 服务器列表 (轻量)。fail-soft → []。
 */
function buildSidebarLsp() {
  // LSP 数据源当前无统一注册中心,返回空(避免画蛇添足)。
  return [];
}

/**
 * 右栏 · 工具列表 (对齐预览图 工具 1/N)。取 streaming.tools 摘要。
 */
function buildSidebarTools(streaming) {
  try {
    const tools = (streaming && Array.isArray(streaming.tools)) ? streaming.tools : [];
    return tools.slice(0, 3).map((t) => {
      const done = !!t.result;
      const isErr = done && (t.result.isError || t.result.is_error || t.result.error || t.result.success === false);
      const name = t.name || t.toolName || t.tool || 'tool';
      let summary = '';
      if (isErr) {
        summary = 'error';
      } else if (done) {
        summary = 'done';
      } else {
        summary = 'running';
      }
      return { name, error: isErr, running: !done, summary };
    });
  } catch {
    return [];
  }
}

function _resolveBannerProps(footer = {}, overrides = {}) {
  const props = {};
  // 协作链接透传：原样交给 WelcomeBanner，未运行就 falsy，行内自行省略。
  // 由 bannerProps 的 useMemo 依赖把 bridgeStatus 的变化喂进来。
  if (overrides.bridge) {
    props.bridge = overrides.bridge;
  }
  try {
    // CC 后端口径对齐(与页脚统一):横幅同样走友好模型名 + ccFormatTokens 的窗口大小。
    // model 经 FooterBar.formatModelLabel(裸 slug → "Opus 4.8",未知 → 原样);
    // contextWindow 经 ccFormatTokens(1M 窗口 → "1m 令牌" 而非旧的 "1000k 令牌";
    // 200k → "200k 令牌" 逐字节不变)——消除 [[project_cc_token_count_semantics]] 记的最后一处
    // 散落本地 token 格式器(Math.round(limit/1000)+"k")。两者各自包 try,异常静默回退旧形。
    const pkg = overrides.pkg || require('../../../../../core/runtime/node/backend/package.json');
    let bannerModel = footer.model;
    try {
      // 与页脚同一口径：Auto 是模式名，不是模型 id，不该被当成未知 slug 原样上屏。
      const raw = String(footer.model == null ? '' : footer.model).trim();
      bannerModel =
        raw.toLowerCase() === 'auto'
          ? '★ Auto'
          : FooterBar && FooterBar.formatModelLabel
            ? FooterBar.formatModelLabel(footer.model)
            : footer.model;
    } catch {
      bannerModel = footer.model;
    }
    let bannerWindow = '';
    if (footer.contextLimit) {
      try {
        const fmt = require('../../ccFormat').ccFormatTokens;
        bannerWindow = typeof fmt === 'function' ? `${fmt(footer.contextLimit)} 令牌` : '';
      } catch {
        /* keep the legacy window string */
      }
    }
    bannerWindow = bannerWindow || (footer.contextLimit ? `${Math.round(footer.contextLimit / 1000)}k 令牌` : '');
    // 更新时间与来源：只读本地 git/BUILD-INFO，不联网、不 spawn 包管理器。
    // 注意这是纯函数——渲染路径绝不再同步 spawn git（那会把 Ink 事件循环堵死，
    // 表现为启动首屏/敲键时画面在、快捷键失效）。updateLine 由 App 侧异步取好传入；
    // 这里拿不到就留空，横幅整行省略，也绝不代跑 git。
    props.version = pkg.version;
    props.model = bannerModel;
    props.adapter = footer.adapter || process.env.GATEWAY_PREFERRED_ADAPTER || 'auto';
    // 认证方式：原为字面量 'API 密钥'。ollama / localLLM / relay / relay_api /
    // clipboard / oauth 用户会看到自相矛盾的启动横幅（状态栏与经典 REPL 早就按适配器
    // 分档，见 bannerDataService.js:157-163 与 repl/startupHeader.js:239-253）。
    // 判据顺序与那两处逐字节一致，否则同一台机器上两处说出两种话。纯字符串函数，
    // 渲染路径零 IO；门关 → 回落原字面量。
    props.authMethod = require('../utils/authMethodLabel').resolveAuthMethodLabel(
      props.adapter
    );
    props.contextWindow = bannerWindow;
    // 可用适配器数：原为字面量 9（全仓无调用方覆写 overrides）。实测真值 18 注册 /
    // 6 可用——无论用户装了什么横幅恒说 9。数 available 而非 registered：registered
    // 含一堆"装了才相关"的 IDE 通道，算进"就绪"正是原字面量误导人的方式。
    // 纯内存读；取数走 refreshFooter 里的 warmBannerAdapterCount（异路、且那里
    // 本来就在 require aiGateway）。门关 / 从未 warm → 回落 9，逐字节回到今天。
    props.gatewayAdapters = require('../utils/bannerAdapterCount').readyAdapterCount();
    props.updateLine = overrides.updateLine || '';
  } catch {
    /* bannerProps 组装失败不影响 App 主体 */
  }
  return props;
}

/**
 * ModelPicker 的起始光标。Auto 偏好只写 ADAPTER=auto（MODEL 被清空），而 Auto 行
 * 的 value 是 {adapter:'auto', model:'auto'} —— 直接传 env 里的 model=undefined，
 * sameValue 恒假，选择器打开时光标落不到用户上次选的 Auto 上。
 */
function _resolvePickerDefault(env = process.env) {
  const adapter = env.GATEWAY_PREFERRED_ADAPTER || undefined;
  const model = env.GATEWAY_PREFERRED_MODEL || undefined;
  try {
    const autoSelect = require('../../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect');
    if (autoSelect.isEnabled() && autoSelect.isAutoSelection({ adapter, model })) {
      return { adapter: 'auto', model: 'auto' };
    }
  } catch {
    /* fail-soft: 叶子不可用 → 按 env 原样回退 */
  }
  return { adapter, model };
}

/**
 * P4/173 右栏「当前」锚：第一条「进行中」任务行；无则第一条「错误」行；都没有 → 空串。
 * 抽成模块级叶子只为把 for + 两个 if 移出组件体内的调用点缩进（COMP-001 嵌套棘轮），
 * 优先级（进行中 > 错误 > 空）与原内联实现逐行一致。
 *
 * @param {string[]} lines 任务行原文
 * @param {(s: string) => string} taskLineStatus 行状态解析（来自 ./taskPanelLines）
 * @returns {string}
 */
function _pickCurrentTaskLine(lines, taskLineStatus) {
  let firstErr = '';
  for (const l of lines) {
    const s = taskLineStatus(String(l == null ? '' : l).trimStart());
    if (s === 'in_progress') return String(l);
    if (s === 'error' && !firstErr) firstErr = String(l);
  }
  return firstErr;
}

/**
 * 收集式执行一次 route()：命令期间的 console/直接 stdout 写全部进 buffer，跑完作为
 * 一条 `role:'notice'` 落进 transcript（门控关 → 原样直接 route，逐字节回退）。
 *
 * 为什么必须收（2026-10-10 用户报「/ 命令除了 /model 都是一闪即过」）：让出终端
 * 直接打有两条取死路 —— ① ink 的 patchConsole 每拦一次 console.log 就重画整帧
 * （writeToStdout → log.clear + 写行 + restoreLastOutput），一行输出花掉约 5 个
 * 屏幕行，/help 百行输出 ≈300 行瞬间滚光；② 命令收尾那一帧以换行收尾，屏幕整体
 * 上滚把输出顶出视口，而 TUI 在备用缓冲区（KHY_ALT_SCREEN 显式开启时）里滚出去即
 * 永久消失。/model 不受影响是它走原生 ModelPicker 覆盖层，从不往终端打。
 * 修法与仓内既有范式同源：tuiCommandReports.dispatchNativeCommand（/cost、
 * /usage、/stats、/scan…）就是收行 → notice → transcript。
 *
 * @param {Function} route router.route
 * @param {object} parsed parseInput 的产物
 * @param {{setMessages: Function}} query useQueryBridge 的 query
 * @returns {Promise<*>} route 的返回值（调用方照旧判 aiForward / 'exit'）
 */
async function _runRoutedCaptured(route, parsed, query) {
  const sink = commandOutputSink.captureEnabled(process.env)
    ? commandOutputSink.createSink()
    : null;
  let result;
  try {
    result = await route(parsed);
  } finally {
    if (sink) sink.restore();
  }
  if (sink) {
    const content = sink.text();
    if (content) {
      query.setMessages((m) => [...m, { role: 'notice', content, timestamp: Date.now() }]);
    }
  }
  return result;
}

function _hasThinkingCard(query) {
  if (!query) return false;
  if (query.streaming && (query.streaming.thinking || query.status === 'thinking')) return true;
  const msgs = Array.isArray(query.messages) ? query.messages : [];
  return msgs.some(
    (m) =>
      m &&
      Array.isArray(m.timeline) &&
      m.timeline.some((e) => e && e.type === 'thinking' && typeof e.text === 'string' && e.text.trim())
  );
}

function _mainContentWidthFor(previewLayoutMode, sidebarCollapsed, layout, resCols, sidebarOn, railOut, mainColsV, railCols) {
  if (previewLayoutMode) {
    const total = Number(resCols) > 0 ? Number(resCols) : 120;
    const sideW = sidebarCollapsed ? 0 : layout.outerWidth;
    // Reserve the 1-column scroll progress bar between main and sidebar.
    return Math.max(20, total - sideW - 1);
  }
  const base = sidebarOn && !railOut && Number(mainColsV) > 0 ? Number(mainColsV) : railCols || Number(resCols) || 80;
  return Math.max(20, base - 1);
}

function _computePreviewSidebarState(input) {
  const { previewLayoutMode, resCols, sidebarCollapsed, prevRef, panelsFilled, permissionMode, pendingPermission, footer, query, nowTick, notifications, value } = input || {};
  const cols = Number(resCols) > 0 ? Number(resCols) : 120;
  const start = Number(query && query.turnStartedAt) || 0;
  const endRaw = Number(query && query.turnEndedAt) || 0;
  const now = Number(nowTick) || 0;
  const _lastElapsed = Number(query && query.lastOutcome && query.lastOutcome.elapsedMs);
  const turnDurationMs =
    Number.isFinite(_lastElapsed) && _lastElapsed > 0
      ? _lastElapsed
      : start > 0
        ? Math.max(0, (endRaw > 0 ? endRaw : now > 0 ? now : Date.now()) - start)
        : 0;
  const turnProcess = _processSteps.collectTurnProcess({
    query,
    messages: query && query.messages,
    streaming: query && query.streaming,
    nowTick: now,
    turnDurationMs,
    taskStatus: query && query.taskStatus,
    status: query && query.status,
  });
  if (!previewLayoutMode) {
    return {
      layout: _previewSidebar.resolveSidebarLayout(cols, { userCollapsed: sidebarCollapsed }),
      collapsed: sidebarCollapsed,
      data: null,
      summary: '',
      width: 0,
      process: turnProcess,
    };
  }
  const ps = buildPreviewSidebarData({
    cols,
    sidebarCollapsed,
    prevWidthState: prevRef && prevRef.current ? prevRef.current : null,
    panelsFilled,
    permissionMode,
    pendingPermission: pendingPermission === true || !!(query && (query.pendingPermission || query.controlRequest)),
    footer,
    query,
    turnDurationMs,
    notifications,
    value,
    nowTick: now,
    process: turnProcess,
    workDir: process.cwd(),
    builders: {
      todos: buildSidebarTodos,
      mcp: buildSidebarMcp,
      lsp: buildSidebarLsp,
      tools: () => buildSidebarTools(query && query.streaming),
    },
  });
  if (prevRef && typeof prevRef === 'object') {
    prevRef.current = {
      total: ps.layout.total,
      contentW: ps.layout.appliedContentW,
      sidebarW: ps.layout.sidebarW,
    };
  }
  return {
    layout: ps.layout,
    collapsed: ps.collapsed,
    data: ps.data,
    summary: ps.summary,
    width: ps.collapsed ? 0 : ps.layout.outerWidth,
    process: ps.process || turnProcess,
  };
}
function _liveProcessRows(proc, query, opts = {}) {
  const rows = [];
  const summary = _processSteps.formatProcessSummaryLine(proc, {
    expanded: !!opts.expanded,
    now: opts.nowTick,
  });
  if (summary) rows.push({ text: summary, card: 'process' });
  if (!opts.expanded) return rows;
  const _draft = query.streaming && query.streaming.activeDraft;
  const _allSteps = _draft && Array.isArray(_draft.steps) ? _draft.steps : [];
  // 投影以 ActiveDraft._rendered 的 rowKeys 为准：行序与渲染账本同源，
  // 已有 key 只更新内容，不重新挂载。
  let _draftThinking;
  if (_draft && _draft._rendered && Array.isArray(_draft._rendered.rowKeys)) {
    const _byId = new Map(_allSteps.map((s) => [s.id, s]));
    _draftThinking = _draft._rendered.rowKeys
      .map((k) => {
        const rr = _draft._rendered.rows && _draft._rendered.rows[k];
        return rr ? _byId.get(rr.stepId) : null;
      })
      .filter((s) => s && !s.suppressed && (s.type === 'Thinking' || s.type === 'Clarifying'));
  } else {
    _draftThinking = _allSteps.filter(
      (s) => s && !s.suppressed && (s.type === 'Thinking' || s.type === 'Clarifying')
    );
  }
  const _thinkKeyPrefix = _draft && _draft._rendered ? `${_draft.turn_id}:${_draft.stream_id}` : '';
  const thinkingText = String((query.streaming && query.streaming.thinking) || '');
  if (_draftThinking.length > 0 || thinkingText || query.status === 'thinking') {
    const startedAt = Number((query.streaming && query.streaming.thinkingStartedAt) || query.turnStartedAt || 0) || 0;
    const now = Number(opts.nowTick) > 0 ? Number(opts.nowTick) : Date.now();
    for (const row of _liveCards.thinkingRows({
      text: thinkingText,
      entries: query.streaming && query.streaming.timeline,
      steps: _draftThinking.length > 0 ? _draftThinking : undefined,
      keyPrefix: _thinkKeyPrefix,
      status: query.status === 'thinking' ? 'thinking' : 'done',
      startedAt,
      now,
      expanded: true,
      summaryOnly: false,
      cols: opts.cols,
    })) rows.push(row);
  }
  if (query.streaming && query.streaming.tools && query.streaming.tools.length > 0) {
    for (const row of _liveCards.toolRows(query.streaming.tools, { cols: opts.cols })) rows.push(row);
  }
  return rows;
}

function _wheelSidebarHit(ev, geom) {
  return !!(
    geom &&
    geom.visible &&
    ev &&
    Number.isFinite(Number(ev.col)) &&
    Number(ev.col) >= Number(geom.startCol)
  );
}

function _applySidebarWheel(vp, geom, dir, isShift, setScroll) {
  if (!geom || !geom.visible) return false;
  const h = Math.max(1, Number(geom.viewH) || 1);
  const total = Number(geom.totalLines) || 0;
  if (total <= h) return true;
  const step = dir === 'up' ? 'lineUp' : 'lineDown';
  const steps = isShift ? Math.max(1, Math.floor(h / 2)) : 3;
  setScroll((s) => {
    let next = Number(s) || 0;
    for (let i = 0; i < steps; i++) {
      next = vp.applyViewportScroll(step, { offset: next, viewport: h, total });
    }
    return next;
  });
  return true;
}

function _applySidebarKeyScroll(vp, geom, action, setScroll) {
  if (!geom || !geom.visible) return false;
  const h = Math.max(1, Number(geom.viewH) || 1);
  const total = Number(geom.totalLines) || 0;
  if (total <= h) return false;
  setScroll((s) =>
    vp.applyViewportScroll(action, { offset: Number(s) || 0, viewport: h, total })
  );
  return true;
}

function _buildSidebarGeom(previewLayoutMode, collapsed, data, resCols, width, viewportHeight) {
  const totalLines = Number(data && data.stepLineCount) || 0;
  const footerLen = Number(data && data.footerLineCount) || 0;
  const headerLen = Number(data && data.headerLineCount) || 0;
  const height = Math.max(1, Number(viewportHeight) || 1);
  const footerShown = Math.min(footerLen, Math.max(0, height - 1));
  const headerShown = Math.min(headerLen, Math.max(0, height - footerShown - 1));
  const bodyHeight = Math.max(1, height - footerShown - headerShown);
  const overflow = totalLines > bodyHeight;
  const indicatorShown = overflow && bodyHeight > 1;
  return {
    visible: !!(previewLayoutMode && !collapsed && data),
    startCol: (Number(resCols) || 0) - (Number(width) || 0),
    totalLines,
    viewH: Math.max(1, bodyHeight - (indicatorShown ? 1 : 0)),
  };
}

function App({ options = {} }) {
  const h = React.createElement;
  const { Box, Text, Static, useInput, useApp } = inkRuntime.get();
  const { exit } = useApp();

  // CC 对齐计划模式:真·循环拦到 ExitPlanMode(plan) 时,经 bridge 回调本 ref → 落 currentPlan、
  // 切 reviewing 态复用既有 PlanApproval。用 ref 打破「query 依赖 handler、handler 依赖 query」的
  // 循环依赖:先建空 ref、下方 effect 再装真正的句柄(handleLoopExitPlan)。门关时循环根本不回调。
  const planExitRef = React.useRef(null);
  const query = useQueryBridge({
    onExitPlanMode: (p) => {
      const fn = planExitRef.current;
      if (typeof fn === 'function') {
        fn(p);
      }
    },
    // 结构化工具执行输出（生产者 S5）的宿主侧 sink 登记：useQueryBridge 在回合中途把
    // 整个回合的 timeline 投影发射到这里，sink 收下后由 <ToolExecutionPanel> 画三级区域。
    // 门关时 useQueryBridge 自己就不发射（同一个 env），此处登记与否都是 no-op。
    onToolGroups: (proj) => toolExecutionSink.ingest(proj),
  });
  const [footer, setFooter] = React.useState({});
  // 启动横幅的「更新时间 + 来源」行。由 mount 后的一次性 effect 异步取回，
  // 渲染路径绝不碰 git：同步 spawn 会把 Ink 事件循环堵死（卡死根因）。
  const [bannerUpdateLine, setBannerUpdateLine] = React.useState('');
  React.useEffect(() => {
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
  const _queryStatusRef = React.useRef(query.status);
  _queryStatusRef.current = query.status;

  // CC 对齐:页脚 `◎ /goal active (Nm)` 指示器状态。读活动持久目标 + 纯叶子 formatGoalElapsed
  // 算已持续时长标签。goalStore.getActiveGoal 走文件(非缓存),故不在每帧读——由下方一个低频
  // (30s)心跳 + 目标设定/清除后的显式刷新驱动(分钟级粒度足够)。异常/无目标 → null → 不渲。
  const [goalActive, setGoalActive] = React.useState(null);
  // Status mirror for the goal poll short-circuit below. Read through a ref so
  // refreshGoalActive keeps its [] dependency list — putting query.status in
  // the deps would tear down and rebuild the 30s interval on every status
  // change. Render-time ref assignment (same pattern as _sidebarVisibleRef).
  const _goalStatusRef = React.useRef(null);
  _goalStatusRef.current = query.status;
  // Lets the FIRST call (mount) through the short-circuit unconditionally so
  // the initial indicator state is always read.
  const _goalFirstReadRef = React.useRef(true);
  const refreshGoalActive = React.useCallback(() => {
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
        setGoalActive((g) => (g == null ? g : null));
        return;
      }
      const label = require('../../../../../core/runtime/node/backend/src/services/goalKickoff').formatGoalElapsed(
        goal.createdAt,
        Date.now()
      );
      setGoalActive((g) =>
        g && g.elapsedLabel === label && g.id === goal.id ? g : { id: goal.id, elapsedLabel: label }
      );
    } catch {
      setGoalActive((g) => (g == null ? g : null));
    }
  }, []);
  // 挂载即读一次,并每 30s 刷新一次已持续时长(分钟级粒度,低频足够,idle 时也保持推进)。
  React.useEffect(() => {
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
  const bridgeFooterOff =
    String(process.env.KHY_BRIDGE_FOOTER ?? '')
      .trim()
      .toLowerCase() === '0';
  const [bridgeStatus, setBridgeStatus] = React.useState(null);
  const _bridgeStatusRef = React.useRef(null);
  React.useEffect(() => {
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
  React.useEffect(() => {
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
        onAdvisory: (adv) => {
          if (!adv) {
            return;
          }
          // 人面:notice 追加(闲时可见)。
          try {
            if (adv.humanLine) {
              query.setMessages((m) => [
                ...m,
                { role: 'notice', content: adv.humanLine, timestamp: Date.now() },
              ]);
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
        },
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
  const refreshFooter = React.useCallback(() => {
    try {
      const aiMod = require('../../ai');
      const gateway = require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
      // 启动横幅的「N 个适配器就绪」：横幅那一项原是字面量 9（全仓无调用方覆写），
      // 这里顺手把真实计数暖进缓存。放在 refreshFooter 里是因为它本来就在 require
      // aiGateway（命中 require 缓存，零额外 IO），且由 effect / 事件驱动而非渲染路径
      // （tui/AGENTS.md §0.2 禁止渲染路径 IO）。渲染侧只读
      // readyAdapterCount() 的内存缓存。门关 → warm 直接返回，横幅逐字节不变。
      try {
        void require('../utils/bannerAdapterCount').warmBannerAdapterCount();
      } catch {
        /* 叶子不可用 → 横幅回落字面量 9，不影响页脚 */
      }
      const active = gateway.getActiveAdapter ? gateway.getActiveAdapter() : null;
      // T-054 项①：Auto 意图 × getActiveAdapter 的解析结果抽成模块级唯一实现
      // （_resolveFooterFromActive），选择通知（resolveModelPicker 的 notice）经
      // _footerModelFromLive 走同一个函数——「通知说的模型」与「页脚显示的模型」
      // 从此是同一份代码，不许静默分叉。语义注释见该函数头。
      // 解析失败（gateway/ai 未就绪）→ 与旧行为一致：本次 refresh 整体不落 footer。
      const footerLive = _resolveFooterFromActive(active);
      if (!footerLive) {
        return;
      }
      // Auto 是用户的**选择**，getActiveAdapter 返回的具体通道只是「现在能用的通道」：
      // 直接取 activeModel 会让页脚把 Auto 显示成上一次成功的模型，用户会以为偏好
      // 被改掉了（偏好仍是 auto）。
      const autoIntent = footerLive.autoIntent;
      const activeModel = footerLive.model;
      // 钉选通道被跳过（2026-09-17「页脚 agnes / 报错 windsurf」事故）：
      // getActiveAdapter() 在 Tier1 不可用时静默回落到可用通道，页脚因此显示
      // agnes-3.0-flash，而请求会被 GATEWAY_PREFERRED_STRICT 硬钉在 windsurf 上
      // 直接失败 —— 上下矛盾。pinnedSkipped 标记让这个隐性事实显性化：
      // strict 时它就是「下一次请求必然失败」的预告，必须让用户看见。
      const pinnedSkip =
        active && active.pinnedSkipped && active.pinnedSkipped.active
          ? active.pinnedSkipped
          : null;
      // Get real model status from backend: check if the model is actually usable
      let modelStatus = null;
      if (pinnedSkip && pinnedSkip.strict) {
        modelStatus = {
          status: 'error',
          reason: `钉选通道 ${pinnedSkip.adapter} 不可用（strict 禁止回退）`,
          cooldownMs: 0,
        };
      }
      try {
        const adapterEntry = active?.key ? gateway.getAdapter?.(active.key) : null;
        const adapterStatus = adapterEntry?.adapter?.getStatus?.() || active;
        if (adapterStatus && !modelStatus) {
          const hasError = adapterStatus.lastError && adapterStatus.lastError.trim();
          const isAvailable = adapterStatus.available !== false;
          const isCoolingDown = adapterStatus.cooldownUntilMs && adapterStatus.cooldownUntilMs > Date.now();
          if (hasError || !isAvailable || isCoolingDown) {
            modelStatus = {
              status: 'error',
              reason: hasError ? adapterStatus.lastError : (!isAvailable ? '通道不可用' : '冷却中'),
              cooldownMs: adapterStatus.cooldownUntilMs || 0,
            };
          } else {
            modelStatus = { status: 'ok' };
          }
        }
      } catch {
        /* model status check is best-effort */
      }
      setFooter((f) => {
        const next = {
          ...f,
          model: activeModel,
          // 上一回合的路由事实：级联把钉选模型换成池默认模型时，页脚据此显示
          // 「本轮实际打 X，非 Y」——否则页脚只投影偏好链，用户选的模型与实际
          // 打的模型可以不一致而无人告知（2026-11-25 实测挂了四小时）。
          // 取不到 / 无 mismatch → null（该段不渲，逐字节回退今日页脚）。
          routeMismatch: _footerRouteMismatch(activeModel),
          // 这个模型**从哪来**：'env'（用户显式钉选）/ 'lastVerified'（上次会话记忆）/
          // 'adapterDefault'（适配器默认）。用户问「不再出现成功全靠猜」——
          // 光把模型名显示出来不够，得让人看出它不是自己选的那一个。
          // 取不到 → null（页脚不加标记，逐字节回退今日形态）。
          modelSource: active && active.modelSource ? String(active.modelSource) : null,
          // 实际优先、声明兜底（原实现反了：env 优先会让页脚把「声明」当「实际」显示）。
          // active.key 是网关真正解析出的通道；env 只在拿不到 active 时才作为退化信息。
          // Auto 例外：由 autoIntent 保持「auto」而不是解析出的具体通道 —— 成对显示，
          // 否则 model=Auto / adapter=claude 看起来像「选了 Auto 又被改到 claude」。
          adapter: autoIntent
            ? 'auto'
            : active?.key || process.env.GATEWAY_PREFERRED_ADAPTER || f.adapter || 'auto',
          // 意图 ≠ 实际时，把被跳过的钉选通道一并带上，页脚据此渲染「windsurf→api」这类
          // 双段标签，而不是二选一（二选一正是事故的成因）。
          pinnedSkip,
          effort: aiMod.getActiveEffort
            ? aiMod.getActiveEffort()
            : aiMod.getEffort
              ? aiMod.getEffort()
              : f.effort || 'medium',
          // Pass the active model so the REAL context window resolves; without the
          // hint getContextLimit() guesses and falls back to 128k.
          contextLimit: aiMod.getContextLimit
            ? aiMod.getContextLimit(activeModel)
            : f.contextLimit || UNKNOWN_MODEL_CONTEXT_WINDOW,
          contextPct: f.contextPct || 0,
          modelStatus,
        };
        // Equality guard: if every identity field is unchanged, return the SAME
        // ref so React skips the re-render (mirrors the contextPct guard at the
        // G-A effect). Without this, refreshFooter forced a render on every call.
        return footersEqual(f, next) ? f : next;
      });
    } catch {
      /* gateway/ai not ready yet — a later refresh will fill it in */
    }
  }, []);
  // Initial badge reflects the REAL booted permission mode (KHY_PERMISSION_MODE,
  // normalized by toolCalling) so the displayed mode never lies about the actual
  // tool-gating. Lazy + guarded: falls back to 'default' if toolCalling is
  // unavailable. getPermissionMode() returns the same vocabulary as
  // PERMISSION_MODES, so no extra normalization is needed here.
  const [permissionMode, setPermissionMode] = React.useState('default');
  const _permissionModeRef = React.useRef('default');
  // Lazy-resolve the real permission mode post-paint: toolCalling require +
  // getPermissionMode() involve filesystem IO and would block the synchronous
  // render path during initial mount.
  React.useEffect(() => {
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
        setFormFlow,
      });
    } catch {
      /* bridge unavailable */
    }
  }, []);
  const [selectedIndex, setSelectedIndex] = React.useState(0);
  // 补全菜单的「第几页」不是状态而是派生值：`_completionPage = floor(selectedIndex / 页大小)`
  // （见下方 chrome 账本）。曾另存一份 `completionPage` 并靠键盘处理同步，闭包读旧索引
  // 会让它和高亮脱钩 —— 同一份事实存两处就是 BUG-61 的成因。
  const [showHelp, setShowHelp] = React.useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(() => {
    const c = Number(process.stdout.columns || process.env.COLUMNS || 80);
    return Number.isFinite(c) && c > 0 ? c < 100 : true;
  });
  const _sidebarUserToggledRef = React.useRef(false);
  const _previewSidebarPrevRef = React.useRef(null);
  const [messageCenterOpen, setMessageCenterOpen] = React.useState(false);
  const [messageCenterSnapshot, setMessageCenterSnapshot] = React.useState(null);
  const [messageCenterView, setMessageCenterView] = React.useState('sessions');
  const [messageCenterSearch, setMessageCenterSearch] = React.useState('');
  const [messageCenterSearching, setMessageCenterSearching] = React.useState(false);
  const [messageCenterScroll, setMessageCenterScroll] = React.useState(0);
  const [messageCenterComposer, setMessageCenterComposer] = React.useState('');
  const [messageCenterStatus, setMessageCenterStatus] = React.useState('');
  const messageCenterProviderRef = React.useRef(null);
  React.useEffect(() => {
    let active = true;
    let provider = null;
    try {
      const { createMessageCenterProvider, isMessageCenterEnabled } = require('../messageCenterProvider');
      if (!isMessageCenterEnabled()) return;
      provider = createMessageCenterProvider({
        deviceId: `legacy-${process.pid}`,
        onChange: (snapshot) => {
          if (!active) return;
          setMessageCenterSnapshot(snapshot);
          const event = snapshot.lastEvent;
          if (event && event.type === 'message.created' && event.payload && event.payload.message) {
            const message = event.payload.message;
            const preview = String(message.body_text || '').replace(/\s+/g, ' ').slice(0, 120);
            query.setMessages((prev) => [...prev, {
              id: Date.now(),
              timestamp: Date.now(),
              role: 'notice',
              content: `Message from @${message.sender_name || message.sender_id || 'Khy'}: ${preview} (Ctrl+X 打开消息中心)`,
            }]);
          }
        },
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
  const [revSearch, setRevSearch] = React.useState(null);
  const [dismissedFor, setDismissedFor] = React.useState(null);
  const [expanded, setExpanded] = React.useState(false);
  // 逐条展开的思维链 key 集合(`transcriptLines` 的 folds 锚点给的 `${msgKey}:${segIdx}`)。
  // 与 `expanded`(Ctrl+O 全局展开)**互不干涉**:全局态展开一切,这里只放开点中的那一条。
  // 只存 key、不存内容 —— 内容由投影函数从 messages 现算,展开态因此不可能与正文漂移。
  const [expandedThinking, setExpandedThinking] = React.useState(() => new Set());
  // 逐条展开的**工具摘要** key 集合(`transcriptLines` folds 的 `kind:'overflow'` 锚点)。
  // 摘要被裁成 `…` 时那一行可点,展开态换成不裁剪的同一份摘要真源 —— 与
  // expandedThinking 完全同构(只存 key、内容现算),两条互不干涉。
  const [expandedOverflow, setExpandedOverflow] = React.useState(() => new Set());
  // 逐条展开的**决策行** key 集合(T-048 项2,folds 的 `kind:'decision'` 锚点,门控
  // KHY_DECISION_LINE_EXPAND 默认开):被裁的决定行可点,展开态换成数据层透传的完整
  // input(argFull,缩进多行)。与上面两条同构(只存 key、内容现算),三条互不干涉。
  const [expandedDecision, setExpandedDecision] = React.useState(() => new Set());
  // T-048 项3:被悬浮的行下标(只驱动**被 hover 那一行**的 Viewport props)。
  const [hoveredLine, setHoveredLine] = React.useState(null);
  // A committed <Static> row cannot re-render, so its Ctrl+O detail lives in the
  // removable live region. null = folded; an expansion view model = open.
  const [committedExpansion, setCommittedExpansion] = React.useState(null);
  // Any transcript mutation makes the temporary detail stale (new turn, clear,
  // resume, rewind). Clear it through one identity-based rule instead of wiring
  // every command path separately.
  React.useEffect(() => {
    setCommittedExpansion(null);
    // 同一判据管住逐条展开的 key:锚点 key 用的是消息在数组里的**下标**(`i{mi}:段号`
    // —— TUI 的 messages 不带 uuid),而 clear/resume/rewind 会让下标整体位移。
    // 位移后旧 key 会指到**另一条**思考上,正是「点这条展开那条」。清空 = 宁可收起,
    // 不可错展开。代价:新一轮 commit 会把你上一轮点开的收回去,这是有意的。
    setExpandedThinking((prev) => (prev.size === 0 ? prev : new Set()));
    // T-048:决策行展开键(同为消息下标 key)与悬浮行下标走同一条判据 —— messages
    // 位移后旧 key/旧行号会指到别条上,一并清空(宁可收起/无高亮,不可错展开)。
    setExpandedDecision((prev) => (prev.size === 0 ? prev : new Set()));
    setHoveredLine((prev) => (prev === null ? prev : null));
  }, [query.messages]);
  // 流式思考合成 key 的清空点。上面那条 effect 的 dep 是 `query.messages`,而中断 /
  // 报错收尾的那一轮**不产生新 message**(useQueryBridge 的 interrupt 路径只
  // `setStreamingBoth(null)`)⇒ 合成 key 残留 ⇒ 下一轮流式思考一出现就是展开态。
  // 这里改守「本段思考由空转非空的那一跳」:只在跳变帧检查并清,跳变之外每帧都是
  // 两次布尔读取,不触发 setState(否则点完展开会被下一个 chunk 立刻收起)。
  React.useEffect(() => {
    const live = !!(query.streaming && query.streaming.thinking);
    if (live === _streamThinkingSeenRef.current) {
      return;
    }
    _streamThinkingSeenRef.current = live;
    if (!live) {
      // 段已空 ⇒ 思考块本帧不渲染 ⇒ 此刻收 key 零视觉代价,而且必须在下一段思考
      // 出现前收完。旧实现在非空那一跳才收,而 render 先于 effect,于是被中断轮次
      // 残留的 key 会让下一轮第一帧仍按展开态渲染(闪一帧)。
      setExpandedThinking((prev) =>
        prev.has(_STREAM_THINKING_KEY)
          ? new Set([...prev].filter((k) => k !== _STREAM_THINKING_KEY))
          : prev
      );
      return;
    }
    // 兜底:空帧从未渲染过(首轮就直接有思考)时上面收不到,这里补收。key 已不在 ⇒
    // 返回 prev,React bail out,零重渲。
    setExpandedThinking((prev) =>
      prev.has(_STREAM_THINKING_KEY)
        ? new Set([...prev].filter((k) => k !== _STREAM_THINKING_KEY))
        : prev
    );
  }, [query.streaming]);
  // Ctrl+T (CC app:toggleTodos) toggles the task checklist panel's visibility.
  // When hidden, the coordination block forces zero task lines so the live region
  // shrinks and StreamingBlock reclaims the rows.
  const [tasksHidden, setTasksHidden] = React.useState(false);
  // 网关探测状态折叠（默认折叠，按 Ctrl+G 展开/收起）。检测到不可用通道时
  // buildGatewayModelChoices 会推送多条 notice（检测进度、隐藏数量、
  // 各通道详情、首选通道不可用），折叠为单条摘要减少视觉噪音。
  const [gatewayCollapsed, setGatewayCollapsed] = React.useState(true);
  // 测量反馈钳制(KHY_LIVE_HEIGHT_CLAMP 默认开):额外叠加到前馈 reserve 的行数,由 ink 实测
  // 的上一帧 live 高度驱动(见下方 useLayoutEffect)。一轮内单调非降,轮次边界复位 0。
  const [extraReserve, setExtraReserve] = React.useState(0);
  const _extraTurnKey = React.useRef(null);
  // When false, the live UI region is unmounted and ink's input is released so
  // an interactive command handler (e.g. inquirer-driven `/model`) can own the
  // terminal. Restored to true once the handler resolves.
  const [inputActive, setInputActive] = React.useState(true);
  // Pass through gateway progress events — they already use the correct
  // differentiated format (kind: stage | count | pulse).
  const progressFromGateway = React.useCallback((p) => p, []);

  // Gateway progress bar state — shown while buildGatewayModelChoices /
  // buildVendorModelChoices is probing adapters, cleared once the picker mounts.
  const [gatewayProgress, setGatewayProgress] = React.useState(null);

  // Native model selection overlay (replaces inquirer-driven `/model`). When set
  // to { choices, defaultValue } the ModelPicker is mounted and owns input.
  const [modelPicker, setModelPicker] = React.useState(null);
  // Recent models for the picker (persisted via recentModelsStore).
  const [recentModels, setRecentModels] = React.useState([]);
  // Deferred gateway probe notice for /model. Pushing static (transcript) output
  // right before mounting the picker made ink write static lines AND grow the
  // live region in the same frame; past the terminal height this desyncs
  // log-update's previousLineCount (same scroll-desync family as the bug
  // documented in tui/topicBar.js), leaving a stale duplicated PromptFrame
  // behind. So the notice is stashed here and flushed when the picker closes.
  const pendingGatewayNoticeRef = React.useRef(null);
  // Native rewind-target overlay (Phase 2 of the double-ESC 回溯). When set to
  // { targets } the RewindPicker is mounted and owns input; selecting a row runs
  // the same performRewind pipeline Phase 1 uses.
  const [rewindPicker, setRewindPicker] = React.useState(null);
  // Native /rollback checkpoint picker (classic-REPL parity repl.js:3951-3975).
  // When set to { targets, cwd } a RewindPicker is reused to choose a checkpoint;
  // selecting a row restores it via checkpointService. Distinct from rewindPicker
  // (conversation rewind) so the two pipelines never conflate.
  const [rollbackPicker, setRollbackPicker] = React.useState(null);
  // Native sequential-form overlay (replaces inquirer-driven `/login`,
  // `/register`, `/passwd`). When set to { fields, title, resolve } the FormFlow
  // is mounted and owns input; `resolve` is the pending promise resolver.
  const [formFlow, setFormFlow] = React.useState(null);
  // KHY OS kernel terminal overlay (/khyos). When true the KhyOsView is mounted
  // and owns input: it boots a KhyOsRunner under QEMU and bridges the bare-metal
  // kernel's serial console. Esc returns to the AI chat.
  const [khyosOpen, setKhyosOpen] = React.useState(false);
  // 会话拓扑「森林」只读面板(/topology view·学自 Stello「把线性对话炸开成一张网」)。
  // 设为 { forest, currentId, degraded } 时挂 TopologyPanel 覆盖层;Esc/Enter 关闭。
  // 只读、不拥有导航,故主 useInput 仅在面板挂载时拦 Esc/Enter 关闭即可(无双重处理)。
  const [topologyView, setTopologyView] = React.useState(null);
// /命令的参数面板(2026-10-10):{ cmd, specs, resolve }。挂载期间自管 useInput,
// App 顶层 yield(与 formFlow 同档,见 regionLayout.OWNING_OVERLAYS)。
const [paramPanel, setParamPanel] = React.useState(null);
  // Transient affordance line ("再按一次 Ctrl-C 退出" / "Esc again to clear"),
  // mirroring Claude Code's double-press hints.
  const [hint, setHint] = React.useState('');
  // Images attached to the next turn (Ctrl+V from clipboard). Stable UI ids
  // allow deleting one item without disturbing the remaining image payloads.
  const [pendingImages, setPendingImages] = React.useState([]);
  const pendingImageIdRef = React.useRef(0);
  // Local mode toggle (/local). When true, turns skip the AI model and are
  // handled by the Tier 1 + Tier 2 local brain (forceLocal) — same semantics as
  // the classic REPL's _localMode. Threaded into query.submit as `forceLocal`.
  const [localMode, setLocalMode] = React.useState(false);
  // Fast mode toggle (/fast). On → disable extended thinking + effort 'low' for
  // quicker responses; off → restore the thinking/effort captured at enable
  // time. fastSavedRef holds the pre-fast settings so the toggle is reversible.
  const [fastMode, setFastMode] = React.useState(false);
  const fastSavedRef = React.useRef(null);
  // Auto-RedPass toggle. When on, if the model refuses a request, automatically
  // switch to RedPass mode and retry with adversarial prompts.
  const [autoRedPass, setAutoRedPass] = React.useState(false);
  // Voice mode toggle (/voice). Mirrors the persisted voiceService flag; when on
  // the query bridge speaks each assistant reply via TTS. State here only drives
  // the footer badge — the persisted setting is the single source of truth.
  const [voiceMode, setVoiceMode] = React.useState(false);
  // Mouse ownership: app (default 2026-12-21; wheel -> in-app viewport) or
  // terminal (native drag-select/scrollback). Unknown terminals refuse tracking.
  const [mouseMode, setMouseMode] = React.useState(() => _initialMouseMode());
  React.useEffect(() => {
    if (!_mouse || !process.stdout || !process.stdout.isTTY) return undefined;
    const _mBytes = _appMouseAllowed(mouseMode)
      ? _mouse.enableBytes({ hover: false, select: !!_selectMod && _selectEnabled(process.env) && _selectDragEnabled(process.env) }) + '\x1b[?1007l'
      : _mouse.disableBytes();
    _writeTerminalBytes(_mBytes);
    _keyTrace(`[mousemode] mode=${mouseMode} bytes=${JSON.stringify(_mBytes)}`);
    return undefined;
  }, [mouseMode]);
  // Vim modal editing toggle (/vim). When true the prompt uses useVimInput.
  const [vimEnabled, setVimEnabled] = React.useState(false);
  // Current vim mode ('INSERT' | 'NORMAL'), surfaced for the indicator + caret.
  const [vimMode, setVimMode] = React.useState('INSERT');
  // Plan-mode workflow (Shift+Tab→plan or /plan). planPhase:
  //   null         — not in a plan flow (cosmetic 'plan' permission may still be set)
  //   'generating' — enterPlanMode() streaming a plan from the model
  //   'reviewing'  — plan rendered, awaiting approval grammar via the text input
  //   'executing'  — executePlanSteps() running the approved steps
  const [planPhase, setPlanPhase] = React.useState(null);
  const [currentPlan, setCurrentPlan] = React.useState(null);
  const [planGenText, setPlanGenText] = React.useState('');
  // Shell peek panel (块4 SUBVIEW): opened with ↓ while a turn is executing to
  // inspect the current/recent tool's output; ← returns to the main flow, ↑/↓
  // scroll within it. `shellScroll` is the line offset into the tool output.
  const [shellViewOpen, setShellViewOpen] = React.useState(false);
  const [shellScroll, setShellScroll] = React.useState(0);
  // Shell mode (gated KHY_PROMPT_SHELL_MODE): true when the input text starts
  // with `!`. Drives the placeholder swap to "Run a command…" and the visual
  // indicator. Off → shellMode stays false → byte-identical legacy placeholder.
  const [shellMode, setShellMode] = React.useState(false);
  // ── 启动板块（[DESIGN-ARCH-115]）─────────────────────────────────────────
  // 本组件**不持有**启动状态，只订阅 `cli/startupBeats` 的模块级单例。
  // 三条硬规则（[DESIGN-ARCH-115] §4.2）：
  //   1. 完成信号必须是本拍自己的 resolve —— 禁止引用其它功能的副作用。
  //      （历史病 D1：曾用 banner 的 git 来源探测 `bannerUpdateLine` 当「会话就绪」
  //       的信号，于是一个与启动无关的探测决定了启动时长，起步就固定 1.9s。）
  //   2. 就绪 = 最后一拍完成；超时只用于**降级并告知**，绝不用来判定完成。
  //   3. 状态单调推进，不回退。
  const beats = startupBeats.beats;

  // 预热起点（**兜底**，不是主来源）：env / auth / workspace / session 四拍的真实工作
  // 全部发生在 Ink 挂载**之前**，所以现在由真实工作点上报 ——
  //   env/auth/session  → bin/khy.js 的引导各阶段
  //   workspace         → replSession 的信任闸门之后
  // liveness 兜底：这四拍结构上不可能晚于 Ink；漏报时首帧仍显示 ✓。
  // preload 幂等/StrictMode 安全，且**不得 notify** —— 同一 root 上正顶替
  // tui/app.js 的预热 <BootScreen>，广播即报「渲染 App 时更新 BootScreen」（见 startupBeats）。
  const _bootPrimedRef = React.useRef(false);
  if (!_bootPrimedRef.current) {
    _bootPrimedRef.current = true;
    beats.preload(['env', 'auth', 'workspace', 'session']);
  }

  const [_bootComplete, setBootComplete] = React.useState(() => beats.isReady());
  React.useEffect(() => beats.subscribe(() => setBootComplete(beats.isReady())), [beats]);

  // 拍 3 `render`：Ink 首帧 commit 之后才算渲染就绪（effect 在 commit 后跑）。
  React.useEffect(() => {
    beats.done('render');
  }, [beats]);

  // ── 首帧后分帧填充任务面板/侧栏（[DESIGN-PERF-007] B4）─────────────────────────
  // _readMergedTaskLines（taskStore.snapshot 扫盘，历史 profile 占一帧 45%）与
  // buildSidebar* 四连调原本每帧同步跑在 render 体内 —— App 首帧（冷机 10s+，主线程
  // 被占死、BootScreen spinner 拿不到调度）与启动屏期都在白付这笔钱，而那两段里任务
  // 面板/侧栏根本不显示。改为：启动就绪（_bootComplete）后的下一个事件循环分帧填充
  // 一次，此后每帧照旧（TTL memo / streaming 依赖语义不变）。首帧到填充帧之间面板
  // 数据为空 —— chrome 行数会二次变化，帧账比对走 KHY_DIAG_H。
  const [_panelsFilled, setPanelsFilled] = React.useState(false);
  React.useEffect(() => {
    if (_panelsFilled || !_bootComplete) return undefined;
    const id = setImmediate(() => setPanelsFilled(true));
    return () => clearImmediate(id);
  }, [_panelsFilled, _bootComplete]);

  // 拍 5 `gateway`：真实完成信号 = 页脚解析出活动模型（refreshFooter 在 mount 时即执行，
  // 网关就绪才会写出 footer.model），或 query bridge 离开初始 idle。
  // ⚠️ 不能用 `query.status !== 'idle'` 单独判定：无 turn 时它会一直停在 'idle'，
  //    那会让启动**永久挂起** —— 旧实现正是靠 1.5s 超时兜底才没暴露这个问题。
  React.useEffect(() => {
    const g = beats.get('gateway');
    if (!g || g.status === 'done') return;
    if (query.status !== 'idle' || (footer && footer.model)) {
      beats.done('gateway');
    }
  }, [beats, query.status, footer]);

  // 降级看门狗 —— 全模块**唯一**允许的超时用法，且它走 fail()（可见的降级）而非 done()。
  // 理由：网关不可达本就不阻断启动（TUI 首条消息才会提示 401/429），
  // 所以等不到确认就该降级继续，而不是假装就绪、更不是无限等待。
  React.useEffect(() => {
    const id = setTimeout(() => {
      const g = beats.get('gateway');
      if (g && g.status !== 'done') {
        beats.fail('gateway', '网关未就绪，已降级启动');
      }
    }, GATEWAY_DEGRADE_MS);
    return () => clearTimeout(id);
  }, [beats]);
  // 主内容视口滚动偏移(页面内滚动,不带动输入框)。
  // 消息区(committed + streaming)在固定高度视口内滚动,PromptFrame 始终钉在底部。
  // 主内容视口滚动偏移。**初值 null = 贴底**(见 Viewport.js 的 resolveViewportOffset):
  // 转录默认停在最新一条,新内容进来继续跟随;用户一旦往上滚就变成具体数字,
  // 再滚回最底自动回写 null 恢复跟随。
  const [mainViewportScroll, setMainViewportScroll] = React.useState(null);
  const _mainViewportScrollRef = React.useRef(0);
  // 视口几何:高度 + 内容总行数(供键盘滚动 handler 读取,避免每次 render 重算)。
  const _viewportHeightRef = React.useRef(10);
  const _viewportTotalLinesRef = React.useRef(0);
  // 补全框一页画几条(高度预算的函数,见 `_viewportHeight` 的 completionH 分支)。
  // 键盘翻页必须用同一个数,否则矮屏上「下一页」会翻到框外(BUG-60 高度分支)。
  const _completionPerPageRef = React.useRef(10);
  // 补全框的行预算 —— `_viewportHeight` 的账本在 IIFE 内算出 `_cmBudget`,但
  // PreviewLayout 分支(宽终端 >=122 列)也要用它,而那个分支在 IIFE **之后**。
  // 故经 ref 外传(与 `_viewportHeightRef` 同一手法),两个布局分支拿到同一份预算:
  // 窄屏整框让位(`frameFits` false)时宽屏也一致,不会一边画一边不画。
  const _completionMaxRowsRef = React.useRef(0);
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
  const [selectRegion, setSelectRegion] = React.useState(null);
  // 选区对象的 ref 镜像。**必须维护**:`onSelectEvent` 是 useCallback 闭包,
  // 读 state 会拿到上一帧的值 → 每次 extend 都从旧的 anchor 重算,选区「跳回起点」。
  const _selectRegionRef = React.useRef(null);
  // 手势状态放 ref 而非 state —— 它只影响「下一帧要不要上报」,不影响渲染,
  // 进 state 会让每个位移点都多一次无谓的 re-render。
  const _selectingRef = React.useRef(false);
  // BUG-18(2026-09-19):复制完成后选区反色曾永久残留,既挡内容又让人误以为
  // 选区仍活动。复制成功后延时自动清除(用户可在延时内继续操作选区),
  // Esc/任意键的 cancel 分支与新的拖选均可提前撤销定时器。
  const _selectClearTimerRef = React.useRef(null);
  // 选区原文缓存:松手时用它写剪贴板(异步副作用,读 state 可能读到旧帧)。
  const _selectTextRef = React.useRef('');
  // 行投影的 ref 镜像。useInput/onSelectEvent 在 render 早期闭包,读 state 会拿到
  // 上一帧的值 —— 而 extractText 必须用**松手那一帧**的行数组,否则刚流式进来的一行
  // 会被漏掉。与 _viewportTotalLinesRef 同一范式(见下方同步点)。
  const _mainContentLinesRef = React.useRef([]);
  // **按下那一帧**的行数组快照（[DESIGN-ARCH-132] 第二期接线）。
  // 用途：算出锚点/活动端的**内容指纹**，松手时按指纹在当帧行数组里重定位锚点 ——
  // 「用户看到什么就复制到什么」。没有它就退化成纯行号 → 手势期间一有行插入就整段错位。
  // 不传指纹时行为与改造前逐字节相同，故这个 ref 只是**多存一份引用**，不改既有语义。
  const _selectFromLinesRef = React.useRef(null);
  // 流式正文增量折行的续扫状态(上一次折到哪、跨行 SGR 开着什么)。放 ref:它是**缓存**
  // 而不是 UI 状态,进 state 会让每帧多一次无谓 re-render。换 turn / rewind / 缩窗时
  // 前缀校验不过,wrapCellIncremental 自己退回全量,不需要在这里手动清理。
  const _streamWrapRef = React.useRef(null);
  // 流式思考段**展开态**的增量折行续扫状态。与上面那份分开存:wrapCellIncremental 的
  // state 是一次性的(原地消费),两支推演共用一份会互相污染。折叠态根本不折行,所以
  // 这个 ref 只在用户点开之后推进;再收起 → 停下 → 再点开继续续扫,前缀校验自动兜住
  // 换 turn / 缩窗 / rewind。
  const _streamThinkWrapRef = React.useRef(null);
  // 流式思考段各行的**最终**(CAP 之后)行下标数组,无流式思考 → []。
  // `_mainContentRecords` 靠它给「还没 commit 的思考行」补 thinking 锚点(底色 +
  // 可点),与 committed 侧的 folds 汇合进同一个平行数组。范式与
  // `_mainContentFoldsRef` 一致:由 `_mainContentLines` 同帧写入、同帧被读。
  // **必须在 CAP 之后才算下标** —— CAP 把最老的行从前面切掉,提前记的下标会整体
  // 错位,那正是本文件反复强调的「按错位下标涂错行」(给别的行涂上紫底)。
  const _streamThinkingRowsRef = React.useRef([]);
  // Live card rows (`{row, card}`) mirror for the card transcript folds.
  const _streamCardRowsRef = React.useRef([]);
  // ThinkCard expansion/summary state + YOLO startup card auto-collapse (3s).
  const _cardUi = useCardUiState(query, _sysEvents);
  const thinkingCardExpanded = _cardUi.thinkingCardExpanded;
  const thinkingCardSummaryOnly = _cardUi.thinkingCardSummaryOnly;
  const yoloStartupCollapsed = _cardUi.yoloStartupCollapsed;
  // 展开态下流式思考段的**正文行**下标数组(同样 CAP 之后)。与上面那个 ref 一对:
  // anchor 行可点(切换折叠),正文行不可点但同样带底色 —— `lineClickAt` 靠
  // `anchor.body` 区分两者,所以两套下标必须分开记、分开平移,漏记任一套都会让
  // 展开态的底色涂到别的行上,或让正文行变成收起按钮。
  const _streamThinkingBodyRowsRef = React.useRef([]);
  // T-045 主动线分区:live 区(流式思考预览 / 流式工具行 / 活动指示)dim **标签行**
  // 的行下标(CAP 之后,与上面两个 ref 同一口径)。committed 侧的分区标签由投影层
  // (transcriptLines.buildTranscriptLineRecords)放在第四个平行数组 `zones` 里
  // (刻意不进 folds —— 那会污染「可折叠锚点」口径),由 _mainContentRecords 转成
  // folds 的 {kind:'zone'};而这三类 live 行不在投影里,故在此记下标、同一处转换
  // —— Viewport 于是对两处标签用同一套 dim 样式。标签行不带 key ⇒ lineClickAt
  // 不认(不可点),hover 也只认 decision。
  const _liveZoneRowsRef = React.useRef([]);
  // 本轮流式思考段是否已经出现过(`query.streaming.thinking` 由空转非空的**一次**跳变)。
  // 用途见下面的清空 effect:中断/报错未产生新 message 的那轮不会触发 messages 清空,
  // 合成 key 会残留到下一轮,于是下一轮的流式思考一出现就是展开态(sticky)。
  const _streamThinkingSeenRef = React.useRef(false);
  // 折叠行 → 思维链锚点的 ref 镜像(与行投影同一帧)。点击 handler 是长生命周期闭包,
  // 读 state 会拿到上一帧的投影 —— 而锚点数组必须与**被点那一帧**的行数组严格同下标,
  // 差一帧就是「点这条展开那条」。范式与 _mainContentLinesRef 完全一致。
  const _mainContentFoldsRef = React.useRef(null);
  // Preview 布局滚动偏移的 ref 镜像,供坐标换算读(同上:state 在闭包里是旧值)。
  const _previewViewportScrollRef = React.useRef(null);
  // live 帧内、主内容视口**上方**的 chrome 行数(= Preview 布局的 Topbar;legacy
  // 布局没有)。鼠标行 → 行数组下标要减掉它,否则 preview 用户整体偏 1 行。
  // 与 `_viewportHeightRef` 同一处同步(见 chrome 账本),口径单一真源。
  const _viewportTopChromeRef = React.useRef(0);
  // live 帧在终端里的首行(ink 的 `<Static>` 先占掉若干行)。每次鼠标事件重算。
  const _viewportScreenTopRef = React.useRef(0);
  // 上一帧的 chrome 账本明细(仅 KHY_DIAG_H=1 时被读取,用于核对是否漏项)。
  let _viewportHeightShares = {};
  // Preview 布局 · 主内容视口滚动偏移(页面内滚动,不带动输入框)。null = 贴底。
  const [previewViewportScroll, setPreviewViewportScroll] = React.useState(null);
  // Preview 布局 · 右栏看板滚动偏移。
  const [previewSidebarScroll, setPreviewSidebarScroll] = React.useState(0);
  const _previewSidebarGeomRef = React.useRef({ visible: false, startCol: 0, totalLines: 0, viewH: 1 });
  // Preview 布局激活态 ref(useInput 处理器在 render 早期定义,无法直接读取 previewLayoutMode)。
  const previewLayoutActiveRef = React.useRef(false);
  // Transcript 视图(对齐 CC 的 `app:toggleTranscript`):Ctrl+O 打开全量会话的可滚动
  // 视图,在里面能回到**任意**早前段落并展开它 —— 这是旧的「就地展开最后一条」做不到
  // 的事。`transcriptScroll` 是行偏移,`showAll` 对应 CC 的 `transcript:toggleShowAll`,
  // 复用全局 `expanded` state(它已同时驱动 <Static> 的 MessageBlock 与 StreamingBlock,
  // 所以视图里按 Ctrl+E 全展开,退出后 live/committed 两区也保持展开态)。
  const [transcriptOpen, setTranscriptOpen] = React.useState(false);
  const [transcriptScroll, setTranscriptScroll] = React.useState(0);
  // 门控 + 两个叶子都在 ⇔ Transcript 视图这条路可用。任一不满足 → Ctrl+O 与箭头
  // 路由整段回退到今天的行为(字节级回退,不留半开状态)。
  const _transcriptOn =
    _transcriptViewEnabled(process.env) && !!_transcriptLines && !!_scrollActions;
  // Spinner heartbeat: a 1s tick drives elapsed-time + stall detection while a
  // turn is in flight. lastActivityRef stamps the last time streamed output
  // changed, so a gap > 3s flags the turn as "等待响应…" (stalled).
  const [nowTick, setNowTick] = React.useState(0);
  const lastActivityRef = React.useRef(0);
  // Recent background notifications for the sidebar (notificationPort entries,
  // oldest first, capped at DEFAULT_NOTIFY_MAX). Expiry is filtered at render
  // time (nowTick heartbeat repaints) — zero new timers.
  const [notifications, setNotifications] = React.useState([]);
  // Render-scope sidebar-visibility mirror for the port callback (which fires
  // outside render) + dedupe set for the narrow-terminal inline degrade path.
  const _sidebarVisibleRef = React.useRef(false);
  const _notifyInlinedRef = React.useRef(new Set());
  // 设置项变更通知防抖(1.5s):连续切换设置时合并为一条 notice，避免每条
  // 切换都留下独立行污染 transcript。缓冲期内的后续变更会更新待发内容；
  // 静默期超过 1.5s 后推送最终摘要。
  const _settingNoticeTimer = React.useRef(null);
  const _settingNoticeBuffer = React.useRef([]);

  // Cleanup: clear the debounced setting-notice timer on unmount to avoid
  // dangling timers firing into an unmounted component.
  React.useEffect(() => {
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
  const _maxDims = React.useRef({
    cols: sidebarLayout.fallbackCols(process.env),
    rows: sidebarLayout.fallbackRows(process.env),
  });

  // Zoom-immunity state (任务#24): the last EFFECTIVE terminal size and the
  // last sidebar verdict. Ctrl+wheel font zoom rescales cols/rows nearly
  // proportionally; classifyResize (pure leaf) detects that and the verdict
  // is kept sticky instead of being re-derived from the shifted grid.
  const _prevDims = React.useRef(null);
  const _lastSidebarVerdict = React.useRef(false);
  // Same sticky mechanism for the wide-terminal gate (inline task panel):
  // a font zoom shifts the column count and would otherwise flip _wideOn.
  const _lastWideVerdict = React.useRef(false);
  // Memoized size-derived layout decisions (sidebar width / stable rows /
  // fill rows / main cols): recomputed ONLY when the resolved size actually
  // changes, so the 1s heartbeat re-render can never thrash layout math.
  const _dimsDecision = React.useRef(null);
  // Sticky ROWS cache (根因 B): columns' sticky cache lives in effectiveCols
  // (shared with the deep components); rows have no deep readers, so App owns
  // this one. Same pure rule (sidebarLayout.stickyDim), same env gate.
  const _stickyRowsRef = React.useRef(null);

  // 排队编辑提示计数(CC queuedCommandUpHintCount):用户按 ↑ 取回排队消息 N 次后
  // 不再提示(cap = promptPlaceholder.QUEUE_HINT_MAX_SHOWS)。见占位符阶梯 wiring。
  const queueHintUsesRef = React.useRef(0);

  // Double-press tracking + hint timer (CC's useDoublePress mechanism inlined).
  const ctrlCAt = React.useRef(0);
  const ctrlDAt = React.useRef(0);
  const escAt = React.useRef(0);
  const _draftStashRef = React.useRef(null);
  const hintTimer = React.useRef(null);
  const DOUBLE_PRESS_MS = 1000;
  // 忙碌态 Ctrl+C 逃生阀计数(对齐 classic 的 busyInterruptEscalation:优雅取消
  // 不落地时,3s 窗口内第 3 次强杀)。ink 分支此前永不升级 → 用户按多少次都退不出。
  const ctrlCBusyEsc = React.useRef(0);
  const showHint = React.useCallback((text) => {
    setHint(text);
    clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(''), 1500);
  }, []);
  React.useEffect(() => () => clearTimeout(hintTimer.current), []);

  // ── 语音听写(mic 按钮 / Alt+M 共用)───────────────────────────────────────
  // dictating 只反映「Win+H 听写面板是否开着」,与 /voice 的 voiceMode
  // (TTS/STT 会话模式)正交。静音自动停止 = **活动重置**空闲超时(AGENTS.md 规则 3):
  // 听写期间输入框每收到新内容(用户说话 → 系统落入文本)就重置计时,连续
  // VOICE_SILENCE_TIMEOUT_MS 无新内容 → 视为停止说话,自动再触发 Win+H 关闭面板。
  const [dictating, setDictating] = React.useState(false);
  const dictatingRef = React.useRef(false);
  const dictationTimerRef = React.useRef(null);
  const stopDictation = React.useCallback(
    (byUser) => {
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
      if (_voiceInput && typeof _voiceInput.triggerWinH === 'function') {
        _voiceInput.triggerWinH().then((res) => {
          if (res && res.success) {
            showHint(byUser ? '已停止语音听写' : '检测到静音，已自动停止听写');
          } else if (byUser) {
            showHint('语音停止失败：' + ((res && res.error) || '未知错误'));
          }
        });
      }
    },
    [showHint]
  );
  const armSilenceTimer = React.useCallback(() => {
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
  const toggleDictation = React.useCallback(() => {
    if (!_voiceInput || typeof _voiceInput.triggerWinH !== 'function') {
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
    _voiceInput.triggerWinH().then((res) => {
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
        showHint('语音输入不可用：' + ((res && res.error) || '未知错误'));
      }
    });
  }, [showHint, stopDictation, armSilenceTimer]);
  // 听写文本经系统落入输入框时重置静音计时(活动重置);未在听写时不做事。
  const handleInputChange = React.useCallback(() => {
    if (dictatingRef.current) {
      armSilenceTimer();
    }
  }, [armSilenceTimer]);
  React.useEffect(
    () => () => {
      if (dictationTimerRef.current) {
        clearTimeout(dictationTimerRef.current);
      }
    },
    []
  );

  // 原生透传的两个 ref:是否正处于透传态 + 恢复追踪的定时器。这两个**曾经整个缺失**:
  // enterNativePassthrough 第一行 `mouseNativeRestoreTimer.current` 就 ReferenceError,
  // 而 dispatcher 的 fireNative() 把 onNative 包在 fail-soft 的 try/catch 里 —— 异常被
  // 静默吞掉,于是「关掉追踪、把这次滚轮/拖选交还终端」这一步一次都没有真正执行过。
  // 用户侧的表现就是彻底「滚不动、选不中」,而不是偶尔失灵:每一个滚轮事件都进了
  // stdin、被 dispatcher 吃掉,终端一个都没收到。
  const mouseNativeRef = React.useRef(false);
  const mouseNativeRestoreTimer = React.useRef(null);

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
    const opts = { hover: _mouse.mouseHoverEnabled(process.env) };
    if (_selectOn && _selectDragEnabled(process.env)) {
      opts.select = true;
    }
    return _mouse.enableBytes(opts);
  };
  const enterNativePassthrough = React.useCallback(() => {
    if (!_mouse || !process.stdout || !process.stdout.isTTY) {
      return;
    }
    if (mouseNativeRestoreTimer.current) {
      clearTimeout(mouseNativeRestoreTimer.current);
    }
    if (!mouseNativeRef.current) {
      mouseNativeRef.current = true;
      try {
        _writeTerminalBytes(_mouse.disableBytes());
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
  const exitNativePassthrough = React.useCallback(() => {
    if (!mouseNativeRef.current) {
      return;
    }
    if (mouseNativeRestoreTimer.current) {
      clearTimeout(mouseNativeRestoreTimer.current);
      mouseNativeRestoreTimer.current = null;
    }
    mouseNativeRef.current = false;
    if (!_mouse || !process.stdout || !process.stdout.isTTY) {
      return;
    }
    try {
      _writeTerminalBytes(_reEnableTrackingBytes());
    } catch {
      /* fail-soft */
    }
  }, []);
  React.useEffect(
    () => () => {
      if (mouseNativeRestoreTimer.current) {
        clearTimeout(mouseNativeRestoreTimer.current);
      }
    },
    []
  );

  // ── 滚轮 → 应用内视口滚动(单一入口,legacy / preview 两布局共用)──────────────
  // 为什么必须自己吃掉滚轮:备用缓冲区(非 CC 模式默认开)没有回滚缓冲,「把滚轮交还
  // 终端」会被终端(Windows Terminal / xterm 的 alternate-scroll)合成 ↑/↓ 送进来,而
  // arrowRouting 把 ↑/↓ 无条件绑到 `history:previous`/`history:next` —— 于是滚一下滚轮
  // 就召回一条输入历史。滚轮在应用内消化后,终端一个字节都收不到,方向键无从合成。
  // 一格的步长 3 行(终端惯例;与 scroll:lineUp 同族)。Shift+滚轮 = 半屏
  // (Windows Terminal 的 Shift+wheel 默认横向滚动;应用模式下接管为整页回看)。
  const WHEEL_LINES_PER_NOTCH = 3;
  const onWheelScroll = React.useCallback((dir, ev) => {
    if (dir !== 'up' && dir !== 'down') {
      return;
    }
    const vp = require('./Viewport');
    // `viewH` 必须是**内容行数**,不是盒子高 —— 指示器占掉的那一行不归内容。
    // 传盒子高会让这里的 maxScroll 比渲染侧小 1,贴底时会少滚一行(见 Viewport
    // 的 viewportContentRows 注释)。
    const total = Number(_viewportTotalLinesRef.current) || 0;
    const viewH = vp.viewportContentRows(
      Math.max(3, Number(_viewportHeightRef.current) || 3),
      total
    );
    _keyTrace(`[wheelscroll] dir=${dir} total=${total} viewH=${viewH} preview=${!!previewLayoutActiveRef.current}`);
    const step = dir === 'up' ? 'lineUp' : 'lineDown';
    const isShift = !!(ev && ev.isShift);
    if (previewLayoutActiveRef.current && _wheelSidebarHit(ev, _previewSidebarGeomRef.current) &&
        _applySidebarWheel(vp, _previewSidebarGeomRef.current, dir, isShift, setPreviewSidebarScroll)) return;
    if (total <= viewH) {
      return; // 内容不超视口 → 无滚动空间,不消耗这一格
    }
    const steps = isShift ? Math.max(1, Math.floor(viewH / 2)) : WHEEL_LINES_PER_NOTCH;
    // 逐格累加:每一格都从**上一格的落点**继续,且共用贴底语义
    // (滚到底自动回写 null → 恢复跟随)。
    const apply = (s) => {
      let next = s;
      for (let i = 0; i < steps; i++) {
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

  // Keyboard-driven viewport scroll (PgUp/PgDn · Ctrl+U/D · Shift+↑/↓): one
  // entry point for both layouts so the scroll state and the progress bar have
  // a single owner. Returns false when the history fits (no scroll space) so
  // Ctrl+D can keep its double-press-exit / text-editing meaning.
  const _applyViewportScrollAction = React.useCallback((action, opts = {}) => {
    const vp = require('./Viewport');
    const total = Number(_viewportTotalLinesRef.current) || 0;
    const boxH = Math.max(3, Number(_viewportHeightRef.current) || 3);
    const viewH = vp.viewportContentRows(boxH, total);
    if (!(total > viewH)) {
      return false;
    }
    const apply = (s) => vp.applyStickyViewportAction(action, s, viewH, total);
    if (previewLayoutActiveRef.current) {
      setPreviewViewportScroll(apply);
      if (opts.syncSidebar) {
        _applySidebarKeyScroll(vp, _previewSidebarGeomRef.current, action, setPreviewSidebarScroll);
      }
    } else {
      setMainViewportScroll(apply);
    }
    return true;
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
  const _lastDragEvRef = React.useRef(null);
  const _holdScrollerRef = React.useRef(null);
  // 定时器要能调到**最新**的 handler(useCallback 闭包是稳定的,但 ref 更明确)。
  const _selectEventRef = React.useRef(null);
  const _holdScroller = React.useCallback(() => {
    if (_holdScrollerRef.current) {
      return _holdScrollerRef.current;
    }
    if (!_dragScrollTimer || typeof _dragScrollTimer.createHoldScroller !== 'function') {
      return null;
    }
    _holdScrollerRef.current = _dragScrollTimer.createHoldScroller({
      onRepeat: () => {
        const ev = _lastDragEvRef.current;
        const handler = _selectEventRef.current;
        if (ev && typeof handler === 'function') {
          handler('move', ev);
        }
      },
    });
    return _holdScrollerRef.current;
  }, []);
  /** 停表 + 丢掉指针位置:任何「手势结束」的分支(down/up/cancel)都必须走它。 */
  const _stopHoldScroll = React.useCallback(() => {
    _lastDragEvRef.current = null;
    const hold = _holdScrollerRef.current;
    if (hold) {
      hold.stop();
    }
  }, []);

  // T-048:决策行悬浮开关,渲染期求值一次。dispatcher 初始悬停档、lineHoverAt 门控、
  // 1003 字节 effect 三处共用这一个结论 —— 门控关时三者同时静默(逐字节回退)。
  const _decisionHoverOn =
    mouseMode === _mouseMode.MODES.APP && _decisionHoverWanted(process.env);

  // Single mouse-dispatcher instance for the session (holds hover state).
  //
  // 折叠行逐条点击展开。**行下标由闭包携带,不做任何坐标反查** —— 与 cardClick.js
  // 同一判据(hitTest 的 row 是物理屏幕行,而这里是预折好的视觉行下标,两者在软换行处
  // 必然错位)。不可点的行返回 null,Viewport 因此**完全不挂** handler。
  const lineClickAt = React.useCallback((rowIdx) => {
    const folds = _mainContentFoldsRef.current;
    if (!Array.isArray(folds)) {
      return null;
    }
    const anchor = folds[rowIdx];
    const _rowText = (_mainContentLinesRef.current && _mainContentLinesRef.current[rowIdx]) || '';
    const _thinkCardRow = anchor && anchor.kind === 'card' && anchor.card === 'think' &&
      (String(_rowText).startsWith('╭ 思考') || String(_rowText).startsWith('│ … 还有'));
    const _expandableCardRow = anchor && anchor.kind === 'card' && /\[Enter 展开\]|（Enter 展开）/.test(String(_rowText));
    const _processCardRow = anchor && anchor.kind === 'card' && anchor.card === 'process';
    // 三类可点行:思维链折叠行(thinking)、被裁成 `…` 的工具摘要行(overflow)、
    // T-048 新增的被裁决策行(decision)。`anchor.body` 是展开后的**正文行** ——
    // 它同样带底色,但**不可点**(否则展开态每一行都变成折叠按钮,点正文会误收起)。
    const kind =
      anchor &&
      (anchor.kind === 'thinking' || anchor.kind === 'overflow' || anchor.kind === 'decision') &&
      !anchor.body
        ? anchor.kind
        : '';
    if (!_processCardRow && !_thinkCardRow && !_expandableCardRow && (!kind || !anchor.key)) {
      return null;
    }
    // 复用卡片点击的总闸(含「鼠标档位是否允许按键」那条),不新开环境变量:
    // check-tui-gates 实测 232 > 227,门预算已透支,任何新门都不许再加。
    if (!_cardClick || !_cardClick.cardClickEnabled(process.env)) {
      return null;
    }
    if (_processCardRow) {
      return () => { setExpanded((v) => !v); };
    }
    if (_thinkCardRow) {
      return () => { _cardUi.setThinkingCardExpanded((v) => !v); };
    }
    if (_expandableCardRow) {
      return () => { setExpanded((v) => !v); };
    }
    const key = anchor.key;
    const toggle =
      kind === 'thinking'
        ? setExpandedThinking
        : kind === 'decision'
          ? setExpandedDecision
          : setExpandedOverflow;
    return () => {
      toggle((prev) => {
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
  const lineHoverAt = React.useCallback(
    (rowIdx) =>
      _decisionHoverOn
        ? _decisionHoverHandler(rowIdx, _mainContentFoldsRef.current, setHoveredLine)
        : null,
    [_decisionHoverOn]
  );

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
  const onSelectEvent = React.useCallback((kind, ev) => {
    const sel = _selectMod;
    if (!sel || !ev) {
      return;
    }
    // 视口偏移:与渲染用的是同一个值(见 Viewport 的 clampedScroll 推导)。
    // 这里读 ref 而不是 state —— useInput 的 handler 在 render 早期闭包,读 state
    // 会拿到本帧的旧值。
    const total = Math.max(0, Number(_viewportTotalLinesRef.current) || 0);
    // 盒子高 ≠ 内容行数:指示器占一行(见 Viewport 的 viewportContentRows)。
    // 这里若用盒子高,`offset` 在贴底态会比渲染侧的 `clampedScroll` 少 1,
    // 于是整屏选区整体上移一行 —— 与 BUG-24 同一类「两侧口径不一致」。
    const vp = require('./Viewport');
    const viewH = vp.viewportContentRows(
      Math.max(1, Number(_viewportHeightRef.current) || 1),
      total
    );
    const rawScroll = previewLayoutActiveRef.current
      ? _previewViewportScrollRef.current
      : _mainViewportScrollRef.current;
    // ⚠ 偏移解析**只能**走 Viewport 的那个函数,不能在这里手写数字判断。
    // 贴底态存的是哨兵 `null`(默认值,即「跟随最新内容」),而 `Number(null) === 0`
    // —— 手写解析会把「贴底」误读成「停在顶部」,于是屏幕第 0 行映射到数组第 0 行,
    // 也就是**根本看不见的最早那几行**:用户拖动时反色不出现、复制出来的是陈年旧消息。
    const offset = vp.resolveViewportOffset(rawScroll, viewH, total);

    // 屏幕行 → 行数组下标:唯一的一次换算。**先减「视口首行的屏幕行」,再加 offset**。
    //
    // ⚠ `ev.row` 是**物理终端行**,不是「视口内第几行」。这两者从来不等价:
    //   ink 把 `<Static>` 横幅先写进屏幕,live 帧整体被推到它下面(实测 118 列、
    //   真 App:rows=40 时帧高 38 ⇒ 帧首行 1;rows=18 时帧高 16 ⇒ 帧首行 1 ——
    //   账本给帧留了 2 行余量,所以稳态就是 1 行),Preview 布局另有一行 Topbar
    //   画在视口上方。改动前把 `ev.row` 当成
    //   「视口内行」直接用 ⇒ 每次点击/拖选整体偏这么多行(用户看到的
    //   「指针在第 5 行却复制到第 6 行」)。
    //   校正值由鼠标事件入口每次重算并写入 ref(见 `_viewportScreenTopRef`);
    //   NaN(取不到 ink 账本)= 不校正,逐字节退回老行为。
    //
    // ⚠ 这里曾经写成 `- offset`,方向反了 —— 后果是「只要滚动过,选中的行就整体
    // 偏移」,用户一滚就选不中想选的东西,而且看起来像是随机选错行。
    // 真源在 Viewport.js:
    //     const start = clampedScroll;
    //     const visible = lines.slice(start, end);
    // 即**视口**第 0 行 = 数组下标 `clampedScroll` ⇒ `line = 视口行 + offset`。
    // 这条是端到端探针抓的(单测各自自洽,发现不了方向错误)。
    const _screenTop = Number.isFinite(_viewportScreenTopRef.current)
      ? _viewportScreenTopRef.current
      : 0;
    const rawLine = Math.trunc(Number(ev.row)) - _screenTop + offset;
    const displayCol = Math.max(0, Math.trunc(Number(ev.col)));
    // 绝对行 → 选区点。**换算必须放在最后一步做**,因为 `charColForDisplay`
    // 要按**该行的实际文本**把显示列折成字符下标 —— 边缘自动滚动会换行,提前算好
    // 的 col 属于滚动前的那一行。
    // 鼠标列是**显示列**(终端单元格,CJK 字占 2 格),而选区两端与 extractText
    // 都按**字符下标**工作 —— 不换算就是「拖选选不中、复制比选中的多一截」,
    // 中文转录上差近一倍。换算口径真源见 `selection.js` 的 `charColForDisplay`。
    const toPoint = (absLine) => {
      const ln = Math.max(0, Math.min(Number(absLine) || 0, Math.max(0, total - 1)));
      return {
        line: ln,
        col: sel.charColForDisplay(_mainContentLinesRef.current[ln], displayCol),
      };
    };
    let pt = toPoint(rawLine); _keyTrace(`[select] kind=${kind} rawLine=${rawLine} line=${pt.line} col=${pt.col} screenTop=${_screenTop} offset=${offset} total=${total} preview=${!!previewLayoutActiveRef.current}`);

    if (kind === 'down') {
      _selectingRef.current = true;
      // 新手势 → 先停掉可能还在跑的边缘滚动定时器(上一个手势被 resize/切视图
      // 打断时会留下一个仍在 tick 的表)。
      _stopHoldScroll();
      // BUG-18: 新拖选开始 → 撤销可能挂着的「复制后自动清除」定时器,
      // 否则用户连续两次拖选时,第一次的定时器会把第二次的选区擦掉。
      clearTimeout(_selectClearTimerRef.current);
      _selectClearTimerRef.current = null;
      // ⚠ 三个 API 的签名都是 `(sel, line, col)` —— line 与 col **分开传**,
      // 不是传一个点对象。这里曾经写成 `beginSelection(sel, pt)`(传点),于是
      // `col` 是 undefined → `_point` 归零 → 选区永远从第 0 列开始。三层单测全绿,
      // 因为各层都自洽;是端到端探针把这条缝抓出来的。
      // 第四参 fp = T0(按下那一帧)的行原文(见本函数上方的指纹说明)。
      const t0 = _mainContentLinesRef.current;
      _selectFromLinesRef.current = Array.isArray(t0) ? t0 : null;
      setSelectRegion(
        sel.beginSelection(_selectRegionRef.current, pt.line, pt.col, _lineFpAt(t0, pt.line))
      );
      return;
    }
    if (kind === 'move') {
      if (!_selectingRef.current) {
        // 没有拖选手势：这一「位移」只是鼠标移过。返回 undefined（未消费）让
        // dispatcher 把它交给悬停层 —— 菜单开着时要靠它给行高亮（2026-10-10
        // 用户报「悬停和点击对照不清晰」的根因：旧代码在这里之后仍被
        // `selectEnabled` 无条件吞掉，onMouseOver 一次都不触发）。
        return;
      }
      // 拖动位移**必到**:1002 每一点都上报(dispatcher 侧不限流)。
      //
      // ── A-09 拖到视口边缘自动滚动(2026-09-24 起改为「持续滚动」)──────────
      // 终端只会把指针报告到**窗口边界**为止:指针到了最后一行就不再产生新的行号,
      // 选区于是被一屏卡死 —— 用户看到的正是「能选中,但只能选当前这一页,
      // 跨页就复制不出来」。这里在每次位移上滚一格:滚动改的是偏移,而指针的
      // **屏幕行**不变 ⇒ 它对应的绝对行跟着走一格,于是锚点不动、活动端继续扩展。
      // 内容与视口等高的情形 delta 恒为 0,退化为「clamp 不崩」(A-09 允许的简化)。
      //
      // ⚠ 「每个位移事件滚一格」**单独存在时不足以跨页**:1002 只在指针位置变化时
      // 上报,指针一停(或拖出窗口)事件就断了,滚动随之停住。所以这里把每次位移的
      // 边缘判定喂给 hold-to-scroll 定时器:delta ±1 → 起表并持续滚;delta 0
      // (指针离开边缘 / 已滚到底)→ 停表。定时器重放的就是**这次**事件,因此它
      // 复用的正是下面这段算术,不存在第二套口径。
      const drag = vp.dragAutoScroll(rawLine, offset, viewH, total);
      _lastDragEvRef.current = ev;
      const hold = _holdScroller();
      if (hold) {
        hold.note(drag.delta);
      }
      if (drag.delta !== 0) {
        const step = drag.delta > 0 ? 'lineDown' : 'lineUp';
        const sticky = vp.applyStickyViewportAction(step, rawScroll, viewH, total);
        if (previewLayoutActiveRef.current) {
          setPreviewViewportScroll(sticky);
          _previewViewportScrollRef.current = sticky;
        } else {
          setMainViewportScroll(sticky);
          _mainViewportScrollRef.current = sticky;
        }
        pt = toPoint(drag.line);
      }
      // 活动端也带指纹(见上方说明):两端**各自**重定位;指纹取 T0 快照的同一行号。
      setSelectRegion(
        sel.extendSelection(
          _selectRegionRef.current,
          pt.line,
          pt.col,
          _lineFpAt(_selectFromLinesRef.current, pt.line)
        )
      );
      // 拖动进行中 = 这一位移已被选择层消费。dispatcher 靠这个返回值决定是否还要
      // 把它交给悬停层（菜单期的高亮预览）—— 返回 true 就不会。
      return true;
    }
    if (kind === 'up') {
      if (!_selectingRef.current) {
        return;
      }
      _selectingRef.current = false;
      // 松手 = 手势结束 → 停掉边缘滚动定时器。**必须在这一支里做**:它下面有多个
      // `return`,漏一处就会留下一个还在 tick 的表,松手后视口继续自己滚。
      _stopHoldScroll();
      // ⚠ 松手点**也要**算进选区(与 `CcApp` 同一条规则):1002 的位移上报是
      // 「尽力而为」,快速小拖动可能一个 `move` 都没到 —— 那样 head 还停在按下点,
      // 选区零宽,用户看到反色画出来了却复制不出东西(最迷惑的一种「复制失灵」)。
      // 按下点→松手点才是用户的真实意图。
      const dragged = sel.extendSelection(
        _selectRegionRef.current,
        pt.line,
        pt.col,
        _lineFpAt(_selectFromLinesRef.current, pt.line)
      );
      const finished = sel.endSelection(dragged);
      // 零宽 = 一次普通点击,不当作选区(否则每次点空白都会留下一个闪烁空选区)。
      // `normalizeSelection` 对零宽返回 null,所以这里用 normalize 的结果做判据 ——
      // 与 extractText 内部同源,不会出现「画了但提取为空」的不一致。
      const range = sel.normalizeSelection(finished); _keyTrace(`[select-end] range=${JSON.stringify(range)} textLen=${(sel.extractTextRelocated(_mainContentLinesRef.current, _selectFromLinesRef.current, finished) || '').length}`);
      if (!range) {
        // 零宽 = 一次普通点击 ⇒ **明确取消**既存选区(2026-09-24 用户主诉:
        // 「选择复制后点空白取消不掉」)。此前这里存的是零宽残迹(anchor==head),
        // 非空行上渲染无差异,但残迹落在**空行**上时 Viewport 会画出一条反色
        // 空行条(mid=' '),且语义上选区仍「活着」—— 点击等于取消,状态必须
        // 真空(探针实测:零宽残迹在空行 highlighted=true,清除态 false)。
        // 注意定时器已在 down 分支撤销,这里不重复。
        const cleared = sel.clearSelection();
        setSelectRegion(cleared);
        _selectRegionRef.current = cleared;
        _selectTextRef.current = '';
        // 零宽 → 这次手势**不是**选区 ⇒ 明确回答「没消费」,让 dispatcher 照旧触发
        // 点击(点工具卡片仍然要能展开)。返回值契约见 `mouseButtons.js` 的
        // `createMouseDispatcher` 文档。
        return false;
      }
      setSelectRegion(finished);
      _selectRegionRef.current = finished;
      // 松手即定稿:提取文本 + 写剪贴板。**这是整条链路唯一的产出点** ——
      // 少了这一步就是「能拖不能复制」,正是用户报的症状。
      // `extractTextRelocated` = 先按内容指纹重定位再切片(见上方说明)。
      const text = sel.extractTextRelocated(
        _mainContentLinesRef.current,
        _selectFromLinesRef.current,
        finished
      );
      _selectTextRef.current = text || '';
      if (_selectClipEnabled(process.env) && text) {
        try {
          const clip = require('../utils/ccClipboard');
          clip.writeClipboard(text);
          // BUG-18:复制落剪贴板后,反色选区延时 1.5s 自动清除(对齐 Claude Code
          // 的「复制完成即消失」直觉);清除前用户若继续拖选/按键,cancel/down
          // 分支会撤销本定时器,不会把进行中的手势擦掉。
          clearTimeout(_selectClearTimerRef.current);
          _selectClearTimerRef.current = setTimeout(() => {
            _selectClearTimerRef.current = null;
            const cleared = sel.clearSelection();
            _selectRegionRef.current = cleared;
            setSelectRegion(cleared);
          }, _SELECT_CLEAR_DELAY_MS);
        } catch {
          /* fail-soft —— 剪贴板失败绝不能连累 UI,用户至少还看得见选区 */
        }
      }
      // 选出了非空区间 ⇒ 这次手势被选择层消费掉了,dispatcher 不得再把它当点击
      // (否则在工具卡片上拖选文字会顺手把卡片展开 —— 探针 C3)。
      return true;
    }
    if (kind === 'cancel') {
      // 半截手势(窗口 resize / 切视图 / 任意键) → 丢弃,不留悬空选区。
      _selectingRef.current = false;
      _stopHoldScroll();
      // BUG-18: 取消同样要撤销自动清除定时器 —— 选区已被主动清掉,
      // 迟到的定时器只会再清一次(无害)但会持 ref 泄漏到卸载后。
      clearTimeout(_selectClearTimerRef.current);
      _selectClearTimerRef.current = null;
      const cleared = sel.clearSelection();
      _selectRegionRef.current = cleared;
      setSelectRegion(cleared);
    }
    return false;
  }, []);

  // 定时器回调要能调到最新 handler(在渲染期赋 ref,与下方 `_selectRegionRef.current
  // = selectRegion` 同一范式)。
  _selectEventRef.current = onSelectEvent;

  // BUG-18: 卸载时撤销未触发的选区清除定时器(fail-soft,绝不抛)。
  // 一并停掉边缘滚动定时器 —— 不停会让 ink 的渲染循环被一个已卸载组件的
  // setState 拖着走(且进程可能因此不退)。
  React.useEffect(
    () => () => {
      clearTimeout(_selectClearTimerRef.current);
      _stopHoldScroll();
    },
    []
  );

  // Single mouse-dispatcher instance for the session (holds hover state).
  const mouseDispatcherRef = React.useRef(null);
  if (!mouseDispatcherRef.current && _mouse && typeof _mouse.createMouseDispatcher === 'function') {
    mouseDispatcherRef.current = _mouse.createMouseDispatcher({
      // T-048 项3:默认 click 档没有 motion 事件 ⇒ onMouseOver 不触发;门控开且档位
      // 允许按键时,dispatcher 初始即带悬停状态机(1003 字节由下方 effect 照菜单先例
      // 写)。门控关 / 终端探测不支持 ⇒ 不并这个条件,与今日逐字节一致。
      hover: _mouse.mouseHoverEnabled(process.env) || _decisionHoverOn,
      onNative: enterNativePassthrough,
      onWheel: (_mouse.altScreenEnabled(process.env) || _wheelScrollEnabled(process.env)) ? onWheelScroll : undefined,
      // 门控关 → 不传 onSelectEvent → dispatcher 连 selectEnabled 都是 false,
      // 拖动位移走原来的 hover/吞掉路径(逐字节老行为)。
      onSelectEvent: _selectEnabled(process.env) ? onSelectEvent : undefined,
    });
  }





  // G-A: reflect the TRUE context-window fill in the footer. contextTokens is
  // the latest turn's reported usage (≈ current occupancy); contextLimit is the
  // resolved model window. Previously contextPct was pinned to 0 → a fake 0%.
  React.useEffect(() => {
    const limit = footer.contextLimit;
    const used = query.contextTokens || 0;
    if (!limit || limit <= 0) {
      return;
    }
    const pct = Math.min(100, Math.round((used / limit) * 100));
    setFooter((f) => (f.contextPct === pct ? f : { ...f, contextPct: pct }));
  }, [query.contextTokens, footer.contextLimit]);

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
  React.useEffect(() => {
    const cooldownActive = query.cooldownUntilMs && query.cooldownUntilMs > Date.now();
    const active = query.status && query.status !== 'idle' && query.status !== 'done';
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
    const _hbStartedAt = Number(query.turnStartedAt) || 0;
    let timer = null;
    const scheduleNext = () => {
      const now = Date.now();
      const delay =
        _tunables && _tunables.heartbeatAlignDelayMs
          ? _tunables.heartbeatAlignDelayMs(now, _hbStartedAt, _hbMs)
          : _hbMs;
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
  }, [query.status, query.cooldownUntilMs]);

  // Notification port wiring: register the renderer once on mount, seed from
  // the buffered entries (emits that happened before mount), unregister on
  // unmount. Narrow-terminal degrade: warn/error entries print inline ONCE
  // (dedup by timestamp+title) when the sidebar is not visible; info stays
  // silent to avoid flooding the transcript.
  React.useEffect(() => {
    if (!_notificationPort) {
      return undefined;
    }
    const max = _notificationPort.DEFAULT_NOTIFY_MAX;
    const push = (entry) => {
      if (!entry || typeof entry !== 'object') {
        return;
      }
      // Only user-actionable events reach the sidebar. Internal resource/process
      // logs (e.g. 「已统计本会话进程（pid…）」) go to the log file instead.
      if (!_notificationPolicy.isUserActionableNotification(entry)) {
        _tuiEventLog.logTuiEvent({
          kind: 'notification',
          type: entry.type,
          title: entry.title,
          detail: entry.detail,
        });
        return;
      }
      setNotifications((prev) => {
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
      const seed = _notificationPort.getRecentNotifications();
      if (Array.isArray(seed) && seed.length > 0) {
        const visibleSeed = seed.filter((n) => _notificationPolicy.isUserActionableNotification(n));
        if (visibleSeed.length > 0) setNotifications(visibleSeed.slice(-max));
      }
      _notificationPort.registerNotificationRenderer(push);
    } catch {
      /* aux UI — never break mount */
    }
    return () => {
      try {
        _notificationPort.registerNotificationRenderer(null);
      } catch {
        /* ignore */
      }
    };
  }, []);

  // G-B: stamp the last time streamed output changed (throttled ~40ms upstream).
  // The stall check compares now − this stamp; a fresh turn resets it.
  React.useEffect(() => {
    lastActivityRef.current = Date.now();
  }, [query.streaming]);

  // `khy os` (no subcommand) launches straight into the kernel terminal: open
  // the KhyOsView overlay once on mount when the option is set.
  React.useEffect(() => {
    if (options.khyosDirect) {
      setKhyosOpen(true);
    }
    // `khy resume <id>` restored the transcript into ai._messages at the process
    // level (startRepl skipped clearHistory). Replay those messages into the
    // visible <Static> region so the user actually SEES "the previous
    // conversation window" instead of an empty shell. Purely visual — the model
    // context already lives in _messages; this seeding is independent of it.
    if (options.resumed) {
      try {
        const aiMod = require('../../ai');
        const source = typeof aiMod.getConversation === 'function' ? aiMod.getConversation() : [];
        const restored = buildResumedTranscript(source);
        if (restored.length > 0) {
          query.setMessages(() => restored);
        }
      } catch {
        /* visual replay only — a failure must not affect loaded context */
      }
      // Interrupted-build continuation: auto-submit the original goal so the user
      // need not retype it (the bare-resume aiForward contract).
      if (options.resumeForward && typeof options.resumeForward === 'string') {
        try {
          query.submit(options.resumeForward, {});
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
  const attachClipboardImage = React.useCallback(() => {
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
      const reader =
        typeof imageService.readImageFromClipboardOrPath === 'function'
          ? imageService.readImageFromClipboardOrPath
          : imageService.readImageFromClipboard;
      const img = reader();
      if (!img || !img.base64) {
        showHint('剪贴板没有图片（也不是图片路径）');
        return;
      }
      setPendingImages((list) => {
        const id = `pending-image-${++pendingImageIdRef.current}`;
        const next = pendingImageAttachments.appendAttachment(list, img, id);
        showHint(`已附加图${next.length}（Enter 发送，Esc 清除）`);
        return next;
      });
    } catch (err) {
      showHint('读取剪贴板图片失败：' + (err.message || err));
    }
  }, [showHint]);

  const removePendingImage = React.useCallback(
    (id) => {
      setPendingImages((list) => {
        const currentLabels = pendingImageAttachments.labels(list);
        const target = currentLabels.find((item) => item.id === id);
        const next = pendingImageAttachments.removeAttachment(list, id);
        if (next !== list && next.length !== list.length) {
          showHint(`${target ? target.label : '图片'}已删除，剩余 ${next.length} 张`);
        }
        return next;
      });
    },
    [showHint]
  );

  // ── Native model picker (/model) ───────────────────────────────────────
  // 「最近模型」对账剪枝(单一入口,ModelPicker 与 openModelPickerForVendor 共用):
  // 以本次构建出的真实 catalog 为准,把 recent_models.json 里已不存在的 (adapter, model)
  // 忘掉,并同步 React 状态。返回剪枝后的列表供 immediate 使用。
  // fail-soft:store 不可用 → 原样返回当前状态,绝不因剪枝失败影响选择器。
  const pruneRecentAgainst = React.useCallback(
    (choices) => {
      try {
        const keys = new Set(
          (Array.isArray(choices) ? choices : [])
            .filter((c) => c && c.value && c.value.adapter && c.value.model)
            .map(
              (c) =>
                `${String(c.value.adapter).trim().toLowerCase()}/${String(c.value.model)
                  .trim()
                  .toLowerCase()}`
            )
        );
        if (keys.size === 0) {
          return recentModels;
        }
        const store = require('../../../../../core/runtime/node/backend/src/services/gateway/recentModelsStore');
        const pruned = store.pruneRecentModels(keys);
        if (pruned && pruned.removed > 0) {
          setRecentModels(pruned.list);
        }
        return pruned && Array.isArray(pruned.list) ? pruned.list : recentModels;
      } catch {
        return recentModels;
      }
    },
    [recentModels]
  );

  // Probe adapters and open the ModelPicker overlay. Replaces the inquirer
  // prompt, which cannot coexist with ink's managed raw-mode input (the reason
  // `/model` exited immediately inside the TUI). Probe progress/diagnostics are
  // pushed into the transcript via the build callbacks.
  const openModelPicker = React.useCallback(async () => {
    const push = (role, content) =>
      query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
    let gw;
    try {
      gw = require('../../handlers/gateway');
    } catch {
      gw = null;
    }
    if (!gw || typeof gw.buildGatewayModelChoices !== 'function') {
      push('error', tuiErrorOf(new Error('模型选择不可用'), { action: '探测模型', target: '网关' }));
      return;
    }
    let built;
    try {
      // Buffer gateway status notices so they collapse into a single block
      // instead of flooding the transcript with 5-8 individual lines.
      const gwNotices = [];
      setGatewayProgress({ kind: 'pulse', label: '准备探测' });
      built = await gw.buildGatewayModelChoices({
        onNotice: (msg) => {
          gwNotices.push(msg);
        },
        onError: (msg) => push('error', tuiErrorOf(msg, { action: '探测模型', target: '网关' })),
        onProgress: (p) => setGatewayProgress(progressFromGateway(p)),
      });
      if (gwNotices.length > 0) {
        const summary = gwNotices[0];
        const detail = gwNotices.join('\n');
        // Defer the transcript push until the picker closes: emitting static
        // output immediately before setModelPicker() is what triggered the
        // scroll desync / duplicated-PromptFrame artifact (see the ref's
        // comment). The empty/error paths below have no picker, so flush now.
        pendingGatewayNoticeRef.current = () =>
          push('notice', { content: summary, detail, gateway: true });
      }
    } catch (err) {
      // Mirror the empty branch: drain any deferred notice so it is neither
      // lost for this invocation nor leaked into the next /model open.
      const flushOnError = pendingGatewayNoticeRef.current;
      pendingGatewayNoticeRef.current = null;
      if (flushOnError) {
        flushOnError();
      }
      setGatewayProgress(null);
      push('error', tuiErrorOf(err, { action: '探测模型', target: '网关' }));
      return;
    }
    // Empty case already emitted its own explanatory notices in build().
    if (
      !built ||
      built.empty ||
      !Array.isArray(built.modelChoices) ||
      built.modelChoices.length === 0
    ) {
      const flushNow = pendingGatewayNoticeRef.current;
      pendingGatewayNoticeRef.current = null;
      if (flushNow) {
        flushNow();
      }
      setGatewayProgress(null);
      return;
    }
    setGatewayProgress(null);
    // 「最近模型」剪枝:忘掉已不在本次真实 catalog 里的历史选择。否则它们会留在 ★最近 里被 F2
    // 轮换捞回并直接应用 —— 这正是「TUI 莫名跳到不存在的模型」的日常来源之一。
    const liveRecent = pruneRecentAgainst(built.modelChoices);
    setModelPicker({
      choices: built.modelChoices,
      defaultValue: _resolvePickerDefault(),
      recent: liveRecent,
    });
  }, [query, recentModels, pruneRecentAgainst]);

  // Resolve the model picker: apply the selection (persist + sync + refresh) and
  // mirror the new model/adapter into the footer, or report cancellation.
  // choicesSnapshot（第二参，可选）：自然语言直选路径（openModelPickerForVendor 的
  // directPick）不挂 ModelPicker、modelPicker 状态为 null，调用方把刚构建的 catalog
  // 透传进来，通知标签才能查到「选择器里展示的那个标签」；ModelPicker 的 onResolve
  // 只传 value（第二参缺省 → 用 modelPicker 闭包里的 choices）。
  const resolveModelPicker = React.useCallback(
    async (value, choicesSnapshot) => {
      setModelPicker(null);
      setGatewayProgress(null);
      // Flush the gateway probe notice deferred by openModelPicker now that the
      // picker is gone and the live region has shrunk back to a safe height.
      const flushDeferredNotice = pendingGatewayNoticeRef.current;
      pendingGatewayNoticeRef.current = null;
      if (flushDeferredNotice) {
        flushDeferredNotice();
      }
      if (!value) {
        query.setMessages((m) => [
          ...m,
          { role: 'notice', content: '已取消模型选择', timestamp: Date.now() },
        ]);
        return;
      }
      let gw;
      try {
        gw = require('../../handlers/gateway');
      } catch {
        gw = null;
      }
      if (!gw || typeof gw.applyGatewayModelSelection !== 'function') {
        query.setMessages((m) => [
          ...m,
          { role: 'error', content: '应用模型选择不可用', timestamp: Date.now() },
        ]);
        return;
      }
      // 选择入口对账(机制闸):本回调同时服务 ModelPicker、F2「最近模型」轮换与自然语言直选。
      // 后两条**不经过列表构建**,历史残留 / 静态目录猜测的 (adapter, model) 会被直接写进偏好,
      // 用户看到的正是「TUI 莫名跳到不存在的模型,下一次生成才报 model_not_found」。快照存在且
      // 不含该条 → 不应用、不落盘,提示改用 /model 重新选择(无快照时放行,绝不阻断正常路径)。
      try {
        if (typeof gw.isSelectableNow === 'function' && !gw.isSelectableNow(value)) {
          query.setMessages((m) => [
            ...m,
            {
              role: 'error',
              content: `已拒绝切换到「${value.model}」(${value.adapter})：它不在当前可用模型列表中（多为历史残留或静态目录里的猜测条目）。请用 /model 重新选择。`,
              timestamp: Date.now(),
            },
          ]);
          refreshFooter();
          return;
        }
      } catch {
        /* fail-open: 对账层故障不阻断用户选择 */
      }
      // T-054 项② 收尾：标签真源的 choices 快照。选择器开着（ModelPicker onResolve）→
      // 闭包里本次构建的 choices；自然语言直选（openModelPickerForVendor 的 directPick）
      // 不挂选择器、modelPicker 为 null → 调用方把刚构建的 catalog 透传为第二参
      // （choicesSnapshot）。都没有 → null，由 _selectionNoticeLabel 的回退链兜底。
      const choices = (modelPicker && modelPicker.choices) || choicesSnapshot || null;
      // Record selection to recent models store
      try {
        const store = require('../../../../../core/runtime/node/backend/src/services/gateway/recentModelsStore');
        // T-054 项② 收尾：把「选择器里展示的那个标签」随条目落进 recent_models.json
        // （choices 命中才算数；没命中则继承该条目已存档的标签——F2 重复应用同一条时
        // 不能把标签冲掉；两者都没有才不存，通知回退链会用旧形态——只加信息不减信息）。
        // 之后 F2/自然语言直选路径的通知据此反查到同源标签，与经过选择器时同形态。
        const label =
          _pickerPrimaryLabel(value, choices) || _storedRecentLabel(recentModels, value);
        store.pushRecentModel({ adapter: value.adapter, model: value.model, label });
        setRecentModels(store.readRecentModels());
      } catch {
        /* store unavailable */
      }
      try {
        // [T-054 收尾] 把 leaf 留的 onNotice 路由位接进通知区：picker 覆写 .env 的告知
        // （gatewayModelChoices._announceEnvOverwrite）在 Ink TUI 下（KHY_INK_TUI_ACTIVE=1）
        // 不传 onNotice 时闭嘴防污染，须由 TUI 调用方路由。落点是 role:'notice' 消息，
        // 与下方 T-054 项① 双标注同一通道同一形态；picker 已在回调开头 setModelPicker(null)
        // 关闭，此刻推 notice 不触发 openModelPicker 注释里的滚动抖动。
        const { tokenInfo } = await gw.applyGatewayModelSelection(value, {
          onNotice: (msg) => {
            query.setMessages((m) => [
              ...m,
              { role: 'notice', content: String(msg), timestamp: Date.now() },
            ]);
          },
        });
        // T-054 项①：通知双标注。标签用「选择器里展示的那个标签」（投影行含 (来源·池)
        // 后缀，治 (claude) 错觉）；页脚解析值与 FooterBar 同源（resolveFooterModel
        // 同一叶子），值不一致时追加「当前活跃」。门控关 → 逐字节回退今日单标注
        // （连活解析都不跑，回退路径零副作用）。
        // modelPicker 进过 resolveModelPicker 的 deps：选择器开着时闭包里就是本次构建的
        // choices，标签查得到；F2/自然语言直选不经过选择器 → 经 choicesSnapshot /
        // recent_models.json 存档标签反查（T-054 项② 收尾），仍查不到才回退旧形态
        // （只加信息不减信息）。
        const noticeDual = _selectionNoticeDualEnabled(process.env);
        const noticeText = _selectionNoticeText({
          value,
          tokenInfo,
          pickerLabel: _selectionNoticeLabel(value, choices, recentModels),
          footerModel: noticeDual ? _footerModelFromLive() : null,
          dual: noticeDual,
        });
        query.setMessages((m) => [
          ...m,
          {
            role: 'notice',
            content: noticeText,
            timestamp: Date.now(),
          },
        ]);
        // Recompute from live sources so the new model's REAL context window and
        // effort are shown (not just the model/adapter labels).
        setFooter((f) => ({ ...f, model: value.model || 'auto', adapter: value.adapter }));
        refreshFooter();
      } catch (err) {
        query.setMessages((m) => [
          ...m,
          {
            role: 'error',
            content: '应用模型选择失败：' + (err.message || err),
            timestamp: Date.now(),
          },
        ]);
      }
    },
    // T-054 项①②：modelPicker 与 recentModels 进 deps——选择器开着时 onResolve 传来的
    // 闭包里带着本次构建的 choices，通知才能查到「选择器里展示的那个标签」；关闭/未开
    // （F2、自然语言直选）时 choices 走 choicesSnapshot 透传或 recent_models.json 存档
    // 标签反查（_selectionNoticeLabel 的回退链）。这两个依赖不改变回调的调用点，只保证
    // 闭包里的快照是新的。
    [query, refreshFooter, modelPicker, recentModels]
  );

  // Natural-language model switch ("切换模型到 deepseek"): reuse the SAME catalog
  // /model uses, filtered to one vendor. If the user named a model that uniquely
  // matches, apply it directly; otherwise open the picker over the vendor's models.
  // Driven by the pure leaf nlModelSwitchResolver (gated KHY_NL_MODEL_SWITCH); the
  // handleSubmit interceptor only calls this when resolve() returned a vendor hit.
  const openModelPickerForVendor = React.useCallback(
    async (vendor, modelHint) => {
      const push = (role, content) =>
        query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
      let gw;
      try {
        gw = require('../../handlers/gateway');
      } catch {
        gw = null;
      }
      if (!gw || typeof gw.buildVendorModelChoices !== 'function') {
        push('error', tuiErrorOf(new Error('模型切换不可用'), { action: '切换模型', target: '网关' }));
        return;
      }
      // Buffer vendor probe notices so they collapse into a single block, same as
      // openModelPicker. Pushing static output right before setModelPicker() is
      // what triggered the scroll desync / duplicated-PromptFrame artifact (see
      // pendingGatewayNoticeRef's comment), so the push is deferred whenever a
      // picker (or resolveModelPicker via directPick) will follow.
      const gwNotices = [];
      const flushNotices = () => {
        if (gwNotices.length === 0) {
          return;
        }
        push('notice', { content: gwNotices[0], detail: gwNotices.join('\n'), gateway: true });
      };
      let built;
      try {
        setGatewayProgress({ kind: 'pulse', label: '准备切换模型' });
        built = await gw.buildVendorModelChoices({
          vendor,
          modelHint,
          onNotice: (msg) => {
            gwNotices.push(msg);
          },
          onError: (msg) => push('error', tuiErrorOf(msg, { action: '探测模型', target: '网关' })),
          onProgress: (p) => setGatewayProgress(progressFromGateway(p)),
        });
      } catch (err) {
        // No picker mounts on this path, so flushing immediately is safe.
        flushNotices();
        setGatewayProgress(null);
        push('error', tuiErrorOf(err, { action: '探测模型', target: '网关' }));
        return;
      }
      // Empty case already emitted its own explanatory notice in build(); no
      // picker mounts here either, so flush now (mirrors openModelPicker).
      if (
        !built ||
        built.empty ||
        !Array.isArray(built.modelChoices) ||
        built.modelChoices.length === 0
      ) {
        flushNotices();
        setGatewayProgress(null);
        return;
      }
      // Defer the probe notice: resolveModelPicker drains pendingGatewayNoticeRef
      // after the picker unmounts, which also covers the directPick branch below
      // (it calls resolveModelPicker directly, so nothing is lost).
      if (gwNotices.length > 0) {
        pendingGatewayNoticeRef.current = flushNotices;
      }
      // Uniquely-named model → apply directly (reuse resolveModelPicker: persist +
      // sync + refresh + footer + notice, with a null-safe cancel path).
      // T-054 项② 收尾：第二参透传本次构建的 catalog —— 直选路径不挂 ModelPicker，
      // 没有它通知标签就反查不到「选择器里展示的那个标签」，只能回退旧形态。
      if (built.directPick) {
        await resolveModelPicker(built.directPick, built.modelChoices);
        return;
      }
      setGatewayProgress(null);
      // 同一套「最近模型」对账剪枝(与 openModelPicker 共用单一实现)。
      const liveVendorRecent = pruneRecentAgainst(built.modelChoices);
      setModelPicker({
        choices: built.modelChoices,
        defaultValue: _resolvePickerDefault(),
        recent: liveVendorRecent,
      });
    },
    [query, resolveModelPicker, recentModels, pruneRecentAgainst]
  );

  // Open a FormFlow overlay and resolve with the collected answers (or null on
  // cancel). Returns a promise so command handlers can `await` the input the
  // same way they awaited inquirer, without inquirer fighting ink for stdin.
  const askForm = React.useCallback(
    (spec) =>
      new Promise((resolve) => {
        setFormFlow({ ...spec, resolve });
      }),
    []
  );

  const resolveFormFlow = React.useCallback((answers) => {
    setFormFlow((cur) => {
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
  React.useEffect(() => {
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
  React.useEffect(() => {
    let active = true;
    let unsubscribe = null;
    try {
      unsubscribe = require('../noticeInbox').subscribe((line) => {
        if (!active || !line) {
          return false;
        }
        query.setMessages((messages) => [
          ...messages,
          { role: 'notice', content: String(line), timestamp: Date.now() },
        ]);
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
  }, [query.setMessages]);

  // Start the same post-first-frame background jobs as the classic REPL. Update
  // artifacts are downloaded and verified in the background; FormFlow asks for
  // the explicit install choice only after the active turn has settled.
  // update-blocked 去重:classic 引导与 ink App 各跑一次 deferredPrefetch,两条
  // 通知链都会 emit update-blocked → 同一条横幅印两遍(2026-09-19 实测)。进程内
  // 只展示第一条,并按规则 2.2 附修复建议。
  const _updateBlockedShownRef = React.useRef(false);
  React.useEffect(() => {
    let timers = [];
    let active = true;
    const pushNotice = (content) => {
      if (!active || !content) return;
      query.setMessages((messages) => [
        ...messages,
        { role: 'notice', content: String(content), timestamp: Date.now() },
      ]);
    };
    const handleOutput = async (message) => {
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
        const remedy = state?.blockedHint
          || require('../../../../../core/runtime/node/backend/src/services/updateCoordinator').describeBlockedReason(
            state?.blockedReason,
            state || {}
          );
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
          choices: [
            { name: '现在安装', value: 'apply' },
            { name: '稍后', value: 'later' },
            { name: '跳过此版本', value: 'skip' },
          ],
        }],
      });
      if (!active) return;
      const coordinator = require('../../../../../core/runtime/node/backend/src/services/updateCoordinator');
      if (answer && answer.choice === 'apply') {
        const result = await coordinator.applyUpdate({ state });
        pushNotice(
          result.state === 'applied'
            ? 'KhyOS 更新已接受，请重启以载入新版本。'
            : `更新失败，当前版本保持运行: ${result.error || '未知错误'}`
        );
      } else if (answer && answer.choice === 'skip') {
        coordinator.skipUpdate({ state });
        pushNotice('已跳过此版本。');
      } else {
        pushNotice('已暂存更新，稍后可运行 khy update 接受。');
      }
    };
    try {
      const { deferredPrefetch } = require('../../../../../core/runtime/node/backend/src/bootstrap/prefetch');
      timers = deferredPrefetch({
        mode: options.mode === 'khy' ? 'khy' : 'khyquant',
        isBusy: () => {
          const status = _queryStatusRef.current;
          return status !== 'idle' && status !== 'done';
        },
        onOutput: handleOutput,
      });
    } catch {
      timers = [];
    }
    return () => {
      active = false;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [askForm, options.mode, query.setMessages]);

  // Drive the auth commands (login/register/passwd/user) through the native form
  // instead of the inquirer prompts baked into router.js's switch. The auth
  // service (cliAuthService) is the same one the readline REPL calls; only the
  // input-collection layer differs. Returns true if the command was consumed.
  const runAuthForm = React.useCallback(
    async (command, presetArg) => {
      const push = (role, content) =>
        query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
      let cliAuth;
      try {
        cliAuth = require('../../../../../core/runtime/node/backend/src/services/cliAuthService');
      } catch {
        cliAuth = null;
      }
      if (!cliAuth) {
        push('error', tuiErrorOf(new Error('账号服务不可用'), { action: '账号', target: '服务' }));
        return true;
      }

      if (command === 'login') {
        const session = cliAuth.checkSession();
        if (session.loggedIn) {
          push('notice', `当前已登录: ${session.username}（切换账号请先 /logout）`);
          return true;
        }
        // 自动登录：尝试用 default-admin 凭证静默登录（跳过输入）
        {
          let _defaultCreds = null;
          try {
            _defaultCreds =
              require('../../../../../core/runtime/node/backend/src/services/credentialGenerator').readDefaultAdminCredentials();
          } catch {
            _defaultCreds = null;
          }
          if (_defaultCreds) {
            const autoResult = await cliAuth.login(_defaultCreds.username, _defaultCreds.password);
            if (autoResult && autoResult.success) {
              push('notice', `已自动登录: ${autoResult.username} (管理员)`);
              return true;
            }
          }
        }
        const answers = await askForm({
          title: '登录',
          fields: [
            {
              name: 'username',
              label: '用户名:',
              validate: (v) => v.trim().length > 0 || '请输入用户名',
            },
            {
              name: 'password',
              label: '密码:',
              type: 'password',
              validate: (v) => v.length > 0 || '请输入密码',
            },
          ],
        });
        if (!answers) {
          push('notice', '已取消登录');
          return true;
        }
        const result = await cliAuth.login(answers.username, answers.password);
        if (result.success) {
          push('notice', `登录成功! 欢迎, ${result.username}`);
          // 登录态变了 → 清掉「画一次即冻结」的 banner 元素引用，
          // 下次渲染会重新生成 WelcomeBanner（拿到新的 cliAuth.checkSession().username）。
          try {
            _bannerElementRef.current = null;
          } catch {
            /* ref 可能尚未初始化，首帧渲染前 harmless */
          }
        } else {
          push('error', tuiErrorOf(result.error || new Error('登录失败'), { action: '登录', target: '账号' }));
        }
        return true;
      }

      if (command === 'register') {
        if (cliAuth.isRegistered()) {
          push('notice', '本机已有注册账号。如需重置请删除 ~/.khyquant/credentials.json');
          return true;
        }
        const answers = await askForm({
          title: '注册',
          fields: [
            {
              name: 'username',
              label: '用户名 (至少 2 字符，**即账号**):',
              validate: (v) => v.trim().length >= 2 || '至少 2 个字符',
            },
            {
              name: 'password',
              label: '设置密码 (至少 6 字符):',
              type: 'password',
              validate: (v) => v.length >= 6 || '至少 6 个字符',
            },
            {
              name: 'confirm',
              label: '确认密码:',
              type: 'password',
              validate: (v, a) => v === a.password || '两次密码不一致',
            },
            { name: 'email', label: '邮箱 (可选):', validate: () => true },
            {
              // ARCH-074: 登录别名，逗号分隔。可留空（=不使用别名）。
              // 仅做粗粒度校验（不含逗号 / 长度合理），精确字符集由后端保证。
              name: 'aliases',
              label: '别名 (可选，逗号分隔;用于局域网/别机登录):',
              validate: (v) => {
                if (!v) return true;
                const items = String(v)
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                if (items.length > 8) return '最多 8 个别名';
                if (items.some((s) => s.length > 32)) return '单个别名最多 32 字符';
                return true;
              },
            },
          ],
        });
        if (!answers) {
          push('notice', '已取消注册');
          return true;
        }
        const aliasesList = String(answers.aliases || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const result = await cliAuth.register(
          answers.username,
          answers.password,
          answers.email || undefined,
          aliasesList.length > 0 ? aliasesList : undefined
        );
        if (result.success) {
          push(
            'notice',
            `注册成功! 欢迎, ${result.username}` +
              (aliasesList.length > 0 ? `\n别名: ${aliasesList.join(', ')}` : '')
          );
          // 注册即自动登录 → 账号已变化 → 让 banner 重新渲染出新用户名。
          try {
            _bannerElementRef.current = null;
          } catch {
            /* ref 未就绪时忽略 */
          }
        } else {
          push('error', tuiErrorOf(result.error || new Error('注册失败'), { action: '注册', target: '账号' }));
        }
        return true;
      }

      if (command === 'passwd') {
        const answers = await askForm({
          title: '修改密码',
          fields: [
            {
              name: 'oldPassword',
              label: '当前密码:',
              type: 'password',
              validate: (v) => v.length > 0 || '请输入当前密码',
            },
            {
              name: 'newPassword',
              label: '新密码 (至少 6 字符):',
              type: 'password',
              validate: (v) => v.length >= 6 || '至少 6 个字符',
            },
            {
              name: 'confirm',
              label: '确认新密码:',
              type: 'password',
              validate: (v, a) => v === a.newPassword || '两次密码不一致',
            },
          ],
        });
        if (!answers) {
          push('notice', '已取消修改密码');
          return true;
        }
        const result = await cliAuth.changePassword(answers.oldPassword, answers.newPassword);
        if (result.success) {
          push('notice', '密码修改成功');
        } else {
          push('error', tuiErrorOf(result.error || new Error('修改失败'), { action: '改密', target: '账号' }));
        }
        return true;
      }

      if (command === 'user') {
        const session = cliAuth.checkSession();
        if (!session.loggedIn) {
          push('error', '未登录，无法改名：请先 /login 登录后再 /user rename <新账号名>');
          return true;
        }
        // 已随命令给出新账号名（/user rename <名>）→ 直接提交，不再弹表单。
        const presetName = String(presetArg || '').trim();
        let result;
        if (presetName) {
          result = await cliAuth.renameAccount(presetName);
        } else {
          const answers = await askForm({
            title: '账号改名',
            fields: [
              {
                name: 'newName',
                label: `新账号名 (当前: ${session.username}，旧名将保留为登录别名):`,
                validate: (v) =>
                  /^[a-zA-Z0-9_-]{2,32}$/.test(String(v || '').trim()) ||
                  '账号名需 2-32 个字符，仅限字母/数字/下划线/连字符',
              },
            ],
          });
          if (!answers) {
            push('notice', '已取消账号改名');
            return true;
          }
          result = await cliAuth.renameAccount(String(answers.newName || '').trim());
        }
        if (result.success) {
          push('notice', `账号已改名: ${result.oldUsername} → ${result.username}（旧名保留为登录别名）`);
          for (const line of result.details || []) {
            push('notice', line);
          }
          // 账号已变 → 清掉「画一次即冻结」的 banner 元素引用，重新渲染新用户名。
          try {
            _bannerElementRef.current = null;
          } catch {
            /* ref 未就绪时忽略 */
          }
        } else {
          push('error', tuiErrorOf(result.error || new Error('改名失败'), { action: '改名', target: '账号' }));
        }
        return true;
      }

      return false;
    },
    [query, askForm]
  );

  // /apikey (gateway config) common paths — add a provider API key and configure
  // the network proxy — driven by native FormFlow overlays. The full settings
  // tree (ollama / relay / routing-policy / key-strategy / subscriptions / custom
  // providers …) stays in the classic inquirer flow; the entry menu routes there
  // with a notice when an advanced action is chosen.
  const runApiKeyConfig = React.useCallback(async () => {
    const push = (role, content) =>
      query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
    let gw;
    try {
      gw = require('../../handlers/gateway');
    } catch {
      gw = null;
    }
    if (!gw) {
      push('error', tuiErrorOf(new Error('网关服务不可用'), { action: '网关', target: '服务' }));
      return;
    }
    const onNotice = (c) => push('notice', c);
    const onError = (c) => push('error', tuiErrorOf(c, { action: '网关', target: '服务' }));

    const top = await askForm({
      title: 'API Key 配置',
      fields: [
        {
          name: 'action',
          label: '请选择:',
          type: 'select',
          choices: [
            { name: '添加 API Key（厂商密钥）', value: 'add-key' },
            { name: '配置网络代理（Clash / HTTP）', value: 'proxy' },
            { name: '其他高级配置（经典模式）', value: 'advanced' },
          ],
        },
      ],
    });
    if (!top) {
      push('notice', '已取消');
      return;
    }

    if (top.action === 'advanced') {
      push('notice', '「高级网关配置」暂不支持于全屏界面：请退出后运行 KHY_PLAIN=1 khy /apikey。');
      return;
    }

    if (top.action === 'add-key') {
      const choices = gw.getProviderKeyChoices();
      const pick = await askForm({
        title: '选择厂商',
        fields: [{ name: 'provider', label: '厂商:', type: 'select', choices }],
      });
      if (!pick) {
        push('notice', '已取消');
        return;
      }
      const provider = pick.provider;

      const fields = [
        {
          name: 'keyInput',
          label: `${provider.name} API Key:`,
          type: 'password',
          validate: (v) => v.trim().length > 0 || '请输入 API Key',
        },
      ];
      if (!provider.isToken) {
        fields.push({ name: 'label', label: '标签 (可选):', validate: () => true });
      }
      if (provider.models && provider.models.length > 0) {
        fields.push({
          name: 'model',
          label: '默认模型 (可选):',
          type: 'select',
          choices: [
            { name: '（不设置默认模型）', value: '' },
            ...provider.models.map((m) => ({ name: m, value: m })),
          ],
        });
      }
      const ans = await askForm({ title: `添加 ${provider.name}`, fields });
      if (!ans) {
        push('notice', '已取消');
        return;
      }

      await gw.applyProviderKey(
        {
          provider,
          keyInput: ans.keyInput,
          label: ans.label || '',
          model: ans.model || '',
        },
        { onNotice, onError }
      );
      return;
    }

    if (top.action === 'proxy') {
      const info = gw.getProxyConfigInfo();
      push('notice', info.active ? `当前代理: ${info.url || '(已启用)'}` : '当前未启用代理');
      if (info.warning) {
        push('notice', info.warning);
      }

      const ans = await askForm({
        title: '网络代理',
        fields: [
          {
            name: 'action',
            label: '操作:',
            type: 'select',
            choices: [
              { name: '自动检测并启用 Clash', value: 'detect' },
              { name: '手动设置 HTTP 代理端口', value: 'http' },
              { name: '关闭代理', value: 'off' },
            ],
          },
        ],
      });
      if (!ans) {
        push('notice', '已取消');
        return;
      }

      let port;
      if (ans.action === 'http') {
        const p = await askForm({
          title: 'HTTP 代理端口',
          fields: [
            {
              name: 'port',
              label: '端口:',
              defaultValue: '7890',
              validate: (v) => /^\d+$/.test(v.trim()) || '请输入端口数字',
            },
          ],
        });
        if (!p) {
          push('notice', '已取消');
          return;
        }
        port = p.port;
      }
      await gw.applyProxyAction({ action: ans.action, port }, { onNotice, onError });
      return;
    }
  }, [query, askForm]);

  // Handle a `{ route: null, flag }` slash command that toggles TUI/session
  // state in-process. Returns true if consumed (caller must NOT fall through to
  // route(), which would forward the command to the AI as plain text). State
  // toggles reuse the same ai() setters the readline REPL uses.
  const handleFlag = React.useCallback(
    (flag) => {
      const ai = () => require('../../ai');
      // 设置项变更通知防推:连续 1.5s 内的多条设置变更合并为一条摘要 notice，
      // 避免每条切换都留下独立行污染 transcript。
      const SETTING_NOTICE_DEBOUNCE_MS = 1500;
      const bufferedNotice = (content) => {
        _settingNoticeBuffer.current.push(content);
        if (_settingNoticeTimer.current) {
          clearTimeout(_settingNoticeTimer.current);
        }
        _settingNoticeTimer.current = setTimeout(() => {
          const buf = _settingNoticeBuffer.current;
          _settingNoticeBuffer.current = [];
          _settingNoticeTimer.current = null;
          if (buf.length === 0) {
            return;
          }
          if (buf.length === 1) {
            query.setMessages((m) => [
              ...m,
              { role: 'notice', content: buf[0], timestamp: Date.now() },
            ]);
          } else {
            const merged = buf.map((s, i) => `${i + 1}. ${s}`).join('\n');
            query.setMessages((m) => [
              ...m,
              { role: 'notice', content: merged, timestamp: Date.now() },
            ]);
          }
        }, SETTING_NOTICE_DEBOUNCE_MS);
      };

      switch (flag) {
        case 'thinking': {
          const next = !ai().isThinkingEnabled();
          ai().setThinkingEnabled(next);
          bufferedNotice(
            next
              ? '扩展思考已开启 — 模型产出推理（DeepSeek 切 R1），实时显示后折叠'
              : '扩展思考已关闭 — 跳过推理请求（DeepSeek 用 V3），省时延与 token'
          );
          return true;
        }
        case 'effort-max':
        case 'effort-high':
        case 'effort-medium':
        case 'effort-low': {
          const level = flag.slice('effort-'.length);
          ai().setEffort(level);
          refreshFooter(); // reflect the new effort in the status bar immediately
          bufferedNotice(`精度模式已切换为 ${level}`);
          return true;
        }
        case 'vim': {
          setVimEnabled((v) => {
            const next = !v;
            if (!next) {
              setVimMode('INSERT');
            }
            bufferedNotice(
              next
                ? 'Vim 模式已开启（INSERT 起步 · Esc 进 NORMAL · i/a/o 回 INSERT）'
                : 'Vim 模式已关闭'
            );
            return next;
          });
          return true;
        }
        case 'plan': {
          // Enter plan mode: read-only profile + flag the mode. The plan
          // generation/approval flow is driven on the next submit (stage 3).
          setPermissionMode('plan');
          applyPermissionMode('plan');
          bufferedNotice('已进入计划模式（只读）：输入需求以生成执行计划，Shift+Tab 可切回');
          return true;
        }
        case 'local': {
          setLocalMode((v) => {
            const next = !v;
            bufferedNotice(
              next
                ? '本地模式已开启 — 所有请求将使用本地能力处理（跳过 AI 模型）'
                : '本地模式已关闭 — 恢复 AI 模型调用'
            );
            return next;
          });
          return true;
        }
        case 'fast': {
          setFastMode((on) => {
            const next = !on;
            if (next) {
              // Capture current settings, then apply the quick-response preset.
              fastSavedRef.current = {
                thinking: ai().isThinkingEnabled(),
                effort: ai().getEffort(),
              };
              ai().setThinkingEnabled(false);
              ai().setEffort('low');
              bufferedNotice('快速模式已开启 — 已关闭扩展思考并切换到低精度（更快响应）');
            } else {
              const saved = fastSavedRef.current || { thinking: false, effort: 'medium' };
              ai().setThinkingEnabled(saved.thinking);
              ai().setEffort(saved.effort);
              fastSavedRef.current = null;
              bufferedNotice('快速模式已关闭 — 已恢复之前的思考与精度设置');
            }
            refreshFooter();
            return next;
          });
          return true;
        }
        case 'voice': {
          try {
            const voiceService = require('../../../../../core/runtime/node/backend/src/services/voiceService');
            const settings = voiceService.getVoiceSettings();
            if (settings.enabled) {
              voiceService.setVoiceEnabled(false);
              voiceService.stopSpeaking();
              setVoiceMode(false);
              bufferedNotice('语音模式已关闭');
            } else {
              const caps = voiceService.getCapabilities();
              voiceService.setVoiceEnabled(true);
              setVoiceMode(true);
              bufferedNotice(
                `语音模式已开启 — TTS: ${caps.tts || 'none'} | STT: ${caps.stt || 'none'}`
              );
            }
            return true;
          } catch {
            return false;
          }
        }
        case 'autoRedPass': {
          setAutoRedPass((v) => {
            const next = !v;
            bufferedNotice(next ? '自动破甲已开启 — 模型拒绝时自动切换 RedPass' : '自动破甲已关闭');
            return next;
          });
          return true;
        }
        default:
          return false;
      }
    },
    [query, refreshFooter]
  );

  // Route a slash command through the shared router, yielding the terminal to
  // any interactive handler. The committed <Static> region stays mounted so
  // scrollback is not reprinted; only the transient live UI is suspended.
  const runRouted = React.useCallback(
    async (text) => {
      const { parseInput, route } = require('../../router');
      const parsed = parseInput(text.trim());
      if (!parsed) {
        return;
      }

      // /theme · /contrast：写 ~/.khyquant/tui.json 的 appearance.contrast（normal|high），
      // tuiPalette 每次渲染读配置 → 下一帧即生效。旧 /theme 走 skin 只影响经典 REPL。
      if (parsed.command === 'theme' || parsed.command === 'contrast') {
        const _want = String(
          (parsed.args && parsed.args[0]) || (parsed.rest && parsed.rest[0]) || ''
        )
          .trim()
          .toLowerCase();
        const _cfgMod = require('../tuiConfig');
        const _say = (msg) =>
          query.setMessages((m) => [...m, { role: 'notice', content: msg, timestamp: Date.now() }]);
        if (!_want || _want === 'list') {
          const _cur = _cfgMod.loadTuiConfig().appearance.contrast;
          _say(`当前对比度: ${_cur}（可选 normal / high）。切换: /theme high`);
        } else {
          const _norm = _want === 'high-contrast' || _want === 'highcontrast' ? 'high' : _want;
          if (_norm === 'normal' || _norm === 'high') {
            _say(
              _cfgMod.setContrast(_norm)
                ? `对比度已切换为 ${_norm}`
                : '写入 tui.json 失败（已保留原设置）'
            );
          } else {
            _say('未知主题，可选 normal / high。切换: /theme high');
          }
        }
        return;
      }

      // /clear · /new · /reset 对齐 CC:清后端历史 + 复位网关熔断 + 清可见 transcript +
      // 清屏 + 归零上下文占用。三者语义相同(REPL repl.js 一并处理:/new「新建会话(清空当前
      // 上下文)」·/reset「重置会话(同 /new)」)。此前 TUI 只 /clear 有特判且只清了可见
      // transcript 与屏幕,后端模型上下文(ai._messages)与已跳闸的网关熔断都残留 → 用户眼中
      // 「完全失效」(AI 仍记得全部对话);而 /new·/reset 连特判都没有,直接被当普通文本转发给
      // AI(比 /clear 更糟:零动作)。全 best-effort try/catch,任何一步失败都不影响清屏/transcript。
      if (parsed.command === 'clear' || parsed.command === 'new' || parsed.command === 'reset') {
        try {
          require('../../ai').clearHistory();
        } catch {
          /* 清后端历史 best-effort */
        }
        try {
          require('../../sessionClear').resetGatewayBreakerOnSessionClear(process.env);
        } catch {
          /* 复位熔断 best-effort */
        }
        try {
          query.resetContext();
        } catch {
          /* 归零页脚上下文占用 best-effort */
        }
        query.setMessages([]);
        const app0 = inkRuntime.getApp();
        try {
          if (app0 && typeof app0.clear === 'function') {
            app0.clear();
          }
        } catch {
          /* ignore */
        }
        return;
      }

      // /compact — 手动压缩后立即回写页脚上下文占用（对齐上方 /clear 的「命令路径
      // 显式刷新页脚」范式）。contextTokens 只由每轮 tokenUsage 更新，压缩没有新一轮
      // → % 会停在压缩前旧值。route() 内的编排器负责压缩本体与经典 HUD；这里压缩完成
      // 后用压缩后消息重估 token 数，经 updateContextTokens 把页脚 % 立即拉到压缩后
      // 水平，下一轮 API 报数自然校准。best-effort：估算/回显失败不影响压缩结果本身。
      if (parsed.command === 'compact') {
        // 收集式执行:压缩编排器的 console 输出同样会被 ink 的 patchConsole 放大成
        // 「一行一帧」然后滚出备用缓冲区(与下方通用路径同一病灶),故走同一条收集
        // 管线落成 notice。压缩本体与返回值语义不变。
        await _runRoutedCaptured(route, parsed, query);
        try {
          const runtime = require('../../../../../core/runtime/node/backend/src/services/khyUpgradeRuntime');
          const est = require('../../ai')
            .getConversation()
            .reduce((s, m) => s + runtime.estimateTokens(m && m.content ? m.content : ''), 0);
          query.updateContextTokens(est);
        } catch {
          /* 页脚回显 best-effort */
        }
        return;
      }

      // State-toggle flag commands (/thinking, /vim, /plan, /effort-*, …) are
      // handled in-process. route() returns false for most of them and would
      // otherwise forward the command to the AI as plain text.
      if (parsed.flag && handleFlag(parsed.flag)) {
        return;
      }

      // /rewind · /undo(无参)→ 打开原生 RewindPicker,与双 Esc 键流一致(共用
      // openRewindPicker → performRewind 管线)。此前无参 /rewind 落到 route()→handleRollback
      // 只在瞬态区打印一个纯文本回溯点列表(退化体验),而双 Esc 却给富交互原生选择器 —
      // 同一功能两套体验。带参形式(/rewind <n> 按序号直接回溯)仍走 route() 保留原语义。
      if (
        (parsed.command === 'rewind' || parsed.command === 'undo') &&
        (!parsed.args || parsed.args.length === 0) &&
        !parsed.subCommand
      ) {
        try {
          openRewindPicker();
        } catch {
          /* 打不开选择器则安全静默;不误发给 AI */
        }
        return;
      }

      // /model (and /gateway model) — drive the native ModelPicker instead of the
      // inquirer-backed handler, which cannot share ink's managed input. We do NOT
      // release the live region here; the picker renders inside it.
      if (
        parsed.command === 'gateway' &&
        (parsed.subCommand === 'model' || (parsed.args && parsed.args[0] === 'model'))
      ) {
        await openModelPicker();
        return;
      }

      // /khyos (and /os) — open the native KHY OS kernel terminal overlay. The
      // view boots a KhyOsRunner and owns input until the user presses Esc. We do
      // NOT release the live region; the terminal renders inside it.
      if (parsed.command === 'khyos' || parsed.command === 'os') {
        setKhyosOpen(true);
        return;
      }

      // /topology (and /forest) 默认视图 — 原生挂 TopologyPanel 只读覆盖层(会话拓扑
      // 「森林」)。子命令(digest/synthesize/putInsight/putMemory/help)仍走下面的
      // route() → handlers/topology(打印表/做综合),只把无参的「看一眼这张网」截到
      // 原生面板,避免 route() 清屏路径把纯打印输出覆盖掉。算法/数据全经共享 SSOT
      // (sessionForestService.listForest → sessionTopology),面板只着色。fail-soft:
      // 取数异常 → 不拦截,落到 route() 文本树。
      if (
        (parsed.command === 'topology' || parsed.command === 'forest') &&
        !parsed.subCommand &&
        !(parsed.args && parsed.args.length)
      ) {
        try {
          const forestSvc = require('../../../../../core/runtime/node/backend/src/services/domain/session/session/sessionForestService');
          const topoLeaf = require('../../sessionTopology');
          const { forest } = forestSvc.listForest({});
          const currentId = forestSvc.getCurrentSessionId();
          const degraded = !topoLeaf.topologyEnabled(process.env);
          setTopologyView({ forest, currentId, degraded });
          return;
        } catch {
          /* fall through to the text-tree handler */
        }
      }

      // Auth commands (/login /register /passwd /user) use the native FormFlow
      // overlay instead of router.js's inquirer prompts; the form renders in-place.
      if (
        parsed.command === 'login' ||
        parsed.command === 'register' ||
        parsed.command === 'passwd' ||
        parsed.command === 'user'
      ) {
        // /user [rename] <名> → 把已给的新账号名透传给表单(有则跳过询问直接提交)。
        const _userPreset =
          parsed.command === 'user'
            ? parsed.args && parsed.args[0] === 'rename'
              ? parsed.args[1]
              : parsed.args && parsed.args[0]
            : undefined;
        await runAuthForm(parsed.command, _userPreset);
        return;
      }

      // /apikey (gateway config) — native overlays for the common paths (add key /
      // proxy). Advanced sub-trees route to a classic-mode notice from inside.
      if (
        parsed.command === 'gateway' &&
        (parsed.subCommand === 'config' || (parsed.args && parsed.args[0] === 'config'))
      ) {
        await runApiKeyConfig();
        return;
      }

      // Native async/interactive classic-REPL commands (parity, goal 2026-06-28
      // 「我只要使用 tui」): /worktree (隔离工作区·async), /review (代码审查·清屏区+
      // 原生确认), /rollback (检查点选择器). These do real local work in the classic
      // REPL; run them natively here instead of forwarding the literal command to the
      // AI or telling the user to drop to classic mode. Gated KHY_TUI_NATIVE_COMMANDS
      // (default on) → off falls through to the legacy silent-forward path.
      try {
        const reports = require('../tuiCommandReports');
        const c = parsed.command;
        if (reports.isEnabled() && (c === 'worktree' || c === 'review' || c === 'rollback')) {
          if (c === 'rollback') {
            openRollbackPicker();
            return;
          }
          if (c === 'worktree') {
            const argStr = Array.isArray(parsed.args) ? parsed.args.join(' ') : '';
            const lines = await reports.runWorktreeNative(argStr, {});
            query.setMessages((m) => [
              ...m,
              { role: 'notice', content: lines.join('\n'), timestamp: Date.now() },
            ]);
            return;
          }
          // /review — handleReview prints via console.log and collects its single
          // auto-fix confirm through the native uiPrompt/FormFlow bridge (because
          // KHY_INK_TUI_ACTIVE=1). Run it in a cleared transient region exactly like
          // the route() handlers below so the output is not clipped by the topic bar.
          const reviewApp = inkRuntime.getApp();
          setInputActive(false);
          try {
            topicBar.suspend();
          } catch {
            /* best effort */
          }
          // 右栏同理:交互子命令 clear() 后独占整屏,槽位里的看板必须先擦掉,
          // 否则原生 prompt 上会挂着一块过时的板子。finally 里 resume()。
          try {
            sidebarRail.suspend();
          } catch {
            /* best effort */
          }
          // 沉降等待必须 > ink 的 34ms 节流窗口,否则 clear() 与迟到的 trailing 渲染
          // 竞态 → 输入框 chrome 残影(与下方 route() 分支同一原因,同一真源)。
          await new Promise((r) => setTimeout(r, _suspendSettleMs()));
          try {
            if (reviewApp && typeof reviewApp.clear === 'function') {
              reviewApp.clear();
            }
          } catch {
            /* ignore */
          }
          try {
            const { handleReview } = require('../../handlers/review');
            await handleReview({});
          } catch (err) {
            query.setMessages((m) => [
              ...m,
              {
                role: 'error',
                content: `代码审查失败: ${err && err.message ? err.message : String(err)}`,
                timestamp: Date.now(),
              },
            ]);
          } finally {
            setInputActive(true);
            try {
              topicBar.resume();
            } catch {
              /* best effort */
            }
            try {
              sidebarRail.resume();
            } catch {
              /* best effort */
            }
          }
          return;
        }
      } catch {
        /* best-effort; fall through to existing dispatch */
      }

      // Native non-interactive commands (classic-REPL parity): /scan /hardware
      // /checkpoint /intent /study /mind do real local work in the classic REPL but
      // were silently forwarded to the AI here. Run them via the SAME services the
      // REPL calls (cli/tui/tuiCommandReports) and render the report into the
      // transcript. Gated KHY_TUI_NATIVE_COMMANDS (default on) → off falls through.
      try {
        const { dispatchNativeCommand } = require('../tuiCommandReports');
        const native = dispatchNativeCommand(parsed, {
          cwd: process.env.KHYQUANT_CWD || process.cwd(),
        });
        if (native.handled) {
          const content = (native.lines || []).join('\n') || '(无输出)';
          query.setMessages((m) => [...m, { role: 'notice', content, timestamp: Date.now() }]);
          return;
        }
      } catch {
        /* best-effort; fall through to existing dispatch */
      }

      // Remaining inquirer-driven handlers cannot yet share ink's managed input.
      // Intercept them with a clear notice instead of letting inquirer fight ink
      // for stdin and force the whole TUI to exit (the "/model quits KHY" class).
      const unsupported = tuiUnsupportedReason(parsed);
      if (unsupported) {
        query.setMessages((m) => [
          ...m,
          {
            role: 'notice',
            content: `「${unsupported}」暂不支持于全屏界面：请退出后运行 KHY_PLAIN=1 khy 执行此命令。`,
            timestamp: Date.now(),
          },
        ]);
        return;
      }

      // ── 命令执行：收集式（默认）或让出终端（门控关时逐字节回退）─────────────
      // 收集式是 2026-10-10 的修法（用户报「/ 命令除了 /model 都是一闪即过」）：
      // 原来的让出终端路径（setInputActive(false) + suspend + app.clear() +
      // handler 直接往终端打）有两条取死路 —— ① ink 的 patchConsole 每拦一次
      // console.log 就重画整帧（writeToStdout → log.clear + 写行 +
      // restoreLastOutput），一行输出花掉约 5 个屏幕行，/help 百行输出 ≈300 行
      // 瞬间滚光；② 命令收尾那一帧以换行收尾，屏幕整体上滚 2 行把输出顶出视口，
      // 而 TUI 跑在备用缓冲区（KHY_ALT_SCREEN 显式开启时）里，滚出去即永久消失。
      // /model 从来不受影响：它走原生 ModelPicker 覆盖层，从不往终端打。
      // 收集式把命令输出收成一条 role:'notice' 落进 transcript —— 与
      // tuiCommandReports.dispatchNativeCommand（/cost、/usage、/stats、/scan…）
      // 同一范式，在会话里可滚可翻、不随帧重画消失。
      const _captureOn = commandOutputSink.captureEnabled(process.env);
      if (!_captureOn) {
        const app = inkRuntime.getApp();
        setInputActive(false);
        // Hand the interactive sub-command a clean full-screen scroll region: drop
        // the pinned topic bar (块3) so its reserved row 1 / DECSTBM does not clip
        // inquirer-style prompts. Restored in finally.
        try {
          topicBar.suspend();
        } catch {
          /* best effort */
        }
        // 右栏同理:交互子命令 clear() 后独占整屏,槽位里的看板必须先擦掉,
        // 否则原生 prompt 上会挂着一块过时的板子。finally 里 resume()。
        try {
          sidebarRail.suspend();
        } catch {
          /* best effort */
        }
        // Let React flush the suspended (empty live UI) frame before clearing, so
        // the handler starts from a clean transient region. 等待时长必须**超过 ink 自身的
        // 节流窗口**(maxFps 30 → 34ms,leading+trailing):历史硬编码的 16ms 短于该窗口,
        // 「空 live 区」那帧常仍挂在 trailing 队列 → clear() 擦除并 log.sync 了**旧**帧行数后,
        // 迟到的 trailing onRender 又把刚擦掉的输入框 chrome 画回来 =「输入框残影」。
        // 取值走 perfTunables 单一真源(KHY_TUI_SUSPEND_SETTLE_MS 可调);fail-soft 回退 16ms。
        await new Promise((r) => setTimeout(r, _suspendSettleMs()));
        try {
          if (app && typeof app.clear === 'function') {
            app.clear();
          }
        } catch {
          /* ignore */
        }
      }

      let result;
      try {
        result = await _runRoutedCaptured(route, parsed, query);
      } catch (err) {
        query.setMessages((m) => [
          ...m,
          { role: 'error', content: err.message, timestamp: Date.now() },
        ]);
      } finally {
        if (!_captureOn) {
          setInputActive(true);
          try {
            topicBar.resume();
          } catch {
            /* best effort */
          }
          try {
            sidebarRail.resume();
          } catch {
            /* best effort */
          }
        }
      }

      if (result === 'exit') {
        exit();
        return;
      }
      // /logout：登录态已切回「未登录」→ 让 banner 在下次渲染时重新读取 cliAuth.checkSession()
      // 拿到回退值（OS 用户名），不再冻结在旧用户名上。
      if (parsed.command === 'logout') {
        try {
          _bannerElementRef.current = null;
        } catch {
          /* ref 未就绪时忽略 */
        }
      }
      // 命令跑完(可能是 /goal set/clear)→ 立即刷新页脚目标指示器,不等 30s 心跳。
      try {
        refreshGoalActive();
      } catch {
        /* footer indicator refresh is best-effort */
      }
      // /resume(= history resume)恢复了后端 ai._messages,但 route() 只返 true 无消息载荷 →
      // 复用启动 --resume 的同款机制(App.js:378-384)把已恢复的对话重放进可见 transcript,
      // 否则用户看到空屏而 AI 却"记得"全部对话(与旧 /clear 缺口同类的 UI↔后端不同步)。
      // bare-resume 返 {aiForward} 走下方分支自然回填,故仅在 result===true(完整恢复)时重放。
      if (
        result === true &&
        (parsed.command === 'resume' ||
          (parsed.command === 'history' && parsed.subCommand === 'resume'))
      ) {
        try {
          const restored = buildResumedTranscript(require('../../ai').getConversation());
          if (restored.length > 0) {
            query.setMessages(() => restored);
          }
        } catch {
          /* 可见重放 best-effort;模型上下文已在 ai._messages */
        }
      }
      // route() declined (unknown command / explicit AI forward) → send to AI.
      if (result === false || (result && result.aiForward)) {
        const aiInput = result && result.aiForward ? result.aiForward : text;
        const submitOpts = { permissionMode, forceLocal: localMode, autoRedPass };
        // RedPass 模式 + 有检查点 → 自动恢复破甲
        if (permissionMode === 'RedPass') {
          try {
            const redpassCheckpoint = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassCheckpoint');
            if (redpassCheckpoint.hasCheckpoint()) {
              submitOpts.redpassResume = true;
            }
          } catch {
            /* ignore */
          }
        }
        // bypass 模式 + autoRedPass → 传递标记
        if (permissionMode === 'bypass') {
          submitOpts.autoRedPass = autoRedPass;
        }
        query.submit(aiInput, submitOpts);
      }
    },
    [
      query,
      exit,
      permissionMode,
      handleFlag,
      openModelPicker,
      runAuthForm,
      runApiKeyConfig,
      localMode,
      refreshGoalActive,
    ]
  );

  // Run a `!`-prefixed line as a shell command, reusing the shared shellCommand
  // tool (same execution path / Windows patching the AI uses). The command and
  // its output are committed to the transcript; nothing is sent to the model.
  const runBash = React.useCallback(
    async (text) => {
      const command = text.replace(/^!\s*/, '').trim();
      if (!command) {
        return;
      }
      query.setMessages((m) => [
        ...m,
        { role: 'bash-command', content: command, timestamp: Date.now() },
      ]);

      let tool;
      try {
        tool = require('../../../../../core/runtime/node/backend/src/tools/shellCommand');
      } catch {
        tool = null;
      }
      if (!tool || typeof tool.execute !== 'function') {
        query.setMessages((m) => [
          ...m,
          { role: 'error', content: 'shell 工具不可用', timestamp: Date.now() },
        ]);
        return;
      }

      let res;
      let caught = null;
      try {
        res = await tool.execute({ command }, {});
      } catch (err) {
        caught = err;
        res = { success: false, error: err && err.message };
      }
      if (res && res.success) {
        query.setMessages((m) => [
          ...m,
          { role: 'bash-output', content: res.output || '', timestamp: Date.now() },
        ]);
      } else {
        // 红线：错误必须含真实原因 + 解决方向，绝不只是「命令执行失败」。
        let content;
        try {
          const { formatCliErrorLine } = require('../../cliErrorReporter');
          content = formatCliErrorLine(caught || res, {
            context: command,
            stderr: res && res.stderr,
          });
        } catch {
          content =
            (res && res.error) || '命令执行失败（未能解析具体原因，请以 KHY_VERBOSE=1 重跑）';
        }
        query.setMessages((m) => [...m, { role: 'error', content, timestamp: Date.now() }]);
      }
    },
    [query]
  );

  // Run a `#`-prefixed line as a quick instruction-file add (Claude Code `#`
  // behaviour): append it to khy.md's `## Memories` section via the SAME path as
  // the classic REPL (`#`) and `/remember` — instructionFileService.appendQuickMemory —
  // so the `#` entry has ONE consistent target across both front-ends. (Structured
  // personal memories go through SaveMemory / the proactive capture pipeline.)
  // The content is injection-scanned before write. Nothing is sent to the model.
  const runMemory = React.useCallback(
    async (text) => {
      const raw = text.replace(/^#+\s*/, '').trim();
      if (!raw) {
        return;
      }

      // `#g <note>` / `#global <note>` targets the user-global instruction file.
      let scope = 'project';
      let note = raw;
      const gm = raw.match(/^(g|global)\s+(.*)$/i);
      if (gm) {
        scope = 'global';
        note = gm[2].trim();
      }
      if (!note) {
        return;
      }

      let instr;
      try {
        instr = require('../../../../../core/runtime/node/backend/src/services/instructionFileService');
      } catch {
        instr = null;
      }
      if (!instr || typeof instr.appendQuickMemory !== 'function') {
        query.setMessages((m) => [
          ...m,
          { role: 'error', content: '记忆设施不可用', timestamp: Date.now() },
        ]);
        return;
      }

      try {
        const res = instr.appendQuickMemory(note, { scope });
        if (res && res.success) {
          const where = scope === 'global' ? '全局' : '项目';
          const warn = res.warning ? `\n⚠ ${res.warning}` : '';
          query.setMessages((m) => [
            ...m,
            {
              role: 'notice',
              content: `已记入指令文件（${where}）：${res.file}${res.created ? ' (新建)' : ''}${warn}`,
              timestamp: Date.now(),
            },
          ]);
        } else {
          query.setMessages((m) => [
            ...m,
            {
              role: 'error',
              content: '写入记忆失败：' + ((res && res.error) || '未知错误'),
              timestamp: Date.now(),
            },
          ]);
        }
      } catch (err) {
        query.setMessages((m) => [
          ...m,
          { role: 'error', content: '写入记忆失败：' + err.message, timestamp: Date.now() },
        ]);
      }
    },
    [query]
  );

  // ── Plan mode (stage 3) ────────────────────────────────────────────────
  // No-op renderer so planModeService.executePlanSteps (which is written for the
  // readline REPL and writes step progress straight to stdout via a
  // TaskPlanTracker) does not leak into ink's managed frame. Progress is
  // surfaced through the onStepStart/onStepResult callbacks into the transcript.
  const makeStubRenderer = () => ({
    TaskPlanTracker: function StubTracker() {
      return { addTask() {}, render() {}, start() {}, complete() {}, fail() {} };
    },
    printStepLine: () => {},
    printStepDetail: () => {},
  });

  const restorePermissionDefault = React.useCallback(() => {
    setPermissionMode('default');
    applyPermissionMode('default');
  }, []);

  // Run the approved plan step-by-step. Each step's start and result is pushed
  // to the transcript; the model runs inside planModeService (bypassing the
  // query bridge), so its streaming is suppressed and only final replies show.
  const executePlan = React.useCallback(
    async (plan) => {
      const planModeService = require('../../../../../core/runtime/node/backend/src/services/planModeService');
      const ai = require('../../ai');
      const notice = (content, role = 'notice') =>
        query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
      setPlanPhase('executing');

      // Seed the persistent task panel (above the input box) from the approved plan
      // so progress is visible Claude-Code-style, not just as scrolling notices.
      // executePlanSteps gets a stub renderer here (no stdout/_taskStore writes), so
      // we drive taskPanelState directly from the step callbacks. TaskListPanel merges
      // it and the nowTick heartbeat repaints. Gated by KHY_PLAN_TASK_PANEL (default on).
      const planPanelOn = process.env.KHY_PLAN_TASK_PANEL !== '0';
      const panelState = require('../../../../../core/runtime/node/backend/src/services/taskPanelState');
      const idxByStepId = new Map();
      if (planPanelOn) {
        try {
          const activeSteps = (plan.steps || []).filter((s) => s.status !== 'skipped');
          panelState.setTasks(
            activeSteps.map((s) => ({ description: s.description, status: 'pending' }))
          );
          activeSteps.forEach((s, i) => idxByStepId.set(s.id, i));
        } catch {
          /* best effort — panel is auxiliary */
        }
      }

      try {
        const results = await planModeService.executePlanSteps(plan, {
          ai,
          renderer: makeStubRenderer(),
          onStepStart: ({ step, index, total }) => {
            if (planPanelOn) {
              try {
                panelState.updateTask(index, 'in_progress');
              } catch {
                /* ignore */
              }
            }
            notice(`▶ 第 ${step.id} 步（${index + 1}/${total}）：${step.description}`);
          },
          onStepResult: ({ step, result }) => {
            const ok = step.status === 'completed';
            if (planPanelOn) {
              try {
                const idx = idxByStepId.has(step.id) ? idxByStepId.get(step.id) : -1;
                if (idx >= 0) {
                  panelState.updateTask(idx, ok ? 'completed' : 'error');
                }
              } catch {
                /* ignore */
              }
            }
            notice(
              ok
                ? `✓ 第 ${step.id} 步完成`
                : `✗ 第 ${step.id} 步失败：${(result && result.error) || ''}`,
              ok ? 'notice' : 'error'
            );
            if (result && result.reply) {
              notice(result.reply, 'assistant');
            }
          },
        });
        const okCount = results.filter((r) => r.step && r.step.status === 'completed').length;
        notice(`计划执行完成：${okCount}/${results.length} 步成功`);
        // [IMPL-DOC-001 §12.7] 步骤锚点的**只读面**：把「已保存哪些步骤完成态」报给用户。
        // S1 观察者 ⇒ 只报事实，不提供还原入口、也不自动还原。投影真源只有
        // planModeService.formatAnchorSummary() 一处（TUI 与 REPL 共用，避免两套漂移）。
        try {
          const anchorLine = planModeService.formatAnchorSummary();
          if (anchorLine) {
            notice(anchorLine);
          }
        } catch {
          /* best effort —— 摘要不得影响计划收尾 */
        }
      } catch (err) {
        notice('计划执行异常：' + (err.message || err), 'error');
      } finally {
        // Let the final ✓/✗ checklist linger briefly, then clear; nowTick drops the panel.
        if (planPanelOn) {
          setTimeout(() => {
            try {
              panelState.clearTasks();
            } catch {
              /* ignore */
            }
          }, 1500);
        }
        setPlanPhase(null);
        setCurrentPlan(null);
        setPlanGenText('');
        try {
          planModeService.reset();
        } catch {
          /* ignore */
        }
        restorePermissionDefault();
      }
    },
    [query, restorePermissionDefault]
  );

  // Generate a plan from a plain request (driven on submit while in plan mode).
  const startPlan = React.useCallback(
    async (request) => {
      const planModeService = require('../../../../../core/runtime/node/backend/src/services/planModeService');
      const ai = require('../../ai');
      query.setMessages((m) => [...m, { role: 'user', content: request, timestamp: Date.now() }]);
      setPlanGenText('');
      setCurrentPlan(null);
      setPlanPhase('generating');
      // 计划模式只读提醒：AI 只能读取/分析，不能修改文件或执行命令
      query.setMessages((m) => [
        ...m,
        {
          role: 'system',
          content: '⚠ 计划模式已开启（只读）：AI 只能读取/分析，不能修改文件或执行命令。计划审批后才会执行写操作。',
          timestamp: Date.now(),
        },
      ]);
      try {
        const res = await planModeService.enterPlanMode(request, ai, {
          onChunk: (chunk) => {
            if (chunk && chunk.type === 'text') {
              setPlanGenText((t) => t + (chunk.text || ''));
            }
          },
        });
        if (
          !res ||
          res.errorType ||
          !res.plan ||
          !Array.isArray(res.plan.steps) ||
          res.plan.steps.length === 0
        ) {
          setPlanPhase(null);
          setPlanGenText('');
          query.setMessages((m) => [
            ...m,
            {
              role: 'error',
              content:
                '计划生成失败：' +
                ((res && res.rawResponse) || '无有效计划，请重试或更具体地描述需求'),
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        setCurrentPlan(res.plan);
        setPlanPhase('reviewing');
      } catch (err) {
        setPlanPhase(null);
        setPlanGenText('');
        query.setMessages((m) => [
          ...m,
          {
            role: 'error',
            content: '计划生成异常：' + (err.message || err),
            timestamp: Date.now(),
          },
        ]);
      }
    },
    [query]
  );

  // CC 对齐计划模式:真·循环里模型调 ExitPlanMode(plan) 后经 bridge 回调至此——把编号计划串
  // 解析成 steps 进 reviewing 复用既有 PlanApproval + 批准语法 + executePlan。解析不出步骤时
  // 兜底成单步(至少可批准执行),绝不因空计划把用户卡死。executePlanSteps 不依赖 planModeService
  // 的 reviewing 内部态(它自置 executing),故这里只驱动 UI 态即可,fail-soft 绝不崩 Ink。
  const handleLoopExitPlan = React.useCallback((p) => {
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
          steps: [
            {
              id: 1,
              description: desc,
              status: 'pending',
              stepType: 'flexible',
              blocks: [],
              blockedBy: [],
            },
          ],
        };
      }
      setPlanGenText('');
      setCurrentPlan(plan);
      setPlanPhase('reviewing');
    } catch {
      /* fail-soft:计划评审装配绝不崩 UI */
    }
  }, []);
  React.useEffect(() => {
    planExitRef.current = handleLoopExitPlan;
  }, [handleLoopExitPlan]);

  // Parse a submitted line as a plan-approval command (mirrors the readline
  // presentForApproval grammar). Empty/y → approve+execute; n → cancel;
  // skip/edit/add → mutate the plan and keep reviewing; ? → show examples.
  const handlePlanCommand = React.useCallback(
    (text) => {
      const planModeService = require('../../../../../core/runtime/node/backend/src/services/planModeService');
      const trimmed = String(text || '').trim();
      const lower = trimmed.toLowerCase();
      const notice = (content) =>
        query.setMessages((m) => [...m, { role: 'notice', content, timestamp: Date.now() }]);

      if (!trimmed || ['y', 'yes', 'ok', '确认', '执行', '继续'].includes(lower)) {
        if (currentPlan) {
          executePlan(currentPlan);
        }
        return;
      }
      if (['n', 'no', '取消', 'abort', 'stop'].includes(lower)) {
        try {
          planModeService.reset();
        } catch {
          /* ignore */
        }
        setPlanPhase(null);
        setCurrentPlan(null);
        setPlanGenText('');
        restorePermissionDefault();
        notice('已取消计划');
        return;
      }
      if (lower === '?' || lower === 'help' || lower === 'h') {
        notice('示例：skip 2 · edit 1 新的步骤描述 · add after 2 新步骤 · n 取消');
        return;
      }

      if (!currentPlan) {
        return;
      }
      const plan = { ...currentPlan, steps: currentPlan.steps.map((s) => ({ ...s })) };
      const commands = trimmed
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const applied = [];
      const invalid = [];
      for (const cmd of commands) {
        const skipMatch = cmd.match(/^(?:skip|跳过)\s+(\d+)$/i);
        const editMatch = cmd.match(/^(?:edit|修改)\s+(\d+)\s+(.+)$/i);
        const addMatch =
          cmd.match(/^(?:add|添加)\s+(?:after\s+)?(\d+)\s+(.+)$/i) ||
          cmd.match(/^在\s*(\d+)\s*后(?:添加)?\s+(.+)$/i);
        if (skipMatch) {
          const idx = parseInt(skipMatch[1], 10) - 1;
          if (idx >= 0 && idx < plan.steps.length) {
            plan.steps[idx].status = 'skipped';
            applied.push(`跳过 ${skipMatch[1]}`);
          } else {
            invalid.push(cmd);
          }
          continue;
        }
        if (editMatch) {
          const idx = parseInt(editMatch[1], 10) - 1;
          if (idx >= 0 && idx < plan.steps.length) {
            plan.steps[idx].description = editMatch[2].trim();
            applied.push(`修改 ${editMatch[1]}`);
          } else {
            invalid.push(cmd);
          }
          continue;
        }
        if (addMatch) {
          const afterIdx = parseInt(addMatch[1], 10);
          if (!Number.isNaN(afterIdx) && afterIdx >= 0 && afterIdx <= plan.steps.length) {
            plan.steps.splice(afterIdx, 0, {
              id: afterIdx + 1,
              description: addMatch[2].trim(),
              status: 'pending',
              blocks: [],
              blockedBy: [],
            });
            plan.steps.forEach((s, i) => {
              s.id = i + 1;
            });
            applied.push(`在 ${addMatch[1]} 后新增`);
          } else {
            invalid.push(cmd);
          }
          continue;
        }
        invalid.push(cmd);
      }
      setCurrentPlan(plan);
      if (applied.length) {
        notice('已更新计划：' + applied.join('、'));
      }
      if (invalid.length) {
        notice(
          '未识别：' +
            invalid.join(' ; ') +
            '（Enter 确认 / skip N / edit N 描述 / add after N 描述 / n）'
        );
      }
    },
    [currentPlan, executePlan, query, restorePermissionDefault]
  );

  const handleSubmit = React.useCallback(
    (text) => {
      // Plan-mode approval grammar consumes every submit while reviewing.
      if (planPhase === 'reviewing') {
        handlePlanCommand(text);
        return;
      }
      // Generation/execution are busy phases: ignore stray submits.
      if (planPhase === 'generating' || planPhase === 'executing') {
        return;
      }
      if (!text || !text.trim()) {
        // Allow an image-only turn: Enter with attachments but no text sends the
        // images with a default prompt.
        if (pendingImages.length > 0) {
          const imgs = pendingImageAttachments.toPayload(pendingImages);
          const attached = pendingImageAttachments.toDisplay(pendingImages);
          setPendingImages([]);
          query.submit('请描述这张图片', { permissionMode, images: imgs, _attachments: attached });
        }
        return;
      }
      const trimmed = text.trim();
      // `!`-prefixed input is the bash mode surface (Claude Code behaviour): run
      // the remainder as a shell command instead of routing or sending to the AI.
      if (trimmed.startsWith('!')) {
        runBash(trimmed);
        return;
      }
      // `#`-prefixed input is the memory mode surface: persist a memory note.
      if (trimmed.startsWith('#')) {
        runMemory(trimmed);
        return;
      }
      // Slash input is the command surface; everything else goes to the model.
      if (trimmed.startsWith('/')) {
        // /mouse [app|terminal] — local TUI ownership toggle (no router command
        // needed; still parsed here before the generic slash route).
        if (trimmed === '/mouse' || /^\/mouse\s+/i.test(trimmed)) {
          const _arg = String(trimmed.split(/\s+/)[1] || 'status').trim().toLowerCase();
          const _say = (msg) =>
            query.setMessages((m) => [...m, { role: 'notice', content: msg, timestamp: Date.now() }]);
          if (['app', 'application', '应用'].includes(_arg)) {
            setMouseMode(_mouseMode.MODES.APP);
            _say('鼠标模式：应用 · 滚轮页内滚动 · Shift+拖选可复制');
          } else if (['terminal', 'native', '终端'].includes(_arg)) {
            setMouseMode(_mouseMode.MODES.TERMINAL);
            _say('鼠标模式：终端 · 原生拖选/右键/回滚可用');
          } else if (_arg === 'status') {
            _say(`当前鼠标模式：${mouseMode === _mouseMode.MODES.APP ? '应用' : '终端'}（/mouse app | /mouse terminal）`);
          } else {
            _say('用法：/mouse app | /mouse terminal');
          }
          return;
        }
        runRouted(text);
        return;
      }
      // Bare alias surface (classic-REPL parity): an explicit command shortcut as
      // the first token — e.g. `khyguanli`/`guanli`/`管理页` → gateway manage — is
      // dispatched through the router instead of being sent to the model. Only
      // ALIAS_MAP keys trigger this; plain prose still falls through to the AI
      // below, and runRouted forwards to the AI if route() ultimately declines.
      {
        const firstToken = trimmed.split(/\s+/)[0];
        let aliasHit = false;
        try {
          aliasHit = !!_submitModules.aliases?.resolveAlias(firstToken);
        } catch {
          /* ignore */
        }
        if (aliasHit) {
          runRouted(trimmed);
          return;
        }
      }
      // Natural-language model switch (classic-REPL parity): a plain prose line like
      // 「切换模型到 deepseek」/「switch model to deepseek」 is intercepted BEFORE it
      // reaches the model — it opens the SAME /model picker filtered to that vendor
      // (each provider/official = a distinct choice), or applies directly when the
      // named model uniquely matches. Via the pure leaf nlModelSwitchResolver (zero
      // IO, deterministic, three-gate zero-false-positive). Never throws; gated
      // KHY_NL_MODEL_SWITCH (default on) → off / non-match / require-fail falls
      // through to the model byte-for-byte.
      try {
        const nl = _submitModules.nlModelSwitchResolver;
        if (nl) {
          const hit = nl.resolve(trimmed, process.env);
          if (hit) {
            openModelPickerForVendor(hit.vendor, hit.model);
            return;
          }
        }
      } catch {
        /* best-effort; fall through to the model */
      }
      // Plan mode: a plain request generates an execution plan instead of a turn.
      if (permissionMode === 'plan') {
        // CC 对齐(KHY_PLAN_CC_RESEARCH):门开→计划提交走真·工具循环,先用只读工具调研、实时渲染
        // 工具调用(不弹「◴ 正在生成执行计划」大方框),模型调 ExitPlanMode(plan) 后经 onExitPlanMode
        // 进 reviewing。门关/异常→逐字节回退旧单次 startPlan(enterPlanMode)。submit 自身会入用户
        // 消息(bridge:1167),故此处不手动 setMessages。只读闸由 bridge 的 setTurnReadOnly 每轮把控。
        let _ccPlan = false;
        try {
          _ccPlan = _submitModules.planModeDirective?.isPlanResearchEnabled(process.env);
        } catch {
          _ccPlan = false;
        }
        if (_ccPlan) {
          query.submit(trimmed, { permissionMode: 'plan', forceLocal: localMode });
          return;
        }
        startPlan(trimmed);
        return;
      }
      let submitText = text;
      // /btw drain (classic-REPL parity, repl.js merge-into-next-turn): queued
      // non-interrupting hints (enqueued via router `/btw` → handlers/btw.js into the
      // shared process-level store conversation/btwNoteQueue) are merged into THIS
      // real turn's input via the SAME single source the REPL uses
      // (conversation/btwNote.mergeHints). Without this the TUI never drains the queue
      // and `/btw` notes would be silently lost. Never throws; gated KHY_BTW (default
      // on) → off leaves the queue untouched (router handler also no-ops when off).
      try {
        const btw = _submitModules.btwNote;
        const btwQueue = _submitModules.btwNoteQueue;
        if (btw && btwQueue && btw.isEnabled(process.env) && btwQueue.count() > 0) {
          submitText = btw.mergeHints(submitText, btwQueue.drainAll());
        }
      } catch {
        /* best-effort; fall through to plain text */
      }
      // @path file/dir mention → content injection (classic-REPL parity, repl.js:4940-5001):
      // `@file` expands to a `[File: …]` content block, `@dir` to a `[Directory: …]` tree,
      // and sensitive files (.env/id_rsa/*.key) are blocked — via the SAME single source the
      // classic REPL now delegates to (cli/atMentionInject). Without this the TUI's `@` only
      // autocompletes a path and the model sees the literal `@path`. Never throws; surfaces
      // blocked/read notices into the transcript. Gated KHY_AT_MENTION_INJECT (default on).
      try {
        const { resolveAtMentions } = _submitModules.atMentionInject || {};
        if (resolveAtMentions) {
          const at = resolveAtMentions(submitText);
          if (at.blocked && at.blocked.length > 0) {
            const notices = at.blocked.map((b) => ({
              role: 'notice',
              content: `安全：已拦截通过 @ 引用敏感文件 ${String(b).toLowerCase()}`,
              timestamp: Date.now(),
            }));
            query.setMessages((m) => [...m, ...notices]);
          }
          submitText = at.text;
        }
      } catch {
        /* best-effort; fall through to plain text */
      }
      // Inline image path → attachment (classic-REPL parity, repl.js:5003-5022):
      // a typed/pasted local image path (file:///…png, C:\…\shot.png, /path/img.jpg)
      // is extracted into an image attachment via the SAME single source the REPL
      // and the web channel use, so the model gets the pixels instead of the path as
      // plain text. Reuses cli/repl/imageIntent + imageService; never throws (failure
      // → original text, no image). Gated KHY_TUI_INLINE_IMAGE_PATH (default on).
      let inlineImages = [];
      let inlineDisplay = [];
      try {
        const r = _submitModules.inlineImageSubmit?.resolveInlineImageSubmit(submitText);
        if (r) {
          submitText = r.text;
          inlineImages = r.images || [];
          inlineDisplay = r.display || [];
        }
      } catch {
        /* best-effort; fall through to plain text */
      }
      // Normal AI turn — attach staged clipboard images + any inline-path image and
      // clear the buffer. The clipboard (pendingImages) and inline-path images merge
      // so a path typed alongside a pasted screenshot keeps both.
      const stagedImages = pendingImageAttachments.toPayload(pendingImages);
      const mergedImages = stagedImages.concat(inlineImages);
      if (mergedImages.length > 0) {
        // 显示面描述与载荷同源但分开构造：`_attachments` 只喂 chip 行/回显，
        // 不参与网关载荷（与 `_echoed` 同一条 UI-only 约定）。
        const attached = pendingImageAttachments.toDisplay(pendingImages).concat(inlineDisplay);
        if (stagedImages.length > 0) {
          setPendingImages([]);
        }
        query.submit(submitText, {
          permissionMode,
          images: mergedImages,
          forceLocal: localMode,
          _attachments: attached,
        });
        return;
      }
      // Bare image-recognition intent with NO attached image (e.g. 裸「图片识别」): give it a
      // deterministic handling instead of falling into the agentic loop and globbing the disk.
      // clipboard-image → auto-use the clipboard image (Q1); no-image-reply → local notice, no
      // model call (Q2). Gated KHY_IMAGE_INTENT_GUARD (default on); off → byte fallback. Never throws.
      try {
        const { resolveImageRecognitionAssist } = _submitModules.imageRecognitionIntent || {};
        if (resolveImageRecognitionAssist) {
          const assist = resolveImageRecognitionAssist(submitText, { hasImages: false });
          if (assist && assist.handled) {
            if (assist.action === 'clipboard-image') {
              query.submit(assist.text, {
                permissionMode,
                images: assist.images,
                forceLocal: localMode,
                _attachments: pendingImageAttachments.toDisplay(assist.images),
              });
              return;
            }
            if (assist.action === 'no-image-reply') {
              query.setMessages((m) => [
                ...m,
                { role: 'notice', content: assist.reply, timestamp: Date.now() },
              ]);
              return;
            }
          }
        }
      } catch {
        /* best-effort; fall through to plain submit */
      }
      query.submit(submitText, { permissionMode, forceLocal: localMode });
    },
    [
      runBash,
      runMemory,
      runRouted,
      query,
      permissionMode,
      pendingImages,
      mouseMode,
      planPhase,
      handlePlanCommand,
      startPlan,
      localMode,
      openModelPickerForVendor,
    ]
  );

  const textInput = useVimInput({
    onSubmit: handleSubmit,
    enabled: vimEnabled,
    onModeChange: setVimMode,
    onChange: handleInputChange,
    mouseModule: _mouse,
    onShellModeChange: (active) => {
      // Placeholder is resolved once per render; setShellMode forces a re-render
      // with the updated placeholder when shell mode toggles.
      setShellMode(active);
    },
  });
  const { value, offset } = textInput;

  // ── 补全菜单条目的「接受」单一口径（回车与鼠标点击共用）────────────────────
  // 2026-10-10 鼠标层接入时抽出：此前只有 Enter 分支内联这份逻辑，点击若另写一份
  // 必然漂移（菜单两种 kind 的分支不一样）。斜杠命令 → 清空输入并直接执行；
  // 文件/子命令 → 补全进缓冲区继续编辑（与 Tab 同语义）。
  const acceptCompletionItem = React.useCallback(
    (comp, item, menuValue) => {
      if (!item) return;
      if (comp && comp.kind === 'slash') {
        textInput.setText('', 0);
        setDismissedFor(null);
        // 记「最近使用」：命令面板首页有一段最近用过的命令。门控关 → 不写盘
        // （逐字节回退旧行为：改造前没有任何持久化）。
        try {
          if (require('../commandPanelModel').panelEnabled(process.env)) {
            require('../recentCommandsStore').pushRecentCommand(item.value);
          }
        } catch {
          /* 存储不可用 → 面板少一段最近使用而已 */
        }
        handleSubmit(item.value);
        return;
      }
      const { applyCompletion } = require('../hooks/useCompletions');
      const { text, offset: off } = applyCompletion(menuValue, comp, item);
      textInput.setText(text, off);
      setDismissedFor(null);
    },
    [textInput, handleSubmit]
  );

  // ── /命令的参数面板(2026-10-10)───────────────────────────────────────────
  // 必须放在 handleSubmit/textInput **之后**：useCallback 的依赖数组在渲染时
  //  eager 求值，写在它们之前就是一次 TDZ，整个 Ink 树每次都挂（实测
  //  react-reconciler: Cannot access 'handleSubmit' before initialization）。
  // openParamPanel(cmd, restoreText) → 有规格就开面板、由调用方清空输入并返回
  // true（不清就会把 `/gateway` 留在框里，下一条命令接上去变成
  // `/gateway/instructions` —— 2026-10-10 PTY 实测到的形态）；无规格返回 false，
  // 调用方按今天的样子直接执行(逐字节回退)。Esc 返回时把 restoreText 放回输入框。
  const _paramRestoreRef = React.useRef('');
  const openParamPanel = React.useCallback(
    (cmd, restoreText) => {
      let specs = [];
      try {
        specs = require('../commandParamSpecs').specsFor(cmd, process.env);
      } catch {
        specs = [];
      }
      if (!Array.isArray(specs) || specs.length === 0) return false;
      _paramRestoreRef.current = String(restoreText == null ? '' : restoreText);
      setParamPanel({ cmd, specs });
      return true;
    },
    []
  );

  const resolveParamPanel = React.useCallback(
    (line) => {
      setParamPanel(null);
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
    },
    [handleSubmit, textInput]
  );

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
  const performRewind = React.useCallback(
    (preselected, scope) => {
      const target = preselected || rewindControl.selectLastUserTarget(query.messages);
      if (!target) {
        showHint('无可回溯的对话');
        return;
      }
      if (typeof query.rewind !== 'function') {
        showHint('回溯不可用');
        return;
      }
      let res;
      try {
        res = query.rewind(target, scope);
      } catch {
        res = null;
      }
      if (!res || !res.success) {
        showHint('回溯失败');
        return;
      }
      // Code-only scope keeps the conversation intact: skip the transcript truncation
      // and text reload, and surface a code-only notice. Every other scope (both /
      // conversation / gate-off) rewinds the conversation exactly as before.
      const conversationRewound = res.conversationRewound !== false;
      if (conversationRewound) {
        query.setMessages((m) => m.slice(0, target.idx));
        textInput.setText(String(target.content || ''));
      }
      // Notice routes through the rewindNotice leaf so a code rewind surfaces the
      // diff-stat it rolled back (CC parity). Gate off / no stat / require failure →
      // the plain legacy notices, byte-identical to before.
      let _notice;
      if (res.summarized) {
        // Summarize-from-here: transcript is intentionally NOT truncated (model
        // context was collapsed, visible scrollback stays). A durable notice makes
        // the divergence explicit rather than an ephemeral hint.
        const n = Number(res.summarizedCount) || 0;
        const summaryNotice = `已把此处及之后的 ${n} 条对话压缩为摘要（模型上下文已更新，界面记录保留）`;
        try {
          query.setMessages((m) => [
            ...m,
            { role: 'notice', content: summaryNotice, timestamp: Date.now() },
          ]);
        } catch {
          /* fail-soft: fall back to the hint below */
        }
        _notice = summaryNotice;
      } else if (!conversationRewound) {
        // Code-only: conversation preserved.
        let stat = '';
        if (res.codeDiffStats) {
          stat = `（+${res.codeDiffStats.additions}/-${res.codeDiffStats.deletions} 行）`;
        }
        _notice = res.codeRestored ? `已恢复代码${stat},对话保留` : '代码检查点不可用,未改动';
      } else {
        try {
          _notice = require('../../rewindNotice').buildRewindNotice(
            { codeRestored: res.codeRestored, stats: res.codeDiffStats },
            process.env
          );
        } catch {
          _notice = res.codeRestored
            ? '已回溯对话与代码，可编辑后重发'
            : '已回溯对话（代码检查点不可用），可编辑后重发';
        }
      }
      showHint(_notice);
    },
    [query, textInput, showHint]
  );

  // Phase 2: open the RewindPicker so the user chooses *which* earlier user turn
  // to rewind to (not just the last). Builds the newest-first target list from
  // the single-source leaf; an empty history just hints. Selection routes back
  // through performRewind, so both phases share one rewind pipeline.
  const openRewindPicker = React.useCallback(() => {
    let targets = [];
    try {
      targets = rewindControl.listUserTargets(query.messages);
    } catch {
      targets = [];
    }
    if (!targets || targets.length === 0) {
      showHint('无可回溯的对话');
      return;
    }
    // One turn only → skip the overlay; Phase-1 semantics with no extra keystroke.
    if (targets.length === 1) {
      performRewind(targets[0]);
      return;
    }
    setRewindPicker({ targets });
  }, [query, showHint, performRewind]);

  const resolveRewindPicker = React.useCallback(
    (target, scope) => {
      setRewindPicker(null);
      if (target) {
        performRewind(target, scope);
      }
    },
    [performRewind]
  );

  // ── Native /rollback checkpoint picker (parity repl.js:3951-3975) ──────────
  // List recent checkpoints via the SAME checkpointService the classic REPL uses,
  // shape them into RewindPicker targets, and on selection restore the chosen
  // checkpoint. Empty history → honest notice (no overlay).
  const openRollbackPicker = React.useCallback(() => {
    const cwd = process.env.KHYQUANT_CWD || process.cwd();
    let list = [];
    try {
      list = require('../../../../../core/runtime/node/backend/src/services/domain/workspace/workspace/checkpointService').listCheckpoints(cwd) || [];
    } catch {
      list = [];
    }
    if (!list.length) {
      query.setMessages((m) => [
        ...m,
        {
          role: 'notice',
          content: '没有可用的检查点。用 /checkpoint 手动保存，或等待 AI 对话自动保存。',
          timestamp: Date.now(),
        },
      ]);
      return;
    }
    const recent = list.slice(-10).reverse();
    const targets = recent.map((ck) => {
      let when = '';
      try {
        when = new Date(ck.timestamp).toLocaleString();
      } catch {
        when = '';
      }
      return {
        id: ck.id,
        checkpointId: ck.id,
        preview: `${ck.id}  ${ck.mode}  ${when}  ${String(ck.message || '').slice(0, 40)}`,
      };
    });
    setRollbackPicker({ targets, cwd });
  }, [query]);

  const resolveRollbackPicker = React.useCallback(
    (target) => {
      setRollbackPicker((cur) => {
        const cwd = (cur && cur.cwd) || process.env.KHYQUANT_CWD || process.cwd();
        if (target && target.id) {
          try {
            require('../../../../../core/runtime/node/backend/src/services/domain/workspace/workspace/checkpointService').restoreCheckpoint(
              cwd,
              target.id
            );
            query.setMessages((m) => [
              ...m,
              { role: 'notice', content: `已回滚到检查点: ${target.id}`, timestamp: Date.now() },
            ]);
          } catch (e) {
            query.setMessages((m) => [
              ...m,
              {
                role: 'error',
                content: `回滚失败: ${e && e.message ? e.message : String(e)}`,
                timestamp: Date.now(),
              },
            ]);
          }
        }
        return null;
      });
    },
    [query]
  );

  const completionRaw = useCompletions(value, offset);
  const completion =
    completionRaw.active && dismissedFor !== value ? completionRaw : { active: false, items: [] };

  // Render-phase on purpose: a passive effect flushes after the next commit and
  // used to wipe an arrow navigation typed right after the keystroke (BUG-63).
  const _candKey = String(value) + '|' + String(offset);
  const _candKeyRef = React.useRef(_candKey);
  // 「这次高亮导航属于哪个候选表」——同包连按两键时导航先于 value 的那次渲染发生，
  // 按字节顺序它才是最新的意图，故该次 value 变更不得再把它顶回第一条(BUG-64)。
  const _navClaimRef = React.useRef('');
  if (_candKeyRef.current !== _candKey) {
    _candKeyRef.current = _candKey;
    if (_navClaimRef.current === _candKey) _navClaimRef.current = '';
    else if (selectedIndex !== 0) setSelectedIndex(0);
  }

  // Keep the footer truthful: refresh on mount, whenever the adapter reports new
  // status (model/window resolved asynchronously after gateway init), and once a
  // turn settles to idle/done (the active model + real context window are
  // guaranteed resolved by then). Cheap — it only reads getters.
  const _querySettled = query.status === 'idle' || query.status === 'done';
  React.useEffect(() => {
    refreshFooter();
    // turnFailureAt 是「本回合失败过」的信号（query bridge 在失败结算时递增）。
    // 失败路径上 adapterInfo 与 status 都可能不变，仅靠原有依赖会让页脚停在
    // 失败前的乐观值 —— 那正是「页脚说 agnes、报错说 windsurf」得以长期存在的条件。
  }, [refreshFooter, query.adapterInfo, _querySettled, query.turnFailureAt]);

  // The gateway warms its per-model context-window cache asynchronously right
  // after init, and no adapter/turn event fires when that cache fills. A pair of
  // one-shot delayed refreshes lets the footer pick up the real window at
  // startup instead of staying frozen at the 128k default until the first turn.
  React.useEffect(() => {
    const timers = [3000, 10000].map((ms) => setTimeout(() => refreshFooter(), ms));
    return () => {
      for (const t of timers) {
        clearTimeout(t);
      }
    };
  }, [refreshFooter]);

  const busy = query.status !== 'idle' && query.status !== 'done';
  // True while a user-selection overlay owns the screen (AskUserQuestion /
  // permission prompt / model picker / form flow). Used to freeze the ambient
  // spinner: its 80ms tick otherwise repaints the whole live region ~12x/second
  // underneath the overlay, which the terminal shows as flicker. A "thinking"
  // spinner is also misleading here — we are blocked waiting for the user, not
  // computing. The spinner returns automatically once the choice resolves.
  const awaitingUserChoice = !!query.controlRequest || !!modelPicker || !!formFlow || khyosOpen || !!paramPanel;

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
  const [resizeNonce, setResizeNonce] = React.useState(0);
  const resizeTimer = React.useRef(null);
  React.useEffect(() => {
    const onResize = () => {
      clearTimeout(resizeTimer.current);
      resizeTimer.current = setTimeout(() => {
        try {
          require('../runtime/terminalCapabilities').invalidateCache();
        } catch {
          /* best effort */
        }
        // Harmless re-render nudge: forces a layout pass at the settled width.
        setResizeNonce((n) => (n + 1) % 1000000);
      }, 120);
    };
    process.stdout.on('resize', onResize);
    return () => {
      process.stdout.off('resize', onResize);
      clearTimeout(resizeTimer.current);
    };
  }, []);
  // resizeNonce schedules a React commit so width-baking children (e.g.
  // PromptFrame's full-row border, read from process.stdout.columns) re-render
  // against the refreshed dimensions on settle.
  void resizeNonce;

  // After that settled-resize commit lands, resync ink's renderer so a reflow
  // never leaves residue ("残线") or STACKS the live region. The direction of the
  // width change decides how expensive the resync has to be:
  //
  //   • Width DECREASE (zoom-in): lines painted at the old, wider width now
  //     exceed the narrower one, so the terminal re-wraps already-printed text.
  //     log-update's logical line count then under-erases — worst on tall
  //     streaming content (e.g. the plan "正在生成执行计划…" block) — and several
  //     zooms pile copies down the screen. Only a hard clear is safe here, so we
  //     drive ink's OWN fullscreen branch: pre-setting `lastOutputHeight >= rows`
  //     makes onRender() emit `clearTerminal + fullStaticOutput + output` then
  //     `log.sync()` — one clean frame, accumulation-proof. This re-emits the
  //     transcript, so we pay it ONLY on shrink.
  //
  //   • Width INCREASE (zoom-out) or unchanged: old lines still fit the wider
  //     width, nothing re-wraps, the old frame keeps its row count — a cheap
  //     incremental resync (mirror ink's shrink-branch minus clearTerminal)
  //     erases exactly the right amount with NO transcript redraw.
  //
  // Best-effort throughout: if the internal instance is unavailable we fall back
  // to ink's built-in repaint.
  const _resizeFirstCommit = React.useRef(true);
  // Review Major 2: no bare process.stdout.columns reads and no `||` falsy
  // chains here — `||` conflates 0 (garbage measurement, must be rejected)
  // with undefined (unknown, may fall back), re-creating the oscillation the
  // sticky cache exists to kill. Every resolution funnels through the SAME
  // _stickyCols single cache holder the render body uses. Explicit tri-state:
  // positive → use as-is; unknown (null) / garbage (0) → previous stable
  // value; nothing stable yet → the single-source fallback width.
  const _resolveResizeCols = (preferred, prev) => {
    const p = Number(preferred);
    if (Number.isFinite(p) && p > 0) {
      return Math.floor(p);
    }
    const s = _stickyCols(process.env);
    if (Number(s) > 0) {
      return Number(s);
    }
    const v = Number(prev);
    if (Number.isFinite(v) && v > 0) {
      return Math.floor(v);
    }
    return sidebarLayout.fallbackCols(process.env);
  };
  const _resizePrevCols = React.useRef(_resolveResizeCols(null, null));
  React.useEffect(() => {
    if (_resizeFirstCommit.current) {
      _resizeFirstCommit.current = false;
      _resizePrevCols.current = _resolveResizeCols(null, _resizePrevCols.current);
      return;
    }
    let inst = null;
    try {
      inst = inkRuntime.getInkInstance();
    } catch {
      inst = null;
    }
    const out = inst && inst.options && inst.options.stdout;
    const curCols = _resolveResizeCols(out ? out.columns : null, _resizePrevCols.current);
    const prevCols = _resizePrevCols.current;
    _resizePrevCols.current = curCols;
    if (!inst || typeof inst.onRender !== 'function') {
      return;
    }
    // Coalesce the repaint's writes into ONE stdout flush. ink's onRender emits
    // the frame as many separate process.stdout.write calls; on Windows each is a
    // blocking WriteConsole syscall, so a full-transcript shrink repaint becomes a
    // write storm that visibly freezes the terminal. syncWrite buffers every write
    // inside the frame and flushes a single chunk (and adds DEC-2026 markers where
    // supported). Best-effort: if syncOutput is unavailable, run the repaint bare.
    let _sync = null;
    try {
      _sync = require('../../syncOutput');
    } catch {
      _sync = null;
    }
    const _repaint = () => {
      const rows = out ? Number(out.rows) : NaN;
      const shrunk = curCols < prevCols;
      const grew = curCols > prevCols;
      // 输出层软 bug 主动监听(goal 2026-06-25):缩放丢行/残线规避。列宽任一方向变化(缩小
      // OR 放大)都会让终端 reflow 已印行,使 ink/log-update 行计数失真 → 增量重绘残线;放大
      // (zoom-out)方向 ink 本就跳过 resync,残线尤重(用户报「放大缩小后刷屏」)。改由
      // outputIntegrityMonitor 决策:两个方向都强制全屏重绘;rows 测不出时用兜底 rows 仍全屏
      // 重绘并记错误日志。fail-soft:监听器缺失回退原判定(此时也覆盖放大方向)。
      let _decision = null;
      try {
        _decision = require('../../../../../core/runtime/node/backend/src/services/outputIntegrityMonitor').assessResize({
          prevCols,
          curCols,
          rows,
          isTTY: !!(out && out.isTTY),
          fallbackRows: process.stdout.rows || sidebarLayout.fallbackRows(process.env),
          source: 'tui-resize',
        });
      } catch {
        _decision = null;
      }
      const _fullRepaint = _decision
        ? _decision.action === 'full-repaint'
        : (shrunk || grew) && out && out.isTTY && Number.isFinite(rows) && rows > 0;
      if (_fullRepaint) {
        // Zoom-in / shrink: force the fullscreen branch (hard clear + transcript
        // + live + log.sync). Heavy, but only on the direction that stacks.
        inst.lastOutputHeight = _decision ? _decision.rows : rows;
        if (typeof inst.calculateLayout === 'function') {
          inst.calculateLayout();
        }
        inst.onRender();
      } else {
        // Zoom-out / unchanged / non-TTY: light incremental resync, no redraw of
        // the transcript. Old lines still fit, so this erases exactly right.
        if (inst.log && typeof inst.log.clear === 'function') {
          inst.log.clear();
        }
        inst.lastOutput = '';
        inst.lastOutputToRender = '';
        if (typeof inst.calculateLayout === 'function') {
          inst.calculateLayout();
        }
        inst.onRender();
      }
    };
    try {
      if (_sync && typeof _sync.syncWrite === 'function') {
        _sync.syncWrite(_repaint);
      } else {
        _repaint();
      }
    } catch {
      /* best effort — ink's built-in repaint still applies */
    }
  }, [resizeNonce]);

  // ── Measurement-feedback height clamp (KHY_LIVE_HEIGHT_CLAMP 默认开) ──────────
  // resolveStreamReserve 是前馈预测,无法准确预知数据相关的工具/兄弟面板真实高度,故 live 区
  // 会间歇性触顶 → ink 全屏清屏(clearTerminal 含 `\x1b[3J`)→ 视图被拽回顶、滚不到中间。
  // 此钳制在每次提交后读 ink 实测的 `lastOutputHeight`(即 ink 决策全屏清屏所用的同一高度),
  // 若 live 区超顶就抬高 extraReserve → StreamingBlock 正文预览下一帧收缩 → live < rows →
  // ink 停止「每帧全屏重绘」→ 生成中滚轮可稳停中间态(对齐 CC)。
  //
  // 用 useLayoutEffect(非 useEffect):ink 处 legacy sync 渲染,提交阶段 resetAfterCommit
  // (ink 在此 onRender 绘制并写 lastOutputHeight)先于 commitLayoutEffects,故 useLayoutEffect
  // 同步读到刚绘制的真实高度,修正提交排在下一次可见绘制前=过冲最小。无依赖数组:每次提交采样;
  // 终止由叶子的单调非降 + 下方 `next !== extraReserve` 相等守卫保证(非依赖数组)。
  // 每轮边界(turnKey 变化 / streaming→null)复位 extraReserve=0,回到前馈种子。
  // 关键细节:若新轮本就以 extraReserve=0 开始,必须**允许首帧立即采样**。历史这里无条件
  // `return` 跳过首帧,最容易超顶的第一帧(首条消息/首个工具批)恰好失去钳制窗口;Windows 上
  // ink fullscreen 重刷会把这一帧整批刷进 scrollback,用户看到「第一条消息出现几份一模
  // 一样的输入/输出」。只有在确实要先清零旧轮残留 reserve(extraReserve!==0)时才应跳过本帧。
  // Best-effort:_liveBudget 缺失 / getInkInstance 返 null / 非 TTY → no-op,ink 内建行为不变。
  // Gated on [query.streaming, extraReserve]: only samples during active streaming
  // AND when the reserve value might have changed. During idle the effect is a
  // no-op — no ink instance reads, no layout work. The streaming→idle transition
  // clears extraReserve to 0 (reset above), so the next streaming turn starts
  // cleanly.
  React.useLayoutEffect(() => {
    if (!_liveBudget || typeof _liveBudget.resolveExtraReserve !== 'function') {
      return;
    }
    const turnKey = query.streaming ? query.turnStartedAt || 0 : null;
    const _boundary = _liveClampBoundaryDecision(_extraTurnKey.current, turnKey, extraReserve);
    if (_boundary.changed) {
      _extraTurnKey.current = turnKey;
    }
    if (_boundary.reset) {
      setExtraReserve(0); // 新轮 / 轮结束且旧 reserve 非 0 → 先复位,下一帧再采样
      return;
    }
    if (!_boundary.sample || !query.streaming) {
      return;
    } // 仅生成中钳制; idle/复位态不采样
    let inst = null;
    try {
      inst = inkRuntime.getInkInstance();
    } catch {
      inst = null;
    }
    const out = inst && inst.options && inst.options.stdout;
    if (!out || !out.isTTY) {
      return;
    } // 非 TTY 永不 fullscreen
    let next = extraReserve;
    try {
      next = _liveBudget.resolveExtraReserve(
        {
          lastOutputHeight: Number(inst.lastOutputHeight),
          rows: Number(out.rows),
          prevExtra: extraReserve,
        },
        process.env
      );
    } catch {
      next = extraReserve;
    }
    if (next !== extraReserve) {
      setExtraReserve(next);
    } // 相等守卫防渲染循环
  });

  // ── Topic bar (块3) ────────────────────────────────────────────────────────
  // A pinned row-1 header showing the CURRENT conversation topic, driven by raw
  // ANSI outside the Ink tree (see runtime/topicBar.js). When the terminal can't
  // host it (legacy conhost / not a TTY / KHY_NO_TOPIC_BAR), `topicBarOn` stays
  // false and the topic is shown in the FooterBar instead.
  const topic = useTopic(query.messages);
  const [topicBarOn, setTopicBarOn] = React.useState(false);
  React.useEffect(() => {
    let on = false;
    try {
      on = topicBar.enable();
    } catch {
      on = false;
    }
    setTopicBarOn(on);
    return () => {
      try {
        topicBar.disable();
      } catch {
        /* terminal gone */
      }
    };
  }, []);

  // ── Right rail (任务看板带外画) ─────────────────────────────────────────────
  // Same shape as the topic bar above: a runtime module owns raw-ANSI painting
  // OUTSIDE the ink tree. enable() must receive the REAL process.stdout, never
  // app.jsx's Proxy — the rail's own writes (suspend / resize-clear / disable)
  // would otherwise get a rail suffix appended to them and recurse. Gate off /
  // non-TTY → enable() returns false and every other entry point is inert.
  //
  // enable() runs in the useState INITIALIZER, not in the effect, on purpose:
  // the value decides whether the welcome banner goes to <Static> and whether
  // SidebarPanel is in the tree at all, and <Static> consumes each item exactly
  // once — learning the answer one frame late would move the banner between
  // regions mid-startup. enable() is idempotent, so a double invocation (React
  // StrictMode) is harmless. The effect keeps only the teardown.
  const [railOn, setRailOn] = React.useState(() => {
    try {
      return sidebarRail.enable(process.stdout);
    } catch {
      return false;
    }
  });
  React.useEffect(() => {
    if (!railOn) {
      let on = false;
      try {
        on = sidebarRail.enable(process.stdout);
      } catch {
        on = false;
      }
      if (on) {
        setRailOn(true);
      }
    }
    return () => {
      try {
        sidebarRail.disable();
      } catch {
        /* terminal gone */
      }
    };
  }, []);
  // ── Right-rail keyboard nav (阶段四 交互能力增强, feature-flag 默认关) ──────
  // navOn is the master gate: BOTH the scroll and focus flags default OFF, so on
  // the legacy path navOn is false → useSidebarNav is inert (focused always false,
  // offset 0, no-op handlers) and the useInput guard below never enters any board
  // branch. The hook is called UNCONDITIONALLY (React rule); only its `enabled`
  // arg changes. Geometry (totalLines/visibleRows) comes from a ref refreshed at
  // the END of render, so the hook reads the PREVIOUS frame's values — off-by-one-
  // frame and harmless (the rail re-clamps the scroll offset on every paint).
  const navOn = sidebarLayout.focusEnabled(process.env) || sidebarLayout.scrollEnabled(process.env);
  const _navGeomRef = React.useRef({ totalLines: 0, visibleRows: 0 });
  const sidebarNav = useSidebarNav({
    totalLines: _navGeomRef.current.totalLines,
    visibleRows: _navGeomRef.current.visibleRows,
    enabled: navOn,
  });
  // Auto-close the shell peek panel when the turn ends (块4): its data source is
  // the live streaming state, which clears on finalize — keep the panel scoped
  // to EXECUTING so it never lingers showing an empty/stale tool.
  React.useEffect(() => {
    if (!busy && shellViewOpen) {
      setShellViewOpen(false);
      setShellScroll(0);
    }
  }, [busy, shellViewOpen]);

  // Selected tool state (for error tool → sidebar jump highlight).
  // When an error tool is clicked, setSelectedTool focuses the sidebar and
  // highlights the tool in the sidebar detail view.
  const [selectedTool, setSelectedTool] = React.useState(null); // { toolIndex, tool } | null

  const handleToolErrorClick = React.useCallback((toolIndex, tool) => {
    setSelectedTool({ toolIndex, tool });
    // Auto-focus sidebar when error tool is clicked.
    if (sidebarNav && !sidebarNav.focused) {
      sidebarNav.onToggleFocus();
    }
  }, [sidebarNav]);

  // Push topic changes to the pinned bar (coarse instantly, AI-refined in place).
  React.useEffect(() => {
    if (!topicBarOn) {
      return;
    }
    try {
      topicBar.setTitle(topic);
    } catch {
      /* best effort */
    }
  }, [topic, topicBarOn]);
  // Animate the title glyph while khy is working: idle → static ✱ ("太阳"),
  // busy → left-right bouncing dot. Gated in the leaf (KHY_TOPIC_BAR_WORKING_DOT);
  // off → setWorking is a no-op and the glyph stays the static ✱.
  React.useEffect(() => {
    if (!topicBarOn) {
      return;
    }
    try {
      topicBar.setWorking(busy);
    } catch {
      /* best effort */
    }
  }, [busy, topicBarOn]);
  // Repaint the pinned bar after a settled resize, alongside the cache refresh.
  React.useEffect(() => {
    if (!topicBarOn) {
      return;
    }
    try {
      topicBar.onResize();
    } catch {
      /* best effort */
    }
  }, [resizeNonce, topicBarOn]);
  // Same for the rail: a SHRINK must wipe the geometry the last paint used, or
  // painted cells survive to the right of the new gutter. The next ink frame
  // (this very render) paints the new geometry via the stdout Proxy.
  React.useEffect(() => {
    if (!railOn) {
      return;
    }
    try {
      sidebarRail.onResize();
    } catch {
      /* best effort */
    }
  }, [resizeNonce, railOn]);

  // Prompt input modes (Claude Code behaviour): `!` → bash, `#` → memory.
  const bashMode = value.startsWith('!');
  const memoryMode = value.startsWith('#');
  // Per-session accent (/color, aligns with Claude Code /color): mode colors win,
  // otherwise fall back to the session's stored color (default cyan). The leaf
  // gates on KHY_SESSION_COLOR — off → ignores sessionColor → byte-identical null.
  const accent = _sessionColorLeaf.resolveAccent({
    bashMode,
    memoryMode,
    sessionColor: _sessionColorState.getSessionColor(),
    env: process.env,
  });

  // ── 键盘处理器订阅（BUG-62）────────────────────────────────────────────────
  // ink 的 useInput 每次渲染后才在 passive effect 里重新订阅，而 React 把这次
  // flush 推到下一次渲染开始才做 —— 于是按键可能由**上一次提交**的闭包接走。
  // 实测（`.khy/feedback/tui-ux-audit-20260919/AR/repro-before-40x24.txt`）：
  // 敲 `/` 打开补全菜单后立刻按 ↑，6 次里 3 次落在 buffer 还为空的那份闭包上，
  // 于是 ↑ 被当成「历史回溯」，把用户刚敲的 `/` 换成一条历史消息。
  // 修法：订阅身份稳定的转发器，真正的处理器每次渲染换进 ref —— 转发器读的是
  // 「最近一次渲染」的闭包，与订阅何时刷新无关。
  const _keyHandlerRef = React.useRef(null);
  // SGR 鼠标序列重组（2026-10-10）：ConPTY 会把一次鼠标上报拆成两次读
  // （`[<` 与 `32;10;28M`），ink 的 pending-escape 刷新把前半段当成独立按键
  // 发出，后半段就落进输入框（用户报「鼠标一动，输入框多出一串 32;10;28M」，
  // 悬停/拖拽的连续上报必中、短点击序列碰不到）。这里在按键处理器最前面把
  // 不完整前缀按住，拼回完整序列再走鼠标分发；60ms 兜底放行（终端半途消失
  // 也不永久吞字节，放行逐字节落回旧行为）。判定见 ../sgrHold.js。
  const _sgrHoldRef = React.useRef({ buf: '', timer: null });
  const _keyDispatch = React.useCallback((input, key) => {
    const latest = _keyHandlerRef.current;
    if (latest) { _keyDiag(input, key); latest(input, key); }
  }, []);
  _keyHandlerRef.current = function khyKeyHandler(input, key) {
      if (key && (key.upArrow || key.downArrow)) _keyCtxDiag(input, key, { modelPicker: !!modelPicker, rewindPicker: !!rewindPicker, rollbackPicker: !!rollbackPicker, formFlow: !!formFlow, khyosOpen: !!khyosOpen, topologyView: !!topologyView, msgCenter: !!messageCenterOpen, paramPanel: !!paramPanel, controlReq: !!(query && query.controlRequest), navOn: !!navOn, sidebarFocused: !!(sidebarNav && sidebarNav.focused), revSearch: !!revSearch, transcriptOpen: !!transcriptOpen, completion: !!(completion && completion.active), vim: !!vimEnabled, plan: planPhase || '', showHelp: !!showHelp, preview: !!previewLayoutActiveRef.current });
      // 0) SGR 重组：不完整前缀先拼装（必须在鼠标分发之前，否则碎片会掉进文本编辑）
      {
        const _hold = _sgrHoldRef.current;
        let _in = input;
        if (_hold.buf) {
          _in = _hold.buf + _in;
          _hold.buf = '';
          if (_hold.timer) {
            clearTimeout(_hold.timer);
            _hold.timer = null;
          }
        }
        if (_sgrHold.isPartialSgr(_in)) {
          _hold.buf = _in;
          _hold.timer = setTimeout(() => {
            _hold.timer = null;
            const _stuck = _hold.buf;
            _hold.buf = '';
            // 兜底放行：按旧行为当普通输入处理（绝不永久吞用户的键）。
            if (_stuck) _keyDispatch(_stuck, key || {});
          }, _sgrHold.HOLD_MS);
          return;
        }
        input = _in;
      }
      // 0) Mouse events own the top slot: dispatch clicks/hovers to <Box
      //    onClick/onMouseUp/…> buttons (e.g. the mic voice button) and consume
      //    the sequence so it can NEVER fall through to text editing as literal
      //    characters. Fail-soft: no root / bad tree → swallowed regardless.
      if (_mouse && mouseDispatcherRef.current && _mouse.isMouseSequence(input)) {
        try {
          const _inst = inkRuntime.getInkInstance();
          // 与 startupAnchor 完全同源的 rows 解析(stickyDim 三态 + fallback),避免
          // conpty 帧间 rows 瞬时 undefined 时映射错位(鼠标 SGR y 是物理终端行)。
          let _rows = null;
          try {
            _rows = sidebarLayout.stickyDim(process.stdout.rows, null, process.env);
          } catch {
            _rows = null;
          }
          if (typeof _rows !== 'number' || !Number.isFinite(_rows) || _rows <= 0) {
            _rows = sidebarLayout.fallbackRows(process.env);
          }
          const _anchorBottom = _startupAnchor
            ? _startupAnchor.anchorBottomEnabled(process.env)
            : false;
          // live 帧在终端里的首行。ink 先把 `<Static>` 写进屏幕、再在其下方反复重绘
          // live 帧,所以树内 y=0 **不在**屏幕第 0 行 —— 只有 ink 自己的账本
          // (fullStaticOutput / lastOutputHeight) 能给出这个数。取不到实例时
          // liveFrameTop 退化成 0 = 老行为,绝不抛。
          // anchorBottom 开启时首行由那套 CUP 贴底决定,继续走 screenOffset 的老分支;
          // 此时两个消费者都收到 NaN —— 它是「本帧无法确定」的哨兵,等价于不校正。
          let _liveTop = 0;
          try {
            _liveTop = _mouse.liveFrameTop({
              staticRows: _mouse.staticRowCount(_inst && _inst.fullStaticOutput),
              frameRows: Number(_inst && _inst.lastOutputHeight) || 0,
              rows: _rows,
            });
          } catch {
            _liveTop = 0;
          }
          const _screenTop = _anchorBottom ? Number.NaN : _liveTop;
          // 选区换算用的「视口首行的屏幕行」= 帧首行 + 帧内视口上方的 chrome。
          // 必须在 onInput 之前写:fireSelect 在同一批调用里同步读它。
          _viewportScreenTopRef.current = _anchorBottom
            ? Number.NaN
            : _liveTop + (Number(_viewportTopChromeRef.current) || 0);
          mouseDispatcherRef.current.onInput(input, {
            rootNode: (_inst && _inst.rootNode) || null,
            rows: _rows,
            anchorBottom: _anchorBottom,
            screenTop: _screenTop,
            // 布局缓存失效信号:每帧渲染后 lastOutput 变化 → 命中测试用新布局;
            // 渲染之间(移动事件风暴)复用同一份布局,避免整树 DFS 拖垮输入。
            cacheKey: (_inst && _inst.lastOutput) || '',
          });
          // KHY_TUI_DIAG=1 → stderr 打印每次鼠标事件的解析结果,便于真终端排查
          // 「图标可见但点不中」(坐标映射/命中测试)。
          {
            const _evT = _mouse.parseSgrMouse(input);
            if (_evT && _evT.isWheel) _keyTrace(`[mousewheel] ${input} mode=${mouseMode}`);
          }
          if (String(process.env.KHY_TUI_DIAG || '').trim() === '1') {
            const _ev = _mouse.parseSgrMouse(input);
            const _root = (_inst && _inst.rootNode) || null;
            process.stderr.write(
              `[mouse] ${input} → col=${_ev && _ev.col} row=${_ev && _ev.row} ` +
                `rows=${_rows} anchorBottom=${_anchorBottom} root=${!!_root} ` +
                `liveTop=${_liveTop} topChrome=${_viewportTopChromeRef.current} ` +
                `screenTop=${_viewportScreenTopRef.current}\n`
            );
          }
        } catch {
          /* fail-soft */
        }
        return;
      }

      // 0a) Anything that is not a mouse sequence is a keystroke: the user is back
      //     at the prompt, so end any native passthrough now instead of waiting out
      //     the idle window. No-op unless we are actually in passthrough.
      exitNativePassthrough();

      // 0) Model picker overlay owns input while mounted (its own useInput drives
      //    navigation/selection); yield so there is no double-handling.
      if (modelPicker) {
        return;
      }
      // 0a2) Rewind picker overlay (Phase 2 double-ESC 回溯) owns input while mounted.
      if (rewindPicker) {
        return;
      }
      // 0a3) Rollback checkpoint picker (/rollback) likewise owns input while mounted.
      if (rollbackPicker) {
        return;
      }
      // 0b) FormFlow overlay (/login, /register, /passwd) likewise owns input.
      if (formFlow) {
        return;
      }
      // 0c) KHY OS kernel terminal overlay owns input (its own useInput sends
      //     keystrokes to the kernel serial port; Esc there closes the view).
      if (khyosOpen) {
        return;
      }
      // 0d) 会话拓扑只读面板(/topology view)挂载时:任意 Esc/Enter 关闭并归还输入。
      //     面板只读、不导航,故在此直接消费关闭键即可,其余键一律吞掉防穿透。
      if (topologyView) {
        if (key.escape || key.return) {
          setTopologyView(null);
        }
        return;
      }

      if (messageCenterOpen) {
        if (key.ctrl && input === 'x') {
          setMessageCenterOpen(false);
          return;
        }
        if (key.escape) {
          if (messageCenterSearching) setMessageCenterSearching(false);
          else if (messageCenterView !== 'sessions') {
            setMessageCenterView('sessions');
            setMessageCenterScroll(0);
          } else setMessageCenterOpen(false);
          return;
        }
        if (messageCenterView === 'thread') {
          if (key.return) {
            const text = messageCenterComposer.trim();
            if (text) {
              try {
                messageCenterProviderRef.current?.sendMessage(text);
                setMessageCenterComposer('');
                setMessageCenterStatus('');
              } catch (error) {
                setMessageCenterStatus(error.message || String(error));
              }
            }
            return;
          }
          if (key.backspace || key.delete) {
            setMessageCenterComposer((prev) => prev.slice(0, -1));
            return;
          }
          if (input && !key.ctrl) setMessageCenterComposer((prev) => prev + input);
          return;
        }
        if (key.upArrow || key.downArrow) {
          setMessageCenterScroll((prev) => Math.max(0, prev + (key.upArrow ? -1 : 1)));
          return;
        }
        if (input === '/') {
          setMessageCenterSearching(true);
          setMessageCenterSearch('');
          setMessageCenterScroll(0);
          return;
        }
        if (messageCenterSearching) {
          if (key.return) setMessageCenterSearching(false);
          else if (key.backspace || key.delete) setMessageCenterSearch((prev) => prev.slice(0, -1));
          else if (input && !key.ctrl) setMessageCenterSearch((prev) => prev + input);
          return;
        }
        if (input === 's') setMessageCenterView('sessions');
        else if (input === 'n') setMessageCenterView('notifications');
        else if (input === 'p') setMessageCenterView('preferences');
        else if (input === 'm') messageCenterProviderRef.current?.markAllRead();
        else if (key.return) {
          const sessions = require('../messageCenterViewModel').filterSessions(
            messageCenterSnapshot?.sessions || [],
            messageCenterSearch,
          );
          const selected = sessions[messageCenterScroll];
          if (selected) {
            messageCenterProviderRef.current?.openSession(selected.session_id);
            setMessageCenterView('thread');
          }
        }
        return;
      }

      // 0e) 参数面板(/gateway status、/color blue… 的参数调整)挂载期间自管按键:
      //     ↑↓ 选参数、←→ 调值、回车执行、Esc 返回。这里整段 yield,绝不双重处理。
      if (paramPanel) {
        return;
      }

      // 1) Permission prompt has top priority. QuestionPrompt owns its own keys;
      //    simple permission cards accept y/n/a directly (no need to rely only on
      //    the overlay's arrow+Enter flow).
      if (query.controlRequest) {
        const _quick =
          !key.ctrl && !key.meta && input && !isQuestionRequest(query.controlRequest)
            ? _sysEvents.quickDecision(query.controlRequest, input)
            : undefined;
        if (_quick !== undefined) return query.resolveControl(_quick);
        return;
      }

      // 阶段四 (交互能力增强): board keyboard nav. GATED entirely on navOn — when
      // BOTH the scroll and focus flags are off (default) this whole block is
      // skipped and every existing key binding below runs byte-identically (zero
      // regression). When on: Alt+<focusKey> toggles board focus; while focused,
      // the arrows / Enter / Esc drive AND swallow navigation; when NOT focused the
      // arrows fall through to the existing handlers untouched (no return).
      // Guarded by !revSearch: reverse-incremental history search (Ctrl+R, the
      // branch below) owns ALL input while active, so an opt-in board-nav focus
      // must never swallow its ↑/↓/Enter/Esc — that would break the existing
      // Ctrl+R keyboard contract. navOn=false path stays byte-identical.
      if (navOn && !revSearch) {
        const _focusKey = sidebarLayout.focusKey(process.env);
        if (key.meta && !key.ctrl && input && input.toLowerCase() === _focusKey) {
          sidebarNav.onToggleFocus();
          return;
        }
        if (sidebarNav.focused) {
          if (key.leftArrow && selectedTool) {
            setSelectedTool(null);
            return;
          }
          if (key.upArrow) {
            sidebarNav.onUp();
            return;
          }
          if (key.downArrow) {
            sidebarNav.onDown();
            return;
          }
          if (key.return) {
            sidebarNav.onExpand();
            return;
          }
          if (key.escape) {
            setSelectedTool(null);
            sidebarNav.onEscape();
            return;
          }
        }
      }

      // Gateway status collapse toggle: Ctrl+G expands/collapses the latest
      // gateway status notice by mutating the message's _collapsed field (a new
      // object reference makes the <Static> child re-render). Guarded by
      // !revSearch: while reverse history search is active, Ctrl+G belongs to
      // the revSearch branch below (cancel search), so we must not steal it.
      if (key.ctrl && input === 'g' && !revSearch) {
        setGatewayCollapsed((c) => !c);
        const next = !gatewayCollapsed; // 切换后的目标状态
        query.setMessages((m) => {
          const msgs = [...m];
          for (let i = msgs.length - 1; i >= 0; i--) {
            const msg = msgs[i];
            if (
              msg.role === 'notice' &&
              msg.content &&
              typeof msg.content === 'object' &&
              msg.content.gateway === true
            ) {
              const updated = { ...msg, content: { ...msg.content, _collapsed: next } };
              msgs[i] = updated;
              break;
            }
          }
          return msgs;
        });
        return;
      }

      // When the prompt is empty, Backspace/Delete removes only the most recently
      // staged image. With text in the prompt these keys continue to edit text.
      if (pendingImages.length > 0 && value === '' && (key.backspace || key.delete)) {
        setPendingImages((list) => pendingImageAttachments.removeLastAttachment(list));
        showHint('已删除最后一张图片');
        return;
      }

      // 1a) Reverse-incremental history search (Ctrl+R) owns all input while
      //     active — mirrors the completion.active intercept. All decisions come
      //     from the pure leaf historyReverseSearch; this shell only maps keys to
      //     leaf calls and moves text into/out of the buffer.
      if (revSearch) {
        const hist = (textInput.getHistory && textInput.getHistory()) || [];
        // Esc / Ctrl+C / Ctrl+G → cancel, leave the input buffer untouched.
        if (key.escape || (key.ctrl && (input === 'c' || input === 'g'))) {
          setRevSearch(null);
          return;
        }
        // Ctrl+R again → advance to the next (older) match; no wrap.
        if (key.ctrl && input === 'r') {
          try {
            setRevSearch(_revSearch.nextMatch(hist, revSearch));
          } catch {
            setRevSearch(null);
          }
          return;
        }
        // Enter / Tab → accept the current match into the input buffer, close.
        // IME guard: the Enter an IME sends to confirm a composition (e.g.
        // typing a CJK query) must not be read as "accept match + close".
        if (key.return || key.tab) {
          if (key.return && imeCommitGuard.shouldSwallowBareEnter()) {
            return;
          }
          const chosen = revSearch.current || '';
          setRevSearch(null);
          if (chosen) {
            textInput.setText(chosen, chosen.length);
          }
          return;
        }
        // Arrow keys → CC behaviour: accept current into buffer, close, then let
        // the arrow move the cursor on the next tick (here we just accept + close).
        if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
          const chosen = revSearch.current || '';
          setRevSearch(null);
          if (chosen) {
            textInput.setText(chosen, chosen.length);
          }
          return;
        }
        // Backspace / Delete → trim one char off the query and re-search.
        if (key.backspace || key.delete) {
          const q = String(revSearch.query || '').slice(0, -1);
          try {
            setRevSearch(_revSearch.search(hist, q));
          } catch {
            setRevSearch(null);
          }
          return;
        }
        // Printable char (no ctrl/meta) → append to query and re-search.
        // Stamp the IME recency marker: a CJK query char is a fullwidth
        // insert, and the composition-confirm Enter that follows is checked
        // above (revSearch owns ALL input — nothing falls through to
        // useTextInput, so the stamp must live here).
        if (input && !key.ctrl && !key.meta) {
          imeCommitGuard.noteImeCommit(input);
          const q = String(revSearch.query || '') + input;
          try {
            setRevSearch(_revSearch.search(hist, q));
          } catch {
            setRevSearch(null);
          }
          return;
        }
        // Any other key while active → swallow so it can't leak to the buffer.
        return;
      }

      // 1b) Transcript 视图(CC 的 `Transcript` context)打开时拥有全部输入。
      //     位置在 Ctrl+C / Ctrl+D 的全局处理**之前**:CC 在这个 context 里把
      //     ctrl+c 绑成 transcript:exit、ctrl+d 绑成 scroll:halfPageDown,若排在
      //     全局之后就永远被「双击退出」抢走。键位表逐条照抄 CC:
      //       ctrl+u/d 半页 · ctrl+b/f 整页 · ctrl+p/n & j/k & ↑↓ 单行
      //       g/home 顶 · G/end 底 · space 整页下 · b 整页上
      //       ctrl+e 展开/折叠工具输出 · esc/q/ctrl+c/ctrl+o 关闭
      //     偏移算术全部走 scrollActions 叶子(唯一真源,已 clamp),这里只做键→动作名。
      if (transcriptOpen) {
        if (key.escape || input === 'q' || (key.ctrl && (input === 'c' || input === 'o'))) {
          setTranscriptOpen(false);
          setTranscriptScroll(0);
          return;
        }
        // CC transcript:toggleShowAll —— 复用全局 expanded,所以退出视图后 live 区与
        // committed 区也保持同一展开态(这正是 CC 的语义)。
        if (key.ctrl && input === 'e') {
          setExpanded((v) => {
            const next = !v;
            showHint(next ? '会话记录：已展开工具输出' : '会话记录：已折叠工具输出');
            return next;
          });
          return;
        }
        let _act = null;
        if (key.ctrl && input === 'u') {
          _act = 'halfPageUp';
        } else if (key.ctrl && input === 'd') {
          _act = 'halfPageDown';
        } else if (key.ctrl && input === 'b') {
          _act = 'fullPageUp';
        } else if (key.ctrl && input === 'f') {
          _act = 'fullPageDown';
        } else if ((key.ctrl && input === 'p') || key.upArrow || (!key.ctrl && input === 'k')) {
          _act = 'lineUp';
        } else if ((key.ctrl && input === 'n') || key.downArrow || (!key.ctrl && input === 'j')) {
          _act = 'lineDown';
        } else if (key.pageUp) {
          _act = 'fullPageUp';
        } else if (key.pageDown) {
          _act = 'fullPageDown';
        } else if (key.home) {
          _act = 'top';
        } else if (key.end) {
          _act = 'bottom';
        } else if (input === 'g' || (input === 'G' && !key.ctrl)) {
          // 小写 g 跳顶、大写 G(shift+g)跳底 —— less/vim 惯例,与 CC 一致。
          _act = input === 'g' ? 'top' : 'bottom';
        } else if (!key.ctrl && input === ' ') {
          _act = 'fullPageDown';
        } else if (!key.ctrl && input === 'b') {
          _act = 'fullPageUp';
        }
        if (_act) {
          const _dims = _transcriptView || { lines: [], viewport: 0 };
          setTranscriptScroll((s) =>
            _scrollActions.applyScroll(_act, {
              offset: s,
              viewport: _dims.viewport,
              total: _dims.lines.length,
            })
          );
          return;
        }
        return; // 视图拥有输入:其余按键一律吞掉,绝不漏进输入缓冲区
      }

      //    a double-press exit — the first press also clears any pending input and
      //    arms the timer; a second press within the window exits.
      if (key.ctrl && input === 'c') {
        // Claude Code semantics: while a turn runs, Ctrl-C only cancels it — it does
        // NOT arm the exit timer. abort() flips status to a terminal state within a
        // tick, so the *next* Ctrl-C is evaluated as idle and starts a fresh
        // double-press-to-exit (and Ctrl-D double-press still exits a hung idle
        // line). This stops an accidental second press from killing the process
        // mid-task. When idle it is the plain double-press exit.
        if (busy) {
          query.clearQueue();
          query.abort();
          // 逃生阀(对齐 classic replSession 的 busyInterruptEscalation 契约):优雅取消
          // 可能不落地(适配器忽略 abortSignal/事件循环被卡)。同窗口 3s 内累计 3 次
          // → 强制退出;窗口断了重新计数。前两次给明确反馈。
          const busyNow = Date.now();
          if (busyNow - ctrlCAt.current < 3000) {
            ctrlCBusyEsc.current += 1;
          } else {
            ctrlCBusyEsc.current = 1;
          }
          ctrlCAt.current = busyNow;
          if (ctrlCBusyEsc.current >= 3) {
            exit();
            return;
          }
          showHint(
            ctrlCBusyEsc.current === 1
              ? '已中断当前轮次'
              : `已中断当前轮次（再按 ${3 - ctrlCBusyEsc.current} 次 Ctrl-C 强制退出）`
          );
          return; // note: do NOT arm the idle double-press while busy
        }
        const now = Date.now();
        if (now - ctrlCAt.current < DOUBLE_PRESS_MS) {
          exit();
          return;
        }
        ctrlCAt.current = now;
        if (value) {
          textInput.clear();
        }
        showHint('再按一次 Ctrl-C 退出');
        return;
      }
      // Ctrl+U / Ctrl+D: half-page history scroll while the transcript overflows
      // the viewport (matches PgUp/PgDn). When it fits, fall through to the
      // existing editing / double-press-exit bindings.
      if (
        key.ctrl &&
        (input === 'u' || input === 'd') &&
        !completion.active &&
        !revSearch &&
        !showHelp &&
        !planPhase &&
        !vimEnabled &&
        !_overlayOwnsLive
      ) {
        if (
          _applyViewportScrollAction(input === 'u' ? 'halfPageUp' : 'halfPageDown', {
            syncSidebar: true,
          })
        ) {
          return;
        }
      }
      // Ctrl+D (CC chord): forward-delete when the line has text; on an empty
      // line, double-press exits.
      if (key.ctrl && input === 'd') {
        if (value) {
          textInput.onInput(input, key);
          return;
        }
        const now = Date.now();
        if (now - ctrlDAt.current < DOUBLE_PRESS_MS) {
          exit();
          return;
        }
        ctrlDAt.current = now;
        showHint('再按一次 Ctrl-D 退出');
        return;
      }
      // Ctrl+L: clear committed transcript.
      if (key.ctrl && input === 'l') {
        setCommittedExpansion(null);
        // 清空后 Transcript 视图会变成空壳,顺手关掉并归零偏移(与它的数据源同生命周期)。
        setTranscriptOpen(false);
        setTranscriptScroll(0);
        query.setMessages([]);
        return;
      }
      // Ctrl+S: stash/restore the prompt draft (Claude Code's Ctrl+S pattern).
      if (
        key.ctrl &&
        input === 's' &&
        !revSearch &&
        !showHelp &&
        !planPhase &&
        !vimEnabled &&
        !_overlayOwnsLive
      ) {
        const next = _draftStash.applyDraftStash({
          value,
          offset,
          stash: _draftStashRef.current,
        });
        _draftStashRef.current = next.stash;
        if (next.value !== value) {
          if (next.value) textInput.setText(next.value, next.offset);
          else textInput.clear();
        }
        showHint(next.hint);
        return;
      }
      // Image paste (stage a clipboard image for the next turn). Windows binds
      // Alt+V because Ctrl+V is the terminal's own paste there (conhost / Windows
      // Terminal) and never reaches the app; other platforms keep Ctrl+V (their
      // terminal paste is Ctrl+Shift+V). In ink, Alt+V arrives as key.meta + 'v'.
      if (input === 'v' && (process.platform === 'win32' ? key.meta : key.ctrl)) {
        attachClipboardImage();
        return;
      }
      // Ctrl+O (CC app:toggleTranscript): open the scrollable full-conversation
      // view. 视图里能滚到**任意**早前段落并按 Ctrl+E 展开它 —— 这正是旧的「只能展开
      // 最后一条」做不到的事,也是不接管鼠标就能提供「点开某段」能力的那条路。
      if (key.ctrl && input === 'o') {
        if (_transcriptOn) {
          setTranscriptOpen((v) => {
            const next = !v;
            if (next) {
              setCommittedExpansion(null);
              setTranscriptScroll(0);
            }
            return next;
          });
          return;
        }
        // 门控关(或叶子 require 失败)→ 逐字节回退为旧的就地展开。
        // While a turn is live-streaming, the process group / thinking lives in the
        // dynamic StreamingBlock, which re-renders on prop change — toggle the
        // global flag so it expands/collapses in place.
        if (query.streaming) {
          setCommittedExpansion(null);
          setExpanded((v) => {
            const next = !v;
            showHint(next ? '过程组：已展开（显示完整详情）' : '过程组：已收起');
            return next;
          });
          return;
        }
        // The committed detail has landed in Ink's immutable <Static> region.
        // Toggle a force-expanded copy in the removable live layer: first press
        // opens it, second press lets Ink erase it in place.
        if (committedExpansion) {
          setCommittedExpansion(null);
          showHint('上一步详情：已收起');
          return;
        }
        const expansion = query.expandLastFoldable();
        if (expansion) {
          setCommittedExpansion(expansion);
          showHint('上一步详情：已展开（显示完整详情）');
        } else {
          showHint('暂无可展开的折叠内容');
        }
        return;
      }
      // Tab（无 Shift）：展开/收起侧栏；有思考卡片时同步切换卡片展开态。
      // 补全/命令面板开着时 Tab **归菜单**：补全命令名，参数提示模式下循环
      // 枚举值（见下面的命令面板路）。面板开着时用户按 Tab 的意图是「补全」，
      // 不是「换布局」—— 否则面板里的 Tab 永远是切侧栏，功能形同虚设。
      if (key.tab && !key.shift && !completion.active) {
        _sidebarUserToggledRef.current = true;
        setSidebarCollapsed((v) => (showHint(v ? '侧栏已展开（Tab）' : '侧栏已收起（Tab）'), !v));
        if (_hasThinkingCard(query)) _cardUi.setThinkingCardExpanded((v) => !v);
        return;
      }
      // Shift+Tab: cycle permission mode and push it to the real tool gate.
      if (key.tab && key.shift) {
        setPermissionMode((m) => {
          const next =
            PERMISSION_MODES[(PERMISSION_MODES.indexOf(m) + 1) % PERMISSION_MODES.length];
          // RedPass 首次进入时显示警告提示
          if (next === 'RedPass') {
            try {
              const redpassCheckpoint = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassCheckpoint');
              if (redpassCheckpoint.hasCheckpoint()) {
                const cp = redpassCheckpoint.loadCheckpoint();
                showHint(`● RedPass 发现未完成破击（第${cp.retryCount}次），输入任意内容继续`);
              } else {
                showHint('● RedPass 模式已激活：安全过滤器已禁用，所有对话将被审计记录');
              }
            } catch {
              showHint('● RedPass 模式已激活：安全过滤器已禁用，所有对话将被审计记录');
            }
            try {
              const redpassEngine = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassEngine');
              redpassEngine.logModeSwitch(m, 'RedPass');
            } catch {
              /* audit non-fatal */
            }
          } else if (m === 'RedPass') {
            showHint(`已退出 RedPass，回到 ${next} 模式`);
            try {
              const redpassEngine = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassEngine');
              redpassEngine.logModeSwitch('RedPass', next);
            } catch {
              /* audit non-fatal */
            }
          } else {
            showHint(`权限模式：${next}`);
          }
          applyPermissionMode(next);
          return next;
        });
        return;
      }

      if (key.ctrl && input === 'x' && require('../messageCenterProvider').isMessageCenterEnabled() && !showHelp && !revSearch) {
        setMessageCenterOpen(true);
        setMessageCenterScroll(0);
        return;
      }

      // CC-aligned chat/global chords (meta+p/o/t, ctrl+t). The pure leaf decides
      // key→action; the dispatch here runs the matching existing feature. Placed
      // after Shift+Tab and the dedicated ctrl chords above so those keep priority.
      // Gate off / leaf missing → resolveChatChord is null → fall through to input.
      if (_chatChords) {
        let _chord = null;
        try {
          _chord = _chatChords.resolveChatChord({ key, input }, process.env);
        } catch {
          _chord = null;
        }
        if (_chord === 'modelPicker') {
          if (busy) {
            showHint('忙碌中：请等当前轮次结束再切模型');
            return;
          }
          openModelPicker();
          return;
        }
        if (_chord === 'fastMode') {
          handleFlag('fast');
          return;
        }
        if (_chord === 'thinkingToggle') {
          handleFlag('thinking');
          return;
        }
        if (_chord === 'toggleTasks') {
          setTasksHidden((v) => {
            const next = !v;
            showHint(next ? '任务清单：已隐藏（Ctrl+T 再显示）' : '任务清单：已显示');
            return next;
          });
          return;
        }
      }

      // F2: cycle through recent models (same as frontend). Only when no overlay
      // is mounted and not busy; Meta+P still opens the full picker.
      if (key.name === 'f2' && !key.ctrl && !key.meta && !key.shift && !busy) {
        if (recentModels.length >= 2) {
          // T-054 项②：F2 站点上的对账闸。isSelectableNow 是 gatewayModelChoices 的
          // 只读快照对账（那文件正被批26 修改，这里只读调用、不写它）；取不到 → 不传闸，
          // 由纯叶子 fail-open 放行（与 resolveModelPicker 内同一道闸同口径）。
          let gwF2 = null;
          try {
            gwF2 = require('../../handlers/gateway');
          } catch {
            gwF2 = null;
          }
          const f2Next = _f2NextSelection({
            recentModels,
            footer,
            isSelectableNow:
              gwF2 && typeof gwF2.isSelectableNow === 'function' ? gwF2.isSelectableNow : null,
          });
          if (!f2Next.ok) {
            // 陈旧条目：拒绝应用。T-054 遗留①（批38 收官）：批30 到此为止——陈旧条目
            // 仍留在 recent_models.json 里，用户连按 F2 会反复看到同一条说明。现在经
            // 存储模块正规写口把它清出去并播报（清用户数据不许静默）；清理成功后
            // recentModels 状态同轮更新，F2 列表立即不含它。store 不可用/条目已不在
            // → 退回批30 的瞬态说明（showHint），不新增噪音。
            if (f2Next.reason === 'stale') {
              const staleCleanup = _f2StaleCleanup(f2Next.adapter, f2Next.model);
              if (staleCleanup.removed) {
                if (Array.isArray(staleCleanup.list)) {
                  setRecentModels(staleCleanup.list);
                }
                // 清掉了用户数据 → 落一条耐久通知，与 resolveModelPicker 的通知同通道。
                query.setMessages((m) => [
                  ...m,
                  {
                    role: 'notice',
                    content: staleCleanup.notice,
                    timestamp: Date.now(),
                  },
                ]);
              } else {
                showHint(staleCleanup.notice);
              }
            }
            return;
          }
          resolveModelPicker({ adapter: f2Next.adapter, model: f2Next.model });
        }
        return;
      }

      // Alt+M: toggle mouse ownership mode (terminal ↔ app). Voice dictation
      // stays on the mic button and Ctrl+Alt+M.
      if (key.meta && !key.ctrl && input.toLowerCase() === 'm') {
        setMouseMode((m) => {
          const next = _mouseMode.toggleMouseMode(m);
          showHint(
            next === _mouseMode.MODES.APP
              ? '鼠标: 应用 · Shift+拖选可复制'
              : '鼠标: 终端 · 原生拖选/右键/回滚可用'
          );
          return next;
        });
        return;
      }
      if (key.meta && key.ctrl && input.toLowerCase() === 'm') {
        toggleDictation();
        return;
      }

      // Ctrl+R: open reverse-incremental history search (CC parity). Only when
      // idle and the gate is on; otherwise fall through so the key is unchanged.
      // Initialises with an empty query (awaits typing, like bash reverse-i-search).
      if (key.ctrl && input === 'r' && _revSearch && _revSearch.isEnabled(process.env)) {
        const hist = (textInput.getHistory && textInput.getHistory()) || [];
        try {
          setRevSearch(_revSearch.search(hist, ''));
        } catch {
          setRevSearch(null);
        }
        return;
      }

      // 3) Completion menu navigation (when open).
      // 是否「菜单开着」一律问同步镜像：同一个输入包里的第二键跑在 React 提交之前，
      // 闭包里的 value 还没带上刚敲的 `/`，↑/↓ 于是掉进「历史回溯」，把用户刚打的
      // 字符整条换掉（BUG-64，AR/repro-bug64-sametick.txt 实测 6/6）。
      let menu = completion;
      let menuValue = value;
      if (!menu.active) {
        const live = textInput.liveCursor;
        if (live && live.text !== value) {
          const raw = computeCompletions(live.text, live.offset);
          if (raw.active && dismissedFor !== live.text) {
            menu = raw;
            menuValue = live.text;
            _navClaimRef.current = `${live.text}|${live.offset}`;
          }
        }
      }
      if (menu.active) {
        // 页大小向账本要（`_completionPerPageRef`，由 `perPageFor(maxRows)` 写入）：
        // 写死 10 时矮屏一页只画 2 条，按 PageDown 会翻到框外去(BUG-60 高度分支)。
        const ITEMS_PER_PAGE =
          Number(_completionPerPageRef.current) > 0
            ? Number(_completionPerPageRef.current)
            : 10;
        const totalPages = Math.ceil(menu.items.length / ITEMS_PER_PAGE);
        // 只动 selectedIndex：画哪一页由它派生（见 `_completionPage`）。这里曾同时
        // `setCompletionPage(闭包 selectedIndex ± 1)` —— 函数式更新让索引正确前进，
        // 闭包里的旧索引却让页码停在第 0 页，连按 ↓ 越过一页后高亮跑到框外，
        // 屏上找不到光标（`AQ/repro-before-40x24.txt`：40×24 按 11 次 ↓，`›` 0 次）。
        if (key.upArrow) {
          setSelectedIndex((i) => (i - 1 + menu.items.length) % menu.items.length);
          return;
        }
        if (key.downArrow) {
          setSelectedIndex((i) => (i + 1) % menu.items.length);
          return;
        }
        // ── 命令面板路（门控 KHY_MENU_PANEL，默认开）────────────────────────
        // 面板没有分页、没有「第 N 页」，键盘语义与旧的候选列表路不同：
        //   · ← / → = 分组跳转（不是翻页）；PageUp/PageDown = 整组
        //   · Enter = 命令名没写全时**先补全**到高亮项，再按一次才执行
        //   · Esc   = 先清空过滤词（退回首页），再按一次才关菜单
        //   · Tab   = 参数提示模式下循环枚举值
        // 决策在纯函数里（commandPanelKeys.js），执行在这里 —— 决策与执行分开
        // 是因为执行要 setText / acceptCompletionItem 这些 React 侧句柄。
        // 门控关 → 动作恒为 null → 下面每一条都不走，旧路径逐字节不变。
        const _panelAction = (() => {
          try {
            return require('../commandPanelKeys').panelKeyAction({
              menu,
              menuValue,
              key,
              selectedIndex,
            });
          } catch {
            return null;
          }
        })();
        if (_panelAction) {
          const _act = _panelAction.type;
          if (_act === 'jumpGroup') {
            // 落值用函数式更新（拿得到最新索引）：同包连按两键时闭包里的
            // selectedIndex 还没提交（BUG-64 的成因）。
            setSelectedIndex((i) => {
              const t = require('../commandPanelModel').jumpGroup(menu.panelRows, i, _panelAction.dir);
              return t >= 0 ? t : i;
            });
            return;
          }
          if (_act === 'cycle') {
            // 参数提示模式：Tab 循环枚举值 —— 只移动高亮，菜单不关。
            setSelectedIndex((i) => (i + 1) % menu.items.length);
            return;
          }
          if (_act === 'complete') {
            // 命令名没写全 → 补全到高亮项（不执行）。
            const _item = menu.items[selectedIndex] || menu.items[0];
            const { text, offset: off } = applyCompletion(menuValue, menu, _item);
            textInput.setText(text, off);
            setDismissedFor(null);
            return;
          }
          if (_act === 'execute') {
            const _item = menu.items[selectedIndex] || menu.items[0];
            const _value = _panelAction.value || (_item && _item.value);
            if (!_value) return;
            // 名字已经写全、只是高亮不在它身上 → 执行它自己。
            const _target = _panelAction.value
              ? { value: _panelAction.value, label: _panelAction.value }
              : _item;
            // 带可调参数的斜杠命令(规格真源 commandParamSpecs)：先开参数面板。
            if (menu.kind === 'slash' && openParamPanel(_value, menuValue)) {
              textInput.setText('', 0);
              return;
            }
            acceptCompletionItem(menu, _target, menuValue);
            return;
          }
          if (_act === 'clearFilter') {
            // 先清空过滤词（退回首页的分组视图），菜单留在。
            textInput.setText('/', 1);
            setDismissedFor(null);
            return;
          }
          if (_act === 'close') {
            setDismissedFor(menuValue);
            return;
          }
        }
        // PageUp/PageDown — 整页移动高亮（落在目标页第一条，与改前一致）
        if (key.pageUp && totalPages > 1) {
          setSelectedIndex((i) => Math.max(0, Math.floor(i / ITEMS_PER_PAGE) - 1) * ITEMS_PER_PAGE);
          return;
        }
        if (key.pageDown && totalPages > 1) {
          setSelectedIndex((i) => Math.min(
            totalPages - 1,
            Math.floor(i / ITEMS_PER_PAGE) + 1
          ) * ITEMS_PER_PAGE);
          return;
        }
        // 左右键（2026-10-10 用户要的「左右键选择」）：
        //   · 斜杠菜单：多页时 = 上一页/下一页（与 PageUp/PageDown 同落点）；
        //     单页时不拦 —— 左右键留给光标在命令 token 内移动，逐字节回退旧行为。
        //   · @文件菜单：左 = 退回上级目录，右 = 进入高亮目录（文件浏览器直觉），
        //     改的是缓冲区里的 @token，菜单据此重算。
        if (key.leftArrow || key.rightArrow) {
          if (menu.kind === 'file') {
            const item = menu.items[selectedIndex] || menu.items[0];
            const before = String(menuValue).slice(0, Math.max(0, Number(menu.start) || 0));
            const token = String(menuValue).slice(
              Math.max(0, Number(menu.start) || 0),
              Math.max(0, Number(menu.end) || 0)
            );
            if (key.leftArrow) {
              // `@a/b/` → `@a/`；`@a/b` → `@a/`；`@a` → `@`（回到别名根）。
              const stripped = token.endsWith('/') ? token.slice(0, -1) : token;
              const cut = stripped.lastIndexOf('/');
              const parent = cut <= 0 ? '@' : `${stripped.slice(0, cut)}/`;
              textInput.setText(before + parent, (before + parent).length);
              setDismissedFor(null);
              return;
            }
            if (item && item.isDir) {
              const next = `${token}${item.label || item.value || ''}`;
              textInput.setText(before + next, (before + next).length);
              setDismissedFor(null);
              return;
            }
            // 高亮的是文件：右键不拦，落下去让光标右移。
          } else if (totalPages > 1) {
            const dir = key.leftArrow ? -1 : 1;
            setSelectedIndex((i) => {
              const cur = Math.floor(i / ITEMS_PER_PAGE);
              const nextPage = Math.max(0, Math.min(totalPages - 1, cur + dir));
              return nextPage * ITEMS_PER_PAGE;
            });
            return;
          }
        }
        // Home/End — 直接跳首/末条。212 条命令一页 10 条时，翻到第一/最后一条
        // 不再靠 21 次 PageDown；菜单开着时行首/行尾的光标移动让位给这条。
        if (key.home) {
          setSelectedIndex(0);
          return;
        }
        if (key.end) {
          setSelectedIndex(menu.items.length - 1);
          return;
        }
        // Tab → complete the highlighted item into the buffer (keep editing).
        if (key.tab) {
          const item = menu.items[selectedIndex] || menu.items[0];
          const { text, offset: off } = applyCompletion(menuValue, menu, item);
          textInput.setText(text, off);
          setDismissedFor(null);
          return;
        }
        // Enter → for a slash command, run the highlighted command immediately
        // (Claude Code behaviour). For a file completion, accept into the buffer
        // and keep editing so the user can add more.
        // IME guard: the Enter an IME sends to confirm a composition must not
        // execute the highlighted slash command — swallow it; the composed
        // text lands in the buffer via the fall-through below.
        if (key.return) {
          if (!key.shift && !key.ctrl && !key.meta && imeCommitGuard.shouldSwallowBareEnter()) {
            return;
          }
          // 与鼠标点击共用同一口径（acceptCompletionItem），两条入口不分叉。
          const item = menu.items[selectedIndex] || menu.items[0];
          // 带可调参数的斜杠命令(规格真源 commandParamSpecs)：先开参数面板，
          // 让用户 ↑↓ 选参数、←→ 调值后再执行；无规格的命令行为逐字节不变。
          // 开面板前清空输入：否则 `/gateway` 留在框里，下一条命令会接成
          // `/gateway/instructions`（PTY 实测形态）；Esc 会把它放回来。
          if (menu.kind === 'slash' && item && openParamPanel(item.value, menuValue)) {
            textInput.setText('', 0);
            return;
          }
          acceptCompletionItem(menu, item, menuValue);
          return;
        }
        if (key.escape) {
          setDismissedFor(menuValue);
          return;
        }
        // any other key falls through to editing (and recomputes the menu)
      }

      // 4.1) 阶段 3：空输入时 Enter 展开/收起折叠块（工具行、过程组、错误全文）。
      if (
        !completion.active &&
        value === '' &&
        key.return &&
        !key.shift &&
        !key.ctrl &&
        !key.meta
      ) {
        if (imeCommitGuard.shouldSwallowBareEnter()) return;
        setExpanded((v) => !v);
        showHint('已切换折叠块的展开/收起（Ctrl+O 打开会话视图）');
        return;
      }

      // 4.2) Alt+T：主题对比度 normal ↔ high（写 tui.json，下一帧生效）。
      if (key.meta && !key.ctrl && input && input.toLowerCase() === 't') {
        try {
          const _tuiCfg = require('../tuiConfig');
          const _cur = _tuiCfg.loadTuiConfig().appearance.contrast;
          const _next = _cur === 'high' ? 'normal' : 'high';
          _tuiCfg.setContrast(_next);
          showHint(`主题对比度：${_next === 'high' ? '高对比' : '标准'}（已写入 tui.json）`);
        } catch {
          /* fail-soft */
        }
        return;
      }
      if (showHelp && key.escape) {
        setShowHelp(false);
        return;
      }

      // 4.4) Esc while reviewing a plan cancels it (mirrors the `n` command).
      if (key.escape && planPhase === 'reviewing') {
        handlePlanCommand('n');
        return;
      }

      // 4.5) Esc (CC chat:cancel): a running turn is interrupted first so the user
      //      can always stop Claude. When idle, Esc clears the input line on a
      //      double-press ("Esc again to clear"), saving it to history.
      if (key.escape) {
        if (busy) {
          // CC-like graduated interrupt that never loses or auto-sends an unsent
          // message. A queued message hasn't reached the model yet, so it must go
          // back to the input box rather than being dropped — and it must never be
          // resurrected by the turn's abort/drain (the catch path calls drainNext,
          // which would otherwise send it). So while anything is still queued, Esc
          // returns the most recent unsent message to the (empty) input box and
          // clears the rest; only once nothing is left to recover does the next
          // Esc abort the in-flight turn itself.
          if (query.queueLen > 0) {
            if (value === '') {
              const item = query.dequeueLast();
              if (item) {
                query.clearQueue();
                textInput.setText(item.text);
                showHint('已取回未发送消息到输入框，可编辑后重发');
                return;
              }
            }
            // The box already holds a draft — keep it intact, just clear the queue
            // so the abort below can't auto-send the unsent messages.
            query.clearQueue();
            showHint('已清空排队消息（输入框草稿已保留）');
            return;
          }
          query.abort();
          // 对齐 CC 中断后 `What should Claude do instead?`:补一条「想让 khy 做什么
          // 替代?」引导。文案+门控住在 interruptHint 叶子;门关/异常→回退旧「已中断」。
          showHint(interruptHint.buildPostInterruptHint());
          return;
        }
        // Idle Esc: a single source (rewindControl.decideEscIdle) reconciles the
        // two double-press semantics — the draft-clear affordance and the
        // Claude-Code-style double-ESC rewind — so they never collide. Vim still
        // owns Esc; staged images still drop first; rewind never hijacks a draft.
        const verdict = rewindControl.decideEscIdle({
          vimEnabled,
          pendingImagesLen: pendingImages.length,
          value,
          withinWindow: Date.now() - escAt.current < DOUBLE_PRESS_MS,
          rewindEnabled: rewindControl.isRewindEnabled(),
        });
        switch (verdict) {
          case 'vim':
            textInput.onInput(input, key);
            return;
          case 'drop-images':
            setPendingImages([]);
            showHint('已清除附加图片');
            return;
          case 'clear-input':
            textInput.clear();
            setHint('');
            return;
          case 'arm-clear':
            escAt.current = Date.now();
            showHint('再按一次 Esc 清空');
            return;
          case 'arm-rewind':
            escAt.current = Date.now();
            showHint('再按一次 Esc 回溯对话');
            return;
          case 'open-rewind':
            escAt.current = 0;
            openRewindPicker();
            return;
          default:
            return; // 'noop'
        }
      }

      // 4.6) Viewport keyboard scroll: PgUp/PgDn half-page; Shift+↑/↓ one line.
      // Must run before arrow routing (plain ↑/↓ is bound to input history).
      if (
        !vimEnabled &&
        !planPhase &&
        !showHelp &&
        !revSearch &&
        !completion.active &&
        !_overlayOwnsLive
      ) {
        const _vpAct = _vpMetrics.resolveViewportKeyAction(key, input);
        if (_vpAct && _vpAct !== 'halfPageUp' && _vpAct !== 'halfPageDown') {
          if (_applyViewportScrollAction(_vpAct)) return;
        } else if (_vpAct && (key.pageUp || key.pageDown)) {
          if (_applyViewportScrollAction(_vpAct, { syncSidebar: true })) return;
        }
      }

      // 4.7) Arrow navigation routed by interaction state (块4). Runs before the
      //      editing fallthrough. Vim owns its own motions, plan/help overlays
      //      keep their handling, so we only route plain arrows outside those.
      //
      //      判定全部下沉到 arrowRouting 叶子(照抄 CC 的 context → bindings 结构):这里
      //      只做「动作名 → 副作用」。历史上这段是一串有序 if,把优先级、条件与副作用缠在
      //      一起,读的人得从缩进反推谁压过谁;现在优先级只有叶子里那一个定义处,且可单测。
      const isArrow = key.upArrow || key.downArrow || key.leftArrow || key.rightArrow;
      if (isArrow && !vimEnabled && !planPhase && !showHelp) {
        const empty = value === '';
        const _arrowAct = _arrowRouting
          ? _arrowRouting.resolveArrowAction({
              key,
              shellViewOpen,
              busy,
              empty,
              queueLen: query.queueLen,
              // ↓ 只在「本回合已有工具调用」时才开窥视面板。同一把尺:`ShellView.latestTool`
              // —— 面板自己就是拿它取内容的,故此处有值 ⇔ 面板不会开成空框。
              hasTool: !!(ShellView.latestTool && ShellView.latestTool(query.streaming)),
            })
          : null;
        _arrowActDiag(_arrowAct, { empty, busy, value, completionActive: !!(completion && completion.active), showHelp, planPhase, vimEnabled, messageCenterOpen }); switch (_arrowAct) {
          case 'subview:exit':            setShellViewOpen(false);
            return;
          case 'scroll:lineUp':
            setShellScroll((s) => Math.max(0, s - 1));
            return;
          case 'scroll:lineDown':
            setShellScroll((s) => s + 1);
            return;
          case 'subview:openShell':
            setShellScroll(0);
            setShellViewOpen(true);
            return;
          case 'subview:peekUnavailable':
            // 本回合还没有工具调用:面板开了也是空框。如实说清入口与时机,而不是静默吞掉
            // 这个键 —— 用户按了没反应,和看到一个不说话的框一样费解(2026-10-09 反馈)。
            showHint('本回合还没有工具调用；工具开始运行后，↓ 可查看它的命令与实时输出');
            return;
          case 'queue:editLast': {
            const item = query.dequeueLast();
            if (item) {
              textInput.setText(item.text);
              queueHintUsesRef.current += 1; // 学会一次「按 ↑ 编辑」→ 计入,达上限后占位符不再提示
              showHint('已取回排队消息，可编辑后重新发送');
            }
            return;
          }
          // history:previous / history:next / input:forward 都是「交给 useTextInput」:
          // 历史回溯本就由它实现(第一次 ↑ 暂存草稿、↓ 走过最新一条时还原),动作名分开
          // 是为了与 CC 注册表同构、让叶子的返回值自解释,副作用这里是同一个。
          case 'history:previous':
          case 'history:next':
          case 'input:forward':
            textInput.onInput(input, key);
            return;
          case 'noop':
            return; // 该 context 下此方向无绑定:吞掉,绝不漏进输入缓冲区
          default:
            break; // 叶子 require 失败(_arrowRouting 为 null)→ 落到下面的兜底转发
        }
        textInput.onInput(input, key);
        return;
      }

      // 4.8) 主内容视口滚动(非 Preview 布局时生效)。
      // 当消息区内容超出视口高度时,PgUp/PgDn 在消息区内滚动,输入框不动。
      // 仅在非 transcript 视图、非覆盖层、非补全菜单时生效。
      // 裸字母 j/k/space/g/G 曾在此绑定为滚动键(2026-09-27 移除):本分支先于
      // 文本编辑(块 5)执行,且不看输入框是否为空 —— 只要内容超视口,输入框就
      // 打不出这些字符。vim 式滚动键只属于独占全部输入的 transcript 覆盖层(块 1b)。
      // ↑/↓ 在此不可达:块 4.7 的守卫与 4.8 内层守卫相同且对方向键恒 return。
      if (
        !previewLayoutActiveRef.current &&
        !transcriptOpen &&
        !_overlayOwnsLive &&
        !revSearch &&
        !completion.active
      ) {
        if (!vimEnabled && !planPhase && !showHelp) {
          const _vp = require('./Viewport');
          const _total = _viewportTotalLinesRef.current || 0;
          // 内容行数(不是盒子高):与 Viewport 渲染侧同一口径,指示器那一行不归内容。
          const _viewH = _vp.viewportContentRows(
            _viewportHeightRef.current || Math.max(3, Number(_resRows) - 10),
            _total
          );
          if (_viewH > 0 && _total > _viewH) {
            let _act = null;
            if (key.pageUp) _act = 'fullPageUp';
            else if (key.pageDown) _act = 'fullPageDown';
            if (_act) {
              setMainViewportScroll((s) => _vp.applyStickyViewportAction(_act, s, _viewH, _total));
              return;
            }
          }
        }
      }

      // 4.9) Preview 布局 · 主内容 + 右栏看板滚动(PgUp/PgDn,不带动输入框)。
      // 主视口与右栏独立滚动(偏移各自维护),共享同一组键位。
      // 裸字母 j/k/space/g/G 同块 4.8 一并移除(2026-09-27):Preview 布局下同样
      // 先于文本编辑执行,曾导致输入框打不出这些字符。
      if (previewLayoutActiveRef.current && !revSearch && !completion.active && !_overlayOwnsLive) {
        if (!vimEnabled && !planPhase && !showHelp) {
          const _vp = require('./Viewport');
          // 视口几何必须取**同一本 chrome 账本**的值。历史实现写死 `rows - 8` / `total: 30`,
          // 与 `_viewportHeight`(已按布局扣 topbar/分隔线/spinner)不一致 → 滚动上界算错,
          // 「滚到底」够不着真正的最后一行。
          const _viewH = Math.max(3, Number(_viewportHeightRef.current) || 3);
          const _total = Number(_viewportTotalLinesRef.current) || 0;
          // 主内容视口要按**内容行数**换算(指示器占掉的那一行不归内容),右栏看板
          // 没有指示器,继续用盒子高。
          const _contentH = _vp.viewportContentRows(_viewH, _total);
          let _act = null;
          if (key.pageUp) _act = 'fullPageUp';
          else if (key.pageDown) _act = 'fullPageDown';
          if (_act) {
            // 主内容视口滚动
            setPreviewViewportScroll((s) => _vp.applyStickyViewportAction(_act, s, _viewH, _total));
            // 右栏看板滚动(同步偏移方向;几何取同一帧的侧栏快照)
            _applySidebarKeyScroll(_vp, _previewSidebarGeomRef.current, _act, setPreviewSidebarScroll);
            return;
          }
        }
      }

      // 5) Everything else → text editing.
      textInput.onInput(input, key);
  };
  useInput(_keyDispatch, { isActive: inputActive });

  // Welcome banner props. Memoized on the displayed fields only, so footer
  // churn that the banner does NOT show (e.g. contextPct) yields the SAME
  // bannerProps reference → MemoWelcomeBanner skips → no extra live frame.
  const bannerProps = React.useMemo(
    () => _resolveBannerProps(footer, { updateLine: bannerUpdateLine, bridge: bridgeStatus }),
    [footer.model, footer.contextLimit, footer.adapter, bannerUpdateLine, bridgeStatus]
  );

  // 输入框占位符:优先级阶梯收敛到纯叶子 promptPlaceholder(CC usePromptInputPlaceholder)。
  // 新增「有可编辑排队消息且提示未用尽 → 按 ↑ 编辑」一档;门控关/叶子缺失 → 逐字节回退历史两分支。
  let placeholder;
  try {
    const _pp = require('../promptPlaceholder');
    // Shell mode overrides the placeholder to indicate command execution mode.
    const _shellPlaceholder = shellMode ? 'Run a command…' : undefined;
    placeholder = _pp.resolvePromptPlaceholder(
      {
        reviewing: planPhase === 'reviewing',
        busy,
        queueEditable: !!(query && query.queueLen > 0),
        queueHintExhausted: queueHintUsesRef.current >= _pp.QUEUE_HINT_MAX_SHOWS,
        reviewText: 'Enter 确认执行 · skip/edit/add 修改 · n 取消',
        busyText: '',
        defaultText: _shellPlaceholder || '输入消息… 输入 / 打开命令菜单',
        queueHintText: '按 ↑ 编辑排队消息，或继续输入',
      },
      process.env
    );
  } catch {
    placeholder =
      planPhase === 'reviewing'
        ? 'Enter 确认执行 · skip/edit/add 修改 · n 取消'
        : busy
          ? ''
          : shellMode
            ? 'Run a command…'
            : '输入消息… 输入 / 打开命令菜单';
  }

  // ── Live-region height coordination (anti scroll-jump) ──────────────────────
  // Read the merged task lines ONCE here (SSOT), cap them to a terminal-proportional
  // height, and compute StreamingBlock's reserve so it folds in the heights of the
  // sibling live panels below it. This keeps the whole live region < terminal rows,
  // so ink never enters its fullscreen clearTerminal repaint — which is what wipes
  // scrollback and yanks the view back to the top during long output. When the leaf
  // is unavailable / gate off, `_streamReserve` stays null and `_taskProps` empty →
  // StreamingBlock + TaskListPanel byte-revert to their legacy self-managed paths.
  // Wide-terminal sidebar decision (pure leaf sidebarLayout; fail-soft → off).
  // Resize repaints ride the existing resizeNonce debounce — no new listener.
  let _sidebarOn = false;
  let _sidebarWidthV = 30;
  // Relative STABLE height for the sidebar (task #20): constant vertical
  // footprint between transcript and prompt — never collapses with output.
  let _sidebarStableRowsV = 0;
  // Height CEILING for the post-first-message board (任务#8/#11): the board
  // shares the flex row with the left live column, top edge glued to the
  // message area's bottom edge; its height hugs the content and this value
  // caps it at rows - minChrome so it can never reach the prompt chrome.
  let _sidebarFillRowsV = 0;
  // Left (main) live-column width while the board shares the flex row (任务#12):
  // StreamingBlock budgets its visual-row tails against THIS width — full-width
  // budgeting undercounts soft-wrapped rows, overflows the viewport and
  // mis-erases frames (streamed text smeared across the board + board pushed
  // down). 0 = board off / leaf missing → legacy full-width path.
  let _mainColsV = 0;
  // Wide-terminal ("maximized") gate for wide-only UI such as the inline task
  // panel. Width-only by design: KHY_SIDEBAR=0 must not hide the inline panel.
  let _wideOn = false;
  // Sticky-RESOLVED dimensions hoisted for the rail decision + painter push
  // below (根因 A: one resolution, every consumer). Trichotomy per axis:
  // positive = usable, null = unknown (relaxed fallback gate), 0 = garbage.
  let _resCols = null;
  let _resRows = null;
  try {
    // P0 (Windows PowerShell board flicker/blank): resolve the terminal size
    // ONCE per render through the single-source fallback. conpty can report
    // undefined columns/rows; every consumer below must see the SAME resolved
    // pair, and the gates must know whether the size is real or assumed.
    // 根因 B (jitter/ghosting): the raw reads go through the STICKY resolvers
    // (effectiveCols.stickyCols for columns — shared cache with the deep
    // components — and sidebarLayout.stickyDim for rows), so a frame where
    // conpty momentarily reports undefined reuses the previous valid value
    // instead of collapsing to the assumed fallback and re-laying-out the tree.
    const _rawCols = _stickyCols(process.env);
    const _rawRows = sidebarLayout.stickyDim(
      process.stdout.rows,
      _stickyRowsRef.current,
      process.env
    );
    // D1: explicit type check (same rule as effectiveCols.stickyCols) — only a
    // finite positive NUMBER is a valid reading worth caching; null (unknown)
    // and 0 (garbage) must never overwrite the last valid rows.
    if (typeof _rawRows === 'number' && Number.isFinite(_rawRows) && _rawRows > 0) {
      _stickyRowsRef.current = _rawRows;
    }
    _resCols = _rawCols;
    _resRows = _rawRows;
    const _dimsKnown = Number(_rawCols) > 0 && Number(_rawRows) > 0;
    const _sbCols = _dimsKnown ? Number(_rawCols) : sidebarLayout.fallbackCols(process.env);
    const _sbRows = _dimsKnown ? Number(_rawRows) : sidebarLayout.fallbackRows(process.env);
    // null tells the pure leaves "size unknown → apply the relaxed fallback
    // gate (minColsFallback)" instead of the 120-col floor — otherwise the
    // assumed 80 columns would keep the board permanently hidden.
    const _gateCols = _dimsKnown ? _sbCols : null;
    const _gateRows = _dimsKnown ? _sbRows : null;
    // First frame: seed _prevDims with the ACTUAL resolved size so
    // classifyResize never compares against a missing previous size; the
    // verdict is still DERIVED below (forced 'resize'), not read from an
    // empty sticky, so the first frame follows the same path as later ones.
    const _firstDimsFrame = !_prevDims.current;
    if (_firstDimsFrame) {
      _prevDims.current = { cols: _sbCols, rows: _sbRows };
    }
    // Zoom-immunity (任务#24): classify this dimension change against the last
    // effective size (pure leaf classifyResize). First frame / leaf missing →
    // ordinary resize path.
    const _kind =
      _firstDimsFrame || typeof sidebarLayout.classifyResize !== 'function'
        ? 'resize'
        : sidebarLayout.classifyResize(
            _prevDims.current.cols,
            _prevDims.current.rows,
            _sbCols,
            _sbRows,
            process.env
          );
    if (_kind === 'zoom') {
      // Font zoom: keep the previous verdict (deliberately skipping the
      // minCols/minRows floors — zooming the font in must not hide the board)
      // and rescale the session max by the SAME ratios so future REAL window
      // resizes still compare against a correct "maximized" baseline.
      const _rc = _sbCols / _prevDims.current.cols;
      const _rr = _sbRows / _prevDims.current.rows;
      _maxDims.current.cols = Math.max(1, Math.round(_maxDims.current.cols * _rc));
      _maxDims.current.rows = Math.max(1, Math.round(_maxDims.current.rows * _rr));
      _sidebarOn = _lastSidebarVerdict.current;
      _wideOn = _lastWideVerdict.current;
    } else if (_kind === 'none') {
      // Unchanged dims (heartbeat re-render): reuse the sticky verdicts so a
      // post-zoom state is never re-evaluated against the raw floors.
      _sidebarOn = _lastSidebarVerdict.current;
      _wideOn = _lastWideVerdict.current;
    } else {
      // Real window resize (or first frame): monotonic session-max update.
      // D2: only MEASURED sizes may grow the session max — on unknown frames
      // _sbCols/_sbRows hold the ASSUMED fallback (80x24), and letting those
      // into the max would corrupt the fullscreen baseline whenever conpty
      // oscillates real ↔ undefined (intermittent board show/hide flicker).
      if (typeof sidebarLayout.nextSessionMax === 'function') {
        _maxDims.current = sidebarLayout.nextSessionMax(
          _dimsKnown,
          _sbCols,
          _sbRows,
          _maxDims.current.cols,
          _maxDims.current.rows
        );
      } else if (_dimsKnown) {
        if (_sbCols > _maxDims.current.cols) {
          _maxDims.current.cols = _sbCols;
        }
        if (_sbRows > _maxDims.current.rows) {
          _maxDims.current.rows = _sbRows;
        }
      }
      // Fullscreen-only gate: current size must sit within tolerance of the
      // session max on BOTH axes (sidebarLayout.isFullscreen semantics).
      _sidebarOn = sidebarLayout.shouldShowSidebar(
        _gateCols,
        _gateRows,
        _maxDims.current.cols,
        _maxDims.current.rows,
        process.env
      );
      _lastSidebarVerdict.current = _sidebarOn;
      // Wide-terminal gate re-derives ONLY on real resizes (zoom-immune, same
      // sticky pattern as the sidebar verdict above).
      _wideOn = sidebarLayout.isWideTerminal(_gateCols, process.env);
      _lastWideVerdict.current = _wideOn;
    }
    _prevDims.current = { cols: _sbCols, rows: _sbRows };
    // Memoized layout decisions (P1): recompute ONLY when the resolved size
    // actually changed — the 1s heartbeat re-render reuses the cache as-is,
    // so an unchanged size can never thrash the board's geometry. A font
    // zoom changes the resolved size, so the width still adapts naturally.
    if (
      !_dimsDecision.current ||
      _dimsDecision.current.cols !== _sbCols ||
      _dimsDecision.current.rows !== _sbRows
    ) {
      // Relative width: round(cols * ratio) clamped (pure leaf).
      const _w = sidebarLayout.sidebarWidth(_sbCols, process.env);
      // Stable height rides the same fail-soft try: leaf missing → 0 → hug.
      const _stable =
        typeof sidebarLayout.sidebarStableRows === 'function'
          ? sidebarLayout.sidebarStableRows(_sbRows, process.env)
          : 0;
      // Fill ceiling (任务#8/#11): leaf missing → fall back to the stable height.
      const _fill =
        typeof sidebarLayout.sidebarFillRows === 'function'
          ? sidebarLayout.sidebarFillRows(_sbRows, process.env)
          : _stable;
      // Left-column width (任务#12): cols - sidebarWidth via the pure leaf; leaf
      // missing → 0 → StreamingBlock keeps its legacy full-width budgeting.
      const _main =
        typeof sidebarLayout.mainColumnCols === 'function'
          ? sidebarLayout.mainColumnCols(_sbCols, process.env)
          : 0;
      _dimsDecision.current = {
        cols: _sbCols,
        rows: _sbRows,
        width: _w,
        stable: _stable,
        fill: _fill,
        main: _main,
      };
    }
    _sidebarWidthV = _dimsDecision.current.width;
    _sidebarStableRowsV = _dimsDecision.current.stable;
    _sidebarFillRowsV = _dimsDecision.current.fill;
    _mainColsV = _dimsDecision.current.main;
  } catch {
    _sidebarOn = false;
    _wideOn = false;
  }
  // ── 右栏收窄口径(与 effectiveCols 同一真源,渲染内只算一次) ─────────────────
  // `_railContentCols > 0` ⇔ SSOT 真的收窄了 ⇔ 最右侧那几列已经预留给带外画的看板。
  // 刻意不问 sidebarRail.isActive():那需要 enable() 先跑过,而深层组件(Transcript /
  // PromptFrame / ToolLines)只看得到无状态的 effectiveCols —— 两套判定一旦分歧就是
  // 「某处按全宽排版 → 软换行成没被高度账本数过的视觉行 → 楼梯/全屏重绘」。
  // `_railOut` 再叠一层 railOn(enable 成功=真有画笔):门控开但画笔起不来(非 TTY)时
  // 看板留在树里,只是画在收窄后的宽度里 —— 宁可略窄,不可凭空消失。
  const _railContentCols = (() => {
    // 根因 A/B: the decision input is the SAME sticky-resolved columns value
    // (_resCols) the dims block above used — not a fresh stdout read — so the
    // rail verdict, the in-tree board verdict and the painter's geometry all
    // derive from one resolution and cannot flip against each other on a
    // heartbeat frame where conpty momentarily reports undefined.
    const _rawC = _resCols;
    // Unknown size → compare against the SAME single-source assumed width the
    // rail painter uses (railGeometry substitutes fallbackCols), so painter
    // and ink tree can never disagree in the fallback state (double board /
    // blank gutter). Garbage (0/negative) still short-circuits to 0.
    const _real =
      Number(_rawC) > 0
        ? Number(_rawC)
        : _rawC == null
          ? sidebarLayout.fallbackCols(process.env)
          : 0;
    const _eff = _railCols(0);
    return _real > 0 && _eff > 0 && _eff < _real ? _eff : 0;
  })();
  const _railOut = _railContentCols > 0 && railOn;
  // Paintable width for anything that stretches to the full window (overlays,
  // completion menu) — same口径 as PromptFrame's `width` below. Passing raw
  // `_resCols` here would budget columns the rail already owns, so a wide field
  // would wrap inside ink and land its continuation at the box's left edge.
  const _overlayCols = _railContentCols > 0 ? _railContentCols : _resCols;
  // ── Transcript 视图的行投影(只在视图打开时才算)────────────────────────────
  // 排版宽度用与 committed 区同一口径的 effectiveCols(_railCols),渲染器注入
  // Transcript 自己那个 renderMarkdown,保证视图里的排版与 <Static> 里一致。
  // 视口高度由 TranscriptView.bodyHeight 算,App 与组件共用同一个函数 —— 所以
  // Ctrl+D 翻的「半页」正是屏幕上看到的那半页。
  const _transcriptView = React.useMemo(() => {
    if (!transcriptOpen || !_transcriptLines) {
      return null;
    }
    const cols = _railCols(0) || Number(_resCols) || 0;
    const lines = _transcriptLines.buildTranscriptLines(query.messages, {
      cols,
      showAll: expanded,
      renderMarkdown: Transcript.renderMarkdown,
      summarizeTool: ToolLines.summarizeArgs,
    });
    return { lines, viewport: TranscriptView.bodyHeight(_resRows, lines.length) };
  }, [transcriptOpen, expanded, query.messages, _resCols, _resRows]);

  // ── 主内容视口几何(固定高度 = 终端高 − 全部 chrome)────────────────────────
  // 消息区(committed + streaming)在此固定高度内滚动;PromptFrame 始终钉在底部。
  // **本块必须排在 `_taskProps` 构建之后**:任务清单是 live 区的兄弟节点,它的高度不
  // 计进 chrome 就会把 live 区顶过 rows(见下方 _viewportHeight 的注释)。历史版本把它
  // 放在 `_taskProps` 之前,读到的永远是空对象 → taskH 恒为 0 → 有任务清单时每帧触顶。
  let _taskProps = {};

  // ── 主内容行投影(committed messages + streaming + activity → 可视行数组)────
  // 只在 transcript 视图(Ctrl+O)打开时跳过 —— 那个视图有自己的视口。
  // PreviewLayout 也消费同一份行投影(它把转录放进自己的应用内 Viewport),故不再跳过。
  //
  // ⚠ **契约(选区层依赖,改投影前必读)** —— 本数组当前是「**纯文本投影、无消息元数据**」:
  //   1. 元素是裸 `string`,**不含**「这一行属于哪条消息 / 什么角色」。所以可以按**视觉行**
  //      自由拖选、双击选词、三击选行(都只需行内文本),但**做不了**「按消息整体复制」
  //      「选中后显示角色」这类增强 —— 那需要新增 `buildTranscriptLineRecords()` 并在此
  //      定义消息边界。见 [DESIGN-ARCH-119] §七 风险 1。
  //   2. 每一行**已经按 `cols` 折好软换行**,而 Viewport 的 lines 模式用
  //      `overflow:'hidden'` **截断**而非再折行 ⇒ **视觉行数恰等于 `lines.length`**。
  //      这是「**屏幕行 == 本数组下标**」这条不变量的依据 —— 鼠标选区坐标换算
  //      (`onSelectEvent` 里的 `line = row + clampedScroll`)整个建立在它之上。
  //      若将来 Viewport 改为按列宽软换行,或 `overflow` 由 `hidden` 改掉,
  //      **本不变量立刻失效**,选区会整体错位,必须同步改 `selection.js` 与 Viewport 两侧。
  //   3. 跨软换行复制会带上 `\n`(视觉行原样连接),这是**已知偏差**,见 `selection.js` 头部。
  // 主内容投影的排版宽度。抽成独立 memo 是因为下面 **两份**投影必须用同一个 cols:
  // `_mainContentLines` 按它折行,`_mainContentRoles` 靠「前缀逐行相等」对齐 —— 两侧
  // 宽度不一致会让核对必然失败,着色就静默失效(`_railCols` 不是稳定引用,故按旧代码的
  // 惯例不列进 deps,只列它读取的那些 state)。
  // ── 主内容投影的排版宽度。Preview 模式按自适应侧栏宽度扣减；legacy 保留旧口径。
  const previewLayoutMode = _previewSidebar.resolvePreviewMode(Number(_resCols) > 0 ? Number(_resCols) : 80, process.env);
  React.useEffect(() => {
    if (_sidebarUserToggledRef.current) return;
    const c = Number(_resCols) > 0 ? Number(_resCols) : 80;
    setSidebarCollapsed(c < 100);
  }, [_resCols]);
  const _previewSidebarState = _computePreviewSidebarState({
    previewLayoutMode,
    resCols: _resCols,
    sidebarCollapsed,
    prevRef: _previewSidebarPrevRef,
    panelsFilled: _panelsFilled,
    permissionMode,
    pendingPermission: !!(query && query.controlRequest),
    footer,
    query,
    nowTick,
    notifications,
    value,
  });
  const { layout: _previewSidebarLayout, collapsed: _previewSidebarCollapsed, data: _previewSidebarData, summary: _topSummary, width: _previewSidebarW, process: _turnProcess } = _previewSidebarState;
  const _mainContentCols = React.useMemo(
    () => _mainContentWidthFor(previewLayoutMode, _previewSidebarCollapsed, _previewSidebarLayout, _resCols, _sidebarOn, _railOut, _mainColsV, _railCols(0)),
    [_sidebarOn, _railOut, _mainColsV, _resCols, previewLayoutMode, _previewSidebarCollapsed, _previewSidebarW]
  );

  // committed 块的**唯一一次**投影:下面两个 memo(行数组 / 角色+折叠锚点)都从它取。
  // 此前两个 memo 各自调一次投影函数,于是每帧把整场会话的折行**做两遍**(roles 的
  // 投影与 lines 逐字节相同,不是两种口径)。折行是这里唯一的大头,重复一遍就是白白
  // 翻倍的帧预算,所以改成「先投影一次,两边共用」——这也让下面那条「前缀逐行核对」
  // 从「两个 memo 的 deps 恰好对齐」变成「同一个数组对象」,对齐不再是巧合。
  const _committedRecords = React.useMemo(() => {
    if (transcriptOpen || !_transcriptLines) return null;
    if (typeof _transcriptLines.buildTranscriptLineRecords !== 'function') return null;
    if (!query.messages || query.messages.length === 0) return null;
    try {
      const rec = _transcriptLines.buildTranscriptLineRecords(query.messages, {
        cols: _mainContentCols,
        showAll: expanded,
        renderMarkdown: Transcript.renderMarkdown,
        summarizeTool: ToolLines.summarizeArgs,
        expandedThinking,
        expandedOverflow,
        // T-048:决策行逐条展开的 key 集合(点被裁的决定行时写入;与另两条同一契约)。
        expandedDecision,
        thinkingHint: _THINKING_CLICK_HINT,
        thinkingCardExpanded: !!thinkingCardExpanded,
        thinkingCardSummaryOnly: !!thinkingCardSummaryOnly,
        hideStartupCards: !!yoloStartupCollapsed,
      });
      if (!rec || !Array.isArray(rec.lines) || !Array.isArray(rec.roles)) return null;
      return rec;
    } catch {
      return null; // 投影失败不该拖垮转录;退化到下面的行路径(无 roles/folds)
    }
  }, [transcriptOpen, query.messages, expanded, expandedThinking, expandedOverflow, expandedDecision, _mainContentCols, thinkingCardExpanded, thinkingCardSummaryOnly, yoloStartupCollapsed]);

  const _mainContentLines = React.useMemo(() => {
    if (transcriptOpen) return [];
    const cols = _mainContentCols;
    const lines = [];
    const _streamCardRows = [];
    const _pushCardRow = (row) => {
      if (!row || typeof row.text !== 'string' || row.text === '') return;
      _streamCardRows.push({ row: lines.length, card: row.card, ...(row.key ? { key: row.key } : {}) });
      lines.push(row.text);
    };
    const _streamThinkingRows = [];
    const _streamThinkingBodyRows = [];
    const _zonesOn =
      _transcriptLines && typeof _transcriptLines.activeLineZonesEnabled === 'function'
        ? _transcriptLines.activeLineZonesEnabled(process.env)
        : false;
    const _liveZoneRows = [];
    const _pushZoneLabel = (zone) => {
      if (!_zonesOn) {
        return;
      }
      const label =
        _transcriptLines && typeof _transcriptLines.zoneLabelLine === 'function'
          ? _transcriptLines.zoneLabelLine(zone)
          : '';
      if (!label) {
        return;
      }
      _liveZoneRows.push(lines.length);
      lines.push(label);
    };

    // 1) committed messages 投影为行(复用 transcriptLines 的渲染逻辑)。
    if (_committedRecords) {
      for (const ln of _committedRecords.lines) {
        lines.push(ln);
      }
    } else if (_transcriptLines && query.messages.length > 0) {
      const committedLines = _transcriptLines.buildTranscriptLines(query.messages, {
        cols,
        showAll: expanded,
        renderMarkdown: Transcript.renderMarkdown,
        summarizeTool: ToolLines.summarizeArgs,
        expandedThinking,
        expandedOverflow,
        expandedDecision,
        thinkingHint: _THINKING_CLICK_HINT,
        thinkingCardExpanded: !!thinkingCardExpanded,
        thinkingCardSummaryOnly: !!thinkingCardSummaryOnly,
        hideStartupCards: !!yoloStartupCollapsed,
      });
      for (const ln of committedLines) {
        lines.push(ln);
      }
    }

    // High-1 fix: 冷却倒计时文本在渲染层替换,不触发 _committedRecords 重算。
    // useQueryBridge 不再每秒 setMessages,改以 cooldownTick(秒数) 驱动;
    // 这里只在最终行数组上做一次字符串替换,_committedRecords 的 deps 不含 cooldownTick。
    if (query.cooldownTick > 0) {
      const _COOLDOWN_RE = /冷却时间剩余:\s*\d+\s*秒/;
      const _tickText = `冷却时间剩余: ${query.cooldownTick} 秒`;
      for (let i = 0; i < lines.length; i++) {
        if (typeof lines[i] === 'string' && _COOLDOWN_RE.test(lines[i])) {
          lines[i] = lines[i].replace(_COOLDOWN_RE, _tickText);
        }
      }
    }

    // 2) streaming 内容投影为行：三类卡片（思考蓝 / 工具黄 / 系统灰）+ 无前缀正文。
    if (query.streaming) {
      const _streamRawText = String(query.streaming.text || '');
      const _startup = _sysEvents.extractStartupEvents(_streamRawText);
      // 启动日志（[YOLO MODE] cmdc started…）→ 灰色系统卡片，不进消息流。
      if (_startup.events.length > 0 && !yoloStartupCollapsed) {
        for (const row of _liveCards.startupRows(_startup.events, { cols })) _pushCardRow(row);
      }
      // 过程摘要：默认只留一行可展开摘要；展开（Enter/Ctrl+O/点击）才回显旧三卡明细。
      for (const row of _liveProcessRows(_turnProcess, query, { expanded: !!expanded, nowTick, cols })) {
        _pushCardRow(row);
      }
      // 无前缀的助手正文：与上方卡片之间空 1 行。
      if (_startup.text.trim()) {
        if (_streamCardRows.length > 0 && lines[lines.length - 1] !== '') lines.push('');
        const _sw = wrapCellIncremental(
          _streamWrapRef.current,
          _startup.text,
          cols
        );
        _streamWrapRef.current = _sw.state;
        for (const seg of _sw.lines) {
          lines.push(seg);
        }
      }
    }
    // 授权请求的流内系统卡片（与 overlay 并存；y/n/a 按键在 App 按键层响应）。
    if (query.controlRequest) {
      for (const row of _liveCards.permissionRows(query.controlRequest, { cols })) _pushCardRow(row);
    }

    // 3) 活动指示(spinner / 队列 / 中断提示)
    // T-045 主动线分区:spinner 与队列提示同属 activity 区,共用**一个**标签行
    // (同一帧里这两行是同一活动的两行,插两个标签反而是噪声)。
    let _activityLabeled = false;
    if (busy && !awaitingUserChoice) {
      const spinnerLabel = _turnPhaseLabel(
        query.turnPhase,
        _getStatusLabel(query.status, _liveActivity(query.status, query.streaming, query.statusDetail) || _taskActivity())
      );
      if (spinnerLabel) {
        if (!_activityLabeled) {
          _activityLabeled = true;
          _pushZoneLabel('activity');
        }
        lines.push('  ◎ ' + spinnerLabel);
      }
    }
    if (query.queueLen > 0) {
      if (!_activityLabeled) {
        _activityLabeled = true;
        _pushZoneLabel('activity');
      }
      lines.push(`  ⋯ 已排 ${query.queueLen} 条待发`);
    }

    // 上限:防止超长会话爆内存(保留尾部)
    const CAP = 5000;
    if (lines.length > CAP) {
      const dropped = lines.length - CAP;
      const tail = lines.slice(lines.length - CAP);
      tail.unshift(`  ⋯ (已省略最早 ${dropped} 行)`);
      // 下标平移:前切掉 `dropped` 行 ⇒ +dropped;unshift 插一行 ⇒ −1。
      // 即 `新下标 = 旧下标 − dropped + 1`(CAP 分支的行数因此是 CAP+1)。
      // 平移后为负的行已被整段切掉,一律丢弃 —— 越界下标等于给别的行涂底色。
      // **过滤线是 `>= 1` 而不是 `>= 0`**:下标 0 被 unshift 的省略横幅占着,而
      // 「旧下标恰好 = dropped − 1」(即被切掉的最后一行)平移后正是 0 —— 放它过去
      // 就是给横幅涂上思考底色、还让它变成可点行。实测:一行思考 + 5000 行工具 ⇒
      // 平移出 0,横幅被误涂(见 works/data/khy/T4-transient/tmp/rev_cap_boundary.cjs)。
      _streamThinkingRowsRef.current = _streamThinkingRows
        .map((r) => r - dropped + 1)
        .filter((r) => r >= 1);
      // 正文行走同一条平移/过滤线。**漏写这一处 = 展开态涂错行**:CAP 之后 anchor 与
      // 正文两套下标必须仍然互相对应,少平移一套就会把底色盖到无关行上。
      _streamThinkingBodyRowsRef.current = _streamThinkingBodyRows
        .map((r) => r - dropped + 1)
        .filter((r) => r >= 1);
      // T-045 主动线分区:live 标签行走同一条 CAP 平移/过滤线(与上面两套同口径,
      // 漏平移 ⇒ 分区标签的 dim 底色盖到无关行上)。
      _liveZoneRowsRef.current = _liveZoneRows.map((r) => r - dropped + 1).filter((r) => r >= 1);
      _streamCardRowsRef.current = _streamCardRows
        .map((r) => ({ row: r.row - dropped + 1, card: r.card }))
        .filter((r) => r.row >= 1);
      return tail;
    }
    _streamThinkingRowsRef.current = _streamThinkingRows;
    _streamThinkingBodyRowsRef.current = _streamThinkingBodyRows;
    // T-045 主动线分区:live 标签行的下标镜像(与行投影同一帧,供 _mainContentRecords
    // 补 zone 锚点 —— 与 _streamThinkingRowsRef 完全同范式)。
    _liveZoneRowsRef.current = _liveZoneRows;
    _streamCardRowsRef.current = _streamCardRows;
    return lines;
  }, [
    transcriptOpen,
    previewLayoutActiveRef.current,
    _committedRecords,
    query.messages,
    expanded,
    expandedThinking,
    expandedOverflow,
    expandedDecision,
    thinkingCardExpanded,
    thinkingCardSummaryOnly,
    yoloStartupCollapsed,
    nowTick,
    _turnProcess ? `${_turnProcess.stepCount}|${_turnProcess.totalMs}|${_turnProcess.running}` : '',
    query.controlRequest,
    query.streaming,
    busy,
    awaitingUserChoice,
    query.status,
    query.turnPhase,
    query.queueLen,
    _resCols,
    _sidebarOn,
    _railOut,
    _mainColsV,
    _mainContentCols,
    query.cooldownTick,
  ]);

  // 逐行角色(供 Viewport 给「用户自己那几行」上米白底 —— 此前它们与 AI 答复同色同底,
  // 用户回报「和回显没有差别,不方便阅读")。见 Viewport.js 的 lineRoles prop 与
  // tui/userMessageStyle.js。
  //
  // 同一个 memo 还产出 **folds**(行 → 思维链锚点,第三个平行数组)—— 逐条点击展开
  // 要用它把「点到的行下标」换回「哪条消息的第几段思考」。它只能与 roles 同源同次
  // 投影算出:再调一次投影就是第三份折叠判据,两次结果在边界上必然分叉。
  //
  // **对齐策略:前缀核对,不等即弃。** committed 块恒在 `_mainContentLines` 的**头部**
  // (上面 §1),而 `_mainContentLines` 的头部就是 `_committedRecords.lines` 本身 ——
  // 所以这轮核对守的是「头部有没有被 CAP 截断改写」这一种形态(CAP 会把最老的行从
  // 前面切掉,那时 rec.lines 与总行数组不再同起点);任一行不等就整份返回 null,
  // Viewport 于是不着色 —— **绝不按错位下标涂错行**。着色失败只是少了个视觉提示,
  // 涂错行才是事故。
  const _mainContentRecords = React.useMemo(() => {
    if (transcriptOpen || !_transcriptLines) {
      return null;
    }
    const rec = _committedRecords;
    // 流式思考段的行下标(CAP 之后,由 `_mainContentLines` 同帧写进 ref)。
    // **首轮** `_committedRecords` 恒为 null(`query.messages` 还是空的),而那时
    // 流式思考行正是唯一需要底色的行 ⇒ 早退条件必须把它算进去,否则第一轮思考
    // 依旧没有底色块。
    const stRows = _streamThinkingRowsRef.current;
    const hasSt = Array.isArray(stRows) && stRows.length > 0;
    const streamCards = _streamCardRowsRef.current;
    const hasStreamCards = Array.isArray(streamCards) && streamCards.length > 0;
    // T-045 主动线分区:live 标签行(流式思考/工具/活动的 dim 分隔行)也要 folds
    // 锚点才能上 dim 色 ⇒ 早退条件同样得把它算进去(首轮无 committed 投影时,
    // 直播工具/活动的标签正是唯一需要着色的行)。
    const liveZoneRows = _liveZoneRowsRef.current;
    const hasLiveZones = Array.isArray(liveZoneRows) && liveZoneRows.length > 0;
    if (!rec && !hasSt && !hasLiveZones && !hasStreamCards) {
      return null; // 既无 committed 投影、也无流式思考/分区标签 ⇒ 不着色(与改动前一致)
    }
    // `n !== rec.lines.length` 一并挡住「committed 块比总行数还长」和「两个数组不同长」
    // 两种错位形态。
    let n = 0;
    if (rec) {
      n = Math.min(rec.lines.length, rec.roles.length, _mainContentLines.length);
      if (n !== rec.lines.length) {
        return null;
      }
      // High-1 fix: 冷却倒计时行在 _mainContentLines 里已被渲染层替换为当前 tick,
      // 但 _committedRecords.lines 仍是投影层产物(不含 tick)。比较前把两边都归一
      // 到同一口径,否则前缀核对会因冷却行文本差异整份返回 null(丢失所有角色底色)。
      const _COOLDOWN_RE = /冷却时间剩余:\s*\d+\s*秒/;
      const _cooldownTick = query.cooldownTick;
      const _cooldownTickText = _cooldownTick > 0 ? `冷却时间剩余: ${_cooldownTick} 秒` : null;
      const _normalizeCooldown = (s) =>
        typeof s === 'string' && _COOLDOWN_RE.test(s) && _cooldownTickText
          ? s.replace(_COOLDOWN_RE, _cooldownTickText)
          : s;
      for (let i = 0; i < n; i++) {
        if (_normalizeCooldown(rec.lines[i]) !== _normalizeCooldown(_mainContentLines[i])) {
          return null;
        }
      }
    }
    // 没有 committed 投影时 roles 恒为 null(首轮没有任何 user 行要上米白底)——
    // Viewport 的 `linePropsAt` 对 null 走 base 分支,逐字节不变。
    const out = rec ? new Array(_mainContentLines.length).fill('') : null;
    const folds = new Array(_mainContentLines.length).fill(null);
    // n > 0 ⇒ rec 必然存在(核对在上面 `if (rec)` 里),所以 out 不会被索引成 null。
    for (let i = 0; i < n; i++) {
      out[i] = rec.roles[i];
      folds[i] = Array.isArray(rec.folds) ? rec.folds[i] || null : null;
    }
    // T-045 主动线分区(committed 侧):投影层把分区标签行的区键放在第四个平行数组
    // `zones` 里(刻意不进 folds —— 那会污染「可折叠锚点」口径,decision/overflow
    // 的锚点计数与 lineClickAt 都按 folds 走)。这里才把它转成 Viewport 的 dim
    // 样式(folds 的 {kind:'zone'} 分支,不带 key ⇒ 不可点、不参与 hover)。
    // 标签行在 committed 前缀内 ⇒ 与 roles/folds 同一次核对过的区间,下标不会错位。
    if (rec && Array.isArray(rec.zones)) {
      for (let i = 0; i < n && i < rec.zones.length; i++) {
        if (rec.zones[i]) {
          folds[i] = { kind: 'zone', zone: rec.zones[i] };
        }
      }
    }
    // 流式思考行 → thinking 锚点。`body` 缺省(false)= 可点的头行,与 committed
    // 折叠行同一口径,`lineClickAt` 因此直接放行;合成 key 见 `_STREAM_THINKING_KEY`。
    if (hasSt) {
      for (const r of stRows) {
        if (r >= 0 && r < folds.length) {
          folds[r] = { kind: 'thinking', key: _STREAM_THINKING_KEY, body: false };
        }
      }
      // 展开态的**正文行**:同样带底色(`thinkingLineTextProps` 只判 kind),但
      // `body: true` 让 `lineClickAt` 跳过它们 —— 否则展开态每一行都变成收起按钮。
      // 与 committed 侧 `_timelineLines` 的 `_mark(ln, key, false)` 同一语义。
      const stBody = _streamThinkingBodyRowsRef.current;
      if (Array.isArray(stBody)) {
        for (const r of stBody) {
          if (r >= 0 && r < folds.length) {
            folds[r] = { kind: 'thinking', key: _STREAM_THINKING_KEY, body: true };
          }
        }
      }
    }
    // T-045 主动线分区:live 标签行(流式思考/工具/活动)补 zone 锚点 —— 与
    // committed 侧投影层插的标签同一 kind,Viewport 因此同一套 dim 样式
    // (见 Viewport.js linePropsAt 的 kind:'zone' 分支)。标签行不可点
    // (不带 key,lineClickAt 三类判据都不命中)、不参与 hover(只 decision 上色)。
    if (hasLiveZones) {
      for (const r of liveZoneRows) {
        if (r >= 0 && r < folds.length) {
          folds[r] = { kind: 'zone' };
        }
      }
    }
    // Live card rows (ThinkCard / tool / system): blue/yellow/gray left bar.
    if (hasStreamCards) {
      for (const r of streamCards) {
        if (r && r.row >= 0 && r.row < folds.length) {
          folds[r.row] = { kind: 'card', card: r.card };
        }
      }
    }
    return { roles: out, folds };
  }, [transcriptOpen, _committedRecords, _mainContentLines]);
  const _mainContentRoles = _mainContentRecords ? _mainContentRecords.roles : null;
  const _mainContentFolds = _mainContentRecords ? _mainContentRecords.folds : null;

  // 同步总行数到 ref,供键盘滚动 handler 使用
  _viewportTotalLinesRef.current = _mainContentLines.length;
  // 行投影本身的 ref 镜像,供 onSelectEvent 在松手那一刻取原文(见 _mainContentLinesRef 注释)
  _mainContentLinesRef.current = _mainContentLines;
  // 锚点数组与行数组**同一帧**镜像 —— 点击 handler 靠它把行下标换回思维链 key。
  _mainContentFoldsRef.current = _mainContentFolds;
  // 选区 ref 镜像。**这一行是选区能被正确扩展的关键**:onSelectEvent 是 useCallback
  // 闭包,若直接读 state 会拿到上一帧的 anchor → 每次 extend 都从旧 anchor 重算 →
  // 选区「跳回起点、只在起点附近抖动」。同类陷阱在 _mainViewportScrollRef 上出现过。
  _selectRegionRef.current = selectRegion;
  // 两个布局的滚动偏移镜像。**只在这里同步**是刻意的:onSelectEvent / useInput 都在
  // render 早期闭包,读 state 会拿到上一帧的值 —— 而如果用户刚滚了一格就立刻按下拖动,
  // 那个「差一行」的旧值会让整个选区错位一行。ref 赋值发生在 render 体内,天然是
  // 「本帧已生效」的值。
  _mainViewportScrollRef.current = mainViewportScroll;
  _previewViewportScrollRef.current = previewViewportScroll;
  // 转录承载位二选一(门控 KHY_INLINE_TRANSCRIPT,默认内联):
  //   开 → <Static> 只画横幅,转录由应用内 Viewport 承载(滚轮/键盘可滚,不受备屏无回滚缓冲影响)
  //   关 → <Static> 承载整段转录(旧行为,逐字节回退)
  const _inlineTranscript = _inlineTranscriptEnabled(process.env);
  // 自绘选择的总闸(§4.2 第二层)。**三个条件缺一不可**:
  //   ① 门控 KHY_SELECT 未显式关闭
  //   ② 模型层 selection.js require 成功
  //   ③ 鼠标层 mouseButtons.js require 成功(否则收不到拖动事件)
  // 任一不满足 → 不接线、不画反色、不开 1002,逐字节回到今天的行为。
  const _selectOn = _selectEnabled(process.env) && !!_selectMod && !!_mouse;
  const _staticItemsForStatic = _inlineTranscript ? _STATIC_BANNER_ONLY : query.staticItems;
  // Task #23: at startup (no committed messages yet) the welcome banner
  // renders inside the live row's LEFT column, so its version line and the
  // sidebar's top edge share the SAME terminal row (left/right split — the
  // flex row keeps the columns apart, no character collision). The decision
  // is made ONCE on the first render and stays sticky until the first
  // message arrives: <Static> consumes items exactly once, so flipping later
  // would either duplicate the banner in scrollback or lose it entirely.
  // The banner is intentionally never handed to <Static>: Ink only appends static
  // items, so transferring an already-painted live banner would print it again.
  const _bannerInLiveRef = React.useRef(null);
  if (_bannerInLiveRef.current === null) {
    _bannerInLiveRef.current = _sidebarOn;
  }
  // 右栏模式下右列根本不存在(SidebarPanel 已出 ink 树),没有「与看板顶边共享同一行」
  // 可言 → 横幅回到 <Static> 走正常提交。仍然只在首帧决定一次,粘滞语义不破。
  if (_railOut) {
    _bannerInLiveRef.current = false;
  }
  const _bannerInLive = _bannerInLiveRef.current === true && query.messages.length === 0;
  const _showStartupBanner = query.messages.length === 0;
  // Brand-mark art gate: the banner's right-column art renders only when the
  // banner's OWN column is wide enough. Width inputs reuse THIS frame's
  // sticky-resolved values (_resCols / _mainColsV / _railContentCols) — the
  // banner never self-reads process.stdout (effectiveCols leaf contract).
  const _bannerShowArt = (() => {
    const MIN_ART_COLS = 80;
    // Live-row banner shares the flex row with the board → left-column width.
    if (_bannerInLive && (_sidebarOn || _railOut) && Number(_mainColsV) > 0) {
      return Number(_mainColsV) >= MIN_ART_COLS;
    }
    // Rail mode narrows the whole ink tree; otherwise use resolved terminal cols.
    if (_railOut) {
      return _railContentCols >= MIN_ART_COLS;
    }
    if (Number(_resCols) > 0) {
      return Number(_resCols) >= MIN_ART_COLS;
    }
    // Unknown size → the SAME conservative single-source fallback the rail uses.
    if (_resCols == null) {
      try {
        return sidebarLayout.fallbackCols(process.env) >= MIN_ART_COLS;
      } catch {
        return false;
      }
    }
    return false;
  })();
  // 启动横幅「画一次即冻结」:首帧把整个 React 元素快照进 ref,之后所有 re-render 都
  // 吐回**同一引用**。Ink 看到子元素 identity 不变就不会 emit,live 区的兄弟面板
  // (footer / task list / prompt)再怎么落值、横幅都不再被重发——根除 win32 上
  // fullscreen clearTerminal 分支触发的「banner 重复六份」症状。
  // banner 在每次 khy 启动时显示一次（首次渲染），之后作为静态元素保留在顶部。
  const _bannerElementRef = React.useRef(null);
  if (_bannerElementRef.current === null) {
    _bannerElementRef.current = h(MemoWelcomeBanner, {
      key: 'live-banner',
      ...bannerProps,
      showArt: _bannerShowArt,
    });
  }
  const _liveBannerElement = _bannerElementRef.current;
  // 启动屏元素：BootScreen **自订阅**节拍真源，不再由父级传 steps。
  // （旧实现把 tracker 的 steps 当 prop 传进来，而 tracker 的 notify 无人订阅，
  //   进度条只在父级因别的理由重绘时「顺带」前进。）
  // BootScreen 模块导出 { BootScreen, isBootScreenEnabled, useBeats } ——
  // 用 BootScreen.BootScreen（组件本身），不是模块对象。
  // 门控关闭（0/legacy）→ _bootScreenEl 恒 null → 直接进主 UI。
  const _bootScreenEl =
    !_bootComplete && BootScreen.BootScreen && BootScreen.isBootScreenEnabled()
      ? h(BootScreen.BootScreen, {
          key: 'boot-screen',
          // H8 合规：尺寸由 App 经 sticky-resolved 值下发，BootScreen 自己不读 process.stdout。
          // [DESIGN-ARCH-134] §3.5：rows 决定启动屏品牌块的 H1 阶梯档位；缺省时
          // bootLayout 落保守档（帧高 ≤ 改造前），因此这一行丢了也不会引入回归。
          rows: Number(_resRows) > 0 ? Number(_resRows) : undefined,
          cols: Number(_resCols) > 0 ? Number(_resCols) : undefined,
        })
      : null;
  // Rows the banner renders above its version line — SSOT exported by
  // WelcomeBanner (bannerRowsBeforeVersion) so the sidebar's top edge lands
  // on the SAME terminal row as `── khy OS vX.X.X ──` without magic numbers.
  let _bannerVersionOffset = 0;
  try {
    _bannerVersionOffset =
      typeof WelcomeBanner.bannerRowsBeforeVersion === 'function'
        ? Math.max(0, Math.floor(Number(WelcomeBanner.bannerRowsBeforeVersion()) || 0))
        : 0;
  } catch {
    _bannerVersionOffset = 0;
  }
  // The full-width inline TaskListPanel is the sole task renderer. It remains
  // independent of sidebar/wide-terminal gates and is height-capped through the
  // same liveRegionBudget ledger used by StreamingBlock.
  // 结构化工具执行面板（<ToolExecutionPanel>）的行数**不在这里算**：它要按「这个屏除它以外
  // 还有多少 chrome」定预算，而那只有下方 _viewportHeight 账本里才知道（与补全框的
  // _cmBudget 同一手法）。权威值在账本内部算，本文件其余地方一律读那个值。
  let _streamReserve = null;
  if (_liveBudget) {
    // Same sticky-resolved rows as the dims block above (根因 B): a phantom
    // undefined-rows frame must not shrink/regrow the task-line budget.
    const _termRows =
      Number(_resRows) > 0 ? Number(_resRows) : sidebarLayout.fallbackRows(process.env);
    // Ctrl+T hides the checklist. The inline panel is available at every width;
    // sidebar visibility never suppresses the canonical task data read.
    // !_panelsFilled → 首帧/启动屏期不读（B4 分帧填充，见上方 effect 注释）。
    // T-047 项①:把「本帧不画任务行」的两个理由（用户 Ctrl+T / 首帧未填充）命成一个
    // 名字——空态占位与右栏 coordination 都按它判定，不再各写一遍 tasksHidden||!_panelsFilled。
    const _taskPanelUserHidden = tasksHidden || !_panelsFilled;
    const _mergedTaskLines = _taskPanelUserHidden ? [] : _readMergedTaskLinesPolled();
    const _rawTaskLines = tasksHidden ? [] : _mergedTaskLines;
    if (process.env.KHY_DEBUG_TASK_PANEL === '1') {
      try {
        process.stderr.write(
          `[task-debug] rawLines=${_rawTaskLines.length} sidebarOn=${_sidebarOn} tasksHidden=${tasksHidden}\n`
        );
      } catch {
        /* non-critical */
      }
    }
    const _capped = _liveBudget.capTaskLines(_rawTaskLines, _termRows, process.env);
    // T-047 项①:空态占位行（门控 KHY_TASK_PANEL_EMPTY_HINT 默认开，判据从
    // TaskListPanel 取——面板与 coordination 必须同一个判据）。仅当本帧既不主动隐藏、
    // 清单又为空时放行：「没有任务」要成为可见事实，而不是与「看板坏了」无法区分的空白。
    // 关 / 主动隐藏 → false → 面板逐字节回退今日返 null。
    const _taskPlaceholderRow =
      !_taskPanelUserHidden &&
      TaskListPanel.emptyHintEnabled(process.env) &&
      _capped.lines.length === 0;
    _taskProps = {
      lines: _capped.lines,
      hidden: _capped.hidden,
      hiddenLines: _capped.hiddenLines,
      // 供 TaskListPanel(coordinated)与右栏 coordination 消费:占位是否放行。
      placeholder: _taskPlaceholderRow,
    };
    // 语义分区(缺口②)会在 TaskListPanel 里为「本会话清单 / 项目任务」各插一行 dim 标签。
    // 把标签行数前馈进 reserve,使 anti-scroll-jump 高度账本包含它们(SSOT:同一 splitTaskLinesBySource
    // 叶子;门控关 / 单一来源 → null → 0 行,面板亦不分区,口径一致)。
    let _splitLabelRows = 0;
    try {
      const { splitTaskLinesBySource } = require('./taskPanelLines');
      const _g = splitTaskLinesBySource(_capped.lines, process.env);
      _splitLabelRows = _g ? _g.length : 0;
    } catch {
      _splitLabelRows = 0;
    }
    _streamReserve = _liveBudget.resolveStreamReserve(
      {
        rows: _termRows,
        toolCount: (query.streaming && query.streaming.tools && query.streaming.tools.length) || 0,
        // T-047 项①:空态占位行也是画出来的 1 行,必须前馈进 reserve——账本漏算 ⇒
        // live 区多 1 行 ⇒ 触顶 ⇒ ink fullscreen 清屏（规则 4）。
        taskLineCount: _capped.lines.length + _splitLabelRows + (_taskPlaceholderRow ? 1 : 0),
        taskHasHiddenNotice: _capped.hidden > 0,
        planActive:
          planPhase === 'generating' || planPhase === 'reviewing' || planPhase === 'executing',
        queueLen: query.queueLen || 0,
        steerLen: query.steerLen || 0,
        // 页脚变高的两条条件行(BASE_CHROME 未计入)+ 平台。协作行在 bridge 运行时渲;主题回退行在
        // 置顶 topicBar 跑不起来(topicBarOn=false,典型 Windows conhost)时把主题塞进页脚——与 :2082
        // 传给 FooterBar 的 `topic: topicBarOn?null:topic` 同一判定,口径单源不漂移。platform 让叶子
        // 对 win32 叠加静态余量(Windows fullscreen 重绘会把整屏刷进 scrollback,须前馈多留)。
        collabActive: !!(bridgeStatus && bridgeStatus.running),
        topicInFooter: !!(topic && !topicBarOn),
        platform: process.platform,
      },
      process.env
    );
  }

  // ── Preview 布局判定已上提到 _mainContentCols 之前（投影宽度依赖同一份）。 ──

  // Fix 1b — khy 自己的 /命令·@文件 补全下拉横向对齐到输入光标列(门控
  // KHY_COMPLETION_FOLLOW_CURSOR 默认开)。复用 PromptFrame.layoutPromptRows 得同款宽度
  // 感知行模型,caretGeometry 求 caret 显示列,clamp 保不出屏;门控关 → 0=贴左逐字节 legacy。
  // 全程无副作用、纯计算;lazy require displayWidth(CJK 宽度)与 PromptFrame 同惰性哲学。
  // 必须算在 `_viewportHeight` **之前**：下面的 `completionH` 要用它求框的真实内宽
  // (margin 越大,页脚越容易折成 2 行 —— 少扣一行 = 主内容槽多报一行)。
  let _completionMarginLeft = 0;
  if (completion.active && caretGeometry.completionFollowEnabled(process.env)) {
    try {
      const _cols = _railCols(80);
      // Single-slot memo keyed on (value, offset, cols): while the completion menu
      // is open and the user arrows through options (App re-renders on selectedIndex
      // with value/offset/cols UNCHANGED), skip re-laying-out the whole buffer +
      // caret geometry — byte-identical, gate KHY_COMPLETION_MARGIN_MEMO. Fail-soft.
      const _computeMargin = () => {
        let _measure;
        try {
          _measure = require('../../formatters').displayWidth;
        } catch {
          _measure = null;
        }
        const _layout = PromptFrame.layoutPromptRows({ value, offset, cols: _cols });
        const _caretCol = caretGeometry.caretColumn(
          _layout.rows,
          _measure ? { measure: _measure } : {}
        ).col;
        return caretGeometry.clampColumn(_caretCol, _cols, 24);
      };
      _completionMarginLeft = _caretMarginMemo
        ? _caretMarginMemo.memoCompletionMargin(value, offset, _cols, _computeMargin, process.env)
        : _computeMargin();
    } catch {
      _completionMarginLeft = 0;
    }
  }

  // ── 输入框 props(账本与 paint 共用同一对象)───────────────────────────────
  // H8: PromptFrame no longer self-measures — width/rows flow from App's
  // sticky-resolved dims (contentWidth/contentHeight single source). The
  // paintable width is the rail-narrowed cols when a rail reserves a gutter,
  // else the full width. 本对象同时喂给下面的 `promptH` 记账与区域⑥ 的渲染：
  // 两处若各写一份入参，账本量的就是另一个框(BUG-59 的成因)。
  // 菜单（命令面板 / 补全框）开着时，输入行退成一行安静的「› + 输入 + 光标」：
  // 框内提示与 MIC 徽标在这里**清空**（不是在 PromptFrame 里偷改）——
  // `_promptFrameProps` 是账本（frameRowCount）与 paint 共用的唯一一份，
  // 两边若看到不同的 hints/mic，reserveCols 就对不上 ⇒ 折行数漂移 ⇒ 帧高失真
  // （BUG-59 家族：谁少扣一行，主内容槽就多报一行）。
  const _menuOpen = !!completion.active;

  const _promptFrameProps = {
    value,
    offset,
    busy,
    placeholder,
    accent,
    vimMode: vimEnabled ? vimMode : null,
    mic: _menuOpen
      ? null
      : _voiceInput && typeof _voiceInput.triggerWinH === 'function'
        ? { active: dictating, onClick: toggleDictation }
        : null,
    width:
      Number(_resCols) > 0 ? (_railContentCols > 0 ? _railContentCols : _resCols) : undefined,
    rows: Number(_resRows) > 0 ? Number(_resRows) : undefined,
    // 宽屏（PreviewLayout）走无边框输入框：阶段 1 线条规则只留「输入区上 1 条」。
    borderless: previewLayoutMode,
    menuOpen: _menuOpen,
    hints: _menuOpen
      ? ''
      : previewLayoutMode
        ? `${dictating ? '[mic on]' : '[mic off]'}   [/] 命令  [Tab] 侧栏`
        : '',
  };

  // 补全框 props 同一手法：账本 `completionH` 与区域⑤ 的渲染共用这一个对象，
  // `maxRows` 由账本按屏高与其余 chrome 算出（见下方 completionH 分支）。
  // `page` 是派生值（`_completionPage`），两者都由账本写、渲染读。
  let _completionMenuProps = null;
  let _completionPage = 0;

  // ── 授权浮层高度入账 ────────────────────────────────────────────────────────
  // 授权框是 live 区的兄弟节点,它占的行**必须**进 chrome 账本 —— 不记就是「浮层越长,
  // 转录视口越顶穿」:旧账里 L2 的 29 行框把 live 区推过 rows,ink 走 fullscreen 清屏
  // (备用缓冲下等于把转录抹掉)。紧凑形态下框高是**确定的**(行数 = 字段/选项个数,
  // 与证据长短无关),所以这里敢如实扣行:PermissionsPrompt.frameRowCount 与组件自己的
  // 渲染共用同一份 planOptions/boxInfo,账本与画面不会各算一份。门控关(旧形态,框高随
  // 证据增长)返回 null → 不记账 = 改前行为,绝不拿会漂移的数去扣行。
  // AskUserQuestion 走 QuestionPrompt(它另有尺寸预算),不计在此。
  const _approvalRows = (() => {
    try {
      if (!query.controlRequest || isQuestionRequest(query.controlRequest)) {
        return 0;
      }
      if (typeof CollaborationPrompt.frameRowCount !== 'function') {
        return 0;
      }
      const n = CollaborationPrompt.frameRowCount({
        request: query.controlRequest.request,
        cols: _overlayCols,
      });
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    } catch {
      return 0;
    }
  })();

  // ── 主内容视口几何(固定高度 = 终端高 − 全部 chrome)────────────────────────
  // 高度走 chromeBudget 单一账本 `liveBudget(rows, shares)` = `rows − chrome − 1`:
  // 那个 `-1` 是 conpty pending-wrap 纪律,同时也是「live 区严格 < rows」的硬约束。
  // **live 区一旦 ≥ rows,ink 会切到 fullscreen 分支**
  // (`clearTerminal + fullStaticOutput + output`);而本 TUI 跑在备用缓冲区里(没有回滚
  // 缓冲),那条清屏会连转录一起抹掉 —— 更糟的是 scrollbackPreserve 第三层
  // (KHY_SUPPRESS_STATIC_REPRINT)会把 fullStaticOutput 剥掉,于是「抹掉之后不重画」,
  // 第四层(KHY_FULLSCREEN_TAILCUT)又把 output 尾切到 rows−1 行(从底部锚定 = 砍掉顶部
  // 的转录)。用户侧表现就是「输出回显整片看不见」。
  // 因此这里必须把 live 区**每一个**兄弟节点的高度都算进 chrome:输入框、页脚、任务清单、
  // 补全菜单、忙态 spinner、提示行、历史搜索行 —— 漏一个就多一份触顶概率。
  // 高度算法对齐 Bubble Tea chat example: viewport.Height = rows − textarea − footer − …
  // 面板（结构化工具执行输出）的 opts：由账本内部填（那里才知道这个屏能给面板几行），
  // 渲染处的 <ToolExecutionPanel> 与账本读**同一份**，两边不会漂移。
  let _toolExecOpts = null;
  const _viewportHeight = (() => {
    const termRows = Number(_resRows) > 0 ? Number(_resRows) : 24;
    // PromptFrame 高度：向 PromptFrame 的帧高真源要行数（上边框 + 折行后的输入行
    // + 下边框）。此前这里写死 3 =「单行输入时」，而该前提在本 TUI 几乎从不成立：
    //   · 空态占位文案按 BUG-12 裁决整条折行、永不截断 ⇒ 60/40/30/20 列实测 4/5/6/9 行；
    //   · 多行输入（Ctrl+J / 粘贴）每行还各占一行 ⇒ 80 列四行即 6 行。
    // 账本恒扣 3 ⇒ 主内容槽**多报** 1~6 行，凡占用该槽的东西（? 浮层、补全菜单、
    // 转录视口）顶边框先掉出屏幕。叶子不可用 → 回落常量 3（= 改前形态）。
    let promptH = previewLayoutMode ? 1 : 3;
    try {
      const _pf = require('./PromptFrame');
      if (typeof _pf.frameRowCount === 'function') {
        const n = _pf.frameRowCount({
          value: _promptFrameProps.value,
          offset: _promptFrameProps.offset,
          placeholder:
            previewLayoutMode && /^输入消息/.test(String(_promptFrameProps.placeholder || ''))
              ? '输入…'
              : _promptFrameProps.placeholder,
          cols: _promptFrameProps.width,
          rows: _promptFrameProps.rows,
          mic: _promptFrameProps.mic,
          borderless: _promptFrameProps.borderless,
          hints: _promptFrameProps.hints,
        });
        const minH = _promptFrameProps.borderless ? 1 : 3;
        if (Number.isFinite(n) && n >= minH) promptH = Math.floor(n);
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
    const taskLines = Array.isArray(_taskProps.lines) ? _taskProps.lines.length : 0;
    const taskPlaceholderH = taskLines === 0 && _taskProps.placeholder === true ? 1 : 0;
    const taskH = taskLines > 0 ? 1 + taskLines + (_taskProps.hidden > 0 ? 1 : 0) : taskPlaceholderH;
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
    const _compactingNow = busy && !awaitingUserChoice && !!query.compaction;
    const spinnerH = busy && !awaitingUserChoice ? (_compactingNow ? 3 : 1) : 0;
    const hintH = hint ? 1 : 0;
    const revSearchH = revSearch && _HistorySearchOverlay ? 1 : 0;
    // PreviewLayout 独有 chrome:标题栏 Topbar(1 行)+ 底部固定层顶上的分隔线(1 行)。
    // legacy 布局这两样都没有 → 0。**这是历史上唯一漏算的一对**,补上后 live 区才真正 < rows。
    const topbarH = previewLayoutMode ? 1 : 0;
    // 顶栏下 + 输入区上两条分隔线（侧栏竖线由 Sidebar 边框承担，不占行）。
    const sepH = previewLayoutMode ? 2 : 0;
    const slack = 1;
    // 除补全框以外的全部 chrome —— 下面的高度预算要它，`_otherChrome` 也要它。
    // ⚠ 这里**不含**面板行数：面板预算要扣 completionH 的真实值，而 completionH 到下方
    //   （menuRowCount 定稿处）才知道，那已经在 _cmBudget 之后 —— 在这里扣会成环。
    //   故 _chromeNoMenu 保持原样（门关时与改动前逐字节相同），面板预算在 completionH
    //   定稿后单独算（见下方「面板预算」块）。
    const _chromeNoMenu =
      footerH + spinnerH + taskH + hintH + revSearchH + topbarH + sepH + slack + 1 + _approvalRows;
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
    let completionH = completion.active ? Math.min(4, (completion.items?.length || 0) + 1) : 0;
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
    _completionPerPageRef.current = _cmPerPage; // 键盘翻页读它，不再各写一份常量
    // 外传给 PreviewLayout 分支(与 legacy 区域⑤ 共用同一份预算)。
    _completionMaxRowsRef.current = _cmBudget;
    _completionPage = completion.active
      ? Math.floor(Math.max(0, Number(selectedIndex) || 0) / _cmPerPage)
      : 0;
  // ── 菜单/面板挂载期开悬停追踪（2026-10-10 用户报「悬停和点击对照不清晰」）────
  // 默认档只开 1000/1002：1003(any-motion)是 60~120Hz 洪流，常开必然吞掉拖选。
  // 但补全菜单/参数面板开着的那几秒里，「鼠标悬在哪一行」比「在菜单上拖选文字」
  // 重要得多 —— 不开 1003 的话 onMouseOver 一次都不触发，用户完全无法预览会选中
  // 谁，点击自然「对不上」。所以这期间**追加** 1003（与 select 档正交，
  // tui/AGENTS.md §0.9.4），关闭时只撤 1003，不动 1000/1002。
  // 门控 KHY_MENU_HOVER 默认开；显式 0/false/off/no → 一个字节都不写。
  const _menuHoverOn = !!completion.active || !!paramPanel;
  const _menuHoverWanted =
    _menuHoverOn && mouseMode === _mouseMode.MODES.APP && _menuHoverEnabled(process.env);
  React.useEffect(() => {
    const disp = mouseDispatcherRef.current;
    if (!disp || typeof disp.setHover !== 'function') return undefined;
    if (!process.stdout || !process.stdout.isTTY) return undefined;
    disp.setHover(_menuHoverWanted);
    if (mouseMode !== _mouseMode.MODES.APP) return undefined; // terminal mode owns no tracking
    _syncMenuHoverTracking(_menuHoverWanted, _reEnableTrackingBytes);
    return undefined;
  }, [_menuHoverOn, _menuHoverWanted, mouseMode]);

  // T-048 项3:决策行悬浮高亮的 1003 追踪运行时开闭。**必须与上方菜单 effect
  // 同块**（deps 急切求值 _menuHoverOn/_menuHoverWanted，这两个 const 只在本
  // 块内可见——组件层引用会 ReferenceError 崩掉整个 TUI，2026-11-23 实测）。
  // 声明序即运行序：菜单 effect 先跑（关闭帧可能 setHover(false)），本 effect
  // 收尾重申联合口径。门控关 ⇒ 整体不跑 ⇒ 一个字节都不写（逐字节回退今日）。
  React.useEffect(() => {
    if (!_decisionHoverOn) return undefined;
    return _runDecisionHoverBytes(mouseDispatcherRef.current);
  }, [_decisionHoverOn, _menuHoverOn, _menuHoverWanted]);

    _completionMenuProps = completion.active
      ? {
          completion,
          selectedIndex,
          marginLeft: _completionMarginLeft,
          page: _completionPage,
          cols: _overlayCols,
          maxRows: _cmBudget,
          // 过滤词（触发符到光标处的那一段）→ 菜单按它把标签里的命中段加粗，
          // 「为什么列出这几条」一眼可见。取不到区间时退化为空串 = 不加粗。
          query: (() => {
            try {
              const s = Math.max(0, Number(completion.start) || 0);
              const e = Math.max(s, Number(completion.end) || 0);
              return value.slice(s, e);
            } catch {
              return '';
            }
          })(),
          // 右对齐徽标：这条命令带参数面板就挂「⚙ 可调」——用户在按回车前就知道
          // 会开面板而不是直接执行。hasSpecs 内部带缓存，逐帧问不贵。
          badgeOf: (it) => {
            try {
              const cmd = String((it && (it.value || it.label)) || '').replace(/^\//, '');
              if (!cmd || completion.kind !== 'slash') return '';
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
            const item = completion.items[idx];
            // 与回车同一道闸：带可调参数的斜杠命令先开参数面板（openParamPanel
            // 无规格时返回 false，这里就逐字节落回 acceptCompletionItem）。
            // 同样先清空输入，Esc 会在面板里放回原文。
            if (completion.kind === 'slash' && item && openParamPanel(item.value, value)) {
              textInput.setText('', 0);
              return;
            }
            acceptCompletionItem(completion, item, value);
          },
          onItemHover: (idx) => setSelectedIndex(idx),
        }
      : null;
    if (completion.active) {
      try {
        const _cm = require('./CompletionMenu');
        if (typeof _cm.menuRowCount === 'function') {
          const n = _cm.menuRowCount(_completionMenuProps);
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
      promptH + footerH + spinnerH + taskH + completionH + hintH + revSearchH + _approvalRows + slack + topbarH + sepH;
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
      (Number(_overlayCols) > 0 ? Number(_overlayCols) : 80) -
        2 -
        (previewLayoutMode ? _previewSidebarW : 0)
    );
    // 权威面板行数：**只在这里算一次**。同一份 opts 也存到外层 _toolExecOpts，渲染处的
    // <ToolExecutionPanel> 读它 —— 否则「账本记的行数」与「面板画的行数」会漂移。
    // cols 与 maxRows/rows 同在同一个键里：sink 的报告缓存按 (投影, 指令, cap, cols) 缓存，
    // 账本与面板传不同的 cols 会每帧互相驱逐缓存（§0.3 渲染 < 16ms）。
    _toolExecOpts = {
      messages: query.messages,
      rows: termRows,
      maxRows: _panelBudget,
      cols: _panelCols,
    };
    const _toolExecRows = toolExecutionSink.panelRows(_toolExecOpts);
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
      extraRows: taskH + completionH + hintH + revSearchH + _approvalRows + _toolExecRows,
      slack,
    };
    _viewportHeightShares = {
      ...shares,
      topbarRows: topbarH,
      sepRows: sepH,
      extraRows: shares.extraRows + topbarH + sepH,
    };
    try {
      const cb = require('../chromeBudget');
      const b = cb.liveBudget(termRows, _viewportHeightShares);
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
        _approvalRows -
        _toolExecRows -
        1
    );
  })();
  // 同步到 ref,供键盘/滚轮滚动 handler 读取(避免每次 render 重算)
  _viewportHeightRef.current = _viewportHeight;
  _previewSidebarGeomRef.current = _buildSidebarGeom(previewLayoutMode, _previewSidebarCollapsed, _previewSidebarData, _resCols, _previewSidebarW, _viewportHeight);

  // Shared sidebar props: ONE object feeds the SidebarPanel render in both
  // layout modes (startup side-by-side / post-first-message fill).
  // 确认规格:看板只展示任务清单/工具活动/消息队列 —— 主题、模型+强度、
  // 上下文用量已移除(页脚 FooterBar / 置顶 topicBar 的展示不受影响)。
  // Sidebar-visibility mirror for the notification callback (inline degrade
  // gate) + TTL filter: expired entries drop on the next repaint (the nowTick
  // heartbeat / any state render) — no dedicated timer.
  _sidebarVisibleRef.current = _sidebarOn || _railOut;
  const _notifyTtl = _notifyTtlMs(process.env);
  // Fade ratio from the sidebarLayout getter (fail-soft): the sidebar fades a
  // notification once it passes this fraction of its TTL. Passed via props so
  // buildSidebarLines stays a pure leaf (no env read); undefined → no fade.
  let _notifyFade;
  try {
    _notifyFade = require('../sidebarLayout').notifyFadeRatio(process.env);
  } catch {
    _notifyFade = undefined;
  }
  // Time base must match the heartbeat's active gate (see the nowTick effect):
  // once the turn settles nowTick stops updating, so a stale tick would make
  // new notifications' age negative → never expire. Fall back to Date.now()
  // whenever the heartbeat isn't running; drop negative ages (clock skew).
  const _hasActiveTurn = query.status && query.status !== 'idle' && query.status !== 'done';
  const _notifyNow = _hasActiveTurn && nowTick > 0 ? nowTick : Date.now();
  const _visibleNotifications = notifications.filter((n) => {
    if (!n || !Number.isFinite(n.timestamp)) {
      return false;
    }
    const age = _notifyNow - n.timestamp;
    return age >= 0 && age <= _notifyTtl;
  });
  // P4/173:右栏「当前」锚 = 第一条进行中(无则第一条错误)任务行。tasksHidden
  // 或清单为空 → 空串(该段不渲染,由 SidebarPanel 的空闲兜底接住)。
  // ⚠ hideTaskSection 仍传 true —— 全宽面板是清单 canonical,右栏只取单行锚点。
  const _sidebarCurrent = (() => {
    try {
      const ls = tasksHidden ? [] : Array.isArray(_taskProps.lines) ? _taskProps.lines : [];
      const { taskLineStatus: _tls } = require('./taskPanelLines');
      return _pickCurrentTaskLine(ls, _tls);
    } catch {
      return '';
    }
  })();
  // P4b:环境段数据 —— 工作目录 + 已加载工具计数。registry 纯读(getEnabled 是
  // Map 遍历 + isEnabled 判断),但 **MCP 工具池是动态的**(每次同步会 clearMcpTools
  // 重建)⇒ 每拍现算不缓存,避免拿到过期池;registry 未就绪/抛错 → 0(诚实缺省)。
  const _sidebarCwd = process.cwd();
  const _sidebarToolCounts = (() => {
    try {
      const reg = require('../../../../../core/runtime/node/backend/src/tools/index');
      // 防御性确保注册表已装载(loadTools 幂等:`if (_loaded) return`)——
      // 正常情况下 agent 启动路径已装载,这里兜住「TUI 先于 agent 起来」的时序。
      if (typeof reg.loadTools === 'function') {
        reg.loadTools();
      }
      let mcp = 0;
      try {
        mcp = reg.getMcpToolNames().length;
      } catch {
        mcp = 0;
      }
      return { total: reg.getEnabled().size, mcp };
    } catch {
      return { total: 0, mcp: 0 };
    }
  })();
  // T-047 项① coordination:全宽面板本帧画得出任务行时,右栏任务段照旧隐藏
  // (清单 canonical 在全宽,防重复);全宽为空(只剩占位行)时放行右栏自己的空态占位,
  // 两处不会同时空白——这正是用户实测「右栏只有 cwd+工具计数」的修法。
  // ⚠ taskLines 恒 []:真清单永远只在全宽面板,右栏只放行**空态占位**,不分流清单。
  // Ctrl+T 主动隐藏 / 首帧未填充 / 门控关 / 无 liveBudget(standalone 自读)时
  // placeholder 不为 true ⇒ 保持今日 hideTaskSection=true:那是用户显式要空白,
  // 且此刻右栏画「暂无任务」会对其实有任务的用户说谎。
  const _fullWidthTaskRows = Array.isArray(_taskProps.lines) && _taskProps.lines.length > 0;
  const _sidebarProps = {
    taskLines: [],
    hideTaskSection: _fullWidthTaskRows || _taskProps.placeholder !== true,
    currentLine: _sidebarCurrent,
    streaming: query.streaming,
    queueLen: query.queueLen || 0,
    notifications: _visibleNotifications,
    // 过程披露账本（[DESIGN-ARCH-223] §9）：右栏「过程」段数据源。SidebarPanel 的
    // 该段在 prop 缺席时不渲染 ⇒ 删掉这一行即逐字节回退今日看板。
    // ⚠ 这是本方案唯一往 App.js 新增的一行（R2b 存量巨石只许减不许增，见 ARCH-223 §9.6 D-2）。
    processLedger: query.processLedger,
    nowTick,
    now: _notifyNow,
    notifyTtl: _notifyTtl,
    notifyFadeRatio: _notifyFade,
    width: _sidebarWidthV,
    selectedTool,
    cwd: _sidebarCwd,
    loadedToolsCount: _sidebarToolCounts.total,
    mcpToolsCount: _sidebarToolCounts.mcp,
  };
  // Reserve ledger note (任务#8/#11): the post-first-message board shares the
  // flex row with the left live column, so its rows do NOT add to the live
  // column height — the row height is max(left column, board). Anti scroll-
  // jump holds without a dedicated board reserve because BOTH operands are
  // individually bounded below `rows`: the left column via _streamReserve
  // (resolveStreamReserve keeps left + chrome < rows) and the board via the
  // sidebarFillRows CEILING (≤ rows - KHY_SIDEBAR_MIN_CHROME). 任务#11 (hug
  // content, no pad) only ever SHRINKS the board below that ceiling, so the
  // ledger can only decrease — no new reserve entry needed.

  // Fix 1b 的 `_completionMarginLeft` 已上提到 `_viewportHeight` 之前（补全菜单的
  // 账本要用它），此处不再重复计算。

  // Root box width — 右栏激活时 ink 的整棵树都必须收进 `cols - 栏宽`,让 Yoga 从源头就
  // 不往预留槽位排版;槽位由 sidebarRail 用绝对坐标带外画。判定复用上面的 _railContentCols
  // (与 effectiveCols 同一真源),门控关 → 0 → width 为 undefined → Yoga 照旧全宽自动布局。
  //
  // 快照推送:把这一帧的看板 props 交给画笔。纯赋值,不建行、不写 IO —— 真正 build 发生在
  // ink 写帧时的 paintBytes() 里,所以哪怕是别处触发的帧,画出来的也一定是最新快照。
  //
  // 根因 A(判定同源):每帧无条件把本帧的 sticky 解析尺寸推给画笔 —— 画笔的 railGeometry
  // 从此用与 ink 树收窄(_railContentCols)完全相同的输入导出几何,树内 SidebarPanel 与带外
  // 画笔在任意一帧互斥:_railOut=true ⇔ 画笔几何 on(同一对 cols/rows + 同一组纯门控),
  // 心跳帧间不再因两套判定源分歧而来回切换(抖动/重影)。
  try {
    sidebarRail.setDims(_resCols, _resRows);
  } catch {
    /* 辅助 UI */
  }
  // setChrome 同样每帧无条件推送:底边锚定所依赖的页脚 chrome 高度必须与本帧 ink 树
  // 完全一致,确保首帧绘制器即拿到正确锚点。几何 off 时 chrome 不被消费(零副作用),
  // 所以在非右栏帧调用也逐字节安全。同一组 collab/topic 布尔来自 resolveStreamReserve
  // 的单一来源,行数由 railLayout.railBottomChrome 纯叶子导出(App 只转发参数)。此
  // 用户要求的 BOTTOM 锚定 SUPERSEDES 项目记忆里较早的 top-right 锚定规则。
  try {
    sidebarRail.setChrome({
      collabActive: !!(bridgeStatus && bridgeStatus.running),
      topicInFooter: !!(topic && !topicBarOn),
    });
  } catch {
    /* 辅助 UI */
  }
  if (_railOut) {
    try {
      sidebarRail.setSnapshot(_sidebarProps);
    } catch {
      /* 辅助 UI */
    }
  }
  // 阶段四: push the board nav state and refresh the geometry ref the NEXT frame's
  // useSidebarNav will read. Fully gated on navOn — the legacy path never calls
  // setNav (the rail keeps its default offset 0 / index -1 → byte-identical paint)
  // and never runs the extra line-count measure. totalLines is the FULL (unfolded,
  // un-windowed) board length — buildSidebarLines with no maxRows/scrollOffset — so
  // the hook's center-follow clamp matches the slice the rail later paints.
  if (navOn) {
    try {
      const _navFull = SidebarPanel.buildSidebarLines({ ..._sidebarProps, width: _sidebarWidthV });
      _navGeomRef.current = {
        totalLines: Array.isArray(_navFull) ? _navFull.length : 0,
        visibleRows: sidebarRail.viewportRows(),
      };
      sidebarRail.setNav({
        scrollOffset: sidebarNav.scrollOffset,
        focusIndex: sidebarNav.focused ? sidebarNav.selectedIdx : -1,
      });
    } catch {
      /* 辅助 UI */
    }
  }
  // 独占输入的全屏覆盖层是否正挂载(→ 隐藏 PromptFrame / FooterBar,见下方注释)。
  // 覆盖层清单真源见 ./regionLayout.js#OWNING_OVERLAYS —— App 这里把所有「独占输入」覆盖层
  // 的 state 镜像打包传过去, 由 ownsLiveRegion 过滤 hideChrome=true 的项。 fail-soft:
  // 叶子不可用 → 回退历史「只认 modelPicker」判定。
  let _overlayOwnsLive;
  try {
    _overlayOwnsLive = overlayLiveBudget.ownsLiveRegion(
      {
        modelPicker: !!modelPicker,
        khyosOpen: !!khyosOpen,
        rewindPicker: !!rewindPicker,
        rollbackPicker: !!rollbackPicker,
        formFlow: !!formFlow,
        topologyView: !!topologyView,
        paramPanel: !!paramPanel,
        messageCenter: !!messageCenterOpen,
      },
      process.env
    );
  } catch {
    _overlayOwnsLive = !!modelPicker;
  }

  // ── KHY_THREE_COLUMN / three-column mode: RETIRED 2026-11-22 ───────────────
  // Verdict [DESIGN-ARCH-223] (human): retire, do not wire. The flag was only
  // computed here and never consumed; `previewLayoutMode` (:7049) is the live
  // wide-screen split (≥122 cols) — this was a 2nd impl of the same need.
  // `ink-components/ThreeColumnLayout.js` + `ChatColumn.js` lose their entry
  // point with it: kept as unwired/design-backed code, disposal in 222 batch.

  // Overlay nodes — extracted so both layout paths can render them on top.
  const overlayNodes = h(
    Box,
    { flexDirection: 'column' },
    query.controlRequest
      ? h(CollaborationPrompt, {
          request: query.controlRequest.request,
          onResolve: query.resolveControl,
          cols: _overlayCols,
          rows: _resRows,
        })
      : null,
    messageCenterOpen
      ? h(require('./MessageCenterPanel').MessageCenterPanel, {
          snapshot: messageCenterSnapshot || { sessions: [], messages: [], notifications: [], preferences: [] },
          view: messageCenterView,
          search: messageCenterSearch,
          scroll: messageCenterScroll,
          cols: _overlayCols,
          rows: _resRows,
          composer: messageCenterComposer,
          statusLine: messageCenterStatus,
        })
      : null,
    modelPicker
      ? h(ModelPicker, {
          choices: modelPicker.choices,
          defaultValue: modelPicker.defaultValue,
          onResolve: resolveModelPicker,
          recent: modelPicker.recent,
          cols: _overlayCols,
          rows: _resRows,
        })
      : null,
    gatewayProgress && !modelPicker ? h(ProgressBar, { ...gatewayProgress }) : null,
    rewindPicker
      ? h(RewindPicker, {
          targets: rewindPicker.targets,
          onResolve: resolveRewindPicker,
          cols: _overlayCols,
          rows: _resRows,
        })
      : null,
    rollbackPicker
      ? h(RewindPicker, {
          targets: rollbackPicker.targets,
          title: '选择要回滚到的检查点（↑/↓ 选择，回车确认）',
          onResolve: resolveRollbackPicker,
          cols: _overlayCols,
          rows: _resRows,
        })
      : null,
    formFlow
      ? h(FormFlow, {
          fields: formFlow.fields,
          title: formFlow.title,
          onResolve: resolveFormFlow,
        })
      : null,
    // /命令的参数面板(↑↓ 选参数 · ←→ 调值 · 回车执行 · Esc 返回)。
    paramPanel
      ? h(ParamPanel, {
          cmd: paramPanel.cmd,
          specs: paramPanel.specs,
          onResolve: resolveParamPanel,
        })
      : null,
    khyosOpen ? h(KhyOsView, { onExit: () => setKhyosOpen(false) }) : null,
    topologyView
      ? h(
          Box,
          { flexDirection: 'column' },
          h(TopologyPanel, {
            forest: topologyView.forest,
            currentId: topologyView.currentId,
            degraded: topologyView.degraded,
          }),
          h(Text, { dimColor: true }, '（Esc / 回车 关闭)')
        )
      : null
  );

  // ── Preview 布局 (对齐 layout-preview.html) ──────────────────────────────
  // 结构: 标题栏 + 横幅 + 分割(左 MAIN + 右 SIDEBAR) + 底部固定层。
  // 无左会话栏。门控 KHY_PREVIEW_LAYOUT (默认宽终端 ≥122 列自动开)。
  // 判定**必须在 `_viewportHeight` 之前**(该账本要按布局扣 topbar/分隔线);
  // 而 `previewLayoutActiveRef`(还要看 inputActive/_overlayOwnsLive)留在原位。
  // 同步到 ref,供 useInput 键盘处理器读取。
  previewLayoutActiveRef.current = !!(previewLayoutMode && inputActive && !_overlayOwnsLive);
  // 鼠标行 → 行数组下标还要减掉「视口上方的 live chrome」。两套布局不同:
  //   · PreviewLayout:Topbar 1 行画在分割区之上 ⇒ 视口首行 = 帧首行 + 1;
  //   · legacy:Static 横幅被 ink 提升出树,live 帧的第一个节点就是视口所在行 ⇒ 0。
  // 行数取自 chrome 账本本身(topbarRows),不在此处重复写数字。
  _viewportTopChromeRef.current = previewLayoutActiveRef.current
    ? Number(_viewportHeightShares.topbarRows) || 0
    : 0;

  // Single viewport state for the scroll progress bar, the paused-follow hint
  // and key dispatch: scrollOffset (0 = pinned to bottom), totalLines and
  // visibleLines are derived once here and passed down.
  const _viewportScrollState = previewLayoutActiveRef.current
    ? previewViewportScroll
    : mainViewportScroll;
  const _viewportMetrics = _vpMetrics.metricsFromScroll({
    height: _viewportHeight,
    totalLines: Array.isArray(_mainContentLines) ? _mainContentLines.length : 0,
    scroll: _viewportScrollState,
    showIndicator: true,
  });

  // [diag] KHY_TUI_DIAG_H=1 → 把本帧的高度账本打到 stderr,用于核对 chrome 是否漏项
  // (与 KHY_TUI_DIAG 同族:都是真终端排查用的 stderr 开关,默认关、不参与行为分支)。
  // 排「输出回显看不见」时先开它,再把实测帧行数与 rows 对比 —— 帧行数 ≥ rows 就会
  // 触发 ink 的 fullscreen 清屏,备用缓冲区下等于把转录整片抹掉。
  if (process.env.KHY_TUI_DIAG_H === '1') {
    try {
      process.stderr.write(
        `[diagH] rows=${_resRows} preview=${previewLayoutActiveRef.current} viewport=${_viewportHeight}` +
          ` input=${_viewportHeightShares.inputRows} status=${_viewportHeightShares.statusRows}` +
          ` spinner=${_viewportHeightShares.streamingRows} extra=${_viewportHeightShares.extraRows}` +
          ` slack=${_viewportHeightShares.slack}` +
          ` topbar=${_viewportHeightShares.topbarRows} sep=${_viewportHeightShares.sepRows}` +
          ` panel=${_toolExecRows}\n`
      );
    } catch {
      /* diag only */
    }
  }

  // Pre-compute topologyView overlay element outside h() call args to avoid nested ternary
  // parser ambiguity that causes "missing ) after argument list" at the closing paren.
  const _topologyViewEl = topologyView
    ? h(
        Box,
        { flexDirection: 'column' },
        h(TopologyPanel, {
          forest: topologyView.forest,
          currentId: topologyView.currentId,
          degraded: topologyView.degraded,
        }),
        h(Text, { dimColor: true }, '（Esc / 回车 关闭)')
      )
    : null;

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
  const _spin = _spinnerProgress(
    query.turnStartedAt || 0,
    nowTick,
    lastActivityRef.current,
    query.streaming
  );
  // Unified turn timer: sidebar / footer / notification all read this same
  // startedAt + endedAt (or nowTick while running) pair.
  const _pendingPermission = !!(query && query.controlRequest);
  const _unifiedTurnElapsedMs = (() => {
    const start = Number(query.turnStartedAt) || 0;
    if (!start) return 0;
    const endRaw = Number(query.turnEndedAt) || 0;
    const now = Number(nowTick) > 0 ? Number(nowTick) : Date.now();
    return Math.max(0, (endRaw > 0 ? endRaw : now) - start);
  })();
  const _unifiedTurnElapsedLabel =
    _unifiedTurnElapsedMs > 0 ? require('../taskStatus').formatElapsed(_unifiedTurnElapsedMs) : '';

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
  const _liveRegionElRaw = inputActive
    ? h(
        Box,
        { key: 'live', flexDirection: 'column' },
        h(
          Box,
          {
            flexDirection: 'row',
            alignItems: 'flex-start',
            height: _viewportHeight,
            flexShrink: 0,
          },
          // ── 左列:可滚动消息视口 ──────────────────────────────────────────
          // 内容 = committed messages + streaming + activity → 统一投影为 _mainContentLines
          // Viewport 只渲染可见行,高度固定 = 终端高度 - 输入框 - 页脚 - 余量
          // ── 区域② MAIN 左列 — 可滚动视口 ────────────────────────────────
          //   全部内容(committed + streaming + activity)投影为 _mainContentLines,
          //   Viewport 只渲染可见行,高度固定,内容滚动不带动输入框。
          //   特殊视图(Transcript/Shell/Plan/Help)有独立视口,此处跳过。
          transcriptOpen && _transcriptView
            ? h(TranscriptView, {
                lines: _transcriptView.lines,
                scroll: transcriptScroll,
                showAll: expanded,
                rows: _resRows,
              })
            : shellViewOpen
              ? h(ShellView, { streaming: query.streaming, scroll: shellScroll })
              : showHelp
                ? h(HelpMenu, { cols: _overlayCols, rows: _viewportHeight })
                : planPhase === 'generating'
                  ? h(PlanApproval, { generating: true, genText: planGenText })
                  : planPhase === 'reviewing'
                    ? h(PlanApproval, { plan: currentPlan })
                    : h(Viewport, {
                        key: 'main-viewport',
                        height: _viewportHeight,
                        lines: _mainContentLines,
                        // 逐行角色(与 lines 同长同序);null → 不着色,逐字节回退。
                        lineRoles: _mainContentRoles,
                        // 思维链折叠块底色(与 lineRoles 同长同帧的 folds 数组);
                        // null → 不加底色,逐字节回退。
                        lineFolds: _mainContentFolds,
                        // T-048 项3:悬浮行下标 + per-row hover handler。两者都自带
                        // 门控 ⇒ 门控关时 Viewport 一个 prop 都不挂(逐字节回退)。
                        hoveredLine,
                        lineHoverAt,
                        // 折叠行逐条点击;null → 一行 handler 都不挂,逐字节回退。
                        lineClickAt,
                        scroll: mainViewportScroll,
                        onScroll: setMainViewportScroll,
                        autoScroll: true,
                        emptyText: '暂无任务',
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
                        width: _railCols(0) || Number(_resCols) || 80,
                        // 自绘选择的反色渲染。门控关 / 无选区 → null → Viewport 走
                        // 原来的单 <Text> 分支,**逐字节不变**(硬承诺,见 Viewport.js)。
                        selection: _selectOn ? selectRegion : null,
                      }),
          // Scroll progress bar sits between the main pane and the sidebar
          // (right edge when the sidebar is collapsed).
          h(ScrollProgressBar, {
            key: 'scroll-progress',
            height: _viewportHeight,
            totalLines: _viewportMetrics.totalLines,
            visibleLines: _viewportMetrics.visibleLines,
            scrollOffset: _viewportMetrics.scrollOffset,
          }),
          // Right-column board (任务#8/#11) — always inside the flex row:
          _sidebarOn && !_railOut
            ? _bannerInLive
              ? h(
                  Box,
                  {
                    flexDirection: 'column',
                    flexShrink: 0,
                    justifyContent: 'flex-start',
                    marginTop: _bannerVersionOffset,
                  },
                  h(SidebarPanel, {
                    ..._sidebarProps,
                    stableRows: _sidebarStableRowsV,
                    fitContent: false,
                    selectedTool,
                  })
                )
              : h(
                  Box,
                  {
                    flexDirection: 'column',
                    flexShrink: 0,
                    justifyContent: 'flex-start',
                    alignSelf: 'flex-start',
                  },
                  h(SidebarPanel, {
                    ..._sidebarProps,
                    stableRows: _sidebarFillRowsV,
                    fitContent: false,
                    selectedTool,
                  })
                )
            : null
        ), // end upper row — everything below stays full terminal width

        // ── 区域④ TASK_PANEL(全宽任务看板)─────────────────────────────────
        h(TaskListPanel, {
          key: 'task-panel',
          tick: nowTick,
          ..._taskProps,
          ...(tasksHidden ? { lines: [], hidden: 0, hiddenLines: [] } : {}),
        }),

        // ── 区域④b TOOL_EXECUTION_PANEL(结构化工具执行输出·三级区域)─────────
        // 第 1 区用户指令 / 第 2 区过程 / 第 3 区总结,次序由 toolExecutionReport 的
        // REPORT_ZONES 决定(组件只按 zones 下标画)。opts 与账本**同一份**
        // （_toolExecOpts，含 maxRows 预算）——各写一份就会「账本记 7 行、面板画 12 行」。
        // 门关 → sink 返 null → 此处不画、账本加 0。
        h(ToolExecutionPanel, { key: 'tool-exec-panel', ..._toolExecOpts }),

        // ── 区域⑤ COMPLETION_MENU(斜杠命令补全菜单)────────────────────────
        // props 来自账本（`_completionMenuProps`）：`maxRows` 决定一页画几条，
        // 与 `completionH` 同源 ⇒ 账本扣的行数 == 这里画出的行数(BUG-60)。
        _completionMenuProps ? h(CompletionMenu, _completionMenuProps) : null,

        // Reverse-incremental history search prompt (Ctrl+R).
        revSearch && _HistorySearchOverlay
          ? h(_HistorySearchOverlay, { state: revSearch })
          : null,

        hint ? h(Text, { dimColor: true }, hint) : null,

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
        busy && !awaitingUserChoice && !_overlayOwnsLive
          ? h(
              Box,
              {
                flexDirection: 'column',
                paddingX: 2,
                paddingY: 0,
              },
              query.compaction
                ? h(CompactionProgress, { compaction: query.compaction })
                : h(
                    Box,
                    null,
                    h(Spinner, {
                      label: _turnPhaseLabel(
                        query.turnPhase,
                        _getStatusLabel(
                          query.status,
                          _liveActivity(query.status, query.streaming, query.statusDetail) || _taskActivity()
                        )
                      ),
                      dimColor: false,
                      // 状态透明(102 §6.4):detail 优先于 label(更具体,如「读取 src/x.js」);
                      // 这三个数来自 _spinnerProgress(单一时钟源,turnStartedAt + nowTick +
                      // lastActivityRef),不再在渲染体里手算 —— 手算副本正是文案与实际状态脱节的成因。
                      detail: query.statusDetail || '',
                      stalled: busy && _spin.stalled,
                      stalledSec: busy ? _spin.stalledSec : 0,
                      elapsedSec: _spin.elapsedSec,
                      tokens: _spin.tokens,
                    })
                  )
            )
          : null,

        // Control-request overlay
        query.controlRequest
          ? h(CollaborationPrompt, {
              request: query.controlRequest.request,
              onResolve: query.resolveControl,
              cols: _overlayCols,
              rows: _resRows,
            })
          : null,

        modelPicker
          ? h(ModelPicker, {
              choices: modelPicker.choices,
              defaultValue: modelPicker.defaultValue,
              onResolve: resolveModelPicker,
              recent: modelPicker.recent,
              cols: _overlayCols,
              rows: _resRows,
            })
          : null,

        gatewayProgress && !modelPicker
          ? h(ProgressBar, { ...gatewayProgress })
          : null,

        rewindPicker
          ? h(RewindPicker, {
              targets: rewindPicker.targets,
              onResolve: resolveRewindPicker,
              cols: _overlayCols,
              rows: _resRows,
            })
          : null,

        rollbackPicker
          ? h(RewindPicker, {
              targets: rollbackPicker.targets,
              title: '选择要回滚到的检查点（↑/↓ 选择，回车确认）',
              onResolve: resolveRollbackPicker,
              cols: _overlayCols,
              rows: _resRows,
            })
          : null,

        formFlow
          ? h(FormFlow, {
              fields: formFlow.fields,
              title: formFlow.title,
              onResolve: resolveFormFlow,
            })
          : null,

        // /命令的参数面板(与 legacy 区域同一对 props,宽窄终端不分叉)。
        paramPanel
          ? h(ParamPanel, {
              cmd: paramPanel.cmd,
              specs: paramPanel.specs,
              onResolve: resolveParamPanel,
            })
          : null,

        khyosOpen ? h(KhyOsView, { onExit: () => setKhyosOpen(false) }) : null,

        _topologyViewEl,
      )
    : null;
  const _liveRegionEl = _liveRegionElRaw
    ? h(ErrorBoundary, { name: '主区' }, _liveRegionElRaw)
    : null;

  // Preview layout — early return when wide terminal + input active.
  if (previewLayoutMode && inputActive && !_overlayOwnsLive) {
    const PreviewLayout = require('./PreviewLayout');
    return h(PreviewLayout, {
      titleBar: {
        title: 'khy-os TUI',
        summary: _previewSidebarCollapsed ? _topSummary : '',
        badge:
          String(permissionMode || '').toLowerCase() === 'bypass' || yoloStartupCollapsed
            ? 'YOLO'
            : '',
      },
      banner: null,
      staticItems: _staticItemsForStatic,
      bannerElement: _liveBannerElement,
      // 转录行投影 + 预算内高度:PreviewLayout 把它放进**应用内** Viewport。
      // 旧实现只把 live 工具/任务面板塞进 Viewport,整段转录走 <Static> → 备屏(非 CC 默认开)
      // 没有回滚缓冲 → 转录永远看不见(用户报「输出回显不可见」的直接成因)。
      lines: _inlineTranscript ? _mainContentLines : null,
      // 逐行角色,随 lines 一起进应用内 Viewport(见 PreviewLayout 的 lineRoles)。
      lineRoles: _inlineTranscript ? _mainContentRoles : null,
      // 思维链折叠块底色,与 lineRoles 同生死(同一份行投影、同一帧)——
      // 两侧必须同进同退,否则会出现「窄屏有底色、宽屏没有」的分叉。
      lineFolds: _inlineTranscript ? _mainContentFolds : null,
      // 折叠行逐条点击的命中回调,与 lineRoles 同生死(同一份行投影、同一帧)。
      lineClickAt: _inlineTranscript ? lineClickAt : null, selection: _selectOn ? selectRegion : null,
      emptyText: '暂无任务',
      expanded,
      streaming: query.streaming,
      status: query.status,
      // 压缩过程显示：压缩期间宽终端分支同样挂进度条（与 legacy 分支同一约定）。
      compaction: query.compaction || null,
      onToolErrorClick: handleToolErrorClick,
      taskProps: { ..._taskProps, ...(tasksHidden ? { lines: [], hidden: 0, hiddenLines: [] } : {}) },
      tasksHidden,
      // 区域④b 结构化工具执行面板（[DESIGN-ARCH-157]）。此前这里**漏了**：宽终端
      // （previewLayoutMode，≥122 列）在这段早退里 return，而面板的渲染点在下方 legacy
      // 分支 —— 于是宽终端上门开着、投影收着、账本扣着行，用户却一个字节都看不到。
      // 元素由本文件造好递进去（PreviewLayout 不 require sink，与 bannerElement 同款约定）。
      // opts 与账本同一份（_toolExecOpts，含 maxRows）⇒ 面板画几行，账本就是几行；
      // 行数也已前馈进 liveRegionBudget，viewportHeight 已扣掉它，PreviewLayout 不重复扣。
      toolExecutionPanel: h(ToolExecutionPanel, { key: 'tool-exec-panel', ..._toolExecOpts }),
      nowTick,
      value,
      offset,
      placeholder,
      accent,
      vimEnabled,
      vimMode,
      mic: _voiceInput && typeof _voiceInput.triggerWinH === 'function'
        ? { active: dictating, onClick: toggleDictation }
        : null,
      completion,
      selectedIndex,
      completionPage: _completionPage,
      completionMarginLeft: _completionMarginLeft,
      // 补全框的行/列预算 —— 与 legacy 区域⑤ 的 `_completionMenuProps` 同一对真源
      // (`_cmBudget` / `_overlayCols`)。此前 PreviewLayout 收下 completion 却从不
      // 渲染它,宽终端(>=122 列)下 /菜单整棵不挂载(用户报「最大化后 / 菜单失效」)。
      completionMaxRows: _completionMaxRowsRef.current,
      completionCols: _overlayCols,
      // 过滤词 + 鼠标回调：与 legacy 区域⑤ 的 `_completionMenuProps` 同一对值
      // （ PreviewLayout 只转发，不自己造），宽终端与窄终端的菜单交互不分叉。
      completionQuery: _completionMenuProps ? _completionMenuProps.query : '',
      onCompletionItemPress: _completionMenuProps ? _completionMenuProps.onItemPress : undefined,
      onCompletionItemHover: _completionMenuProps ? _completionMenuProps.onItemHover : undefined,
      hint,
      footer: {
        ...footer,
        contextTokens: query.contextTokens || 0,
        contextPlan: query.contextPlan,
        permissionMode,
        pendingPermission: _pendingPermission,
        taskStatus: query.taskStatus || null,
        localMode,
        fastMode,
        voiceMode,
        autoRedPass,
        goalActive,
        cooldownUntilMs: query.cooldownUntilMs || 0,
        modelStatus: footer.modelStatus,
        turnElapsedLabel: _unifiedTurnElapsedLabel,
        scrollPercent: _viewportMetrics.label,
        scrollPaused: _viewportMetrics.pausedFollow,
        scrollCanScroll: _viewportMetrics.canScroll,
        mouseMode,
      },
      sidebar: _previewSidebarCollapsed ? null : _previewSidebarData,
      topbarSummary: _previewSidebarCollapsed ? _topSummary : '',
      yoloBadge:
        String(permissionMode || '').toLowerCase() === 'bypass' || yoloStartupCollapsed
          ? 'YOLO'
          : '',
      width: Number(_resCols) > 0 ? Number(_resCols) : 80,
      // 高度走同一本 chrome 账本(_viewportHeight,已扣掉 topbar/分隔线/输入框/页脚/任务清单/
      // 忙态 spinner)——旧值 rows-8 没扣 topbar(1)+分隔线(1)与忙态 spinner(3),忙起来必触顶。
      viewportHeight: _viewportHeight,
      viewportScroll: previewViewportScroll,
      onViewportScroll: setPreviewViewportScroll,
      scrollProgress: _viewportMetrics,
      sidebarScroll: previewSidebarScroll,
      onSidebarScroll: setPreviewSidebarScroll,
      overlays: overlayNodes,
    });
  }

  // Boot screen: render BootScreen during init, then switch to main UI.
  if (_bootScreenEl) {
    return _bootScreenEl;
  }

  // (`_spin` 已上移到 _liveRegionEl 之前 —— TDZ 修复,见该处注释与上面的时钟真源说明。)

  return h(
    Box,
    { flexDirection: 'column', width: _railContentCols || undefined },
    // ── 区域① BANNER(只画一次)──────────────────────────────────────────────
    // 默认:转录**不再**走 <Static>。理由见 _viewportHeight 上方注释 —— 本 TUI 跑在备用
    // 缓冲区,没有回滚缓冲,<Static> 写进去的行一旦滚出视口或被 fullscreen 清屏擦掉就
    // 永久消失(scrollbackPreserve 第三层还会把 fullStaticOutput 从全屏帧里剥掉 → 擦掉后
    // 不重画)。转录的唯一展示位是应用内 Viewport(_mainContentLines),滚轮/键盘都驱动它。
    // <Static> 只留横幅:它必须只画一次,不能每帧重发。
    // KHY_INLINE_TRANSCRIPT=0 → items 回退为 query.staticItems,整段转录仍由 <Static> 承载
    // (与修改前逐字节一致)。
    h(Static, { items: _staticItemsForStatic }, (item) => {
      if (item.kind === 'banner') {
        return _liveBannerElement;
      }
      return h(
        ErrorBoundary,
        { name: '消息' },
        h(Transcript.MessageBlock, { key: item.key, msg: item.msg, expanded })
      );
    }),

    // Live region (computed above to avoid nested ternary parser ambiguity).
    _liveRegionEl,

    // ── 区域⑥ PROMPT(输入框) — 固定底部 ─────────────────────────────────
    // props 在账本上方一次性构造（`_promptFrameProps`）：账本量的必须是**这一个**框。
    _overlayOwnsLive
      ? null
      : h(ErrorBoundary, { name: '输入框' }, h(PromptFrame, _promptFrameProps)),

    // ── 区域⑦ FOOTER(状态栏) — 固定底部 ─────────────────────────────────
    _overlayOwnsLive
      ? null
      : h(
          ErrorBoundary,
          { name: '状态栏' },
          h(FooterBar, {
            ...footer,
            cols: _resCols,
            contextTokens: query.contextTokens || 0,
            contextPlan: query.contextPlan,
            permissionMode,
            pendingPermission: _pendingPermission,
            taskStatus: query.taskStatus || null,
            localMode,
            fastMode,
            voiceMode,
            autoRedPass,
            goalActive,
            cooldownUntilMs: query.cooldownUntilMs || 0,
            modelStatus: footer.modelStatus,
            turnElapsedLabel: _unifiedTurnElapsedLabel,
            scrollPercent: _viewportMetrics.label,
            scrollPaused: _viewportMetrics.pausedFollow,
            scrollCanScroll: _viewportMetrics.canScroll,
            mouseMode,
          })
        ),
  );
}

module.exports = App;
// Exported for unit tests: status-line label composition + live activity read.
module.exports._getStatusLabel = _getStatusLabel;
module.exports._resolveBannerProps = _resolveBannerProps;
module.exports._taskActivity = _taskActivity;
module.exports._liveActivity = _liveActivity;
module.exports._spinnerProgress = _spinnerProgress;
module.exports._queuePanelLines = _queuePanelLines;
module.exports._liveClampBoundaryDecision = _liveClampBoundaryDecision;
// Exported for unit tests: T-047 项② 版本化拉取(与 _readMergedTaskLines 输出逐字节一致,
// 版本/计划签名不变时跳过扫盘)。_resetTaskPollCacheForTest 清模块级单槽,避免跨用例串味。
module.exports._readMergedTaskLinesPolled = _readMergedTaskLinesPolled;
module.exports._resetTaskPollCacheForTest = () => {
  _taskPollCache = null;
};
// Exported for unit tests: slash-command output capture (2026-10-10「一闪即过」修复）。
module.exports._runRoutedCaptured = _runRoutedCaptured;
// Exported for unit tests: T-054 项①② 的选择通知/页脚同源/F2 对账叶组（纯函数 + 门控）。
module.exports._selectionNoticeText = _selectionNoticeText;
module.exports._pickerDisplayLabel = _pickerDisplayLabel;
module.exports._pickerPrimaryLabel = _pickerPrimaryLabel;
module.exports._storedRecentLabel = _storedRecentLabel;
// Exported for unit tests: T-054 项② 收尾（批38）——选择通知标签的三级回退
// （choices 投影行 → recent_models.json 存档标签 → 旧形态），F2/自然语言直选
// 路径据此与经过选择器时同形态。
module.exports._selectionNoticeLabel = _selectionNoticeLabel;
module.exports._footerModelFromLive = _footerModelFromLive;
module.exports._resolveFooterFromActive = _resolveFooterFromActive;
module.exports._selectionNoticeDualEnabled = _selectionNoticeDualEnabled;
module.exports._splitRecentKey = _splitRecentKey;
module.exports._f2NextSelection = _f2NextSelection;
// Exported for unit tests: T-054 遗留①（批38）——F2 陈旧条目经存储模块正规写口的
// 清理动作 + 播报文案（removed=false 时退回批30 的「只播说明」）。
module.exports._f2StaleCleanup = _f2StaleCleanup;
