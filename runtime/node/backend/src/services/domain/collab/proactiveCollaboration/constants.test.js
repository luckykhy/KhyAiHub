'use strict';

// 契约测试：constants.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('constants：可加载且导出面稳定', () => {
  const mod = require('./constants');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["DEFAULT_ROLE","LIMITS","PARALLEL_MARKERS","ROLE_SIGNALS","envInt","envRatio"]);
  assert.equal(typeof mod["DEFAULT_ROLE"], 'string');
  assert.equal(typeof mod["LIMITS"], 'object');
  assert.equal(typeof mod["PARALLEL_MARKERS"], 'object');
  assert.equal(typeof mod["ROLE_SIGNALS"], 'object');
  assert.equal(typeof mod["envInt"], 'function');
  assert.equal(mod["envInt"].length, 4);
  assert.equal(typeof mod["envRatio"], 'function');
  assert.equal(mod["envRatio"].length, 2);
});
