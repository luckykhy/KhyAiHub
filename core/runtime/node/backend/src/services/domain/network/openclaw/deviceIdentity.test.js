'use strict';

// 契约测试：deviceIdentity.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('deviceIdentity：可加载且导出面稳定', () => {
  const mod = require('./deviceIdentity');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["deriveDeviceId","loadDeviceIdentity","signChallenge"]);
  assert.equal(typeof mod["deriveDeviceId"], 'function');
  assert.equal(mod["deriveDeviceId"].length, 1);
  assert.equal(typeof mod["loadDeviceIdentity"], 'function');
  assert.equal(mod["loadDeviceIdentity"].length, 1);
  assert.equal(typeof mod["signChallenge"], 'function');
  assert.equal(mod["signChallenge"].length, 2);
});
