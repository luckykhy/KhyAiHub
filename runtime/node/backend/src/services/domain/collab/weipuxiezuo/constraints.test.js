'use strict';

// 契约测试：constraints.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('constraints：可加载且导出面稳定', () => {
  const mod = require('./constraints');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["check"]);
  assert.equal(typeof mod["check"], 'function');
  assert.equal(mod["check"].length, 1);
});
