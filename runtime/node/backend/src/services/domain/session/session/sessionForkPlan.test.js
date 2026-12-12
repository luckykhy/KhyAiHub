'use strict';

// 契约测试：sessionForkPlan.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('sessionForkPlan：可加载且导出面稳定', () => {
  const mod = require('./sessionForkPlan');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_DEFAULT_FORK_TITLE","_FORK_SUFFIX","_MAX_TITLE_LEN","buildForkState","deriveForkTitle","isEnabled","parseForkArgs"]);
  assert.equal(typeof mod["_DEFAULT_FORK_TITLE"], 'string');
  assert.equal(typeof mod["_FORK_SUFFIX"], 'string');
  assert.equal(typeof mod["_MAX_TITLE_LEN"], 'number');
  assert.equal(typeof mod["buildForkState"], 'function');
  assert.equal(mod["buildForkState"].length, 1);
  assert.equal(typeof mod["deriveForkTitle"], 'function');
  assert.equal(mod["deriveForkTitle"].length, 2);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["parseForkArgs"], 'function');
  assert.equal(mod["parseForkArgs"].length, 1);
});
