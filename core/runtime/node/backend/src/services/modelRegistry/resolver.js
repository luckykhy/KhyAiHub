'use strict';

/**
 * modelRegistry/resolver.js — 优先级链的**唯一**组装点。
 *
 * 链（[DESIGN-ARCH-228] §2.6，自上而下，命中即停）：
 *   1. env                     运维逃生口，最高。registry 自身**永不写 env**
 *                              （不调 mergeJsonEnvVar / removeJsonEnvVarKey），
 *                              否则「代码拥有契约」这条线就糊了。
 *   2. customProviderRegistry  用户登记层（custom_providers.json 里的 defaultModel）。
 *   3. DB                      数据真源（本模块 8 张表）。
 *   4. bundled snapshot        新装 / DB 故障兜底（config/models/registry.snapshot.json）。
 *   5. 硬编码标量兜底          仅 context window 的 128000 一类，由消费方自己兜。
 *
 * 为什么优先级判断只能在这里：D3 消费方（constants/modelContextWindows.js 等）经钩子
 * 拿「已解析好的值」，它们看不到链——否则每个消费方各排一次优先级，就是本次迁移
 * 要消灭的那个「三处显示各自推导」。
 *
 * 契约：零 IO（不读文件、不读 env 之外的东西）、绝不抛、确定性。env 由调用方传入
 * （同 input 同 output），不读 process.env——避免并发请求互相污染。
 */

const snapshot = require('./snapshot');

/** env 里的 JSON 映射（如 GATEWAY_API_POOL_DEFAULT_MODEL_MAP）→ 对象；坏 JSON → {}。 */
function _envMap(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 合并两个映射，后者不覆盖前者已存在的键（前者优先级更高）。 */
function _mergePreferPrimary(primary, secondary) {
  const out = { ...(secondary || {}) };
  for (const [k, v] of Object.entries(primary || {})) {
    if (v != null && v !== '') out[k] = v;
  }
  return out;
}

/**
 * 解析默认模型绑定映射。
 *
 * @param {string} scope 'pool_default' | 'connectivity_probe' | …
 * @param {object} [opts]
 * @param {object} [opts.env] env 快照（缺省不读 env，即无 env 层）
 * @param {string} [opts.envMapKey] env 里承载该 scope 映射的键名
 *   （如 GATEWAY_API_POOL_DEFAULT_MODEL_MAP）。缺省 ⇒ 该 scope 无 env 层。
 * @param {object} [opts.userLayer] 用户登记层映射（customProviderRegistry）
 * @returns {Record<string,string>} bindingKey → modelId
 */
function resolveDefaultBindingMap(scope, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const env = o.env && typeof o.env === 'object' ? o.env : null;
  let result = {};

  // 4. snapshot 兜底（最底，先垫着）
  try {
    result = { ...(snapshot.defaultBindingMap(scope) || {}) };
  } catch {
    /* snapshot 不可用 → 空 */
  }

  // 3. DB 真源（覆盖 snapshot）
  try {
    const dbMap = require('./repos/defaultBinding').map(scope);
    if (dbMap && Object.keys(dbMap).length) {
      result = { ...result, ...dbMap };
    }
  } catch {
    /* 库不可用 → 保持 snapshot */
  }

  // 2. 用户登记层
  if (o.userLayer && typeof o.userLayer === 'object') {
    result = _mergePreferPrimary(o.userLayer, result);
  }

  // 1. env 逃生口
  if (env && o.envMapKey) {
    result = _mergePreferPrimary(_envMap(env[o.envMapKey]), result);
  }

  return result;
}

/** 解析上下文窗口 exact 映射。 */
function resolveContextWindowExact(opts = {}) {
  let result = {};
  try {
    result = { ...(snapshot.contextWindowExact() || {}) };
  } catch {
    /* noop */
  }
  try {
    const dbMap = require('./repos/contextWindow').exactMap();
    if (dbMap && Object.keys(dbMap).length) {
      result = { ...result, ...dbMap };
    }
  } catch {
    /* noop */
  }
  // env 层由消费方自己处理（KHY_MODEL_CONTEXT_WINDOW_MAP 的形态是消费侧契约），
  // 这里不抢——否则同一个 env 键有两处解析，必漂。
  return result;
}

/**
 * 解析上下文窗口 prefix 行。**按 priority 升序，调用方不得再排序。**
 * DB 行与 snapshot 行合并时按 match_key 去重，DB 优先；合并后仍按 priority 升序。
 */
function resolveContextWindowPrefixes() {
  let rows = [];
  try {
    rows = (snapshot.contextWindowPrefixes() || []).slice();
  } catch {
    /* noop */
  }
  try {
    const dbRows = require('./repos/contextWindow').prefixRows() || [];
    if (dbRows.length) {
      const byKey = new Map(rows.map((r) => [r.matchKey, r]));
      for (const r of dbRows) byKey.set(r.matchKey, r);
      rows = [...byKey.values()];
    }
  } catch {
    /* noop */
  }
  // 稳定排序：priority 升序；同 priority 按 matchKey，保证确定性（多进程/多次调用同结果）。
  rows.sort((a, b) => {
    const d = (a.priority || 0) - (b.priority || 0);
    return d !== 0 ? d : a.matchKey < b.matchKey ? -1 : a.matchKey > b.matchKey ? 1 : 0;
  });
  return rows;
}

/** 解析能力分析表。 */
function resolveCapabilityAnalysis() {
  let result = {};
  try {
    result = { ...(snapshot.capabilityAnalysis() || {}) };
  } catch {
    /* noop */
  }
  try {
    const dbMap = require('./repos/capability').analysisMap();
    if (dbMap && Object.keys(dbMap).length) {
      result = { ...result, ...dbMap };
    }
  } catch {
    /* noop */
  }
  return result;
}

module.exports = {
  resolveDefaultBindingMap,
  resolveContextWindowExact,
  resolveContextWindowPrefixes,
  resolveCapabilityAnalysis,
};
