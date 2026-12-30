'use strict';

// 契约测试：proactiveTogglePlan.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('proactiveTogglePlan：可加载且导出面稳定', () => {
  const mod = require('./proactiveTogglePlan');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["buildHelpText","buildStatusText","buildToggleResult","isEnabled","parseProactiveArgs","resolveToggle"]);
  assert.equal(typeof mod["buildHelpText"], 'function');
  assert.equal(mod["buildHelpText"].length, 0);
  assert.equal(typeof mod["buildStatusText"], 'function');
  assert.equal(mod["buildStatusText"].length, 1);
  assert.equal(typeof mod["buildToggleResult"], 'function');
  assert.equal(mod["buildToggleResult"].length, 2);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["parseProactiveArgs"], 'function');
  assert.equal(mod["parseProactiveArgs"].length, 1);
  assert.equal(typeof mod["resolveToggle"], 'function');
  assert.equal(mod["resolveToggle"].length, 2);
});
