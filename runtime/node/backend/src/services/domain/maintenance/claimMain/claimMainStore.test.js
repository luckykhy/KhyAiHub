'use strict';

// 契约测试：claimMainStore.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('claimMainStore：可加载且导出面稳定', () => {
  const mod = require('./claimMainStore');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["clearPointer","isPidAlive","pointerPath","readPointer","writePointer"]);
  assert.equal(typeof mod["clearPointer"], 'function');
  assert.equal(mod["clearPointer"].length, 0);
  assert.equal(typeof mod["isPidAlive"], 'function');
  assert.equal(mod["isPidAlive"].length, 1);
  assert.equal(typeof mod["pointerPath"], 'function');
  assert.equal(mod["pointerPath"].length, 0);
  assert.equal(typeof mod["readPointer"], 'function');
  assert.equal(mod["readPointer"].length, 0);
  assert.equal(typeof mod["writePointer"], 'function');
  assert.equal(mod["writePointer"].length, 1);
});
