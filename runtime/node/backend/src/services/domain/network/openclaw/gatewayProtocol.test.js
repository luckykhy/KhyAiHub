'use strict';

// 契约测试：gatewayProtocol.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('gatewayProtocol：可加载且导出面稳定', () => {
  const mod = require('./gatewayProtocol');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["CONNECT_ERROR_CODES","CONNECT_METHOD","DEVICE_ID_DERIVATION","PROTOCOL_VERSION","buildConnectFrame","buildConnectParams","buildDeviceAuthPayloadV3","buildRequestFrame","classifyFrame","extractConnectError","helloIsUsable","normalizeDeviceMetadataForAuth","parseHelloOk"]);
  assert.equal(typeof mod["CONNECT_ERROR_CODES"], 'object');
  assert.equal(Object.isFrozen(mod["CONNECT_ERROR_CODES"]), true);
  assert.equal(typeof mod["CONNECT_METHOD"], 'string');
  assert.equal(typeof mod["DEVICE_ID_DERIVATION"], 'string');
  assert.equal(typeof mod["PROTOCOL_VERSION"], 'number');
  assert.equal(typeof mod["buildConnectFrame"], 'function');
  assert.equal(mod["buildConnectFrame"].length, 1);
  assert.equal(typeof mod["buildConnectParams"], 'function');
  assert.equal(mod["buildConnectParams"].length, 1);
  assert.equal(typeof mod["buildDeviceAuthPayloadV3"], 'function');
  assert.equal(mod["buildDeviceAuthPayloadV3"].length, 1);
  assert.equal(typeof mod["buildRequestFrame"], 'function');
  assert.equal(mod["buildRequestFrame"].length, 3);
  assert.equal(typeof mod["classifyFrame"], 'function');
  assert.equal(mod["classifyFrame"].length, 1);
  assert.equal(typeof mod["extractConnectError"], 'function');
  assert.equal(mod["extractConnectError"].length, 1);
  assert.equal(typeof mod["helloIsUsable"], 'function');
  assert.equal(mod["helloIsUsable"].length, 1);
  assert.equal(typeof mod["normalizeDeviceMetadataForAuth"], 'function');
  assert.equal(mod["normalizeDeviceMetadataForAuth"].length, 1);
  assert.equal(typeof mod["parseHelloOk"], 'function');
  assert.equal(mod["parseHelloOk"].length, 1);
});
