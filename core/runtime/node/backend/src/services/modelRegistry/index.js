'use strict';

/**
 * modelRegistry/index.js — facade。**消费方只 require 这一个文件。**
 *
 * 这是「代码与数据关注点分离」的落点：消费方永远看不到表名、列名、SQL 或 db.prepare。
 * 边界由机器守卫钉死（core/scripts/ci/check-model-registry-boundary.js，Phase 2b）：
 * 白名单外的文件出现 db.prepare / CREATE TABLE / FROM model_ 即红。
 * 在本 phase（2a）该守卫还没建，故此文件自述边界，Phase 2b 补机器闸。
 *
 * D3 侧的消费方（constants/modelContextWindows.js、constants/prompts.js）**不直接
 * require 本文件**——那会是 D3→D1 的禁止边（domain-direction 今天 202>199 无余量）。
 * 它们经 Phase 2b 的零 IO 钩子 `constants/modelRegistryHooks.js` + bind 注入取值，
 * 仓内先例：src/services/management/index.js:1-4 的「D1 assembly entry + bind」。
 *
 * 优先级链（env > customProviderRegistry > DB > bundled snapshot）在 Phase 2b 的
 * resolver 里组装；本 phase 只有 IO，所以这里**不做优先级判断**，只把 DB 这一层
 * 原样交出去。宁可现在少一层，也不要在这里预埋一个猜错的优先级。
 *
 * 契约：绝不抛。库不可用 → 各读函数返空（空映射/空数组/null），由调用方走下一优先级。
 */

const schema = require('./schema');
const db = require('./db');
const migrate = require('./migrate');
const resolver = require('./resolver');

// D3 钩子装配：constants/modelRegistryHooks.js 是零 IO 的 bind 接收端，
// 在这里（D1 装配点）把 resolver 交给它，D3 消费方就能经钩子取值而不产生
// D3→D1 的 require 边。仓内先例：services/management/index.js:1-4。
// 绝不在 require 期做 IO —— 冷启动路径上本模块可能被 require 但不使用。
let _hookBound = false;
function _bindHook() {
  if (_hookBound) return;
  try {
    require('../../constants/modelRegistryHooks').bind({
      resolveDefaultBindingMap: resolver.resolveDefaultBindingMap,
      resolveContextWindowExact: resolver.resolveContextWindowExact,
      resolveContextWindowPrefixes: resolver.resolveContextWindowPrefixes,
      resolveCapabilityAnalysis: resolver.resolveCapabilityAnalysis,
    });
    _hookBound = true;
  } catch {
    /* 钩子不可用 → D3 消费方会在取值时拿到显式错误，不静默 */
  }
}

const repos = {
  meta: require('./repos/meta'),
  catalog: require('./repos/catalog'),
  defaultBinding: require('./repos/defaultBinding'),
  contextWindow: require('./repos/contextWindow'),
  capability: require('./repos/capability'),
  retirement: require('./repos/retirement'),
  freeChannel: require('./repos/freeChannel'),
};

/**
 * 确保库已建表。幂等；不可用 → false（调用方据此走 snapshot 兜底）。
 * 不做任何播种——播种是一次性导入器（Phase 3a）的职责，混进这里会让
 * 「打开库」隐含写一大堆行，测试与首启都变重。
 */
function ensureReady() {
  const handle = db.getDb();
  if (!handle) return false;
  const r = migrate.ensureSchema(handle);
  if (!r.ok) return false;
  _bindHook();
  return true;
}

/** 库是否可用（已建表）。 */
function isReady() {
  return db.isAvailable() && migrate.readSchemaVersion(db.getDb()) === schema.SCHEMA_VERSION;
}

/** 关库（shutdown hook 已挂，这里供显式调用与测试）。 */
function close() {
  db.shutdown();
}

/** 诊断一句话：库里到底导没导过。 */
function status() {
  const handle = db.getDb();
  if (!handle) {
    return { available: false, schemaVersion: 0, tables: {}, rows: {} };
  }
  const version = migrate.readSchemaVersion(handle);
  const rows = {};
  for (const t of schema.TABLES) {
    if (t === 'model_registry_meta') continue;
    try {
      rows[t] = handle.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    } catch {
      rows[t] = 0;
    }
  }
  return { available: true, schemaVersion: version, tables: schema.TABLES.slice(), rows };
}

module.exports = {
  // 生命周期
  ensureReady,
  isReady,
  close,
  status,
  // 优先级链唯一组装点（D3 经钩子拿这些的已解析结果）
  resolver,
  // 数据层（按表）
  repos,
  // 纯数据（DDL/契约/词表）——给导入器与守卫用，不给业务消费方用
  schema,
  // 测试缝
  _db: db,
  _migrate: migrate,
  _bindHook,
};
