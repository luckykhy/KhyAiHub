'use strict';

// 契约测试：polish.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('polish：可加载且导出面稳定', () => {
  const mod = require('./polish');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_validatePolish","maybePolish"]);
  assert.equal(typeof mod["_validatePolish"], 'function');
  assert.equal(mod["_validatePolish"].length, 2);
  assert.equal(typeof mod["maybePolish"], 'function');
  assert.equal(mod["maybePolish"].length, 1);
});
