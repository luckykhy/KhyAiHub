'use strict';

/**
 * coreDerivation.js — 常驻工具集的「受治理派生」单一真源（纯叶子）。
 *
 * ## 为什么是"受治理"而不是一个算法
 *
 * 2026-11-25 用三个独立范式各设计过一个选集算法（价值密度 knapsack / 风险分层 /
 * 选择熵最小化），并各自派一个怀疑者去 live registry 上**实现**它。三个全被驳倒，
 * 死因各不相同但有一个共同根：**这个仓里不存在可计算的"必要性"信号**。
 *
 *   - 使用遥测不是运行时输入（`cli/toolExecutionStats.js` 的 buildToolUsage 是
 *     fire-and-forget 叶子；`toolMetricsAggregator` 在进程内；audit.jsonl 有成本、
 *     确定性、轮转、且自述"证据而非控制流"四重问题）。
 *   - `risk` 与"是否常驻"实测**负相关**：今天的核心集带着 risk:'critical' 的 bash，
 *     却排除 40+ 个 risk:'safe' 的领域工具。拿 risk 排序会选出恰好错误的集合。
 *   - `category` 分不出常用与领域：`system` 一类 59 个，从 toolSearch 到 DesktopControl。
 *   - 所谓"5 方 profile 共识"是 1 票重复（explore ⊂ minimal）加一个 extends 层级，
 *     它给 Write 和 Edit 打的是最低非零档。
 *
 * 三个设计的死法也值得记：knapsack 的前缀就吃光自设预算所以背包从不运行；风险分层的目标
 * 函数没有奖励项、严格单调，贪心一个都不收，输出 4 个工具的面（连读文件都不会）；熵最小化
 * 的验收测试在自己写的门槛上只有 0.512 召回。
 *
 * 所以正确的形态是把集合拆成两半：
 *
 *   **Tier A · 机械前缀（可计算）** = toolSearch ∪ {alwaysLoad} ∪ META_TOOLS ∪ 守卫耦合名。
 *     每一项都是仓库**自己已经声明过**的语义，不是新发明的排序键。派生它不需要判断。
 *   **H · 人工尾部（明确承认是人工）** = atomic profile 减 Tier A。没有可计算的必要性
 *     先验，所以这里不打分、不排序、不假装有密度——每个成员带实测 token 成本和一句
 *     理由，一张可审的表。人头这块是设计选择，不是算法输出。
 *
 * 这不是投降，是把"哪里是机械、哪里是判断"这条线画出来。混淆两者的代价我们刚量过：
 *      Tier A 27 defs / 14,791 token —— 装得下 128K 的 15,728 预算
 *      人工尾部 24 名 /  5,876 token —— 加上就超 12%（64K 窗口超 26%）
 * 超预算不是错，但必须是**显意的**（见 effectiveToolSurface.isAlwaysOnCore 的注释），
 * 不能悄悄发生。
 *
 * ## 契约
 *
 * 纯叶子：零 require 循环、零 IO（不碰 fs/网络/子进程）、零 Date/Math.random、
 * **绝不调 `isEnabled()`**——`isGitRepo` 内部读 `Date.now()` 带 10s TTL
 * （`_baseTool.js:175-226`），一碰确定性直接没了。fail-soft 绝不抛。
 *
 * @module services/tool/coreDerivation
 */

const _norm = require('../../utils/trimLowerStripUnderscores');
const { GUARD_COUPLED_NAMES } = require('./guardCoupledTools');

/**
 * Tier A 判定用的**冻结 env**。
 *
 * 必须显式传，不能用默认的 `process.env`：`toolTierCatalog.isMetaTool` /
 * `classifyTier` 都默认读 `process.env.KHY_TOOL_TIER_CATALOG`。用默认值时，那个**无关的**
 * 门一关，前缀就静默少掉 WebFetch / bash / cmd / executeCode / Workflow / createTool ——
 * 选择熵设计的"确定性证明"正是这么翻的车（它断言"除一个门外不读 env"，实际读了两个）。
 */
const FROZEN_ENV = Object.freeze({});

/** 空结果（门关 / 坏输入时返回，调用方可安全解构）。 */
const EMPTY = Object.freeze({
  enabled: false,
  tierA: Object.freeze([]),
  tail: Object.freeze([]),
  names: Object.freeze([]),
  nameSet: null,
  contradictions: Object.freeze([]),
});

/**
 * 派生常驻集。
 *
 * @param {Map<string,object>} getAllMap  `registry.getAll()` 的返回值（要求是 Map）。
 *   用 Map 身份做 memo 键：`_toolsVersion` 不变时 getAll() 返回同一个 Map 对象
 *   （`tools/index.js:308-320`），注册表一变就是新对象 → 自动重算，无需手工失效。
 * @param {object} [opts]
 * @param {object} [opts.env]  只为读门控；Tier A 的判定一律用 FROZEN_ENV。
 * @returns {{enabled:boolean, tierA:string[], tail:string[], names:string[], nameSet:Set<string>|null, contradictions:Array}}
 */
function deriveAlwaysOnCore(getAllMap, opts = {}) {
  const env = (opts && opts.env) || process.env;

  // 门控在本叶子之外判（effectiveToolSurface 负责），这里只看拿到的注册表好不好用。
  if (!getAllMap || typeof getAllMap.values !== 'function') {
    return EMPTY;
  }

  const toolTierCatalog = _requireToolTierCatalog();
  if (!toolTierCatalog) {
    return EMPTY; // 真源不可用 → 不猜，让调用方回退
  }

  const toolProfile = _requireToolProfile();
  if (!toolProfile) {
    return EMPTY;
  }

  // ── STEP 2：先归并规范化组，再谈任何计价 ──────────────────────────────
  // 大小写/下划线孪生（Glob⇄glob）与已折叠冗余（readFile→Read）若不先归并，后面每一个
  // 计数都会虚高，而且"哪个代表上线"会退化成 readdirSync 的加载顺序。
  const byNorm = new Map();
  for (const [name, tool] of getAllMap) {
    const k = _norm(name);
    if (!k) continue;
    if (!byNorm.has(k)) byNorm.set(k, []);
    byNorm.get(k).push({ name, tool });
  }

  // ── STEP 4：Tier A ─ 规则强制前缀，豁免预算裁剪 ───────────────────────
  const tierASet = new Set();
  const contradictions = [];

  const addTierA = (name, reason) => {
    if (!name) return;
    // 只收注册表里真实存在的名字；规范化撞名时取字典序最小的原始名，保证确定性。
    const group = byNorm.get(_norm(name));
    if (!group || group.length === 0) return;
    const canonical = group.map((g) => g.name).sort()[0];
    tierASet.add(canonical);
    void reason;
  };

  addTierA('toolSearch', 'escape-hatch');
  for (const [name, tool] of getAllMap) {
    if (tool && tool.alwaysLoad) addTierA(name, 'alwaysLoad');
  }
  for (const n of toolTierCatalog.META_TOOLS) addTierA(n, 'meta');
  for (const n of GUARD_COUPLED_NAMES) addTierA(n, 'guard-coupled');

  // ── STEP 6：矛盾报告，绝不静默裁决 ────────────────────────────────────
  // alwaysLoad 说"永不 withhold"，shouldDefer 说"只按需"。同一个工具身上两个都有时，
  // 默认保留（alwaysLoad/META 是显式的永不 withhold 声明，且 `_filterDeferred` 本来就
  // 认 alwaysLoad），但必须打印出来让人裁决，不能默认吞掉。
  for (const name of tierASet) {
    const tool = getAllMap.get(name);
    if (tool && tool.shouldDefer && !tool.alwaysLoad) {
      contradictions.push({ name, kind: 'tierA-but-shouldDefer' });
    }
  }

  // ── STEP 7：H ── 人工尾部，profile 声明序（确定性且 diff 稳定）──────────
  const tail = [];
  const seen = new Set();
  for (const n of toolProfile.getProfileTools('atomic')) {
    const k = _norm(n);
    if (!k || seen.has(k)) continue;
    if (tierASet.has(n)) continue;
    // 规范化后若与某个 Tier A 成员同组，说明它是孪生/折叠名，不单列
    const group = byNorm.get(k);
    if (group && group.some((g) => tierASet.has(g.name))) continue;
    seen.add(k);
    tail.push(n);
  }

  const names = [...tierASet, ...tail].sort();
  return {
    enabled: true,
    tierA: [...tierASet].sort(),
    tail,
    names,
    nameSet: new Set(names),
    contradictions,
  };
}

function _requireToolTierCatalog() {
  try {
    return require('../toolTierCatalog');
  } catch {
    return null;
  }
}

function _requireToolProfile() {
  try {
    return require('../../tools/toolProfile');
  } catch {
    return null;
  }
}

/**
 * Tier A 的 memo（键 = getAll() 的 Map 身份）。
 *
 * 为什么需要：`isAlwaysOnCore` 会被 `trimToBudget` 对每个工具调一次，每次都重算 Tier A
 * 太浪费。为什么键是 Map 身份而不是一个模块级变量：模块级变量**没有失效机制**——
 * `effectiveToolSurface._atomicCoreNames` 正是这么写的，静态字面量时无害，一旦核心集
 * 变成动态派生它就会冻结首个值。用 Map 身份做键，注册表一变（`_toolsVersion` bump →
 * getAll() 返回新 Map）自动重算。
 */
const _tierAMemo = new WeakMap();

/**
 * 取（带 memo 的）Tier A 名集合。拿不到注册表 → null。
 * @param {Map<string,object>} getAllMap
 * @returns {Set<string>|null}
 */
function tierASet(getAllMap) {
  if (!getAllMap || typeof getAllMap.values !== 'function') return null;
  const hit = _tierAMemo.get(getAllMap);
  if (hit) return hit;
  const derived = deriveAlwaysOnCore(getAllMap, { env: {} });
  const set = derived.enabled ? new Set(derived.tierA) : null;
  if (set) _tierAMemo.set(getAllMap, set);
  return set;
}

module.exports = {
  deriveAlwaysOnCore,
  tierASet,
  FROZEN_ENV,
  EMPTY,
};
