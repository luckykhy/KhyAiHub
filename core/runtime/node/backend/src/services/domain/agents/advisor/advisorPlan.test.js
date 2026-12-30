'use strict';

// 契约测试：advisorPlan.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('advisorPlan：可加载且导出面稳定', () => {
  const mod = require('./advisorPlan');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["buildHelpText","buildRecommendText","buildRecommendation","buildStatusText","buildUnknownText","isEnabled","parseAdvisorArgs"]);
  assert.equal(typeof mod["buildHelpText"], 'function');
  assert.equal(mod["buildHelpText"].length, 0);
  assert.equal(typeof mod["buildRecommendText"], 'function');
  assert.equal(mod["buildRecommendText"].length, 1);
  assert.equal(typeof mod["buildRecommendation"], 'function');
  assert.equal(mod["buildRecommendation"].length, 1);
  assert.equal(typeof mod["buildStatusText"], 'function');
  assert.equal(mod["buildStatusText"].length, 1);
  assert.equal(typeof mod["buildUnknownText"], 'function');
  assert.equal(mod["buildUnknownText"].length, 0);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["parseAdvisorArgs"], 'function');
  assert.equal(mod["parseAdvisorArgs"].length, 1);
});
