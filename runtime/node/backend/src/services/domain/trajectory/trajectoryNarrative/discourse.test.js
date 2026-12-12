'use strict';

// 契约测试：discourse.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('discourse：可加载且导出面稳定', () => {
  const mod = require('./discourse');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_fmtDuration","_isWriteTool","_verb","buildNarrative"]);
  assert.equal(typeof mod["_fmtDuration"], 'function');
  assert.equal(mod["_fmtDuration"].length, 1);
  assert.equal(typeof mod["_isWriteTool"], 'function');
  assert.equal(mod["_isWriteTool"].length, 1);
  assert.equal(typeof mod["_verb"], 'function');
  assert.equal(mod["_verb"].length, 1);
  assert.equal(typeof mod["buildNarrative"], 'function');
  assert.equal(mod["buildNarrative"].length, 1);
});
