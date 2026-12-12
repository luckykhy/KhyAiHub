'use strict';

// 契约测试：autofixPrPlan.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('autofixPrPlan：可加载且导出面稳定', () => {
  const mod = require('./autofixPrPlan');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["buildCiStatusText","buildHelpText","buildOutcomeText","buildPlanText","buildStopText","buildUnknownText","decideFixPlan","isEnabled","parseAutofixArgs"]);
  assert.equal(typeof mod["buildCiStatusText"], 'function');
  assert.equal(mod["buildCiStatusText"].length, 2);
  assert.equal(typeof mod["buildHelpText"], 'function');
  assert.equal(mod["buildHelpText"].length, 0);
  assert.equal(typeof mod["buildOutcomeText"], 'function');
  assert.equal(mod["buildOutcomeText"].length, 1);
  assert.equal(typeof mod["buildPlanText"], 'function');
  assert.equal(mod["buildPlanText"].length, 1);
  assert.equal(typeof mod["buildStopText"], 'function');
  assert.equal(mod["buildStopText"].length, 0);
  assert.equal(typeof mod["buildUnknownText"], 'function');
  assert.equal(mod["buildUnknownText"].length, 0);
  assert.equal(typeof mod["decideFixPlan"], 'function');
  assert.equal(mod["decideFixPlan"].length, 1);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["parseAutofixArgs"], 'function');
  assert.equal(mod["parseAutofixArgs"].length, 1);
});
