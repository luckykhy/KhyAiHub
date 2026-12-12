'use strict';

// 契约测试：dataSovereigntyGateway.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('dataSovereigntyGateway：可加载且导出面稳定', () => {
  const mod = require('./dataSovereigntyGateway');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["DataSovereigntyGateway","SovereigntyConflictError","TIER"]);
  assert.equal(typeof mod["DataSovereigntyGateway"], 'function');
  assert.equal(mod["DataSovereigntyGateway"].length, 0);
  assert.equal(typeof mod["SovereigntyConflictError"], 'function');
  assert.equal(mod["SovereigntyConflictError"].length, 1);
  assert.equal(typeof mod["TIER"], 'object');
  assert.equal(Object.isFrozen(mod["TIER"]), true);
});
