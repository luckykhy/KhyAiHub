'use strict';

// 契约测试：conflictQuencher.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('conflictQuencher：可加载且导出面稳定', () => {
  const mod = require('./conflictQuencher');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["ConflictQuencher","QUENCH_KIND"]);
  assert.equal(typeof mod["ConflictQuencher"], 'function');
  assert.equal(mod["ConflictQuencher"].length, 0);
  assert.equal(typeof mod["QUENCH_KIND"], 'object');
  assert.equal(Object.isFrozen(mod["QUENCH_KIND"]), true);
});
