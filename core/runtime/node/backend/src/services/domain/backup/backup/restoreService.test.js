'use strict';

// 契约测试：restoreService.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('restoreService：可加载且导出面稳定', () => {
  const mod = require('./restoreService');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_daemonAlive","precheckRestore","resolveEntryDestination","restoreBackup"]);
  assert.equal(typeof mod["_daemonAlive"], 'function');
  assert.equal(mod["_daemonAlive"].length, 0);
  assert.equal(typeof mod["precheckRestore"], 'function');
  assert.equal(mod["precheckRestore"].length, 1);
  assert.equal(typeof mod["resolveEntryDestination"], 'function');
  assert.equal(mod["resolveEntryDestination"].length, 2);
  assert.equal(typeof mod["restoreBackup"], 'function');
  assert.equal(mod["restoreBackup"].length, 1);
});
