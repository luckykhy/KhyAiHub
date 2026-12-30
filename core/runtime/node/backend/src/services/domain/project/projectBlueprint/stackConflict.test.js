'use strict';

// 契约测试：stackConflict.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('stackConflict：可加载且导出面稳定', () => {
  const mod = require('./stackConflict');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_classifyDb","detectStackConflict","stackConflictEnabled"]);
  assert.equal(typeof mod["_classifyDb"], 'function');
  assert.equal(mod["_classifyDb"].length, 1);
  assert.equal(typeof mod["detectStackConflict"], 'function');
  assert.equal(mod["detectStackConflict"].length, 3);
  assert.equal(typeof mod["stackConflictEnabled"], 'function');
  assert.equal(mod["stackConflictEnabled"].length, 1);
});
