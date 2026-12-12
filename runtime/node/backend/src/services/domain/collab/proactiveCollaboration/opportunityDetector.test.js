'use strict';

// 契约测试：opportunityDetector.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('opportunityDetector：可加载且导出面稳定', () => {
  const mod = require('./opportunityDetector');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_distinctTargets","_extractConjoined","_extractEnumerated","_isDeliverableClause","_normalize","detectCollaborationOpportunity"]);
  assert.equal(typeof mod["_distinctTargets"], 'function');
  assert.equal(mod["_distinctTargets"].length, 1);
  assert.equal(typeof mod["_extractConjoined"], 'function');
  assert.equal(mod["_extractConjoined"].length, 1);
  assert.equal(typeof mod["_extractEnumerated"], 'function');
  assert.equal(mod["_extractEnumerated"].length, 1);
  assert.equal(typeof mod["_isDeliverableClause"], 'function');
  assert.equal(mod["_isDeliverableClause"].length, 1);
  assert.equal(typeof mod["_normalize"], 'function');
  assert.equal(mod["_normalize"].length, 1);
  assert.equal(typeof mod["detectCollaborationOpportunity"], 'function');
  assert.equal(mod["detectCollaborationOpportunity"].length, 1);
});
