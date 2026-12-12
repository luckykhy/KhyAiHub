'use strict';

// 契约测试：subscribePrStore.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('subscribePrStore：可加载且导出面稳定', () => {
  const mod = require('./subscribePrStore');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["listPath","readAll","remove","updateClassification","upsert","writeAll"]);
  assert.equal(typeof mod["listPath"], 'function');
  assert.equal(mod["listPath"].length, 0);
  assert.equal(typeof mod["readAll"], 'function');
  assert.equal(mod["readAll"].length, 0);
  assert.equal(typeof mod["remove"], 'function');
  assert.equal(mod["remove"].length, 1);
  assert.equal(typeof mod["updateClassification"], 'function');
  assert.equal(mod["updateClassification"].length, 2);
  assert.equal(typeof mod["upsert"], 'function');
  assert.equal(mod["upsert"].length, 1);
  assert.equal(typeof mod["writeAll"], 'function');
  assert.equal(mod["writeAll"].length, 1);
});
