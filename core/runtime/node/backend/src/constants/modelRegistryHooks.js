'use strict';

/**
 * modelRegistryHooks.js — D3 侧零 IO 钩子（依赖倒置的 D3 一半）。
 *
 * 为什么需要它：`src/constants/modelContextWindows.js` 与 `src/constants/prompts.js`
 * 都在 D3（DOMAIN-DEPS.json:91-94 roots = src/utils + src/constants），而
 * `src/services/modelRegistry/` 在 D1。D3→D1 的相对 require 是 d3-purity 禁止边，
 * 而 domain-direction 今天 210 > 基线 199、门禁明文「只允许下降」——**加一条边就红**。
 *
 * 解法是仓内已有逐字先例的依赖倒置：
 *   · D1 装配入口 `src/services/management/index.js:1-4`——「D1 assembly entry …
 *     bound here so the D2 resource module holds no require into D1」；
 *   · D2/D3 侧 `…/customProviders.resource.js:17-38`——`let _x = null` + `bind()` +
 *     未绑定抛具体错误。
 * 本文件是那两者的 D3 版本：只放 `let _registry = null` + `bind()` + 取值函数，
 * **零 IO、零 require（连 dataHome 都不 require）**，所以它自身进不了任何环，
 * domain-direction 一个字节都不涨。
 *
 * 装配点在 `src/services/modelRegistry/index.js`（D1）启动时调 `bind()`；
 * 未绑定 → 各取值函数抛具体错误（不静默返 null——静默返值会让「忘了装配」
 * 表现成「库里没这条」，排障方向整个跑偏）。
 *
 * 契约：零 IO、绝不抛（除未绑定的显式 throw）、可单测。
 */

/** @type {object|null} modelRegistry facade（D1 装配时注入）。 */
let _registry = null;

/** @type {boolean} 是否已装配。 */
function isBound() {
  return !!_registry;
}

/**
 * 装配。由 D1 装配入口在启动时调用一次；重复调用以最后一次为准（幂等覆盖）。
 * @param {object} registry modelRegistry facade
 */
function bind(registry) {
  _registry = registry && typeof registry === 'object' ? registry : null;
}

/** 未绑定时的统一错误。信息要能让人知道该去哪儿装配，而不是只说「未绑定」。 */
function _requireBound() {
  if (!_registry) {
    throw new Error(
      'modelRegistryHooks 未装配：请经 D1 装配入口 services/modelRegistry/index.js 调用 bind()，' +
        '勿在 D3（utils/ 或 constants/）里直接 require services/modelRegistry——那是 d3-purity 禁止边'
    );
  }
  return _registry;
}

// ── 取值函数（D3 消费方只调这些）──────────────────────────────────────────
// 每个函数都是「拿已解析好的值」，不在 D3 侧做任何优先级判断——
// 优先级链（env > customProviderRegistry > DB > snapshot）在 D1 的 resolver 里组装。

/** 已解析的默认模型绑定映射（scope → { bindingKey: modelId }）。 */
function defaultBindingMap(scope) {
  return _requireBound().resolveDefaultBindingMap(scope);
}

/** 已解析的上下文窗口 exact 映射（小写 id → 窗口）。 */
function contextWindowExact() {
  return _requireBound().resolveContextWindowExact();
}

/** 已解析的上下文窗口 prefix 行（**按 priority 升序，调用方不得再排序**）。 */
function contextWindowPrefixes() {
  return _requireBound().resolveContextWindowPrefixes();
}

/** 已解析的能力分析表（modelId → 四元组）。 */
function capabilityAnalysis() {
  return _requireBound().resolveCapabilityAnalysis();
}

/** 测试缝：清空装配。 */
function _resetForTest() {
  _registry = null;
}

module.exports = {
  bind,
  isBound,
  defaultBindingMap,
  contextWindowExact,
  contextWindowPrefixes,
  capabilityAnalysis,
  _resetForTest,
};
