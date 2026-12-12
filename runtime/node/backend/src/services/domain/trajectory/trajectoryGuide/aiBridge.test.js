'use strict';

// 契约测试：aiBridge.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('aiBridge：可加载且导出面稳定', () => {
  const mod = require('./aiBridge');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_artifactBrief","_buildRepairPrompt","createRepairHook"]);
  assert.equal(typeof mod["_artifactBrief"], 'function');
  assert.equal(mod["_artifactBrief"].length, 1);
  assert.equal(typeof mod["_buildRepairPrompt"], 'function');
  assert.equal(mod["_buildRepairPrompt"].length, 2);
  assert.equal(typeof mod["createRepairHook"], 'function');
  assert.equal(mod["createRepairHook"].length, 0);
});
