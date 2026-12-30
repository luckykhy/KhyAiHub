'use strict';

// 契约测试：envFingerprintScanner.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('envFingerprintScanner：可加载且导出面稳定', () => {
  const mod = require('./envFingerprintScanner');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["COMPUTE_MODES","EnvFingerprintScanner","PRIVILEGED_CAPABILITIES"]);
  assert.equal(typeof mod["COMPUTE_MODES"], 'object');
  assert.equal(Object.isFrozen(mod["COMPUTE_MODES"]), true);
  assert.equal(typeof mod["EnvFingerprintScanner"], 'function');
  assert.equal(mod["EnvFingerprintScanner"].length, 0);
  assert.equal(typeof mod["PRIVILEGED_CAPABILITIES"], 'object');
  assert.equal(Object.isFrozen(mod["PRIVILEGED_CAPABILITIES"]), true);
});
