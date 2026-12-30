'use strict';

/**
 * effectiveToolSurface.js — 「本次请求到底上线哪些工具」的**单一真源**（纯叶子）。
 *
 * 为什么存在（BUG 类：提示词与 wire 两份真源）：
 *   工具面治理原先整块内联在 `cli/aiMessageBuilder.js` 的 _gatewayGenerate 里，只有
 *   wire 一条消费者。于是系统提示词按**全注册表**（185 个名字）对模型下指令
 *   「用 Agent 派子代理 / 用 TodoWrite 维护清单」，而同一请求发到 wire 的可能是
 *   38 个（claude 直连旧池）、0 个（收尾轮 / 问候轮 / 中转剥离轮）或 curated 核心集
 *   （弱模型 / 轻量轮）。模型被指令驱动去调用线上并不存在的工具 → 执行器查无此工具 →
 *   重试/nudge → 「它说派了子代理、建了清单，其实一步没走」。
 *
 *   本模块把治理逻辑收成一处，让 wire 与提示词**调同一个函数**：
 *     - wire 侧：aiMessageBuilder 调 computeEffectiveToolDefs(opts)
 *     - 提示词侧：cli/aiChatCore 在构建系统提示词前调同一个函数，取 effectiveToolNames
 *   两侧输入相同（同一份 opts）→ 结果必然一致，不存在漂移空间。
 *
 * 契约：绝不抛（env 读取失败一律 fail-soft 回退「今日行为」）；除 computeEffectiveToolDefs
 * 内部依赖注册表/toolProfile 外零副作用。
 */

const { matchesToolName } = require('../../utils/toolNameVariants');

function hasNarrowingAllowlist(agentContext) {
  return (
    Array.isArray(agentContext?.allowedTools) && !agentContext.allowedTools.includes('*')
  );
}

// ── 弱模型核心工具集(按需调用,非跳过)────────────────────────────
// 弱模型(实测缺原生工具调用 / flash-lite 类)注入过多工具会跑偏。仅保留日常按需最常用
// 的核心工具(搜索/读/写/改/内容搜索/文件搜索/命令/定位/提问/待办)+ mcp 视觉工具;
// 其余 160+ 工具不注入,需要时模型仍可调用这些核心工具(如「附近有什么好玩的」→ web_search)。
const _WEAK_CORE_TOOL_RE = [
  /^(websearch|web_search|webfetch|web_fetch|webbrowser)$/i,
  /^(read|readfile|read_file)$/i,
  /^(write|writefile|write_file)$/i,
  /^(edit|editfile|edit_file|multiedit)$/i,
  /^(glob|find_files)$/i,
  /^(grep|rg)$/i,
  /^(bash|shell|shellcommand|shell_command|powershell)$/i,
  /^(open_app|openapp|getlocation|get_location)$/i,
  /^(askuserquestion|todowrite|todo_write)$/i,
  /^mcp__/i,
];

function isWeakCoreTool(name) {
  const n = String(name || '').trim();
  if (!n) {
    return false;
  }
  return _WEAK_CORE_TOOL_RE.some((re) => re.test(n));
}

// ── 轻量对话工具集(「一句你好不该背 5.7 万 token 的工具表」)────────────
// 实测:一句「你好」也无条件注入 160 个工具定义 = 184KB ≈ 57784 token,冷进程构建耗时
// ~1s。这是打招呼最大的一笔确定性开销,且对招呼毫无用处。核心工具集(上面那套弱模型
// 已验证的按需集)只有 16 个 ≈ 12144 token,省下约 45k。额外放进 toolSearch(281 字节)
// 当逃生舱:轻量turn 里模型若真需要别的工具,仍可按关键词检索并在下一轮拿到全量。
// 只作用于「轻量对话」(招呼/笑话/自我介绍类,见 _isLightweightConversationInput),
// 且不作用于工具循环的后续轮(_isFollowUp)——那时已确证需要工具,全量注入。
function isLightweightConversationTool(name) {
  const n = String(name || '').trim();
  if (!n) {
    return false;
  }
  if (/^(toolsearch|tool_search)$/i.test(n)) {
    return true;
  }
  return isWeakCoreTool(n);
}

// ── 轻量对话禁用改状态工具(KHY_LIGHT_NO_MUTATING_TOOLS·默认开)──────────────
// 轻量轮(招呼/笑话/故事/自我介绍)的正确形态是直接文本回复;核心集里的
// Write/Edit/Bash 会诱导弱模型把「讲个故事」执行成「把故事写进文件」(2026-09
// 会话 2deaa521:模型把故事写向 Temp 下虚构路径,被路径守卫拒绝后又连带写出
// 无关文件并虚构任务清单)。轻量轮只保留只读/检索/搜索类工具。真正的写文件
// 任务不会命中轻量判定(_isLightweightConversationInput 排除编码/执行类输入),
// 不受影响;门关 → 回到今日核心集(逐字节等价)。
const _MUTATING_TOOL_RE =
  /^(write|writefile|write_file|edit|editfile|edit_file|multiedit|bash|shell|shellcommand|shell_command|powershell|cmd|terminal|open_app|openapp|computeruse|desktopcontrol)$/i;

function isNonMutatingLightTool(name) {
  const n = String(name || '').trim();
  if (!n) {
    return false;
  }
  return !_MUTATING_TOOL_RE.test(n);
}

function _gateOff(envName) {
  return ['0', 'false', 'off', 'no'].includes(
    String(process.env[envName] || '')
      .trim()
      .toLowerCase()
  );
}

// ── 原子核心集（普通轮次的默认工具面）─────────────────────────────────
// 为什么立这一层：本模块此前只有**弱模型**和**轻量轮**才裁到 16 工具核心集
// (`isWeakCoreTool`)，普通轮一律全量注入 ~200 个定义。token 那一面由
// `toolTableBudget.trimToBudget` 兜着，但它是**按注册表原序任意截断**——64K 窗口
// 下活下来哪 25 个取决于加载顺序，不是语义。本层把这次裁剪变成一次显式决策：
// 默认只上线 `toolProfile` 的 `atomic` 集（47 个规范工具，已逐个核对存在），
// 其余能力经三条既有通道按需取回，不新增任何机制：
//   ① `toolSearch`（本地、端点无关、`alwaysLoad`，且 `toolTableBudget.priorityOf`
//      已把它列为"顶爆预算也保留"）——主通道；
//   ② `toolClusterActivation.selectToolsToActivate`（15 个意图簇，实测只覆盖
//      18 个工具，且刻意不用"做/跑/看"这类通用动词）——锦上添花；
//   ③ 官方 Anthropic 端点的 `defer_loading` 存根（`_directToolSurface`）。
//
// 三个"不改"的边界（都是实测出来的，不是谨慎）：
//   - 不改任何工具名、不加 `action` 伞形参数。真折叠 git/task/fs-edit 族会让
//     `services/tool/toolGuards.js` 与 `toolUseLoopCore.js` 里逐字枚举旧名的守卫
//     正则静默失效（没有测试会红，行为直接消失），并把跨 risk:'safe'→'high' 的
//     工具压成单一 risk 值。
//   - agent profile（`opts._agentContext.toolFilter`）优先：子代理已有自己的
//     allow-list，不被核心集二次收窄。
//   - 问候轮不碰（`isGreetingNoTools` 已经清零，见该函数注释）。
//
// 门控 `KHY_ATOMIC_CORE`（默认开，仅 0/false/off/no 关；关 → 逐字节回退今日全量）。

/**
 * "永远保留"判定的名字集合：弱模型核心集 ∪ 本轮常驻集。
 *
 * 本轮常驻集有两个来源，按 `KHY_CORE_DERIVE` 选：
 *   - 门开 → `coreDerivation` 的派生结果（Tier A ∪ H）
 *   - 门关 → `toolProfile` 的 `atomic` profile（手工表，历史行为）
 *
 * memo 键是 `getAll()` 返回的 **Map 身份**，不是一个模块级变量。模块级变量没有失效机制——
 * 这里原来就是那么写的（`let _atomicCoreSet`），静态字面量时无害，一旦常驻集变成动态派生
 * 它就会把首个值冻住，而派生结果变了预算裁剪的 keep-set 不会跟着变， silently 产出错集合。
 * `getAll()` 在 `_toolsVersion` 不变时返回同一个 Map（`tools/index.js:308-320`），注册表
 * 一变就是新对象 → 自动重算，不需要手工失效。
 */
let _coreMemo = new WeakMap();

function _coreNames() {
  let registry;
  try {
    registry = require('../../tools/index');
  } catch {
    return null;
  }
  if (!registry || typeof registry.getAll !== 'function') return null;
  const map = registry.getAll();
  if (!map || typeof map.values !== 'function') return null;

  const hit = _coreMemo.get(map);
  if (hit) return hit;

  let set;
  try {
    const fr = require('../../utils/flagRegistry');
    const deriveOn =
      fr && typeof fr.isFlagEnabled === 'function'
        ? fr.isFlagEnabled('KHY_CORE_DERIVE', process.env)
        : false;
    if (deriveOn) {
      const { deriveAlwaysOnCore } = require('./coreDerivation');
      const derived = deriveAlwaysOnCore(map, { env: process.env });
      set = derived.enabled ? new Set(derived.names) : null;
    }
  } catch {
    set = null; /* fail-soft：派生不可用 → 回落手工表，不猜 */
  }
  if (!set) {
    try {
      const { getProfileTools } = require('../../tools/toolProfile');
      set = new Set(getProfileTools('atomic'));
    } catch {
      set = new Set();
    }
  }
  _coreMemo.set(map, set);
  return set;
}

/**
 * "永远保留"判定：弱模型核心集 ∪ 本轮常驻集。
 *
 * 为什么核心集要进 priority 0（`toolTableBudget.priorityOf`）：预算裁剪是**按体积
 * 贪婪**的——实测 128K 窗口上它留着 2081 token 的 Agent，却把 74 token 的 gitStatus
 * 和 151 token 的 run_tests 丢掉了。核心集的意义就在于"这些是普通轮真正要用的"，
 * 让它们和 `Agent` 按同一个尺度竞价等于把刚做的语义选择又交回给体积。
 *
 * 代价（诚实记账，2026-11-25 实测）：
 *   手工 atomic 集        42 defs / 17,652 token → 超 128K 预算 12%、超 32K/64K 26%
 *   补上 alwaysLoad 闭包  48 defs / 19,585 token → 超 128K 25%、超 32K/64K 40%
 *   仅 Tier A 规则前缀    27 defs / 14,791 token → 128K 装得下，32K/64K 超 6%
 * 也就是说：**可计算的那一半装得下，超预算的全部来自人工尾部**。`priorityOf` 的契约本来
 * 就允许 priority 0 顶爆预算（原注释："即便把预算顶爆"），且 17.6K 仍远低于全量的 62.7K。
 * 若将来认为这个代价值不得，正确的修法是缩小人工尾部或缩 schema，不是把核心集重新交给
 * 体积排序——那正是我们花两轮修掉的东西。硬门见 core/scripts/ci/check-core-derivation.js。
 *
 * 只在漏斗生效时用这个判定：门关时仍用 `isWeakCoreTool`，保证回退路径逐字节不变。
 */
function isAlwaysOnCore(name) {
  const n = String(name || '');
  if (isWeakCoreTool(n)) return true;
  const set = _coreNames();
  return set ? set.has(n) : false;
}

/**
 * 普通轮次的原子核心集名字过滤器。
 *
 * 与 `resolveLightCuration` 同构：判定在**构建之前**做，把名字过滤器下推到
 * 注册表，让约 150 个不被收录的工具连 `isEnabled()` 都不跑——那些探测要起
 * `python --version`×6 / `where ffmpeg` / `git rev-parse`，实测约 1.4s 阻塞
 * 子进程（见 `tools/index.js` 的 getEnabled 注释）。
 *
 * @returns {{atomicCore:boolean, nameFilter:(function|null)}}
 */
function resolveAtomicCore(opts = {}) {
  let enabled = true;
  try {
    enabled = !_gateOff('KHY_ATOMIC_CORE');
  } catch {
    enabled = true; /* fail-soft: 判定失败 → 今日全量行为 */
  }
  if (!enabled) {
    return { atomicCore: false, nameFilter: null };
  }
  // agent profile 与问候轮都不被核心集收窄
  if (
    (opts._agentContext && opts._agentContext.toolFilter) ||
    hasNarrowingAllowlist(opts._agentContext)
  ) {
    return { atomicCore: false, nameFilter: null };
  }
  if (isGreetingNoTools(opts)) {
    return { atomicCore: false, nameFilter: null };
  }

  let core;
  let revealed;
  let intent;
  // 常驻集的两个来源：KHY_CORE_DERIVE 开 → 受治理派生（Tier A ∪ H）；关 → 手工 atomic
  // profile（历史行为）。派生失败一律回落手工表——不猜、不半份。
  let derived = null;
  try {
    const fr = require('../../utils/flagRegistry');
    const deriveOn =
      fr && typeof fr.isFlagEnabled === 'function'
        ? fr.isFlagEnabled('KHY_CORE_DERIVE', process.env)
        : false;
    if (deriveOn) {
      const registry = require('../../tools/index');
      const map = typeof registry.getAll === 'function' ? registry.getAll() : null;
      if (map && typeof map.values === 'function') {
        const { deriveAlwaysOnCore } = require('./coreDerivation');
        const d = deriveAlwaysOnCore(map, { env: process.env });
        if (d.enabled) derived = d;
      }
    }
  } catch {
    derived = null; /* fail-soft */
  }
  try {
    if (derived) {
      core = new Set(derived.names);
    } else {
      const { getProfileTools } = require('../../tools/toolProfile');
      core = new Set(getProfileTools('atomic'));
    }
  } catch {
    return { atomicCore: false, nameFilter: null }; /* 真源不可用 → 全量，不猜 */
  }
  try {
    const registry = require('../../tools/index');
    revealed =
      typeof registry.getRevealedDeferred === 'function'
        ? registry.getRevealedDeferred()
        : new Set();
  } catch {
    revealed = new Set();
  }
  try {
    const { selectToolsToActivate } = require('../toolClusterActivation');
    intent = new Set(selectToolsToActivate(opts._toolIntentText));
  } catch {
    intent = new Set();
  }

  const nameFilter = (name) => core.has(name) || revealed.has(name) || intent.has(name);
  return { atomicCore: true, nameFilter };
}

/**
 * 轻量对话裁剪的事前判定。判定必须**在构建之前**做:留到构建之后再 filter,160 个工具的
 * isEnabled() 已经跑完了(python --version×6 / where ffmpeg / where pwsh / git
 * rev-parse…实测 ~1.4s 阻塞子进程),而其中约 145 个马上就要被丢掉——正是
 * 「简单打个招呼却做一堆无用的事」。把名字过滤器下推到注册表,这些探测根本不发生。
 *
 * @returns {{lightCurate:boolean, lightNoMutatingOn:boolean, lightNameFilter:(function|null)}}
 */
function resolveLightCuration(opts = {}) {
  let lightCurate = false;
  try {
    const lightOff = _gateOff('KHY_LIGHT_TOOL_CURATION');
    lightCurate = Boolean(
      !lightOff && opts._lightweightConversation && !opts._isFollowUp && !opts._agentContext
    );
  } catch {
    lightCurate = false; /* fail-soft: 判定失败 → 全量注入(今日行为) */
  }
  // 轻量轮额外剥离改状态工具(Write/Edit/Bash/ComputerUse…);只在轻量裁剪生效时
  // 参与,门 KHY_LIGHT_NO_MUTATING_TOOLS 默认开,关 → 回到今日核心集。
  const lightNoMutatingOn = !_gateOff('KHY_LIGHT_NO_MUTATING_TOOLS');
  const lightNameFilter = lightCurate
    ? (name) => isLightweightConversationTool(name) && (!lightNoMutatingOn || isNonMutatingLightTool(name))
    : null;
  return { lightCurate, lightNoMutatingOn, lightNameFilter };
}

/**
 * 首轮纯问候:**一个工具都不注入**(判定在 aiChatCore 的 _pureFirstTurnGreeting 一处做完)。
 * 与轻量裁剪不是一回事:那是省 token 的优化,核心集里仍留着 Bash/Read/Glob/Grep/
 * WebSearch/toolSearch,而模型拿到这些就会把一句「你好」当成「先了解一下仓库」的开场,
 * 真的去跑命令(用户截图里的两个 Bash)。招呼要的只是一句自然回复。这里连注册表都不加载,
 * isEnabled() 探测不发生,toolSearch 也不在场——模型无从重新拿回工具。
 */
function isGreetingNoTools(opts = {}) {
  return Boolean(opts._pureFirstTurnGreeting && !opts._isFollowUp && !opts._agentContext);
}

/**
 * 治理后的工具定义数组。内部依赖注册表/toolProfile 失败时**抛给调用方**，
 * 由调用方保留既有的 authz 失败账本记录与「无工具」降级语义。
 *
 * @param {object} opts 与 _gatewayGenerate 同一份 opts（agent 上下文 / 模型名 / 轮次标志）。
 * @returns {Array<object>|undefined} undefined = 明确「本轮无工具」（问候轮）。
 */
function computeEffectiveToolDefs(opts = {}) {
  return computeToolSurface(opts).kept;
}

/**
 * computeEffectiveToolDefs 的完整形态：除了保留清单，还交出**被裁掉的清单**。
 *
 * 为什么需要 dropped：官方 Anthropic 端点可以把被预算裁剪掉的工具以 name-only
 * `defer_loading` 存根形态补回 wire，让模型仍能通过服务端 tool_search 发现它们
 * （见 _directToolSurface.resolveDirectToolSurface）。没有 dropped，适配器就不知道该补哪些。
 *
 * 注意代价（2026-11-05 实测，64K 窗口）：25 个全 schema + 167 个存根 + 私有 tool_search
 * = 15,825 token/轮，比只发 25 个全 schema + 本地 toolSearch（14,010）**贵 13%**。
 * 赢的地方在长会话——本地方案每揭示一个工具就往清单里永久加一个全 schema。
 * 故只在官方端点生效，且挂在既有 KHY_DEFER_TOOLS 门控下。
 *
 * @returns {{kept:Array<object>|undefined, dropped:Array<object>, tokensBefore:number, tokensAfter:number, budget:number}}
 */
function computeToolSurface(opts = {}) {
  const resolved = resolveAtomicCore(opts);
  const defs = _computeGovernedDefs(opts, resolved);
  if (!Array.isArray(defs)) {
    return { kept: defs, dropped: [], tokensBefore: 0, tokensAfter: 0, budget: 0 };
  }
  try {
    const { trimToBudget } = require('./toolTableBudget');
    const _r = trimToBudget(defs, {
      window: opts._contextWindow,
      // 漏斗生效 → 核心集整体进 priority 0（不被体积贪婪裁掉）；门关 → 只用弱模型
      // 核心集，回退路径与加漏斗之前逐字节相同。
      isCore: resolved.atomicCore ? isAlwaysOnCore : isWeakCoreTool,
    });
    if (_r.dropped.length > 0 && process.env.KHY_DEBUG_TOOLS === '1') {
      // 不静默截断：丢掉的工具名必须可查（无声截断读起来像「全都覆盖到了」）。
      console.error(
        `[DEBUG-PROFILE] tool-table budget: ${_r.tokensBefore} → ${_r.tokensAfter} tokens ` +
          `(budget ${_r.budget}), dropped ${_r.dropped.length}: ` +
          `${_r.dropped.map((d) => d.name || (d.function && d.function.name)).join(',')}`
      );
    }
    // 漏斗丢掉的也要进 dropped。`_directToolSurface._appendDeferralStubs` 只消费
    // `d.name`（不消费 schema），所以这里只需要名字，零额外成本。
    //
    // 为什么必须补：原子核心集把 ~200 裁到 47 之后，预算裁剪那一步的 dropped 会是
    // 空数组（47 个装得下预算）→ 官方 Anthropic 端点的 `defer_loading` 存根一条都
    // 不补，服务端 tool_search 随之失效。不补的话模型只剩本地 toolSearch 一条恢复
    // 通道（那条任何端点都能用，是主通道；但没理由把官方端点的增强白白丢掉）。
    const funnelDropped = _funnelDroppedDefs(opts, defs, resolved);
    // 线材适配放在这里而不是适配器里：提示段与 wire 都消费同一份 kept，
    // 改名只发生一次，`toolSurfacePromptWireInvariant` 的对齐关系才不会被打破。
    const _fitted = _fitWireTools(_r.kept, opts, resolved);
    return { ..._r, kept: _fitted.kept, dropped: [...funnelDropped, ..._r.dropped, ..._fitted.dropped] };
  } catch {
    /* fail-soft: 预算裁剪失败 → 全量注入(今日行为) */
    return {
      kept: defs,
      dropped: [],
      tokensBefore: 0,
      tokensAfter: 0,
      budget: 0,
    };
  }
}

/**
 * 原子核心集漏斗**有意** withhold 的工具（只给名字，不给 schema）。
 *
 * 只统计核心集漏斗这一道：agent profile 的排除、`disallowedTools` 的拒绝都**不**
 * 算——那些是授权判定，不该被存根重新广告回 wire 上。
 *
 * 归一化 + 别名双向核对：`readFile` 这类已被 `collapseRedundant` 折进 `Read` 的
 * 名字不算"被 withhold"（它仍在，只是不单列），折进去只会让存根列表噪声变大。
 *
 * @returns {Array<{name:string}>}
 */
function _funnelDroppedDefs(opts, keptDefs, resolved) {
  const atomic = resolved || resolveAtomicCore(opts);
  if (!atomic.atomicCore) {
    return []; // 漏斗没生效（门关 / agent profile / 问候轮）→ 无漏斗性 withhold
  }
  const deny = new Set(
    (opts._agentContext && Array.isArray(opts._agentContext.disallowedTools)
      ? opts._agentContext.disallowedTools
      : []
    ).map((n) => String(n))
  );
  const _norm = (n) =>
    String(n || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, '');
  // 在线集合：kept defs 的名字 + 它们的别名（归一化后）
  const keptNorms = new Set();
  try {
    const registry = require('../../tools/index');
    const all = registry.getAll();
    const byName = new Map(all);
    for (const d of keptDefs) {
      const name = d && (d.name || (d.function && d.function.name));
      if (name) keptNorms.add(_norm(name));
      const tool = byName.get(name);
      if (tool && Array.isArray(tool.aliases)) {
        for (const a of tool.aliases) keptNorms.add(_norm(a));
      }
    }
    const out = [];
    for (const [name, tool] of all) {
      if (keptNorms.has(_norm(name))) continue;
      if (deny.has(name)) continue;
      // 别名命中任一在线工具 → 不算 withhold
      if (Array.isArray(tool.aliases) && tool.aliases.some((a) => keptNorms.has(_norm(a)))) {
        continue;
      }
      out.push({ name: String(name) });
    }
    return out;
  } catch {
    return []; /* fail-soft: 注册表不可用 → 不补存根，本地 toolSearch 仍是恢复通道 */
  }
}

/**
 * 线材适配（名字长度 / 数量 / schema 体积）。fail-soft：任何异常都回退原 kept，
 * 因为「工具名太长」最多让请求被拒，「工具表没了」会让模型完全无法行动。
 */
function _fitWireTools(kept, opts, resolved) {
  if (!Array.isArray(kept) || kept.length === 0) return { kept, dropped: [] };
  try {
    const { fitToolDefs } = require('./toolWireFit');
    const r = fitToolDefs(kept, {
      apiFormat: opts._apiFormat || opts.apiFormat,
      isCore: resolved.atomicCore ? isAlwaysOnCore : isWeakCoreTool,
    });
    return { kept: r.defs, dropped: r.dropped };
  } catch {
    return { kept, dropped: [] };
  }
}

/**
 * 治理链本体：问候轮清零 / 原子核心集 / agent profile / deny / 弱模型 curated /
 * 轻量 curated。**不含**预算裁剪——那一步在 computeToolSurface 里做，因为它要同时
 * 交出 dropped 清单。内部依赖注册表/toolProfile 失败时抛给调用方（由 aiMessageBuilder
 * 记 authz 账本）。
 */
function _computeGovernedDefs(opts = {}, resolved) {
  const { lightNameFilter } = resolveLightCuration(opts);
  const atomic = resolved || resolveAtomicCore(opts);
  // 两个名字过滤器互不重叠地叠：轻量轮更窄（16 个），命中时它说了算；
  // 否则用原子核心集。两者都无 → 今日全量行为。
  const nameFilter = lightNameFilter || atomic.nameFilter;
  if (isGreetingNoTools(opts)) {
    return undefined;
  }
  const { getToolDefinitions } = require('../toolCalling');
  let toolDefs = getToolDefinitions(nameFilter ? { nameFilter } : {});
  if (process.env.KHY_DEBUG_TOOLS === '1') {
    console.error(
      `[DEBUG-PROFILE] BEFORE filter: ${toolDefs.length} defs, CU=${toolDefs.some((t) => (t.name || t.function?.name) === 'ComputerUse')}, DC=${toolDefs.some((t) => (t.name || t.function?.name) === 'DesktopControl')}, toolFilter=${opts._agentContext?.toolFilter || '(none)'}, atomicCore=${atomic.atomicCore}, light=${!!lightNameFilter}`
    );
  }
  // Apply tool profile filter from agent context (e.g. 'explore' → read-only tools)
  if (opts._agentContext?.toolFilter) {
    const { filterToolsByProfile } = require('../../tools/toolProfile');
    const toolsMap = new Map(toolDefs.map((t) => [t.name || t.function?.name, t]));
    const filtered = filterToolsByProfile(toolsMap, opts._agentContext.toolFilter);
    const before = toolDefs.length;
    toolDefs = [...filtered.values()];
    const after = toolDefs.length;
    if (process.env.KHY_DEBUG_TOOLS === '1') {
      console.error(
        `[DEBUG-PROFILE] _gw profileFilter=${opts._agentContext.toolFilter} ${before}->${after}`
      );
      const cu = toolDefs.find((t) => (t.name || t.function?.name) === 'ComputerUse');
      const dc = toolDefs.find((t) => (t.name || t.function?.name) === 'DesktopControl');
      console.error(`[DEBUG-PROFILE] After filter: CU=${!!cu}, DC=${!!dc}`);
    }
  }
  // Apply disallowedTools denylist as secondary safety layer
  if (opts._agentContext?.disallowedTools?.length > 0) {
    const deny = new Set(opts._agentContext.disallowedTools);
    toolDefs = toolDefs.filter((t) => !deny.has(t.name) && !deny.has(t.function?.name));
  }

  // 弱模型按需裁剪(「工具按需调用,而非跳过」):实测缺原生工具调用(text)或小名弱模型
  // (flash/lite/mini…)拿 172 个工具会跑偏——脑补「系统修复任务」去读 tool_capability.json、
  // 绕开用户的问题。这里只保留**核心按需工具集**(搜索/读/写/改/搜索/命令/定位/提问/待办 +
  // mcp 视觉),其余 160+ 不再注入:需要时(如「附近有什么好玩的」)web_search 仍在、按需调用;
  // 简单问题没有可用工具诱导 → 模型直接作答。原生工具模型不受影响(全量注入)。
  // 门 KHY_WEAK_TOOL_CURATION(默认开);关 → 字节回退今日全量注入。
  try {
    if (!_gateOff('KHY_WEAK_TOOL_CURATION') && Array.isArray(toolDefs) && toolDefs.length > 0) {
      const {
        modelLacksReliableToolCalling,
      } = require('../gateway/modelToolingCapability');
      let measured = null;
      try {
        measured = require('../gateway/toolCapabilityStore').getVerdict(opts.preferredModel || '');
      } catch {
        /* store 不可用 → 走名字启发 */
      }
      if (modelLacksReliableToolCalling(opts.preferredModel || '', { measured })) {
        toolDefs = toolDefs.filter((t) => isWeakCoreTool(t.name || (t.function && t.function.name)));
      }
    }
  } catch {
    /* fail-soft: 裁剪失败 → 全量注入(今日行为) */
  }

  // 轻量对话裁剪(「简单打个招呼不该做一堆无用的事」)。与上面的弱模型裁剪同理,但触发条件
  // 是**本轮输入**而非模型能力:招呼/笑话/自我介绍这类轻量turn(scale=small 且命中
  // _isLightweightConversationInput)注入 160 个工具纯属浪费——省 ~45k token/轮,并让
  // 模型不被一屏工具表诱导去「找活干」。工具循环的后续轮(_isFollowUp)不裁剪:那时模型
  // 已经在用工具,砍掉会截断正在进行的工作。门 KHY_LIGHT_TOOL_CURATION(默认开)。
  try {
    const { lightCurate, lightNoMutatingOn } = resolveLightCuration(opts);
    if (lightCurate && Array.isArray(toolDefs) && toolDefs.length > 0) {
      toolDefs = toolDefs.filter((t) => {
        const n = t.name || (t.function && t.function.name);
        return isLightweightConversationTool(n) && (!lightNoMutatingOn || isNonMutatingLightTool(n));
      });
    }
  } catch {
    /* fail-soft: 裁剪失败 → 全量注入 */
  }

  return toolDefs;
}

/**
 * 从工具定义数组取名字集合——**提示词侧的唯一输入**。
 * wire 与提示词因此永远描述同一批工具。
 *
 * @param {Array<object>|undefined} toolDefs
 * @returns {string[]} 空数组表示「本轮无工具」（提示词不得广告任何工具）。
 */
function effectiveToolNames(toolDefs) {
  if (!Array.isArray(toolDefs)) return [];
  const out = [];
  for (const t of toolDefs) {
    const n = t && (t.name || (t.function && t.function.name));
    if (n) out.push(String(n));
  }
  return out;
}

/**
 * 本轮**未上线**的工具全集（名 → 工具对象），供召回段广告用。
 *
 * 为什么需要它（2026-11-25 实测发现的洞）：核心集漏斗把 ~200 裁到 42，但召回段
 * (`deferredRecallIndex` 的 `# Additional Tools`) 的来源是 `registry.getDeferredTools()`
 * —— 那只有 **41 个** `shouldDefer: true` 的工具。剩下约 110 个既不在 wire 上、也不在
 * 任何召回面里：没有名字、没有召回词，模型连"还有这些能力"都不知道。功能上 toolSearch
 * 仍搜得到（它扫 `getAll()`），但模型无从猜起 —— 相对改动前"200 个 schema 全在场"是
 * 一次实打实的能力倒退。
 *
 * 更要紧的是：工具分级段明写了「第 3 级领域工具按族分组列在 `# Additional Tools` 段」。
 * 只列 41 个，这句话就是假的 —— 正是本模块头部注释记载的「提示词承诺线上没有的东西」
 * 那类病。所以这里补的不是优化，是兑现自己刚写下的承诺。
 *
 * 门关/无漏斗时返 null：调用方回退到既有的 `getDeferredTools()` 口径，逐字节不变。
 * 已 reveal 的不列（它们已在 wire 上）。
 *
 * @param {object} [opts] 与 computeToolSurface 同一份 opts
 * @returns {{names:string[], tools:Map<string,object>}|null}
 */
function getWithheldToolSurface(opts = {}) {
  let resolved;
  try {
    resolved = resolveAtomicCore(opts);
  } catch {
    return null;
  }
  if (!resolved.atomicCore) {
    return null;
  }
  try {
    const registry = require('../../tools/index');
    const all = registry.getAll();
    if (!all || typeof all.values !== 'function') {
      return null;
    }
    const kept = new Set();
    try {
      const surface = computeToolSurface(opts);
      for (const d of Array.isArray(surface.kept) ? surface.kept : []) {
        const n = d && (d.name || (d.function && d.function.name));
        if (n) kept.add(n);
      }
    } catch {
      /* 取不到 wire 实况就只按核心集算 —— 宁可多广告，不可少广告 */
    }
    const revealed =
      typeof registry.getRevealedDeferred === 'function' ? registry.getRevealedDeferred() : new Set();

    // 已上线工具声明过的**别名**（归一化）。方向很重要：要查的是「本工具是不是某个已上线
    // 工具的别名」，不是「本工具的别名里有没有已上线的」。后者会把 editFile/readFile/
    // writeFile 漏掉——它们是 Edit/Read/Write 的别名，自己的别名表里并没有 Edit。
    // 漏掉的后果：召回段把这三个广告成「可用但未加载」，而它们其实随 Edit/Read/Write
    // 已经在场、可直接调用。2026-11-25 check-core-derivation 的 recall-leak 门抓出来的。
    const _normName = (n) =>
      String(n || '')
        .trim()
        .toLowerCase()
        .replace(/_/g, '');
    const keptAliasNorms = new Set();
    for (const keptName of kept) {
      const t = all.get(keptName);
      if (t && Array.isArray(t.aliases)) {
        for (const a of t.aliases) keptAliasNorms.add(_normName(a));
      }
    }

    const names = [];
    const tools = new Map();
    const seen = new Set();
    for (const [name, tool] of all) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      if (kept.has(name) || revealed.has(name)) continue;
      // 本工具是某个已上线工具的别名 → 它其实在场（只是不单列），不算未上线
      if (keptAliasNorms.has(_normName(name))) continue;
      // 反向再查一次：本工具的别名里若有已上线的，同理
      if (Array.isArray(tool.aliases)) {
        const hit = tool.aliases.some((a) => kept.has(a) || revealed.has(a));
        if (hit) continue;
      }
      names.push(name);
      tools.set(name, tool);
    }
    return { names, tools };
  } catch {
    return null;
  }
}

module.exports = {
  isWeakCoreTool,
  isAlwaysOnCore,
  isLightweightConversationTool,
  isNonMutatingLightTool,
  resolveLightCuration,
  resolveAtomicCore,
  getWithheldToolSurface,
  isGreetingNoTools,
  computeEffectiveToolDefs,
  computeToolSurface,
  effectiveToolNames,
};
