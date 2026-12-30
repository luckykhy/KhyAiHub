'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["catalog","concept","listAll","match","milestone","plan","planner","renderPlanReport","scaffold","verify"]);
  assert.equal(typeof mod["catalog"], 'object');
  assert.equal(typeof mod["concept"], 'function');
  assert.equal(mod["concept"].length, 1);
  assert.equal(typeof mod["listAll"], 'function');
  assert.equal(mod["listAll"].length, 0);
  assert.equal(typeof mod["match"], 'function');
  assert.equal(mod["match"].length, 1);
  assert.equal(typeof mod["milestone"], 'function');
  assert.equal(mod["milestone"].length, 2);
  assert.equal(typeof mod["plan"], 'function');
  assert.equal(mod["plan"].length, 1);
  assert.equal(typeof mod["planner"], 'object');
  assert.equal(typeof mod["renderPlanReport"], 'function');
  assert.equal(mod["renderPlanReport"].length, 1);
  assert.equal(typeof mod["scaffold"], 'function');
  assert.equal(mod["scaffold"].length, 1);
  assert.equal(typeof mod["verify"], 'function');
  assert.equal(mod["verify"].length, 1);
});
