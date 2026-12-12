'use strict';

// 契约测试：idePlan.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('idePlan：可加载且导出面稳定', () => {
  const mod = require('./idePlan');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["buildHelpText","buildListText","buildStatusText","buildUnknownText","isEnabled","parseIdeArgs","summarizeDetections"]);
  assert.equal(typeof mod["buildHelpText"], 'function');
  assert.equal(mod["buildHelpText"].length, 0);
  assert.equal(typeof mod["buildListText"], 'function');
  assert.equal(mod["buildListText"].length, 1);
  assert.equal(typeof mod["buildStatusText"], 'function');
  assert.equal(mod["buildStatusText"].length, 1);
  assert.equal(typeof mod["buildUnknownText"], 'function');
  assert.equal(mod["buildUnknownText"].length, 0);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["parseIdeArgs"], 'function');
  assert.equal(mod["parseIdeArgs"].length, 1);
  assert.equal(typeof mod["summarizeDetections"], 'function');
  assert.equal(mod["summarizeDetections"].length, 1);
});
