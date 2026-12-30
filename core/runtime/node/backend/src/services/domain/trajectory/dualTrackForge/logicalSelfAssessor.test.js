'use strict';

// 契约测试：logicalSelfAssessor.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('logicalSelfAssessor：可加载且导出面稳定', () => {
  const mod = require('./logicalSelfAssessor');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["DEFAULT_CONFIDENCE_THRESHOLD","DEFAULT_TIMEOUT_MS","LogicalException","LogicalSelfAssessor"]);
  assert.equal(typeof mod["DEFAULT_CONFIDENCE_THRESHOLD"], 'number');
  assert.equal(typeof mod["DEFAULT_TIMEOUT_MS"], 'number');
  assert.equal(typeof mod["LogicalException"], 'function');
  assert.equal(mod["LogicalException"].length, 2);
  assert.equal(typeof mod["LogicalSelfAssessor"], 'function');
  assert.equal(mod["LogicalSelfAssessor"].length, 0);
});
