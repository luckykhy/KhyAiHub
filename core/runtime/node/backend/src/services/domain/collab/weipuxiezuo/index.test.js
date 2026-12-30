'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["VALID_MODES","analyze","buildRewriteBrief","constraints","detector","renderScoreReport","rules","scorer"]);
  assert.equal(typeof mod["VALID_MODES"], 'object');
  assert.equal(typeof mod["analyze"], 'function');
  assert.equal(mod["analyze"].length, 1);
  assert.equal(typeof mod["buildRewriteBrief"], 'function');
  assert.equal(mod["buildRewriteBrief"].length, 3);
  assert.equal(typeof mod["constraints"], 'object');
  assert.equal(typeof mod["detector"], 'object');
  assert.equal(typeof mod["renderScoreReport"], 'function');
  assert.equal(mod["renderScoreReport"].length, 1);
  assert.equal(typeof mod["rules"], 'object');
  assert.equal(typeof mod["scorer"], 'object');
});
