'use strict';

// 契约测试：claimMainPlan.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('claimMainPlan：可加载且导出面稳定', () => {
  const mod = require('./claimMainPlan');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["CLAIM_RESULT","buildClaimDescriptor","buildClaimText","buildHelpText","buildReleaseText","buildStatusText","buildUnknownText","decideClaim","decideRelease","isEnabled","parseClaimArgs"]);
  assert.equal(typeof mod["CLAIM_RESULT"], 'object');
  assert.equal(typeof mod["buildClaimDescriptor"], 'function');
  assert.equal(mod["buildClaimDescriptor"].length, 0);
  assert.equal(typeof mod["buildClaimText"], 'function');
  assert.equal(mod["buildClaimText"].length, 2);
  assert.equal(typeof mod["buildHelpText"], 'function');
  assert.equal(mod["buildHelpText"].length, 0);
  assert.equal(typeof mod["buildReleaseText"], 'function');
  assert.equal(mod["buildReleaseText"].length, 1);
  assert.equal(typeof mod["buildStatusText"], 'function');
  assert.equal(mod["buildStatusText"].length, 1);
  assert.equal(typeof mod["buildUnknownText"], 'function');
  assert.equal(mod["buildUnknownText"].length, 0);
  assert.equal(typeof mod["decideClaim"], 'function');
  assert.equal(mod["decideClaim"].length, 1);
  assert.equal(typeof mod["decideRelease"], 'function');
  assert.equal(mod["decideRelease"].length, 1);
  assert.equal(typeof mod["isEnabled"], 'function');
  assert.equal(mod["isEnabled"].length, 1);
  assert.equal(typeof mod["parseClaimArgs"], 'function');
  assert.equal(mod["parseClaimArgs"].length, 1);
});
