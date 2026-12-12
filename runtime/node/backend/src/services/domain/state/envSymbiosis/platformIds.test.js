'use strict';

// 契约测试：platformIds.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('platformIds：可加载且导出面稳定', () => {
  const mod = require('./platformIds');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["AFFINITY_TABLE","KERNEL_SIGNATURES","NATIVE_TOPOLOGY","PLATFORM","_ALL_PLATFORMS","affinityFor","isPlatform","topologyFor"]);
  assert.equal(typeof mod["AFFINITY_TABLE"], 'object');
  assert.equal(Object.isFrozen(mod["AFFINITY_TABLE"]), true);
  assert.equal(typeof mod["KERNEL_SIGNATURES"], 'object');
  assert.equal(Object.isFrozen(mod["KERNEL_SIGNATURES"]), true);
  assert.equal(typeof mod["NATIVE_TOPOLOGY"], 'object');
  assert.equal(Object.isFrozen(mod["NATIVE_TOPOLOGY"]), true);
  assert.equal(typeof mod["PLATFORM"], 'object');
  assert.equal(Object.isFrozen(mod["PLATFORM"]), true);
  assert.equal(typeof mod["_ALL_PLATFORMS"], 'object');
  assert.equal(Object.isFrozen(mod["_ALL_PLATFORMS"]), true);
  assert.equal(typeof mod["affinityFor"], 'function');
  assert.equal(mod["affinityFor"].length, 1);
  assert.equal(typeof mod["isPlatform"], 'function');
  assert.equal(mod["isPlatform"].length, 1);
  assert.equal(typeof mod["topologyFor"], 'function');
  assert.equal(mod["topologyFor"].length, 1);
});
