'use strict';

/**
 * transcriptLines — 把 messages 投影成「纯文本行数组」的单一真源(纯叶子:零 IO、
 * 确定性、绝不抛)。TranscriptView 按行切片做 bounded viewport 滚动。
 *
 * 另出 `buildTranscriptLineRecords`:同一份投影,额外给出**与行同长同序的角色数组**,
 * 供 Viewport 逐行着色(「用户自己那几行」要在屏幕上与 AI 答复分开 —— 见
 * `userMessageStyle.js`)。行本身仍是裸字符串,角色绝不混进文本里。
 *
 * 为什么按行而不按消息:CC Transcript context 的 `scroll:lineUp` /
 * `scroll:halfPageUp`(ctrl+u)在「一条消息 = 一格」的粒度下没有意义 —— 半页翻的是
 * 「视口行数的一半」,所以投影必须落到行粒度才对得上 CC 的 less 惯例。
 *
 * showAll 对齐 CC 的 `transcript:toggleShowAll`(ctrl+e):
 *   false → 思考压成一行摘要、工具压成一行状态
 *   true  → 思考展开全文、工具展开结果输出
 *
 * 渲染器一律**注入**而非 require,这样叶子无依赖、可单测,同时调用方能传入与
 * committed 区完全相同的渲染器保证排版一致:
 *   renderMarkdown(text, cols) → 已按 cols 排好版的字符串(缺省恒等)
 *   summarizeTool(tool)        → 工具参数摘要字符串(缺省内置保守实现)
 *
 * 上限是硬的(TOTAL_LINE_CAP / TOOL_BODY_LINE_CAP / STREAM_THINKING_BODY_CAP):
 * 长会话不能让视图把整段历史铺进内存再切片。超限时保留尾部并在首行注明丢了多少,
 * 绝不静默丢内容。
 */

// 总行数上限:超过后从**尾部**保留(用户要看的永远是最近的对话),头部截断并注明。
const TOTAL_LINE_CAP = 20000;

// 唯一的例外依赖:折行/行计费的单一真源(纯叶子、零 IO、fail-soft 自带兜底)。
const { wrapCell } = require('./wrapCell');
// 附件 chip 的纯文本形态(与 Ink 侧的 AttachmentChips 同一个叶子,避免两个面各拼一遍)。
const attachmentFormat = require('../attachmentFormat');
// 授权决定判词的单一真源(与 committed 侧 Transcript.MessageBlock 共用同一份判词)。
const _permissionNotice = require('./permissionNotice');
// 折叠/展开思考行的文案单一真源(与 committed 全屏浮层的 Transcript.js 共用同一份
// 摘要与时长口径 —— 此前这里自己拼 `'💭 思考 · N 字'`,浮层侧却显示真实思考时长,
// 同一个折叠行在两个面上口径不一致)。
const { buildThinkingSummary, buildThinkingHeader } = require('../thinkingDuration');
// showAll 时单个工具结果最多展开的行数。
const TOOL_BODY_LINE_CAP = 200;
// 单行硬截断宽度兜底(cols 非法时用)。
const DEFAULT_COLS = 80;
// 过程组合并(T-045,门控 KHY_TUI_INLINE_TOOL_GROUPS 默认开):把 ProcessGroup 的
// groupTimeline 接进内联投影 —— 单条 {type:'tool'} 条目(直播 tlPushTool 产的正是它)
// 并入相邻工具成组;此前内联投影不认单条条目,回合结束后工具行整段消失(Static 路径
// 靠 ProcessGroup 兜底,内联没有)。fail-soft require:缺叶子 → 不合并,历史平铺路径。
let _processGroup = null;
try {
  _processGroup = require('./ink-components/ProcessGroup');
} catch {
  _processGroup = null;
}
// 决策行逐条展开的门控判据(T-048,cardClick.js 是「门控与命中纯逻辑」单一真源)。
// fail-soft require 与 _processGroup 同款理由:叶子取不到时行为必须与今天逐字节相同
// (不产锚点、不加提示),「叶子加载不了」也必须落到同一条路上。
let _cardClick = null;
try {
  _cardClick = require('./ink-components/cardClick');
} catch {
  _cardClick = null;
}
// T-048 项2(点击展开)门控 KHY_DECISION_LINE_EXPAND(默认开)的投影期求值。
// 叶子缺失 ⇒  false ⇒ 不产 decision 折叠锚点、不加展开提示(逐字节回退今日)——
// 默认开的语义只在叶子在场时成立,缺叶子时选择「与今天一致」而不是「凭空开新功能」。
function _decisionExpandOn(env) {
  if (_cardClick && typeof _cardClick.decisionLineExpandEnabled === 'function') {
    return _cardClick.decisionLineExpandEnabled(env);
  }
  return false;
}
// 决策行折叠态的点击提示。与 App.js 的 _THINKING_CLICK_HINT 同一文案(App 经
// ctx.thinkingHint 注入);缺省用本常量 —— thinkingDuration.DEFAULT_EXPAND_HINT 是
// 「（Ctrl+O 展开）」(committed 侧口径),内联可点区域的口径是「（点击展开）」。
const _DECISION_CLICK_HINT = '（点击展开）';
// 卡片注册表的合并策略(取策略叶子:注册表缺失/损坏/校验不过 ⇒ null ⇒ 不传策略)。
// fail-soft require 与 _processGroup 同款理由:叶子本身取不到策略时行为必须与今天逐字节
// 相同,而「叶子加载不了」也必须落到同一条路上,不许把 TUI 拖崩。
// 懒加载 + 模块级记忆化在叶子内部(渲染路径禁 IO,见其头部);这里只做「取不到就 null」。
let _cardTimelinePolicy = null;
try {
  _cardTimelinePolicy = require('../cardRegistryPolicy').cardTimelinePolicy;
} catch {
  _cardTimelinePolicy = null;
}
// 取合并策略:叶子缺失 ⇒ 恒 null(等价于今日「只传 1 参」)。
function _mergePolicy() {
  if (typeof _cardTimelinePolicy !== 'function') {
    return null;
  }
  try {
    return _cardTimelinePolicy();
  } catch {
    return null;
  }
}
const _IG_OFF = new Set(['0', 'false', 'off', 'no']);

function inlineGroupsEnabled(env) {
  const e = env || process.env || {};
  const v = String(e.KHY_TUI_INLINE_TOOL_GROUPS == null ? '' : e.KHY_TUI_INLINE_TOOL_GROUPS)
    .trim()
    .toLowerCase();
  return !_IG_OFF.has(v);
}
// ── T-045 主动线分区(门控 KHY_ACTIVE_LINE_ZONES 默认开)────────────────────
// 用户实测「TUI 执行过程散乱」的最后一块:live 区(committed + streaming +
// activity 统一投影成的 _mainContentLines)里 notice / decision / turn-stats /
// 思考 / 工具 / 活动行全平铺,用户分不出「哪段是权限、哪段是思考、哪段是工具」。
// 分区在**投影层**做:每一行归类进六个 zone 之一,连续同类行的区间前插一行
// dim 标签行(`── 标签 ──`,沿用 splitTaskLinesBySource 的 dim 标签先例与
// CcPhoneLinkPanel._pushSection 的 `── label ──` 文案)。
//
// 纪律(治 T-045 的边界,改动前必读):
//   - 分区是**呈现层聚合**,不改数据层行对象契约:标签行只是 lines 里多出来的
//     一行,roles 为空、folds 带 {kind:'zone'} 锚点(Viewport 据它上 dimColor,
//     见 Viewport.js 的 linePropsAt)。原行全部保留、原序不动。
//   - **绝不吞行**:既有折叠/展开管线照旧够到每一行 —— Ctrl+O 的 showAll、
//     expandedThinking / expandedOverflow / expandedDecision 与 T-048 的
//     decision 锚点都不受分区影响(标签行不带 key、不带 body,lineClickAt 的
//     三类判据 thinking/overflow/decision 永不命中它)。
//   - 门控关 ⇒ 一个标签行都不插,逐字节回退今日平铺。
//   - 平行数组恒同长:插标签行时 lines/roles/folds 三数组同步增长。
const _ZONE_OFF = new Set(['0', 'false', 'off', 'no']);

// 六个分区的展示标签(单一真源:App.js 的 live 区分标签也行取这里,不另写一份)。
// T-046 增 'qa':AskUserQuestion 的问答回显。它**不是**权限决定——提问卡走的是同一条
// onControlRequest 控制请求路径,但语义是"问用户要一个答案",不是"请求一个授权"。
// 早先把它并进 decision 区,标签就念成「权限决定」,用户每答一次题就被误标一次。
const ZONE_LABELS = {
  notice: '通知',
  decision: '权限决定',
  qa: '问答',
  'turn-stats': '回合统计',
  thinking: '思考',
  tool: '工具',
  activity: '活动',
};

// 分区总闸(默认开)。=0/false/off/no → 关 → 逐字节回退今日平铺。
function activeLineZonesEnabled(env) {
  const e = env || process.env || {};
  const v = String(e.KHY_ACTIVE_LINE_ZONES == null ? '' : e.KHY_ACTIVE_LINE_ZONES)
    .trim()
    .toLowerCase();
  return !_ZONE_OFF.has(v);
}

// 分区标签行的文本形态。取不到标签(未知 zone)→ '' ⇒ 调用方不插行
// (绝不为未知类别造文案)。
function zoneLabelLine(zone) {
  const label = ZONE_LABELS[zone];
  return label ? `── ${label} ──` : '';
}

/**
 * T-045 主动线分区:把一行归入区间(需要时先插 dim 标签行)。
 *
 * 抽成模块级是为了 buildTranscriptLineRecords 的括号跨度不因本功能增长
 * (check-file-ratchet 的 maxFuncLines 棘轮 —— 与 _decisionProjection 抽出去
 * 同一条理由)。sink = {lines, roles, folds, zones, runZone}:
 *   - lines/roles/folds/zones 是装配期的四个平行数组(推进行即推进全部四个,
 *     恒同长不变量因此只有一处维护点);
 *   - runZone 是「当前打开的区间」,与行数组同行携带 ⇒ 上一态绝不猜。
 *
 * 区间语义(治「哪段是权限/思考/工具」):
 *   - 行带 zone 且与当前区间不同 ⇒ 先插标签行再算本行(新区间起点);
 *   - 行带 zone 且相同 ⇒ 并入当前区间(同类连续行/跨消息同类只一个标签);
 *   - 行未归类(null:用户话/答复正文/错误…) ⇒ 关闭当前区间 —— 之后的同类行
 *     重新开标签,绝不把隔着用户消息的两段工具算成同一个区。
 */
function _zoneEmitRow(sink, z) {
  if (!z) {
    sink.runZone = null;
    return;
  }
  if (z !== sink.runZone) {
    const label = zoneLabelLine(z);
    if (label) {
      sink.lines.push(label);
      sink.roles.push('');
      sink.folds.push(null);
      sink.zones.push(z);
    }
  }
  sink.runZone = z;
}
// 「不裁剪」预算:传给 summarizeTool 的 capOverride。用 MAX_SAFE_INTEGER 而不是
// Infinity —— 下游 truncateToWidth / truncatePathMiddle 都对**非有限数**另有分支
// (前者可能返回空串),有限大数才保证「原样返回」。
const _UNCAPPED = Number.MAX_SAFE_INTEGER;
// 流式思考段展开态的正文行数硬上限。见 buildStreamThinkingExpansion 的注释:
// 它同时压住帧成本与 App.js 的 CAP=5000(越顶会让整个 folds 数组丢失)。
const STREAM_THINKING_BODY_CAP = 40;

function _cols(cols) {
  const n = Number(cols);
  return Number.isFinite(n) && n >= 20 ? Math.floor(n) : DEFAULT_COLS;
}

function _str(v) {
  if (v === null || v === undefined) {
    return '';
  }
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
}

// 把一段可能含换行的文本切成行;每行按**显示宽度**硬折(不做断词)。
// 折行必须委托 wrapCell —— 它是「折行 + 行计费」的单一真源(DESIGN-ARCH-103
// P0-4 / H6)。此处曾自己按 `line.length` 切字符:CJK 每字占 2 列 ⇒ 切出的行
// 实际 ≈ 2×cols 宽，被 Viewport 的 overflow:hidden 裁掉右半；内联着色的
// `ESC[36m` 又会被从中间锯断，终端把剩下的 `36m` 当正文打出来(BUG-32)。
function _wrap(text, width) {
  const w = width > 0 ? width : DEFAULT_COLS;
  // 与历史行为一致：逐逻辑行去掉行尾空白，再交给单一真源折行。
  return _str(text)
    .split('\n')
    .reduce((acc, raw) => acc.concat(wrapCell(raw.replace(/\s+$/, ''), w)), []);
}

function _truncate(s, max) {
  const t = _str(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, Math.max(1, max - 1)) + '…' : t;
}

// 内置保守摘要:优先常见描述性键,否则整体截断。调用方可用 summarizeTool 覆盖
// (TranscriptView 传 ToolLines.summarizeArgs,与 committed 区文案一致)。
// capOverride:传一个足够大的预算 → 返回**未裁剪**摘要原文(行内点击展开用)。
// 不传 = 历史行为(60),所有既有调用方逐字节不变。
const _ARG_KEYS = ['file_path', 'path', 'command', 'pattern', 'query', 'url', 'name', 'prompt'];

function defaultSummarizeTool(tool, capOverride) {
  if (!tool || typeof tool !== 'object') {
    return '';
  }
  const cap = Number.isFinite(capOverride) ? Math.max(1, capOverride) : 60;
  const raw = tool.input ?? tool.args ?? tool.parameters;
  if (raw === null || raw === undefined) {
    return '';
  }
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return _truncate(raw, cap);
    }
  }
  if (!obj || typeof obj !== 'object') {
    return _truncate(obj, cap);
  }
  for (const k of _ARG_KEYS) {
    if (obj[k]) {
      return _truncate(obj[k], cap);
    }
  }
  return _truncate(_str(obj), cap);
}

function _toolStatus(tool) {
  const r = tool && tool.result;
  if (!r) {
    return { icon: '◆', label: '' };
  }
  if (r.isError || r.is_error || r.error || r.success === false) {
    return { icon: '✗', label: _truncate(r.error || r.message || '失败', 60) };
  }
  return { icon: '✓', label: '' };
}

// showAll 时工具结果的正文:从常见字段里取第一个非空的文本载荷。
const _BODY_KEYS = ['output', 'stdout', 'content', 'text', 'result', 'data'];

function _toolBody(result) {
  if (result === null || result === undefined) {
    return '';
  }
  if (typeof result === 'string') {
    return result;
  }
  if (typeof result !== 'object') {
    return _str(result);
  }
  for (const k of _BODY_KEYS) {
    const v = result[k];
    if (typeof v === 'string' && v.trim()) {
      return v;
    }
  }
  const err = result.error || result.message;
  if (typeof err === 'string' && err.trim()) {
    return err;
  }
  return '';
}

// 工具摘要行。返回 `{ lines, marks }`(与 `_timelineLines` 同口径):摘要被
// `_truncate(…, 60)` 裁掉时,head 的**首行**带 `{ kind:'overflow', key, full }`,
// 其余行为 null —— 点击该行就地展开完整参数(不再靠「文本以 … 结尾」去猜,
// 那是第二份判据,改文案就静默失效)。
//
// keyBase 由调用方给(消息 uuid + 段号),同一工具在整场会话里因此唯一。
function _toolLines(tools, ctx, keyBase) {
  const out = [];
  const marks = [];
  const list = Array.isArray(tools) ? tools : [];
  const base = _str(keyBase) || 'i0';
  for (let ti = 0; ti < list.length; ti++) {
    const tool = list[ti];
    if (!tool || typeof tool !== 'object') {
      continue;
    }
    const name = _str(tool.name || tool.toolName || tool.tool || 'tool');
    // 摘要原文先单行化(与 _truncate 同一口径),再决定裁不裁 —— 这样「裁没裁」
    // 的比较用的是同一份空白规整后的文本,不会因换行差异误判。
    // fullArgs 走「不裁剪」的同一真源(summarizeTool 的 capOverride),展开层不另写一份。
    const fullArgs = _str(ctx.summarizeTool(tool, _UNCAPPED)).replace(/\s+/g, ' ').trim();
    const key = `${base}:tool:${ti}`;
    const open = ctx.showAll || (ctx.expandedOverflow && ctx.expandedOverflow.has(key));
    // Low-level fix: derive the capped form from fullArgs instead of calling summarizeTool twice.
    const args = open ? fullArgs : _truncate(fullArgs, 60);
    const truncated = !!fullArgs && !open && args !== fullArgs;
    const st = _toolStatus(tool);
    let head = '  ' + st.icon + ' ' + name;
    if (args) {
      head += '(' + args + ')';
    }
    if (st.label) {
      head += ' — ' + st.label;
    }
    const headLines = _wrap(head, ctx.cols);
    headLines.forEach((ln, i) => {
      out.push(ln);
      marks.push(i === 0 && truncated ? { kind: 'overflow', key, full: fullArgs } : null);
    });
    if (!ctx.showAll) {
      continue;
    }
    const body = _toolBody(tool.result);
    if (!body) {
      continue;
    }
    const bodyLines = _wrap(body, Math.max(20, ctx.cols - 4));
    const shown = bodyLines.slice(0, TOOL_BODY_LINE_CAP);
    for (const ln of shown) {
      out.push('    ' + ln);
      marks.push(null);
    }
    const hidden = bodyLines.length - shown.length;
    if (hidden > 0) {
      out.push('    … 该工具输出还有 ' + hidden + ' 行未展开(单工具上限 ' + TOOL_BODY_LINE_CAP + ' 行)');
      marks.push(null);
    }
  }
  // T-045 主动线分区:本函数产出的每一行都是工具行(摘要头/溢出锚点/展开正文),
  // zone 恒 'tool' —— 分区标签行的插入点由 buildTranscriptLineRecords 统一裁决,
  // 这里只做归类(门控关时整个数组被忽略,逐字节回退今日)。
  return { lines: out, marks, zones: new Array(out.length).fill('tool') };
}

// 段间分隔空行(text / thinking / tools 三个分支共用)。抽成模块级一是少写三遍,
// 二是让三个分支的头部形状保持可辨(缩进同款的六行重复块会撞上 check-file-ratchet
// 的 dupBlock 探测器 —— 归一化后注释是被剥掉的,只有代码形状能区分它们)。
function _pushSep(out, marks, zones) {
  out.push('');
  marks.push(null);
  zones.push(null);
}

// 助手消息的 timeline 条目(text / thinking / tools)。这里逐条投影,连续 tools
// 条目自然相邻,视觉上仍读作一个过程组。
//
// 返回 `{ lines, marks }`:marks 与 lines **同长**,思维链行带
// `{ kind:'thinking', key, body }`(其余一律 null)。`body` 为真表示这是展开后的**正文
// 行**(带底色、但不可点),省略/为假表示这是**折叠摘要行 / 展开头行**(可点切换)。
// marks 是「折叠行 → 条目」的唯一映射真源 ——
// 逐条点击展开要靠它把**屏幕行下标**换回「哪条消息的第几段思考」,绝不允许反过来
// 用文本前缀去猜(那是第二份折叠判据,改文案就静默失效)。
function _timelineLines(timeline, ctx, keyBase) {
  const out = [];
  const marks = [];
  // T-045 主动线分区:与 lines 同长同序的 zone 归类(思考段行 → 'thinking',
  // 工具段行 → 'tool',答复正文/空行 → null)。由 buildTranscriptLineRecords
  // 消费来插 dim 标签行;门控关时整个数组被忽略,逐字节回退今日平铺。
  const zones = [];
  const _mark = (line, key, isAnchor = true) => {
    out.push(line);
    // `body` 区分「可点的折叠/展开头行」与「展开后的思维链正文行」:正文行同样带
    // 锚点信息(供 Viewport 画整块底色),但 App.js 的 lineClickAt 会跳过它们 ——
    // 否则展开态下每一行都变成折叠按钮,点正文会误收起。
    marks.push(key ? { kind: 'thinking', key, body: !isAnchor } : null);
    zones.push('thinking');
  };
  // 门控开 → ProcessGroup.groupTimeline 先行:单条 {type:'tool'} 条目并入相邻工具
  // 成组(缺口 A 的修复),thinking/text 逐段合并保持答复连续。叶子缺失/门关 →
  // 原数组直进(逐字节回退,单条 tool 条目按今日行为丢弃)。
  // 第二参 mergePolicy 取自卡片注册表(_mergePolicy:取不到 ⇒ null ⇒ 不传策略 ⇒ 走
  // ProcessGroup 的既有内联实现,逐字节回到今日行为)。
  // ⚠ 注册表就绪时会按 family 细分:同一相里的 Read + Edit 从「1 个 tools 组」变成
  // 「2 个组」。这是 [DESIGN-ARCH-224] 的既定语义,是**用户可见的默认路径变化**,
  // 机理与受影响路径见 cardRegistryPolicy.js 头部。
  const segs =
    ctx.inlineToolGroups &&
    _processGroup &&
    typeof _processGroup.groupTimeline === 'function'
      ? _processGroup.groupTimeline(timeline, _mergePolicy())
      : timeline;
  let seg = -1;
  for (const e of segs) {
    seg += 1;
    if (!e || typeof e !== 'object') {
      continue;
    }
    if (e.type === 'text') {
      if (!e.text) {
        continue;
      }
      if (out.length > 0) {
        _pushSep(out, marks, zones);
      }
      for (const ln of _wrap(ctx.renderMarkdown(_str(e.text), ctx.cols), ctx.cols)) {
        out.push(ln);
        marks.push(null);
        zones.push(null);
      }
    } else if (e.type === 'thinking') {
      if (!e.text) {
        continue;
      }
      if (out.length > 0) {
        _pushSep(out, marks, zones);
      }
      const key = `${keyBase}:${seg}`;
      // 展开来源有二:全局 showAll(Ctrl+O)与**逐条点击**。后者只放开这一条。
      const open = ctx.showAll || (ctx.expandedThinking && ctx.expandedThinking.has(key));
      if (open) {
        _mark(buildThinkingHeader({ durationMs: e.durationMs }), key);
        for (const ln of _wrap(_str(e.text).trim(), ctx.cols)) {
          _mark(ln, key, false);
        }
      } else {
        const chars = _str(e.text).replace(/\s+/g, '').length;
        _mark(buildThinkingSummary({ chars, durationMs: e.durationMs, hint: ctx.thinkingHint }), key);
      }
    } else if (e.type === 'tools') {
      const list = Array.isArray(e.tools) ? e.tools : [];
      // 同一回合连续工具 >1 → 分组头 + 折叠投影(门控开);单工具保持既有单行形态
      // (与 ProcessGroup 的「单步不套壳」同一裁决)。
      const rec =
        ctx.inlineToolGroups && list.length > 1
          ? _toolGroupLines(list, ctx, `${keyBase}:${seg}`)
          : _toolLines(list, ctx, `${keyBase}:${seg}`);
      if (rec.lines.length === 0) {
        continue;
      }
      if (out.length > 0) {
        _pushSep(out, marks, zones);
      }
      for (let i = 0; i < rec.lines.length; i++) {
        out.push(rec.lines[i]);
        marks.push(rec.marks[i] || null);
        zones.push(rec.zones ? rec.zones[i] || null : 'tool');
      }
    }
  }
  return { lines: out, marks, zones };
}

// 内联分组头:⚙ N 个工具 · 状态 · 总耗时 (Ctrl+O 展开)。状态只说事实:
// 全成 → 「全部完成」;有失败 → ✓N ✗M(失败步骤在头行下仍可见);还在跑 → 已完成计数。
// 耗时只在工具对象真实携带 durationMs 时给(缺就省略,不编数)。
function _toolGroupHeadLine(tools, showAll) {
  let ok = 0;
  let err = 0;
  let pending = 0;
  let durMs = 0;
  let haveDur = false;
  for (const t of tools) {
    const r = t && t.result;
    if (!r) {
      pending += 1;
      continue;
    }
    // Low-level fix: reuse _toolStatus instead of re-evaluating the same error condition.
    const st = _toolStatus(t);
    if (st.icon === '✗') {
      err += 1;
    } else {
      ok += 1;
    }
    const d = Number(t && t.durationMs != null ? t.durationMs : r.durationMs);
    if (Number.isFinite(d) && d > 0) {
      durMs += d;
      haveDur = true;
    }
  }
  const parts = [`⚙ ${tools.length} 个工具`];
  if (pending > 0) {
    parts.push(`${ok + err}/${tools.length} 完成${err ? ` · ✗${err}` : ''}`);
  } else if (err > 0) {
    parts.push(`✓${ok} ✗${err}`);
  } else {
    parts.push('全部完成');
  }
  if (haveDur) {
    parts.push(`总耗时 ${(durMs / 1000).toFixed(1)}s`);
  }
  return '  ' + parts.join(' · ') + (showAll ? '' : ' (Ctrl+O 展开)');
}

// 分组投影:头行 + 可见步骤行。折叠态只放**失败步骤**出列(红线:坏消息不许折进
// 计数里),成功步骤由头行的 ✓/⚙ 计数代表;展开态(Ctrl+O)逐条平铺。marks 沿用
// _toolLines 的 overflow 锚点(点击被裁的参数行就地展开)。
function _toolGroupLines(tools, ctx, key) {
  const out = [];
  const marks = [];
  const open = !!ctx.showAll;
  out.push(_toolGroupHeadLine(tools, open));
  marks.push(null);
  const visible = open
    ? tools
    : tools.filter(
        (t) =>
          t &&
          t.result &&
          (t.result.isError || t.result.is_error || t.result.error || t.result.success === false)
      );
  if (visible.length > 0) {
    const rec = _toolLines(visible, ctx, key);
    for (let i = 0; i < rec.lines.length; i++) {
      out.push(rec.lines[i]);
      marks.push(rec.marks[i] || null);
    }
  }
  // T-045 主动线分区:分组头与步骤行同属 tool 区(与 _toolLines 同口径)。
  return { lines: out, marks, zones: new Array(out.length).fill('tool') };
}

// 附件 chip 行的纯文本形态。空串 = 本条消息没有 chip 行(调用方退回 `×N`)。
// 与 Ink 侧 AttachmentChips 同一套标签/名字口径,只是不带颜色;不带大小 —— 屏幕上
// 两行 chip 里塞字节数会把 80 列终端挤满,大小在 REPL 的逐文件行里另有位置。
function _attachmentChipsLine(msg) {
  const list = Array.isArray(msg && msg.attachments) ? msg.attachments : [];
  if (list.length === 0) {
    return '';
  }
  return list.map((att) => attachmentFormat.formatChipText(att, { withSize: false })).join('   ');
}

// 与 _timelineLines 同口径:返回 { lines, marks };marks 为 null 表示「本消息没有
// 可逐条展开的行」,调用方按 lines.length 补 null。
// 超长消息折叠：一条消息就占满整屏时，非展开态只渲染首尾两段 + 省略标记，
// Ctrl+O(showAll) 再看全文。按字符阈值，与 userMessageCollapse 同量级。
const _LONG_MSG_CHARS = 6000;
const _LONG_MSG_KEEP = 2200;

function _foldLongText(text, ctx) {
  const s = _str(text);
  if (!s || s.length <= _LONG_MSG_CHARS || (ctx && ctx.showAll)) {
    return s;
  }
  const head = s.slice(0, _LONG_MSG_KEEP);
  const tail = s.slice(-_LONG_MSG_KEEP);
  const hiddenLines = Math.max(
    1,
    s.slice(_LONG_MSG_KEEP, s.length - _LONG_MSG_KEEP).split('\n').length - 1
  );
  return `${head}\n… 已折叠 ${hiddenLines} 行（Ctrl+O 展开全文）…\n${tail}`;
}

function _messageLines(msg, ctx, keyBase) {
  if (!msg || typeof msg !== 'object') {
    return { lines: [], marks: [], zones: [] };
  }
  // T-045 主动线分区:zone 参数给「整条消息同属一个区」的角色(notice /
  // turn-stats)用;不传 ⇒ zones 为 null(调用方按「本消息无分区信息」处理,
  // 其行在装配期按未归类行处理 —— 会关闭当前区间,见 buildTranscriptLineRecords)。
  const plain = (lines, zone) => ({
    lines,
    marks: null,
    zones: zone ? new Array(lines.length).fill(zone) : null,
  });
  const cols = ctx.cols;
  switch (msg.role) {
    case 'user': {
      const lines = _wrap(_foldLongText(msg.content, ctx), Math.max(20, cols - 2)).map(
        (ln, i) => (i === 0 ? '› ' : '  ') + ln
      );
      // 有 attachments → 出 chip 行（`[PDF] 报告.pdf   [MD] 说明.md`），用户能对上号；
      // 只有 imageCount 的旧记录 → 退回 `×N`，与改动前逐字节一致。
      const chips = _attachmentChipsLine(msg);
      if (chips) {
        for (const ln of _wrap(chips, Math.max(20, cols - 2))) {
          lines.push('  ' + ln);
        }
      } else if (Number(msg.imageCount) > 0) {
        lines.push('  ×' + Number(msg.imageCount));
      }
      return plain(lines);
    }
    case 'assistant': {
      if (Array.isArray(msg.timelineItems) && msg.timelineItems.length > 0) {
        const { buildTimelineRows } = require('./timelineItemsView');
        const { rows } = buildTimelineRows(msg.timelineItems, {
          cols,
          expanded: !!ctx.showAll,
          expandedThinking: ctx.expandedThinking,
          renderMarkdown: (text, c) => ctx.renderMarkdown(text, c),
          keyBase,
        });
        return {
          lines: rows.map((row) => row.text),
          marks: rows.map((row) => row.mark || null),
          zones: rows.map((row) => row.zone || null),
        };
      }
      const timeline =
        Array.isArray(msg.timeline) && msg.timeline.length > 0 ? msg.timeline : null;
      if (timeline) {
        const { lines, marks, zones } = _timelineLines(timeline, ctx, keyBase);
        // Non-streaming adapter fallback:timeline 只带工具时,可见答复在 content 里。
        const hasText = timeline.some((e) => e && e.type === 'text' && e.text);
        if (!hasText && msg.content) {
          const head = _wrap(ctx.renderMarkdown(_str(msg.content), cols), cols);
          return {
            lines: [...head, ...lines],
            marks: new Array(head.length).fill(null).concat(marks),
            // 答复正文行未归类(null),timeline 行的归类原样带上。
            zones: new Array(head.length).fill(null).concat(zones || []),
          };
        }
        return { lines, marks, zones };
      }
      const lines = [];
      if (msg.content) {
        lines.push(..._wrap(ctx.renderMarkdown(_foldLongText(msg.content, ctx), cols), cols));
      }
      if (Array.isArray(msg.tools) && msg.tools.length > 0) {
        const rec = _toolLines(msg.tools, ctx, `${keyBase}:plain`);
        // 正文行没有可展开锚点,摘要行才有 → 前面补齐 null 保持同长。
        const pad = new Array(lines.length).fill(null);
        return {
          lines: lines.concat(rec.lines),
          marks: pad.concat(rec.marks),
          // 正文行未归类,工具行进 tool 区(与 timeline 路径同口径)。
          zones: pad.concat(rec.zones || []),
        };
      }
      return plain(lines);
    }
    case 'error':
      // 错误块：左侧 1 列红色竖条（角色着色走 Viewport.linePropsAt 的 error 分支），
      // 不再用 ✗ 前缀 / 四边框。
      return plain(
        _wrap(_str(msg.content), Math.max(8, cols - 2)).map((ln) => '│ ' + ln)
      );
    case 'bash-command':
      return plain(_wrap('! ' + _str(msg.content), cols));
    case 'bash-output': {
      const text = _str(msg.content).replace(/\n+$/, '');
      if (!text) {
        return plain(['（无输出）']);
      }
      return plain(_wrap(text, Math.max(20, cols - 2)).map((ln, i) => (i === 0 ? '⎿ ' : '  ') + ln));
    }
    case 'notice': {
      const c = msg.content;
      if (c && typeof c === 'object' && c.gateway === true) {
        const detail = _str(c.detail).split('\n');
        const summary = typeof c.content === 'string' ? c.content : detail[0] || '';
        const _isProcess = /^本轮过程/.test(summary);
        if (!ctx.showAll || detail.length <= 1) {
          const extra = detail.length > 1
            ? _isProcess
              ? '  [Enter 展开]'
              : '  (+' + (detail.length - 1) + ' 行)（Enter 展开）'
            : '';
          return plain(_wrap('▸ ' + summary + extra, cols), 'notice');
        }
        const out = _wrap('▸ ' + summary, cols);
        for (const ln of detail.slice(1)) {
          out.push(..._wrap('  ' + ln, cols));
        }
        return plain(out, 'notice');
      }
      return plain(_wrap('· ' + _str(c), cols), 'notice');
    }
    case 'turn-stats':
      // 回合统计行进 turn-stats 区(与 notice 同族:整条消息一个区)。
      return plain(msg.content ? _wrap(_str(msg.content), cols) : [], 'turn-stats');
    // 授权决定的**判词**(useQueryBridge.buildDecisionRecord 写、此前只有 committed 侧
    // 的 Transcript.MessageBlock 画 ⇒ 应用内 Viewport 里那条决定是隐形的,与它自己的注释
    // 「让决定在浮层消失后仍可见」正好相反)。判词与 committed 侧共用 permissionNotice
    // 的同一份 decisionVerdict,两套渲染不会各说各话。
    case 'decision':
      // T-048:决策行的折叠/展开投影整体抽到模块级 _decisionProjection(见其头注)。
      // 抽出去的收益不只是可读:_messageLines 的括号跨度不再因本功能增长
      // (check-file-ratchet 的 maxFuncLines 棘轮),判词/锚点/展开逻辑仍在一处。
      // T-045 主动线分区:决定行(折叠态头行 + 展开态参数正文)整条进 decision 区。
      return (() => {
        const rec = _decisionProjection(msg, ctx, keyBase, cols, plain);
        return { ...rec, zones: new Array(rec.lines.length).fill('decision') };
      })();
    case 'qa':
      // AskUserQuestion 的问答回显。此前**只有** committed 侧（Transcript.js:752-765）
      // 画它，应用内 Viewport（KHY_INLINE_TRANSCRIPT 默认开 ⇒ 这是默认路径）的
      // `_messageLines` 没有对应 case，落 `default` 去读 `msg.content`——而 qa 记录带的是
      // `{qa:[{question,choice}]}`，没有 content ⇒ `plain([])` ⇒ 整条被跳过。
      // 结果是：用户在卡片上选完，默认路径下那个选择**看不见**，与 committed 侧
      // 「让决定在浮层消失后仍可见」的意图正好相反。
      //
      // 归到独立的 `qa` 区：AskUserQuestion 与权限卡走同一条 onControlRequest
      // 控制请求路径（toolUseLoopCore.js:9142-9226），但语义是"问用户要一个答案"，
      // 不是"请求一个授权"。早先并进 decision 区，标签念成「权限决定」，用户每答
      // 一次题就被误标一次——那是我这行修复自己引入的标注缺陷（T-046 修）。
      // 新开 zone 不消耗门控预算：ZONE_LABELS 是纯数据表，加一个键即可，
      // App.js 的 live 区分标签取的是同一份真源。
      // 文案与 committed 侧逐字节对齐（`? ` / `   → ` / `✗ 已取消提问`），两套渲染
      // 不说两种话。
      if (msg.cancelled) {
        return plain(['✗ 已取消提问'], 'qa');
      }
      {
        const rows = [];
        (Array.isArray(msg.qa) ? msg.qa : []).forEach((item, i) => {
          const q = _str(item && item.question);
          const a = _str(item && item.choice);
          if (q) {
            rows.push(..._wrap('? ' + q, Math.max(20, cols - 2)));
          }
          if (a) {
            rows.push(..._wrap('   → ' + a, Math.max(20, cols - 2)));
          }
        });
        return rows.length > 0 ? plain(rows, 'qa') : plain([]);
      }
    default: {
      // 未知/展示型角色(expansion / qa / 未来新增)统一走保守文本投影,
      // 拿不到文本就整条跳过 —— 前向兼容 fail-soft,绝不因新角色抛错。
      const c = msg.content;
      const text = _str(c && typeof c === 'object' ? c.text || c.content : c);
      return plain(text ? _wrap(text, cols) : []);
    }
  }
}

/**
 * 授权决定行的投影(T-048)。返回 `{lines, marks}`(与 _messageLines 各分支同口径)。
 *
 * 治 T-048 的两项:
 *   项1 全文透显 —— 完整 input 由数据层 argFull 携带(未截断),渲染层**不再**二次
 *     截断:旧代码 `_truncate(argSummary, 60)` 是恒空的第二判据(argSummary 在数据层
 *     summarizeControlInput 已 ≤60 且空白规整,见该函数注释),删掉它字节不变、截断
 *     判据归一到数据层一处。argFull 缺省(旧记录/无完整 input)⇒ 回退 argSummary,
 *     与今日逐字节一致。
 *   项2 点击展开 —— argSummary 确实被裁(argFull 更长)且门控
 *     KHY_DECISION_LINE_EXPAND(ctx.decisionLineExpand)开 ⇒ 产 decision 折叠锚点;
 *     门控关/没被裁 ⇒ 今日形态逐字节回退,一个锚点都不挂。
 *   项4 键盘可达 —— 展开来源有二:全局 showAll(Ctrl+O)与逐条点击(expandedDecision),
 *     两者等价(同一份完整 input、同一套缩进)。
 */
function _decisionProjection(msg, ctx, keyBase, cols, plain) {
  const v = _permissionNotice.decisionVerdict(msg.decision);
  const tool = _str(msg.tool);
  const argSummary = _str(msg.argSummary);
  const argFull = _str(msg.argFull);
  const truncated = !!ctx.decisionLineExpand && !!argFull && argFull !== argSummary;
  const head = `  ${v.mark}${v.label}${tool ? `：${tool}` : ''}`;
  if (!truncated) {
    return plain(_wrap(`${head}${argSummary ? `(${argSummary})` : ''}`, cols));
  }
  // 锚点 key = 消息 keyBase(与 thinking 的 `${keyBase}:${seg}` 同一命名空间,
  // expandedDecision 是独立的 Set,不会与思考/工具摘要的展开态串味)。
  const key = keyBase;
  const anchor = { kind: 'decision', key, full: argFull };
  const open = ctx.showAll || (ctx.expandedDecision && ctx.expandedDecision.has(key));
  if (!open) {
    // 折叠态:今日头部行 + 点击提示(门控开时唯一的可见增量;关时本分支整体不执行)。
    const hint = ctx.thinkingHint || _DECISION_CLICK_HINT;
    const headLines = _wrap(`${head}(${argSummary})${hint}`, cols);
    // 折成多行时**每一行**都挂锚点:整条决定是一个可点单元,点折行的续行同样
    // 能展开(overflow 先例只挂首行,决策行按「整条可点」裁决 —— 续行不带锚点
    // 会让用户点第二行毫无反应)。
    return { lines: headLines, marks: headLines.map(() => anchor) };
  }
  // 展开态:完整 input 缩进多行(参考 _toolLines 工具正文的 4 列缩进与宽度预算,
  // 不撑爆宽度)。行数硬上限同 TOOL_BODY_LINE_CAP,超限诚实标注丢了多少 ——
  // 绝不静默丢内容(本文件头部的上限纪律)。
  const headLines = _wrap(head, cols);
  const bodyAll = _wrap(argFull, Math.max(20, cols - 4)).map((ln) => '    ' + ln);
  const shown = bodyAll.slice(0, TOOL_BODY_LINE_CAP);
  const hidden = bodyAll.length - shown.length;
  const bodyLines = shown.concat(
    hidden > 0
      ? [`    … 完整参数还有 ${hidden} 行未展开(单条上限 ${TOOL_BODY_LINE_CAP} 行)`]
      : []
  );
  // 头行保留锚点(可点 = 再点一次收起,与 overflow「展开即无锚点」不同 —— 决策行
  // 要的是 toggle);正文行 body:true(带锚点供 Viewport hover 上色,但
  // lineClickAt 跳过它们,否则展开态每一行都变成收起按钮,那是行为回退)。
  return {
    lines: headLines.concat(bodyLines),
    marks: headLines.map(() => anchor).concat(bodyLines.map(() => ({ ...anchor, body: true }))),
  };
}

/**
 * messages → 文本行数组 + **平行的角色数组**。空/非法输入 → 两个空数组。绝不抛。
 *
 * 为什么角色只能走平行数组:行数组是「纯文本投影」——`wrapCell` 的折行、`Viewport` 的
 * `overflow:hidden` 截断、`selection.js` 的「屏幕行 == 数组下标 + 列号换算」全都建立
 * 在「元素是不含元数据的裸字符串」之上(见 App.js `_mainContentLines` 的 ⚠ 契约)。
 * 所以角色绝不塞进 `lines[i]`,而是同长同序地放在 `roles[i]`。
 *
 * `roles[i]` 取消息的 `role`(user / assistant / error / turn-stats …);消息之间的
 * 空行与「更早的 N 行未载入」那行取 `''`(= 不着色)。
 *
 * `folds[i]` 是第三个同长同序数组 —— **行 → 可折叠条目**的锚点:思维链行带
 * `{ kind:'thinking', key, body }`(`body` 为真 = 展开后的正文行:带底色但不可点),
 * 工具摘要的溢出行带 `{ kind:'overflow', key, full }`,被截断的授权决定行带
 * `{ kind:'decision', key, full, body? }`(T-048;`body` 为真 = 展开后的参数正文行:
 * 可 hover 上色但不可点),其余行为 `null`。
 *
 * T-045 主动线分区新增**第四个**平行数组 `zones`:与 lines 同长同序,分区**标签行**
 * (dim 的 `── 标签 ──`)处放该区键名(notice/decision/turn-stats/thinking/tool/
 * activity),其余行 null。它刻意不进 folds(那会污染「可折叠锚点」的口径——
 * lineClickAt 与既有测试都按 folds 数锚点):呈现归呈现,交互归交互。App.js 的
 * `_mainContentRecords` 把它与 live 侧标签一起转换成 Viewport 的 dim 样式。
 * 它存在的唯一理由是「屏幕行 == lines
 * 下标」这条不变量不许被破坏:要逐条展开就只能再挂一个平行数组,绝不把元数据混进
 * `lines[i]`,也绝不靠文本前缀反推是哪一条(那是第二份折叠判据)。
 *
 * @param {Array} messages 会话消息(useQueryBridge 的 messages)
 * @param {{cols?:number, showAll?:boolean, renderMarkdown?:Function, summarizeTool?:Function, thinkingHint?:string, expandedThinking?:{has:Function}, expandedOverflow?:{has:Function}, expandedDecision?:{has:Function}, env?:object}} opts
 * @returns {{lines:string[], roles:string[], folds:(object|null)[], zones:(string|null)[]}}
 *   四个数组**恒同长**(zones 为 T-045 分区标签行标记,见上)。
 */
function buildTranscriptLineRecords(messages, opts) {
  try {
    const list = Array.isArray(messages) ? messages : [];
    const o = opts && typeof opts === 'object' ? opts : {};
    const ctx = {
      cols: _cols(o.cols),
      showAll: !!o.showAll,
      // 折叠行的展开提示后缀由调用方面定(浮层 Ctrl+O / 内联区点击),缺省沿用 SSOT 默认值。
      thinkingHint: typeof o.thinkingHint === 'string' ? o.thinkingHint : undefined,
      // 逐条展开的思维链 key 集合(Set 或任何带 .has 的对象);null/缺省 → 全部折叠。
      expandedThinking:
        o.expandedThinking && typeof o.expandedThinking.has === 'function'
          ? o.expandedThinking
          : null,
      // 逐条展开的**工具摘要** key 集合(点击被裁成 `…` 的摘要行)。与
      // expandedThinking 同一契约:Set 或任何带 .has 的对象;null → 全部折叠。
      expandedOverflow:
        o.expandedOverflow && typeof o.expandedOverflow.has === 'function'
          ? o.expandedOverflow
          : null,
      // 逐条展开的**决策行** key 集合(T-048,门控 KHY_DECISION_LINE_EXPAND)。与
      // 上面两条同一契约;null → 全部折叠。
      expandedDecision:
        o.expandedDecision && typeof o.expandedDecision.has === 'function'
          ? o.expandedDecision
          : null,
      // T-048 项2 门控在**投影期**求值一次(env 可由调用方注入,测试同 inlineToolGroups):
      // 关 ⇒ 决策行不产折叠锚点、不加展开提示,逐字节回退今日。
      decisionLineExpand: _decisionExpandOn(o.env),
      renderMarkdown: typeof o.renderMarkdown === 'function' ? o.renderMarkdown : (t) => _str(t),
      summarizeTool:
        typeof o.summarizeTool === 'function' ? o.summarizeTool : defaultSummarizeTool,
      // 过程组合并(T-045):env 可由调用方注入(测试),缺省读 process.env。门控关 →
      // 单条 tool 条目按今日行为丢弃、多工具逐条平铺。
      inlineToolGroups: inlineGroupsEnabled(o.env),
      // T-045 主动线分区总闸(默认开):关 ⇒ 装配期一个标签行都不插,逐字节回退
      // 今日平铺。投影期求值一次,与 inlineToolGroups 同一注入口径。
      activeLineZones: activeLineZonesEnabled(o.env),
    };
    const lines = [];
    const roles = [];
    const folds = [];
    // T-045 主动线分区:第四个平行数组 —— 分区**标签行**处放区键,其余行 null。
    // 刻意不进 folds(那会污染「可折叠锚点」口径:lineClickAt 与既有测试都按
    // folds 数锚点);App.js 的 _mainContentRecords 把它转成 Viewport 的 dim 样式。
    // 区间状态(runZone)与四个数组同装一个 sink,见 _zoneEmitRow。
    const zones = [];
    const _zoneSink = { lines, roles, folds, zones, runZone: null };
    let mi = -1;
    for (const msg of list) {
      mi += 1;
      let msgLines = [];
      let msgMarks = null;
      let msgZones = null;
      try {
        const rec = _messageLines(msg, ctx, _str(msg && msg.uuid) || `i${mi}`);
        msgLines = rec.lines;
        msgMarks = rec.marks;
        msgZones = Array.isArray(rec.zones) ? rec.zones : null;
      } catch {
        msgLines = []; // 单条消息投影失败不拖垮整个视图
      }
      if (!msgLines || msgLines.length === 0) {
        continue;
      }
      const role = msg && typeof msg === 'object' ? _str(msg.role) : '';
      if (lines.length > 0) {
        lines.push(''); // 消息之间恰一空行(对齐 committed 区的 marginTop:1)
        roles.push('');
        folds.push(null);
        zones.push(null); // 分隔空行对分区透明(不关区间,也不归区)
      }
      for (let j = 0; j < msgLines.length; j++) {
        if (ctx.activeLineZones) {
          _zoneEmitRow(_zoneSink, msgZones && j < msgZones.length ? msgZones[j] : null);
        }
        lines.push(msgLines[j]);
        roles.push(role);
        folds.push(msgMarks && msgMarks.length === msgLines.length ? msgMarks[j] : null);
        zones.push(null);
      }
    }
    if (lines.length > TOTAL_LINE_CAP) {
      const dropped = lines.length - TOTAL_LINE_CAP;
      return {
        lines: [
          '… 更早的 ' + dropped + ' 行未载入(已达 ' + TOTAL_LINE_CAP + ' 行视图上限)',
          ...lines.slice(dropped),
        ],
        // 截断提示行本身不是任何消息的一部分 → 角色空(不着色),保持两个数组同长。
        roles: ['', ...roles.slice(dropped)],
        // 提示行同样不是任何思维链 → 锚点 null,保持三个数组同长。
        folds: [null, ...folds.slice(dropped)],
        // T-045:提示行同样不是分区标签 → null,保持第四个数组同长。
        zones: [null, ...zones.slice(dropped)],
      };
    }
    return { lines, roles, folds, zones };
  } catch {
    return { lines: [], roles: [], folds: [], zones: [] };
  }
}

/**
 * 流式(尚未 commit)思考段的**展开态**行投影。
 *
 * 为什么需要一个新函数而不是复用 `_timelineLines`:那一支吃的是 committed 的
 * `timeline` 数组(带 `durationMs` 结构字段),而流式侧只有一坨累积字符串
 * (`query.streaming.thinking`),拿不到真实时长 —— `tlStampThinkingDuration` 要等本轮
 * 结束才盖戳。所以头行只能是裸「思考」(`buildThinkingHeader({ durationMs: undefined })`),
 * 诚实,不编造。
 *
 * 折叠态**不在这里做**:App.js 的 `_thinkingTailWindow` 单行预览保持原样(逐字节不变),
 * 本函数只在用户点过之后被调用,产出「头行 + 折行正文」,与 committed 展开态同形态。
 * 折行本身也**不在这里做**:`wrapCell` 每个码点都要走一次 visWidth(内部还有一次
 * require),整段重折在流式场景下是 O(N²) 帧成本 ⇒ 调用方用 `wrapCellIncremental` 续扫,
 * 把已折好的 `bodyLines` 传进来。本函数因此是纯装配:加前缀、记下标、行数封顶。
 *
 * 行数上限是硬的:展开态的行数暴涨会顶破 App.js 的 CAP=5000 —— 那时 committed 段被
 * 整段从前切掉,前缀核对必然失败,整个 folds 数组(committed 折叠底色 + 逐条点击 +
 * 流式点击)一起消失。与 `TOOL_BODY_LINE_CAP` 同一范式,只是量级小得多。
 *
 * @param {{bodyLines:string[], durationMs?:number, truncated?:boolean}} opts
 *   `truncated` = 调用方已知输入被预算切短(还有更多文本没折进来),此时即使折出的行数
 *   没到上限也要打省略标记 —— 行数是下界,不是精确值。
 * @returns {{rows:string[], anchorRows:number[], bodyRows:number[]}}
 *   `rows` 是本块全部行;`anchorRows` / `bodyRows` 是**相对本块第 0 行**的偏移,
 *   由调用方加成绝对行下标。除头行外每一行(含截断标记)都在 `bodyRows` 里。
 */
function buildStreamThinkingExpansion({ bodyLines, durationMs, truncated } = {}) {
  const rows = [];
  // 头行:与 committed 展开态同一文案真源。流式期间 durationMs 恒缺省 ⇒ 裸「思考」。
  rows.push('  ' + buildThinkingHeader({ durationMs }));
  const bodyRows = [];
  const src = Array.isArray(bodyLines) ? bodyLines : [];
  const shown = src.slice(0, STREAM_THINKING_BODY_CAP);
  for (const ln of shown) {
    bodyRows.push(rows.length);
    rows.push('  ' + _str(ln));
  }
  const dropped = Math.max(src.length - shown.length, truncated ? 1 : 0);
  // 截断标记刻意用 `⋯` 而不是一句中文提示:新增用户可见中文文案必须走
  // thinkingDuration.js 的既有 builder,这里不新造第二份折叠判据。
  if (dropped > 0) {
    // 截断行同样属于这个思维链块:它的下标必须进 bodyRows,否则 App.js 的
    // `_streamThinkingBodyRowsRef` 不会给它上 thinking 锚点 ⇒ 展开态被截断时
    // 紫底块最后一行透明(底色断一格)。body:true ⇒ 带底色但 lineClickAt 跳过。
    bodyRows.push(rows.length);
    rows.push('  ⋯');
  }
  return { rows, anchorRows: [0], bodyRows };
}

/**
 * messages → 文本行数组。空/非法输入 → []。绝不抛。
 *
 * 是 `buildTranscriptLineRecords` 的**行视图**:逐字节等于它出现之前的实现(同一份
 * 投影、同一个上限截断),只是丢掉了角色。老调用方一律不受影响。
 *
 * @param {Array} messages 会话消息(useQueryBridge 的 messages)
 * @param {{cols?:number, showAll?:boolean, renderMarkdown?:Function, summarizeTool?:Function}} opts
 * @returns {string[]}
 */
function buildTranscriptLines(messages, opts) {
  return buildTranscriptLineRecords(messages, opts).lines;
}

module.exports = {
  buildTranscriptLines,
  buildTranscriptLineRecords,
  buildStreamThinkingExpansion,
  defaultSummarizeTool,
  inlineGroupsEnabled,
  // T-045 主动线分区:门控判据 / 标签文案 / 标签行构造(单一真源,App.js 的 live
  // 区分标签也行复用这三个,不另写一份判据或文案)。
  activeLineZonesEnabled,
  zoneLabelLine,
  ZONE_LABELS,
  TOTAL_LINE_CAP,
  TOOL_BODY_LINE_CAP,
  STREAM_THINKING_BODY_CAP,
};
