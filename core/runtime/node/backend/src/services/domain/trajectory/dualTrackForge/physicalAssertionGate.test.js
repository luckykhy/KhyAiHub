'use strict';

// 契约测试：physicalAssertionGate.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('physicalAssertionGate：可加载且导出面稳定', () => {
  const mod = require('./physicalAssertionGate');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["PhysicalAssertionGate","PhysicalException"]);
  assert.equal(typeof mod["PhysicalAssertionGate"], 'function');
  assert.equal(mod["PhysicalAssertionGate"].length, 0);
  assert.equal(typeof mod["PhysicalException"], 'function');
  assert.equal(mod["PhysicalException"].length, 2);
});
