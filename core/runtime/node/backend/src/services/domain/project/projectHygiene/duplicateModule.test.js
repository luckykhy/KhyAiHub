'use strict';

// 契约测试：duplicateModule.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('duplicateModule：可加载且导出面稳定', () => {
  const mod = require('./duplicateModule');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["findDuplicateModule","jaccard","nameStem","tokenize"]);
  assert.equal(typeof mod["findDuplicateModule"], 'function');
  assert.equal(mod["findDuplicateModule"].length, 0);
  assert.equal(typeof mod["jaccard"], 'function');
  assert.equal(mod["jaccard"].length, 2);
  assert.equal(typeof mod["nameStem"], 'function');
  assert.equal(mod["nameStem"].length, 1);
  assert.equal(typeof mod["tokenize"], 'function');
  assert.equal(mod["tokenize"].length, 1);
});
