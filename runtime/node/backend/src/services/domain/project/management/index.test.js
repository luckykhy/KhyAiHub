'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["ManagementError","_reset","describe","ensureRegistered","get","invoke","listIds","register"]);
  assert.equal(typeof mod["ManagementError"], 'function');
  assert.equal(mod["ManagementError"].length, 2);
  assert.equal(typeof mod["_reset"], 'function');
  assert.equal(mod["_reset"].length, 0);
  assert.equal(typeof mod["describe"], 'function');
  assert.equal(mod["describe"].length, 0);
  assert.equal(typeof mod["ensureRegistered"], 'function');
  assert.equal(mod["ensureRegistered"].length, 0);
  assert.equal(typeof mod["get"], 'function');
  assert.equal(mod["get"].length, 1);
  assert.equal(typeof mod["invoke"], 'function');
  assert.equal(mod["invoke"].length, 2);
  assert.equal(typeof mod["listIds"], 'function');
  assert.equal(mod["listIds"].length, 0);
  assert.equal(typeof mod["register"], 'function');
  assert.equal(mod["register"].length, 1);
});
