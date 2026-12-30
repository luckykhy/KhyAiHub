'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["detectCollaborationOpportunity","planDelegation","proposeCollaboration"]);
  assert.equal(typeof mod["detectCollaborationOpportunity"], 'function');
  assert.equal(mod["detectCollaborationOpportunity"].length, 1);
  assert.equal(typeof mod["planDelegation"], 'function');
  assert.equal(mod["planDelegation"].length, 1);
  assert.equal(typeof mod["proposeCollaboration"], 'function');
  assert.equal(mod["proposeCollaboration"].length, 1);
});
