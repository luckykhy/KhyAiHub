'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["DeterministicElevator","DualTrackForge","DualTrackRequirementMerger","LogicalException","LogicalSelfAssessor","PHYSICAL_CODES","PhysicalAssertionGate","PhysicalException","SOURCE_TRACK"]);
  assert.equal(typeof mod["DeterministicElevator"], 'function');
  assert.equal(mod["DeterministicElevator"].length, 0);
  assert.equal(typeof mod["DualTrackForge"], 'function');
  assert.equal(mod["DualTrackForge"].length, 0);
  assert.equal(typeof mod["DualTrackRequirementMerger"], 'function');
  assert.equal(mod["DualTrackRequirementMerger"].length, 0);
  assert.equal(typeof mod["LogicalException"], 'function');
  assert.equal(mod["LogicalException"].length, 2);
  assert.equal(typeof mod["LogicalSelfAssessor"], 'function');
  assert.equal(mod["LogicalSelfAssessor"].length, 0);
  assert.equal(typeof mod["PHYSICAL_CODES"], 'object');
  assert.equal(Object.isFrozen(mod["PHYSICAL_CODES"]), true);
  assert.equal(typeof mod["PhysicalAssertionGate"], 'function');
  assert.equal(mod["PhysicalAssertionGate"].length, 0);
  assert.equal(typeof mod["PhysicalException"], 'function');
  assert.equal(mod["PhysicalException"].length, 2);
  assert.equal(typeof mod["SOURCE_TRACK"], 'object');
  assert.equal(Object.isFrozen(mod["SOURCE_TRACK"]), true);
});
