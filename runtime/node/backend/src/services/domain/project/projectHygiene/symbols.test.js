'use strict';

// 契约测试：symbols.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('symbols：可加载且导出面稳定', () => {
  const mod = require('./symbols');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["CODE_EXTS","extOf","extractSymbols","symbolOverlap"]);
  assert.equal(typeof mod["CODE_EXTS"], 'object');
  assert.equal(typeof mod["extOf"], 'function');
  assert.equal(mod["extOf"].length, 1);
  assert.equal(typeof mod["extractSymbols"], 'function');
  assert.equal(mod["extractSymbols"].length, 1);
  assert.equal(typeof mod["symbolOverlap"], 'function');
  assert.equal(mod["symbolOverlap"].length, 2);
});
