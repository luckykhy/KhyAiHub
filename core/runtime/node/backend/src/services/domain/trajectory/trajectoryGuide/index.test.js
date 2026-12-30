'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["aiBridge","config","guideInjector","guideRetriever","mapAuthor","mapExport","mapStore"]);
  assert.equal(typeof mod["aiBridge"], 'object');
  assert.equal(typeof mod["config"], 'object');
  assert.equal(typeof mod["guideInjector"], 'object');
  assert.equal(typeof mod["guideRetriever"], 'object');
  assert.equal(typeof mod["mapAuthor"], 'object');
  assert.equal(typeof mod["mapExport"], 'object');
  assert.equal(typeof mod["mapStore"], 'object');
});
