'use strict';

// 契约测试：dualTrackMerger.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('dualTrackMerger：可加载且导出面稳定', () => {
  const mod = require('./dualTrackMerger');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["DualTrackRequirementMerger","HIGH_CONFIDENCE","SOURCE_TRACK"]);
  assert.equal(typeof mod["DualTrackRequirementMerger"], 'function');
  assert.equal(mod["DualTrackRequirementMerger"].length, 0);
  assert.equal(typeof mod["HIGH_CONFIDENCE"], 'number');
  assert.equal(typeof mod["SOURCE_TRACK"], 'object');
  assert.equal(Object.isFrozen(mod["SOURCE_TRACK"]), true);
});
