'use strict';

// 契约测试：gatewayTunnel.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('gatewayTunnel：可加载且导出面稳定', () => {
  const mod = require('./gatewayTunnel');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_pickFreePort","_waitForPort","ensureTunnel"]);
  assert.equal(typeof mod["_pickFreePort"], 'function');
  assert.equal(mod["_pickFreePort"].length, 0);
  assert.equal(typeof mod["_waitForPort"], 'function');
  assert.equal(mod["_waitForPort"].length, 2);
  assert.equal(typeof mod["ensureTunnel"], 'function');
  assert.equal(mod["ensureTunnel"].length, 1);
});
