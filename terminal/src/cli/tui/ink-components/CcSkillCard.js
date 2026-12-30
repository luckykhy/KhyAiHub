'use strict';

/**
 * CcSkillCard — 「实体卡片 + 渐进式披露」v1 的 **skill 卡片**（存在性证明）。
 *
 * ## 为什么是 skill
 *
 * 实测（2026-11-23 侦察）：TUI 全树 grep `skill` = 0 命中 —— 今天 CC 模式对 skill
 * **零渲染**。skill 唯一可见形态是通用工具卡片（`toolDisplayPolicy.js` 的
 * `ALIASES['skill'] = 'skillload'`），即它被当成一个普通工具名画掉，技能的
 * category / 计量 / 生命周期一样都看不见。
 *
 * 而 skill 有真数据模型：`src/skills/index.js` 的 `_buildSkill()`（该文件
 * `:651`）把 manifest 归一成 18 个字段，43 份 manifest 全有前 8 个
 * （name / description / userInvocable / trigger / aliases / category / tags /
 * 之后的归一字段）。所以这张卡不需要发明数据结构 —— 它只是把**已经存在、
 * 今天没有任何渲染面**的字段画出来。
 *
 * ## 卡片形态（v1，已重裁收窄）
 *
 *   kind: 'skill'（冻结 7 种 kind 之一，次序即渲染序）
 *
 *   折叠态（1 行，帧高确定）：
 *     ▸ ✓ commit · others · built-in · 使用 3 次
 *     ^  ^                                            ^
 *     |  符号（按 lifecycle 取冻结词表）                |
 *     |                                               计量尾巴（use_count > 0 才出现）
 *     焦点徽标（仅 focused 时；§0.7 禁每行都有 ▸）
 *
 *   展开态（1 + 描述行 + 计量行；行数是输入的确定函数且封顶）：
 *     ✓ commit · others · built-in · 使用 3 次
 *       生成符合 Conventional Commits 规范的提交信息……
 *     计量 使用 3 次 · 最近活动 2026-11-20 · 活跃 · 已固定 · 来源 user
 *
 *   header = 技能名 + category + source；body = description + `skillCuratorService`
 *   的计量（use_count / last_activity_at / state / pinned / source）。
 *   ⚠ 2026-11-23 接线时如实更正：这四列（category / source / description /
 *   计量）的生产者**不在 TUI 渲染路径上**，所以今天从 `SkillTool` 条目挂上来的
 *   卡只画「技能名 + 状态」，其余列留空 —— 留空比编一个可读的值诚实。
 *
 * ## v1 **不**做的两列，以及为什么（不是漏做）
 *
 *   · **triggerReason**（"为什么这个技能被触发"）—— 今日**零消费方**：没有任何
 *     生产者写这个字段，卡片只能自己编一个理由。编出来的理由比空列更糟：它会以
 *     "系统说明"的姿态出现在用户面前，而它是猜的。
 *   · **keyOutput**（"这个技能产出了什么"）—— 同上。技能的产出今天只以
 *     prompt 注入的形式进入对话，没有一个结构化出口可读。要画这一列，先得有
 *     生产者；那是数据模型的事，不是渲染层的事。
 *
 * 两列都等"有真生产者"再补，不在渲染层造数据。
 *
 * ## 交互粒度：组级已有，行级延后（如实记，不宣称 H9 满足）
 *
 *   · **组级**：Ctrl+O 是既有键（展开/折叠整组），本卡片的 `expanded` 由宿主
 *     注入，天然复用该键 —— 不需要新键、不需要改 `App.js` 的 `_keyDispatch`。
 *   · **行级**：v1 **没有**行级键盘等价（没有 ↑/↓ 在技能行间移动焦点、没有
 *     Enter 触发某个技能）。要做行级必须改 `App.js` 的 `_keyDispatch`，那是
 *     上帝文件门（R4）改动，要人拍板 —— 见文件末尾「接线下一步」。
 *   · 因此本组件**不宣称**满足 H9（键盘等价）的行级那一半；`focused` 目前只
 *     是宿主给的一个渲染旗标，本组件自己不产出焦点移动。
 *
 * ## 接线状态（v1 → v1.1，2026-11-23 任务 B 实测更正）
 *
 *   **已接线（本文件 + `ink-components/Transcript.js`，无新增 env 门）**：
 *   Transcript 的 committed 区（assistant 分支）与 Ctrl+O 全量展开层
 *   （expansion 分支）里，一条工具条目只要 `isSkillTool()` 认得、且
 *   `skillCardPropsOfTool()` 拿得到**真技能名**，就画本卡而不是通用工具卡；
 *   其余工具条目走今天的 `ProcessGroup`，节点与 key 逐字节不变。
 *
 *   **仍未接线（不是漏做，是各有各的门）**：
 *     · live 流式区 `StreamingBlock.js` —— 本轮文件白名单外，技能调用在
 *       流式过程中仍是通用工具卡片（提交进 <Static> 后才变卡片）。
 *     · `msg.tools` legacy 分支的 `ToolLines.js` —— 同上，白名单外。
 *     · chrome 账本（`App.js`）与行级键盘等价（`App.js` 的 `_keyDispatch`）
 *       —— R4 上帝文件门，须人拍板，见下方「接线下一步」。
 *
 *   **数据源如实（对抗验收：不许把没有生产者的字段画出来）**：
 *   今天技能调用以 `src/tools/SkillTool/index.js` 的**普通工具条目**到达
 *   Transcript：`{name:'Skill', input:{skill,args}, result:{success,skill,…}}`
 *   （持久化投影里 `input` 是 JSON 字符串，`adaptPersistedTimeline` 原样转成
 *   `tool.input`）。卡片只画**这条路径上真有生产者的字段**：技能名（入参或
 *   结果的 `skill`）+ lifecycle（六态）+ severity（`toolOutcomeSeverity` 三档）。
 *   category / source / description（`src/skills/index.js` `_buildSkill()`）与
 *   计量（`skillCuratorService`）的生产者都在进程内服务里，TUI 渲染路径读它们
 *   等于在 render 里做查找/IO（§0.2）⇒ **留空不猜**，待裁见「接线下一步」④。
 *
 *   **接线下一步（要人拍板的上帝文件门改动）**：
 *     ① 把 `toolExecutionSink.panelRows()` 风格的通道扩一个 skill 出口
 *        （或复用 App.js:7410 已在消费的 `toolExecutionSink.panelRows` 返回值），
 *        让 skill 行数进 chrome 账本 —— **不改账本公式、不加 shares 键**
 *        （`chromeBudget.js` 的 `chromeRows` 只读 8 个键，新键是静默 no-op；
 *        且 App.js:7212 的 `const slack = 1` 与 `liveBudget()` 自己的 -1 是两笔，
 *        直接喂 shares 会双重计费、静默丢一行视口）。
 *     ② 行级键盘等价要改 `App.js` 的 `_keyDispatch` ⇒ R4 上帝文件门，须人点头。
 *     ③ 注册表 `kind:'skill'` 条目按 `REGISTRY_BINDING` 落（本文件不写注册表）。
 *     ④ category / source / description / 计量四列的生产者接入：在**渲染路径外**
 *        （会话启动或首次技能调用前）把 `src/skills/index.js` 的 manifest 与
 *        `skillCuratorService` 的 usage 预热成内存表，宿主经 props 注入
 *        （`palette` 已是同款注入先例）。在 render 里现查 = §0.2 明令禁止的 IO。
 *     ⑤ live 流式区（`StreamingBlock.js`）与 legacy `msg.tools`
 *        （`ToolLines.js`）的同一处挂载 —— 本轮文件白名单外，未做。
 *
 * ## 纪律（逐条对应任务硬约束）
 *
 *   · **零新 env 门**：本文件没有任何 `KHY_*` 判定。启用完全由宿主 props
 *     注入（不渲染 / 不传 `skill` ⇒ 返 null ⇒ 今日行为逐字节不变）。
 *   · **取色全经 resolvePalette**（`theme/ccTheme.js:149`）：禁硬编码 hex。
 *     16 色档的已知缺陷（`ccTheme.js:171` 返回的是 `ANSI16[k] + 'm' + hex`，
 *     即一段带字面量 hex 的 SGR 串，喂给 ink 的 `color` 会被 chalk 再包一层、
 *     颜色直接失效 —— 同 `ccThemeBg.js:9-12` 记录的坑）由 `inkColor` 挡掉，
 *     落到「语义 token → ANSI 命名色」降级表。
 *   · **符号只取冻结词表**（RULES / [DESIGN-ARCH-102] §7.3）：
 *     `✓ ✗ ⚠ ℹ ▸ ▾ → ⋯ ⠋⠙⠹⠸` + 三个带 carve-out 的
 *     `◆`（`toolDisplayLine.js:39` GLYPHS.running）、`•`（`toolOutcomeSeverity.js:40`
 *     NOTICE_GLYPH）、`💭`。本组件只用到 `✓ ✗ ⚠ ◆ • ⋯ ▸`。
 *   · **lifecycle 逐字复用** `toolExecutionGroups.js:72-74` 的 `TOOL_RUN_STATUS`
 *     六态；severity 复用 `toolOutcomeSeverity.js` 三档。
 *   · **帧高确定**：`frameRowCount()` 与渲染共用同一份 `buildPlan()`（照
 *     `PermissionsPrompt.js:247-277` 的同源纪律 —— 账本与画面各写一份公式就会
 *     漂移）。行文本预先过 `permissionFieldRows.fieldRows` 折好，ink 收到时每行
 *     都已 ≤ 内容宽 ⇒ ink 不再折行、不再凭空多造一行。
 *     **如实边界**（不冒充 PermissionsPrompt 那条「行数 = 字段数」）：那里每个
 *     字段都被 `clipRow` 压成一行；本卡的描述/计量在封顶行数内是**折行**的，
 *     所以行数会随内容长短在封顶内变化。确定的含义是「同一组入参 ⇒ 同一行数，
 *     且账本与画面永远相等」，不是「与长短无关」。
 *   · **render 中不建新对象/数组**：计划由模块级**单条目身份缓存**（`planOf`）
 *     产出，命中即复用上一份**冻结**对象；未命中才重算，算完仍是冻结对象。
 *     `props` 缺省回落到模块级常量（`EMPTY_PROPS`），不新建。
 *     为什么不用 `React.useMemo`：本目录其余组件都只在 ink 渲染器内被调用，
 *     而本组件必须能在**无渲染器**的测试里直接调（任务禁加载真 ink）；hook
 *     还会被前面的早退打乱顺序。见 `planOf` 的注释。
 *   · **单写者（§0.9.7）**：本组件不写 stdio，颜色只走 ink 的 `color` 通道。
 *   · **渲染安全（§0.2）**：无 DECSTBM、无 `\x1B[2J`、无同步阻塞、无 IO。
 */

const React = require('react');

const { resolvePalette } = require('../theme/ccTheme');
const { fieldRows } = require('../permissionFieldRows');
const { clipCell } = require('../wrapCell');
const inkRuntime = require('../inkRuntime');

// ── 冻结词表 ────────────────────────────────────────────────────────────────

/** 本卡片对应的 kind（冻结 7 种之一，次序即渲染序）。 */
const KIND = 'skill';

/**
 * lifecycle → 字形。六态逐字复用 `toolExecutionGroups.js:72-74` 的
 * `TOOL_RUN_STATUS`；**不新造第七态**。
 *
 *   inputStreaming 参数还在流 ⇒ ⋯（未定形）
 *   pendingApproval 等待授权   ⇒ ⚠（冻结词表里的警示格）
 *   running         进行中     ⇒ ◆（carve-out：toolDisplayLine.js:39 GLYPHS.running）
 *   success         完成       ⇒ ✓
 *   error           失败       ⇒ ✗
 *   cancelled       被取消     ⇒ ⋯（与 inputStreaming 同格：都没有结果可看，
 *                                  区分靠文字而不是靠再发明一个字形）
 *
 * severity:'notice' 时 success 那一格换成 `•`（carve-out：
 * `toolOutcomeSeverity.js:40` NOTICE_GLYPH）——「非成功但属可预期的边界情况」，
 * 不升格成失败红。
 */
const GLYPH = Object.freeze({
  inputStreaming: '⋯',
  pendingApproval: '⚠',
  running: '◆',
  success: '✓',
  error: '✗',
  cancelled: '⋯',
});

/** lifecycle → 语义色 token 名（经 resolvePalette 解算，不直接取 hex）。 */
const TOKEN = Object.freeze({
  inputStreaming: 'muted',
  pendingApproval: 'warn',
  running: 'warn',
  success: 'success',
  error: 'danger',
  cancelled: 'muted',
});

/** 六态封闭集合（与 TOOL_RUN_STATUS 同序，供宿主与守卫对齐）。 */
const LIFECYCLES = Object.freeze([
  'inputStreaming',
  'pendingApproval',
  'running',
  'success',
  'error',
  'cancelled',
]);

/**
 * `skillCuratorService.js` 的 usage.state 三态 → 中文标签。
 * 这是**显示词表**，不是新状态：取值仍以 `recordUsage()`（:78-86）写的
 * 'active' | 'stale' | 'archived' 为准。
 */
const STATE_LABEL = Object.freeze({
  active: '活跃',
  stale: '闲置',
  archived: '已归档',
});

/** 描述行数上限。超出不画（卡内只放「认得出这是什么」的量）。 */
const DESCRIPTION_MAX_ROWS = 3;
/** 计量行数上限。 */
const MEASURE_MAX_ROWS = 2;
/** 卡片左右 padding（只占列不占行，与 ToolExecutionPanel 同款）。 */
const PADDING_X = 1;
/** 宿主没给 `cols` 时的兜底列宽（帧高仍确定，只是按 80 列折行）。 */
const DEFAULT_COLS = 80;
const SEP = ' · ';
/** 焦点徽标（§0.8 核准 `▸` 前缀；**不用** `>` —— 无先例）。 */
const FOCUS_PREFIX = '▸ ';
const DESC_LABEL = '  ';
const MEASURE_LABEL = '计量 ';
const ELLIPSIS = '  …';

const EMPTY_SKILL = Object.freeze({});
const EMPTY_USAGE = Object.freeze({});
const EMPTY_PROPS = Object.freeze({});

/** resolvePalette 的真彩色/256 档取值形态（`ccTheme.js:175` 的 SEMANTIC 原值）。 */
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
/**
 * 16 色 / 解析失败档的降级表：**语义 token → ink 命名色**。
 * 刻意不给 hex：这一档的存在意义就是「终端吃不住 24 位色」，
 * 再塞字面量 hex 只会把它推回同一个坑。
 */
const ANSI_NAMED = Object.freeze({
  accent: 'cyan',
  muted: 'gray',
  success: 'green',
  warn: 'yellow',
  danger: 'red',
  border: 'gray',
  focus: 'magenta',
});

/**
 * 注册表绑定描述 —— `docs/10_规范/registry/CARD-REGISTRY.json` 里
 * `kind:'skill'` 条目应有的字段值。**本文件不写注册表**（注册表由 SSOT 那条
 * 任务落），这里只把「该登记成什么」钉成可断言的常量，供守卫与测试对账。
 *
 * 锁步机制的如实边界：机器判据管字形集 / kind 集 / 次序 / 提示词字节；
 * 模板**内容**不做字符串比对，只由 `producer` 字段点名到本文件的纯函数
 * `summaryLine`，由守卫断言该导出存在来绑。
 */
const REGISTRY_BINDING = Object.freeze({
  kind: KIND,
  component: 'CcSkillCard',
  producer: 'CcSkillCard.summaryLine',
  lifecycleSource: 'src/services/domain/catalog/toolUseLoop/toolExecutionGroups.js:TOOL_RUN_STATUS',
  severitySource: 'src/services/tool/toolOutcomeSeverity.js',
});

// ── 纯函数（零 IO、确定性、绝不抛）──────────────────────────────────────────

function str(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  return String(v).trim();
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 归一 lifecycle：未知 / 缺失 ⇒ 'running'（挂载中的技能通常是「在跑」）。 */
function normalizeLifecycle(v) {
  const s = str(v);
  return LIFECYCLES.indexOf(s) >= 0 ? s : 'running';
}

/** 内容列宽 = 宿主给的列数 - 左右 padding。不可用 ⇒ 兜底列宽。 */
function contentColsOf(cols) {
  const n = Number(cols);
  if (Number.isFinite(n) && n >= 12) return Math.floor(n) - PADDING_X * 2;
  return DEFAULT_COLS - PADDING_X * 2;
}

let _defaultPalette = null;
/**
 * 取色板：宿主注入优先（App 层解析一次后传进来，本层不重复读 env）；
 * 未注入时**一次性**解算并缓存（模块级，不在 render 中建对象）。
 */
function paletteOf(explicit) {
  if (explicit && typeof explicit === 'object') return explicit;
  if (!_defaultPalette) {
    try {
      _defaultPalette = Object.freeze(resolvePalette());
    } catch {
      _defaultPalette = null; // 解算失败 ⇒ 走 ANSI_NAMED 降级，不抛
    }
  }
  return _defaultPalette;
}

/**
 * token → 可喂给 ink `color` 的值。只认真彩色 hex；其余（16 色档那段
 * 「SGR 前缀 + 字面量 hex」拼串、null、空串）落 ANSI_NAMED。**绝不抛。**
 */
function inkColor(palette, token) {
  const v = palette && palette[token];
  if (typeof v === 'string' && HEX_RE.test(v)) return v;
  return ANSI_NAMED[token] || 'gray';
}

/**
 * 折行并封顶。`fieldRows` 给出「续行挂在值下方」的悬挂缩进；宽度不够时它返
 * null（`MIN_VALUE_COLS` 纪律），此时退化成**单行 clip** —— 行数仍确定。
 *
 * @returns {string[]} 行数 ≤ maxRows + (被裁时 1 行省略标记)
 */
function clippedRows(label, value, width, maxRows) {
  const text = str(value);
  if (!text) return [];
  let rows = null;
  try {
    rows = fieldRows({ label, value: text, width });
  } catch {
    rows = null;
  }
  if (!rows || !rows.length) {
    // fieldRows 的 MIN_VALUE_COLS 纪律拒收（列宽喂不出一个像样的值列）⇒
    // 退化成**单行裁切**：仍是一行，帧高不炸。
    const one = clipCell(`${label}${text}`, width);
    return one ? [one] : [];
  }
  if (rows.length <= maxRows) return rows;
  const out = rows.slice(0, maxRows);
  out.push(ELLIPSIS);
  return out;
}

/**
 * 计量段（`skillCuratorService.js` 的 usage entry）。
 * 计数纪律照 `toolExecutionStats.js`：**只有真的存在才 push**，不出空段、
 * 不出「使用 0 次」这种零值噪音。
 */
function measureSegments(usage) {
  const u = usage && typeof usage === 'object' ? usage : EMPTY_USAGE;
  const segs = [];
  const uses = num(u.use_count);
  if (uses > 0) segs.push(`使用 ${uses} 次`);
  const last = str(u.last_activity_at);
  if (last) segs.push(`最近活动 ${last.slice(0, 10)}`);
  const state = str(u.state);
  if (state) segs.push(STATE_LABEL[state] || state);
  if (u.pinned === true) segs.push('已固定');
  const src = str(u.source);
  if (src) segs.push(`来源 ${src}`);
  return segs;
}

/**
 * **折叠态摘要** —— 注册表 `kind:'skill'` 模板的 producer 指向这里
 * （`CcSkillCard.summaryLine`）。一行、无焦点徽标（焦点是行的 chrome，
 * 不是摘要的内容）。
 *
 * 与渲染**同源**：`buildPlan()` 的 header 就是
 * `${focus ? FOCUS_PREFIX : ''}${summaryLine(...)}` 再过 `clipCell` 钳宽
 * （未超宽时逐字相同）。测试直接断言这条等式 —— 注册表锁步只绑到
 * 「producer 存在且被调用」，这条等式保证它绑对了函数。
 *
 * @param {{skill?:object, usage?:object, lifecycle?:string, severity?:string}} arg
 * @returns {string} 无 skill ⇒ ''
 */
function summaryLine(arg) {
  const a = arg && typeof arg === 'object' ? arg : {};
  const skill = a.skill && typeof a.skill === 'object' ? a.skill : EMPTY_SKILL;
  const name = str(skill.name);
  if (!name) return '';
  const lifecycle = normalizeLifecycle(a.lifecycle);
  // severity:'notice' 与 buildPlan 走同一条判定（toolOutcomeSeverity 三档）。
  const glyph = str(a.severity) === 'notice' ? '•' : GLYPH[lifecycle];
  const parts = [name];
  const category = str(skill.category);
  if (category) parts.push(category);
  const source = str(skill.source);
  if (source) parts.push(source);
  const uses = num(a.usage && a.usage.use_count);
  if (uses > 0) parts.push(`使用 ${uses} 次`);
  return `${glyph} ${parts.join(SEP)}`;
}

/**
 * 唯一的计划真源 —— **渲染与帧高记账共用它**（照 `PermissionsPrompt.js` 的
 * 同源纪律）。返回冻结对象；无 skill ⇒ null（⇒ 组件返 null ⇒ 什么都不画）。
 *
 * @param {object} props 组件 props
 * @returns {?{readonly header:string, readonly rows:readonly string[],
 *             readonly glyph:string, readonly token:string, readonly focus:boolean,
 *             readonly lifecycle:string, readonly severity:string, readonly cols:number}}
 */
function buildPlan(props) {
  try {
    const p = props && typeof props === 'object' ? props : EMPTY_PROPS;
    const skill = p.skill && typeof p.skill === 'object' ? p.skill : null;
    if (!skill) return null;
    // 只认**非空字符串**名字：`_buildSkill()` 对 `!manifest.name` 返 null
    // （skills/index.js:652），但它不挡 `name: 42` 这类畸形值。本层补上 ——
    // 画一个「◆ 42」出来比不画更糟（用户会以为真有个叫 42 的技能）。
    if (typeof skill.name !== 'string' || !skill.name.trim()) return null;

    const lifecycle = normalizeLifecycle(p.lifecycle);
    const severity = str(p.severity);
    const glyph = severity === 'notice' ? '•' : GLYPH[lifecycle];
    const token = severity === 'notice' ? 'warn' : TOKEN[lifecycle];
    const focus = p.focused === true;
    const cols = contentColsOf(p.cols);

    // header 也要钳到内容宽：技能名/分类/来源都是**外部数据**，一个 200 列的
    // 技能名会让 ink 的 <Text> 二次折行 ⇒ 账本记 1 行、画面画 3 行，正是
    // wrapCell.js 文件头记的那个历史 bug 类。body 行已由 fieldRows/clipCell
    // 保证 ≤ 内容宽，只有 header 是拼出来的，必须自己钳。
    const rawHeader = `${focus ? FOCUS_PREFIX : ''}${summaryLine({
      skill,
      usage: p.usage,
      lifecycle,
      severity,
    })}`;
    const header = clipCell(rawHeader, cols);

    const rows = [header];
    if (p.expanded === true) {
      const desc = clippedRows(DESC_LABEL, skill.description, cols, DESCRIPTION_MAX_ROWS);
      for (let i = 0; i < desc.length; i += 1) rows.push(desc[i]);
      const segs = measureSegments(p.usage);
      if (segs.length) {
        const meas = clippedRows(MEASURE_LABEL, segs.join(SEP), cols, MEASURE_MAX_ROWS);
        for (let i = 0; i < meas.length; i += 1) rows.push(meas[i]);
      }
    }

    return Object.freeze({
      header,
      rows: Object.freeze(rows),
      glyph,
      token,
      focus,
      lifecycle,
      severity,
      cols,
    });
  } catch {
    return null; // 计划异常 ⇒ 不画，绝不把 ink 渲染树带崩
  }
}

/**
 * 取计划（带**单条目身份缓存**）。
 *
 * 为什么不用 `React.useMemo`：本目录其余组件都只在 ink 渲染器内被调用，而
 * §0.2「render 中不建新对象/数组」的意图是**别把会漂的引用传给 memo 化的子节点**。
 * 用 useMemo 会逼着测试也进渲染器（⇒ 必须加载真 ink，而任务明令禁止），
 * 且 hook 顺序会被前面的早退打乱。所以改用**模块级单条目缓存**：7 个入参
 * 逐个按身份/原值比对，全同即复用上一份**冻结**计划；任一不同才重算。
 *
 * 纯函数 ⇒ 命中即等价，不存在"缓存了错的那份"这种失效模式；worst case 是
 * 每次渲染重算一次（与不用缓存完全同结果）。
 */
const _planCache = {
  skill: null,
  usage: null,
  lifecycle: '',
  severity: '',
  expanded: false,
  focused: false,
  cols: 0,
  plan: null,
};

function planOf(props) {
  const p = props && typeof props === 'object' ? props : EMPTY_PROPS;
  const c = _planCache;
  if (
    c.plan &&
    c.skill === p.skill &&
    c.usage === p.usage &&
    c.lifecycle === p.lifecycle &&
    c.severity === p.severity &&
    c.expanded === p.expanded &&
    c.focused === p.focused &&
    c.cols === p.cols
  ) {
    return c.plan;
  }
  const plan = buildPlan(p);
  c.skill = p.skill;
  c.usage = p.usage;
  c.lifecycle = p.lifecycle;
  c.severity = p.severity;
  c.expanded = p.expanded;
  c.focused = p.focused;
  c.cols = p.cols;
  c.plan = plan;
  return plan;
}

/** 测试专用：清空身份缓存（避免用例间互相命中）。 */
function _resetPlanCacheForTest() {
  _planCache.skill = null;
  _planCache.usage = null;
  _planCache.plan = null;
  _propsCache.tool = null;
  _propsCache.props = null;
}

/**
 * 帧高记账 —— 与渲染共用 `buildPlan()`，所以「账本记几行」与「画面画几行」
 * 不可能漂移。行数是**输入的确定函数**（同一组入参 ⇒ 同一行数），且封顶在
 * `1 + (DESCRIPTION_MAX_ROWS + 1) + (MEASURE_MAX_ROWS + 1)` 行内
 * （`+1` 是被裁时那一行省略标记）。
 *
 * 无 skill ⇒ null（调用方保持今天的行为：不记账、不扣行）。
 *
 * @param {{skill?:object, usage?:object, lifecycle?:string, expanded?:boolean,
 *          focused?:boolean, cols?:number}} arg
 * @returns {number|null}
 */
function frameRowCount(arg) {
  const plan = buildPlan(arg);
  return plan ? plan.rows.length : null;
}

// ── 宿主挂载判据（Transcript 的 skill 挂载点消费）────────────────────────────
//
// 这一区只回答两个问题：
//   ① 这条工具条目是不是一次**技能调用**（`isSkillTool`）
//   ② 是的话，卡片能拿到哪些**真有生产者的字段**（`skillCardPropsOfTool`）
// 两个都只在「拿得到真数据」时返非 null；拿不到 ⇒ 宿主继续画通用工具卡片。
// **绝不猜**：没有技能名就没有卡片 —— 画一个 `◆ tool` 出来比不画更糟。

/**
 * `SkillTool` 的名字集合 —— `src/tools/SkillTool/index.js` 的
 * `static toolName = 'Skill'` + `static aliases = ['skill','slash_command',
 * 'invoke_skill']`，**归一后**（小写、去空格/下划线/连字符）逐字抄来。
 * 不新造第五张工具名表（[DESIGN-ARCH-155] R6）：这里只把 SkillTool 自己声明的
 * 四个名字变成判据。
 */
const SKILL_TOOL_NAMES = Object.freeze(['skill', 'slashcommand', 'invokeskill']);

/** 归一工具名（与 ToolLines `isShellResult` / readRangeSuffix 同款规整）。 */
function _normToolKey(v) {
  return str(v)
    .toLowerCase()
    .replace(/[\s_-]/g, '');
}

/**
 * 这条工具条目是不是一次技能调用。纯函数、绝不抛。
 * 判据只认工具名（`name` → `toolName` → `tool`，与 ToolLines 同款优先级），
 * 不认内容 —— 内容归 `skillCardPropsOfTool`。
 * @param {*} tool
 * @returns {boolean}
 */
function isSkillTool(tool) {
  const t = tool && typeof tool === 'object' && !Array.isArray(tool) ? tool : null;
  if (!t) return false;
  const key = _normToolKey(t.name != null ? t.name : t.toolName != null ? t.toolName : t.tool);
  return !!key && SKILL_TOOL_NAMES.indexOf(key) >= 0;
}

/**
 * 工具入参对象。`input` → `args` → `parameters` → `arguments` 的优先级与
 * `ToolLines.js:136 summarizeArgs` 逐字一致（同一份形状，不让第三套出现）；
 * 字符串入参（持久化投影 `_summarizeParamsForPersist` 写下的 JSON）解一次，
 * 解不动 ⇒ null。纯函数、绝不抛。
 */
function _toolInputOf(tool) {
  const t = tool && typeof tool === 'object' ? tool : null;
  if (!t) return null;
  const raw =
    t.input != null
      ? t.input
      : t.args != null
        ? t.args
        : t.parameters != null
          ? t.parameters
          : t.arguments;
  if (raw == null) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

/**
 * 结果 → 卡片的 lifecycle + severity。判据取 `toolOutcomeSeverity` 三档 SSOT
 * （env 门在叶子内部，本文件不读 env）：
 *   没有结果对象 ⇒ 'running'（在途/未知，不假装完成）
 *   ok ⇒ success；notice ⇒ success + severity:'notice'（• 黄）；error ⇒ error
 * 叶子取不到时退回与 ToolLines `isErr` 同口径的字面判据。纯函数、绝不抛。
 */
let _severityLeaf = null;
let _severityTried = false;
function _outcomeOf(result) {
  const r = result && typeof result === 'object' && !Array.isArray(result) ? result : null;
  if (!r) return { lifecycle: 'running', severity: '' };
  if (!_severityTried) {
    _severityTried = true;
    try {
      const leaf = require('../../../../../core/runtime/node/backend/src/services/tool/toolOutcomeSeverity');
      if (leaf && typeof leaf.displaySeverity === 'function') _severityLeaf = leaf;
    } catch {
      _severityLeaf = null; // fail-soft：取不到叶子 ⇒ 走字面判据
    }
  }
  let tier = '';
  if (_severityLeaf) {
    try {
      tier = String(_severityLeaf.displaySeverity(r) || '');
    } catch {
      tier = '';
    }
  }
  if (!tier) {
    tier = r.success === true ? 'ok' : r.severity === 'notice' ? 'notice' : 'error';
  }
  if (tier === 'notice') return { lifecycle: 'success', severity: 'notice' };
  return { lifecycle: tier === 'ok' ? 'success' : 'error', severity: '' };
}

/**
 * 技能名。只认两个真源，都不给 ⇒ ''（⇒ 没有卡片）：
 *   ① 入参的 `skill` —— `SkillTool` inputSchema 的 required 字段
 *      （live 条目是对象；持久化条目是 JSON 字符串，两条路都覆盖）
 *   ② 结果的 `skill` —— `SkillTool.execute()` 的成功/失败返回值都带它
 * 不解析 `getToolUseSummary()` 画出来的 `技能：/commit …` 显示文本：那是给人看
 * 的排版，不是数据源，解析它就是在猜。
 */
function _skillNameOfTool(tool) {
  const t = tool && typeof tool === 'object' ? tool : null;
  if (!t) return '';
  const input = _toolInputOf(t);
  const fromInput = input ? str(input.skill) : '';
  if (fromInput) return fromInput;
  const r = t.result && typeof t.result === 'object' ? t.result : null;
  return r ? str(r.skill) : '';
}

/**
 * 工具条目 → 本卡的 props（宿主直接 `h(CcSkillCard, {...props})`）。
 *
 * 返 null 的四种情况（每一种都意味着「继续画通用工具卡片」）：
 *   不是技能工具 / 拿不到技能名 / 组件自身 plan 异常 / 任何形状畸形。
 *
 * **只填真有生产者的键**：`skill`（仅 name）、`lifecycle`、`severity`（仅 notice）、
 * `expanded`（仅宿主显式展开）。`usage` / `category` / `source` / `description`
 * 一个都不填 —— 那些的生产者不在渲染路径上，见文件头「数据源如实」。
 * 纯函数、绝不抛。
 *
 * 带**单条目身份缓存**（照 `planOf` 的同款纪律）：宿主每帧都会来问一次，若每次
 * 都新建 `skill` 对象，卡片内部的 `planOf` 身份缓存就永远命中不了（§0.2「render
 * 中不建新对象/数组」）。缓存键取 `tool` 的身份 + `expanded`：时间线里的 tool
 * 对象是**不可变替换**的（`reduceToolResult` 用 `{...t, result}`），所以「身份
 * 相同 ⇒ 内容相同」成立；换一条技能或切换展开态才重算。
 *
 * @param {*} tool Transcript 时间线里的工具条目
 * @param {{expanded?:boolean}} [opts]
 * @returns {?object}
 */
const _propsCache = { tool: null, expanded: false, props: null };
function skillCardPropsOfTool(tool, opts) {
  try {
    const expanded = !!(opts && opts.expanded === true);
    if (_propsCache.props && _propsCache.tool === tool && _propsCache.expanded === expanded) {
      return _propsCache.props;
    }
    let props = null;
    if (isSkillTool(tool)) {
      const name = _skillNameOfTool(tool);
      if (name) {
        const t = tool && typeof tool === 'object' ? tool : null;
        const outcome = _outcomeOf(t ? t.result : null);
        props = { skill: { name }, lifecycle: outcome.lifecycle };
        if (outcome.severity) props.severity = outcome.severity;
        if (expanded) props.expanded = true;
        props = Object.freeze(props);
      }
    }
    _propsCache.tool = tool;
    _propsCache.expanded = expanded;
    _propsCache.props = props;
    return props;
  } catch {
    return null;
  }
}

// ── 组件 ───────────────────────────────────────────────────────────────────

/**
 * @param {object} props
 * @param {object} props.skill     `src/skills/index.js` `_buildSkill()` 的产物
 * @param {object} [props.usage]   `skillCuratorService` 的 usage entry
 *                                 （{use_count,last_activity_at,state,pinned,source}）
 * @param {string} [props.lifecycle] TOOL_RUN_STATUS 六态之一；缺省/未知 ⇒ 'running'
 * @param {string} [props.severity]  'notice' ⇒ • 黄（toolOutcomeSeverity 三档）
 * @param {boolean} [props.expanded] 折叠态（默认）/ 展开态
 * @param {boolean} [props.focused]  焦点徽标 `▸`（§0.8；仅焦点行有，不常驻）
 * @param {number} [props.cols]      可用显示列；缺省按 80 列折行
 * @param {object} [props.palette]   宿主预解算的色板（resolvePalette 的返回值）
 * @param {object} [props.ink]       注入的 ink 命名空间（测试用；缺省走 inkRuntime）
 */
function CcSkillCard(props) {
  const plan = planOf(props);
  // 不传 skill ⇒ 什么都不画 ⇒ 宿主的渲染树与今天逐字节相同。
  if (!plan) return null;

  let Box;
  let Text;
  try {
    const ink = props && props.ink && typeof props.ink === 'object' ? props.ink : inkRuntime.get();
    Box = ink.Box;
    Text = ink.Text;
    if (!Box || !Text) return null;
  } catch {
    return null; // ink 未就绪（首帧前的窗口期）⇒ 不画
  }

  const h = React.createElement;
  const palette = paletteOf(props && props.palette);
  const accent = inkColor(palette, plan.token);
  const muted = inkColor(palette, 'muted');

  const children = [];
  for (let i = 0; i < plan.rows.length; i += 1) {
    const isHeader = i === 0;
    children.push(
      h(
        Text,
        {
          key: `skill-row-${i}`,
          color: isHeader ? accent : undefined,
          dimColor: !isHeader,
          bold: isHeader,
        },
        plan.rows[i]
      )
    );
  }

  // 无边框（DESIGN-ARCH-176 §3.1「去线条、用明暗分层」）：边框要四边全画，
  // 帧高记账就得为它多算两行，而这张卡的价值恰在「一行就能认出来」。
  // paddingX 只占列不占行 ⇒ 帧高 = 行数，账本与画面同源。
  return h(Box, { flexDirection: 'column', paddingX: PADDING_X }, ...children);
}

CcSkillCard.KIND = KIND;
CcSkillCard.GLYPH = GLYPH;
CcSkillCard.LIFECYCLES = LIFECYCLES;
CcSkillCard.REGISTRY_BINDING = REGISTRY_BINDING;
CcSkillCard.frameRowCount = frameRowCount;
CcSkillCard.summaryLine = summaryLine;
CcSkillCard.buildPlan = buildPlan;
CcSkillCard.inkColor = inkColor;
CcSkillCard.DESCRIPTION_MAX_ROWS = DESCRIPTION_MAX_ROWS;
CcSkillCard.MEASURE_MAX_ROWS = MEASURE_MAX_ROWS;
CcSkillCard._resetPlanCacheForTest = _resetPlanCacheForTest;
// 宿主挂载判据（Transcript 的 skill 挂载点只消费这两个导出）。
CcSkillCard.SKILL_TOOL_NAMES = SKILL_TOOL_NAMES;
CcSkillCard.isSkillTool = isSkillTool;
CcSkillCard.skillCardPropsOfTool = skillCardPropsOfTool;

module.exports = CcSkillCard;
