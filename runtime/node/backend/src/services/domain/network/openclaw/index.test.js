'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["createGatewayClient","deriveDeviceId","ensureTunnel","loadDeviceIdentity","protocol","resolveGatewayConfig","signChallenge"]);
  assert.equal(typeof mod["createGatewayClient"], 'function');
  assert.equal(mod["createGatewayClient"].length, 0);
  assert.equal(typeof mod["deriveDeviceId"], 'function');
  assert.equal(mod["deriveDeviceId"].length, 1);
  assert.equal(typeof mod["ensureTunnel"], 'function');
  assert.equal(mod["ensureTunnel"].length, 1);
  assert.equal(typeof mod["loadDeviceIdentity"], 'function');
  assert.equal(mod["loadDeviceIdentity"].length, 1);
  assert.equal(typeof mod["protocol"], 'object');
  assert.equal(typeof mod["resolveGatewayConfig"], 'function');
  assert.equal(mod["resolveGatewayConfig"].length, 0);
  assert.equal(typeof mod["signChallenge"], 'function');
  assert.equal(mod["signChallenge"].length, 2);
});
