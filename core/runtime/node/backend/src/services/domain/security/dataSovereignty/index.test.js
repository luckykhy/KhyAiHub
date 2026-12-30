'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["ALL_TIERS","ConflictQuencher","DataSovereignty","DataSovereigntyGateway","ERR_SOVEREIGNTY_CONFLICT","GHOST_MIN_RANK","GhostPollutionError","GhostValueAnnotator","QUENCH_KIND","SOURCE_TIER","SovereigntyConflictError","TIER","TIER_LABEL","TIER_RANK","isGhostable","isHigherAuthority","isTier","labelOf","rankOf","tierOf"]);
  assert.equal(typeof mod["ALL_TIERS"], 'object');
  assert.equal(Object.isFrozen(mod["ALL_TIERS"]), true);
  assert.equal(typeof mod["ConflictQuencher"], 'function');
  assert.equal(mod["ConflictQuencher"].length, 0);
  assert.equal(typeof mod["DataSovereignty"], 'function');
  assert.equal(mod["DataSovereignty"].length, 0);
  assert.equal(typeof mod["DataSovereigntyGateway"], 'function');
  assert.equal(mod["DataSovereigntyGateway"].length, 0);
  assert.equal(typeof mod["ERR_SOVEREIGNTY_CONFLICT"], 'string');
  assert.equal(typeof mod["GHOST_MIN_RANK"], 'number');
  assert.equal(typeof mod["GhostPollutionError"], 'function');
  assert.equal(mod["GhostPollutionError"].length, 1);
  assert.equal(typeof mod["GhostValueAnnotator"], 'function');
  assert.equal(mod["GhostValueAnnotator"].length, 0);
  assert.equal(typeof mod["QUENCH_KIND"], 'object');
  assert.equal(Object.isFrozen(mod["QUENCH_KIND"]), true);
  assert.equal(typeof mod["SOURCE_TIER"], 'object');
  assert.equal(Object.isFrozen(mod["SOURCE_TIER"]), true);
  assert.equal(typeof mod["SovereigntyConflictError"], 'function');
  assert.equal(mod["SovereigntyConflictError"].length, 1);
  assert.equal(typeof mod["TIER"], 'object');
  assert.equal(Object.isFrozen(mod["TIER"]), true);
  assert.equal(typeof mod["TIER_LABEL"], 'object');
  assert.equal(Object.isFrozen(mod["TIER_LABEL"]), true);
  assert.equal(typeof mod["TIER_RANK"], 'object');
  assert.equal(Object.isFrozen(mod["TIER_RANK"]), true);
  assert.equal(typeof mod["isGhostable"], 'function');
  assert.equal(mod["isGhostable"].length, 1);
  assert.equal(typeof mod["isHigherAuthority"], 'function');
  assert.equal(mod["isHigherAuthority"].length, 2);
  assert.equal(typeof mod["isTier"], 'function');
  assert.equal(mod["isTier"].length, 1);
  assert.equal(typeof mod["labelOf"], 'function');
  assert.equal(mod["labelOf"].length, 1);
  assert.equal(typeof mod["rankOf"], 'function');
  assert.equal(mod["rankOf"].length, 1);
  assert.equal(typeof mod["tierOf"], 'function');
  assert.equal(mod["tierOf"].length, 1);
});
