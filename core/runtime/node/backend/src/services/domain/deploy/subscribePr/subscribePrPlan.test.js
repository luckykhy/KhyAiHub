'use strict';

// 契约测试：subscribePrPlan.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('subscribePrPlan：可加载且导出面稳定', () => {
  const mod = require('./subscribePrPlan');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["buildCheckText","buildHelpText","buildListText","buildNotification","buildSubscribeText","buildSubscriptionDescriptor","buildUnknownText","buildUnsubscribeText","decideNotify","isEnabled","parsePrRef","parseSubscribeArgs"]);
  assert.equal(typeof mod["buildCheckText"], 'function');
  assert.equal(mod["buildCheckText"].length, 2);
  assert.equal(typeof mod["buildHelpText"], 'function');
  assert.equal(mod["buildHelpText"].length, 0);
  assert.equal(typeof mod["buildListText"], 'function');
  assert.equal(mod["buildListText"].length, 1);
  assert.equal(typeof mod["buildNotification"], 'function');
  assert.equal(mod["buildNotification"].length, 2);
  assert.equal(typeof mod["buildSubscribeText"], 'function');
  assert.equal(mod["buildSubscribeText"].length, 1);
  assert.equal(typeof mod["buildSubscriptionDescriptor"], 'function');
  assert.equal(mod["buildSubscriptionDescriptor"].length, 0);
  assert.equal(typeof mod["buildUnknownText"], 'function');
  assert.equal(mod["buildUnknownText"].length, 0);
  assert.equal(typeof mod["buildUnsubscribeText"], 'function');
  assert.equal(mod["buildUnsubscribeText"].length, 2);
  assert.equal(typeof mod["decideNotify"], 'function');
  assert.equal(mod["decideNotify"].length, 1);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["parsePrRef"], 'function');
  assert.equal(mod["parsePrRef"].length, 1);
  assert.equal(typeof mod["parseSubscribeArgs"], 'function');
  assert.equal(mod["parseSubscribeArgs"].length, 1);
});
