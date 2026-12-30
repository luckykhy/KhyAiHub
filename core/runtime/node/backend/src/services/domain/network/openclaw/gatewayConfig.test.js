'use strict';

// 契约测试：gatewayConfig.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('gatewayConfig：可加载且导出面稳定', () => {
  const mod = require('./gatewayConfig');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["resolveGatewayConfig"]);
  assert.equal(typeof mod["resolveGatewayConfig"], 'function');
  assert.equal(mod["resolveGatewayConfig"].length, 0);
});
