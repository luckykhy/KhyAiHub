'use strict';

// 契约测试：index.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('index：可加载且导出面稳定', () => {
  const mod = require('./index');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["assessGodFile","assessScaffold","assessWrite","defaultListFiles","findDuplicateModule","thresholds"]);
  assert.equal(typeof mod["assessGodFile"], 'function');
  assert.equal(mod["assessGodFile"].length, 0);
  assert.equal(typeof mod["assessScaffold"], 'function');
  assert.equal(mod["assessScaffold"].length, 0);
  assert.equal(typeof mod["assessWrite"], 'function');
  assert.equal(mod["assessWrite"].length, 0);
  assert.equal(typeof mod["defaultListFiles"], 'function');
  assert.equal(mod["defaultListFiles"].length, 1);
  assert.equal(typeof mod["findDuplicateModule"], 'function');
  assert.equal(mod["findDuplicateModule"].length, 0);
  assert.equal(typeof mod["thresholds"], 'object');
});
