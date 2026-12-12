'use strict';

// 契约测试：nativeAffinityRouter.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('nativeAffinityRouter：可加载且导出面稳定', () => {
  const mod = require('./nativeAffinityRouter');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["NativeAffinityRouter","ROUTE_STATUS","SAFE_DEGRADED"]);
  assert.equal(typeof mod["NativeAffinityRouter"], 'function');
  assert.equal(mod["NativeAffinityRouter"].length, 0);
  assert.equal(typeof mod["ROUTE_STATUS"], 'object');
  assert.equal(Object.isFrozen(mod["ROUTE_STATUS"]), true);
  assert.equal(typeof mod["SAFE_DEGRADED"], 'object');
  assert.equal(Object.isFrozen(mod["SAFE_DEGRADED"]), true);
});
