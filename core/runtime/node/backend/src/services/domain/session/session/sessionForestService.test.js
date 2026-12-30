'use strict';

// 契约测试：sessionForestService.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('sessionForestService：可加载且导出面稳定', () => {
  const mod = require('./sessionForestService');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_consolidateEvery","_deriveStatus","_statusThresholds","buildHereLineForCurrent","consolidateCurrent","consumeInsightForCurrent","getCurrentSessionId","getNode","listDigests","listForest","prewarmForest","putInsight","putMemory","synthesize"]);
  assert.equal(typeof mod["_consolidateEvery"], 'function');
  assert.equal(mod["_consolidateEvery"].length, 1);
  assert.equal(typeof mod["_deriveStatus"], 'function');
  assert.equal(mod["_deriveStatus"].length, 3);
  assert.equal(typeof mod["_statusThresholds"], 'function');
  assert.equal(mod["_statusThresholds"].length, 1);
  assert.equal(typeof mod["buildHereLineForCurrent"], 'function');
  assert.equal(mod["buildHereLineForCurrent"].length, 1);
  assert.equal(typeof mod["consolidateCurrent"], 'function');
  assert.equal(mod["consolidateCurrent"].length, 1);
  assert.equal(typeof mod["consumeInsightForCurrent"], 'function');
  assert.equal(mod["consumeInsightForCurrent"].length, 1);
  assert.equal(typeof mod["getCurrentSessionId"], 'function');
  assert.equal(mod["getCurrentSessionId"].length, 0);
  assert.equal(typeof mod["getNode"], 'function');
  assert.equal(mod["getNode"].length, 1);
  assert.equal(typeof mod["listDigests"], 'function');
  assert.equal(mod["listDigests"].length, 1);
  assert.equal(typeof mod["listForest"], 'function');
  assert.equal(mod["listForest"].length, 1);
  assert.equal(typeof mod["prewarmForest"], 'function');
  assert.equal(mod["prewarmForest"].length, 0);
  assert.equal(typeof mod["putInsight"], 'function');
  assert.equal(mod["putInsight"].length, 2);
  assert.equal(typeof mod["putMemory"], 'function');
  assert.equal(mod["putMemory"].length, 2);
  assert.equal(typeof mod["synthesize"], 'function');
  assert.equal(mod["synthesize"].length, 1);
});
