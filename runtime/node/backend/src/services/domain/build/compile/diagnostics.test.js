'use strict';

// 契约测试：diagnostics.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('diagnostics：可加载且导出面稳定', () => {
  const mod = require('./diagnostics');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_int","parseDiagnostics"]);
  assert.equal(typeof mod["_int"], 'function');
  assert.equal(mod["_int"].length, 1);
  assert.equal(typeof mod["parseDiagnostics"], 'function');
  assert.equal(mod["parseDiagnostics"].length, 2);
});
