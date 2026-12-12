'use strict';

// 契约测试：proxyCoreManager.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('proxyCoreManager：可加载且导出面稳定', () => {
  const mod = require('./proxyCoreManager');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["BINARY_PATH","CONFIG_PATH","DEFAULT_MIXED_PORT","FLAG","_dumpYaml","_setDeps","getBinaryPath","getStatus","health","isBinaryInstalled","isEnabled","isRunning","start","stop"]);
  assert.equal(typeof mod["BINARY_PATH"], 'string');
  assert.equal(typeof mod["CONFIG_PATH"], 'string');
  assert.equal(typeof mod["DEFAULT_MIXED_PORT"], 'number');
  assert.equal(typeof mod["FLAG"], 'string');
  assert.equal(typeof mod["_dumpYaml"], 'function');
  assert.equal(mod["_dumpYaml"].length, 1);
  assert.equal(typeof mod["_setDeps"], 'function');
  assert.equal(mod["_setDeps"].length, 0);
  assert.equal(typeof mod["getBinaryPath"], 'function');
  assert.equal(mod["getBinaryPath"].length, 0);
  assert.equal(typeof mod["getStatus"], 'function');
  assert.equal(mod["getStatus"].length, 1);
  assert.equal(typeof mod["health"], 'function');
  assert.equal(mod["health"].length, 0);
  assert.equal(typeof mod["isBinaryInstalled"], 'function');
  assert.equal(mod["isBinaryInstalled"].length, 0);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["isRunning"], 'function');
  assert.equal(mod["isRunning"].length, 0);
  assert.equal(typeof mod["start"], 'function');
  assert.equal(mod["start"].length, 1);
  assert.equal(typeof mod["stop"], 'function');
  assert.equal(mod["stop"].length, 0);
});
