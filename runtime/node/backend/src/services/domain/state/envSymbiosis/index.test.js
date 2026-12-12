'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["CompatibilityQuencher","EnvFingerprintScanner","EnvSymbiosis","FUSE_CAUSE","NativeAffinityRouter","PLATFORM","ROUTE_STATUS","SpecialtyBreaker"]);
  assert.equal(typeof mod["CompatibilityQuencher"], 'function');
  assert.equal(mod["CompatibilityQuencher"].length, 0);
  assert.equal(typeof mod["EnvFingerprintScanner"], 'function');
  assert.equal(mod["EnvFingerprintScanner"].length, 0);
  assert.equal(typeof mod["EnvSymbiosis"], 'function');
  assert.equal(mod["EnvSymbiosis"].length, 0);
  assert.equal(typeof mod["FUSE_CAUSE"], 'object');
  assert.equal(Object.isFrozen(mod["FUSE_CAUSE"]), true);
  assert.equal(typeof mod["NativeAffinityRouter"], 'function');
  assert.equal(mod["NativeAffinityRouter"].length, 0);
  assert.equal(typeof mod["PLATFORM"], 'object');
  assert.equal(Object.isFrozen(mod["PLATFORM"]), true);
  assert.equal(typeof mod["ROUTE_STATUS"], 'object');
  assert.equal(Object.isFrozen(mod["ROUTE_STATUS"]), true);
  assert.equal(typeof mod["SpecialtyBreaker"], 'function');
  assert.equal(mod["SpecialtyBreaker"].length, 0);
});
