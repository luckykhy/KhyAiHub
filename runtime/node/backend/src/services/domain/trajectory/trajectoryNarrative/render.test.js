'use strict';

// 契约测试：render.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('render：可加载且导出面稳定', () => {
  const mod = require('./render');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_fmtClock","renderNarrative"]);
  assert.equal(typeof mod["_fmtClock"], 'function');
  assert.equal(mod["_fmtClock"].length, 1);
  assert.equal(typeof mod["renderNarrative"], 'function');
  assert.equal(mod["renderNarrative"].length, 1);
});
