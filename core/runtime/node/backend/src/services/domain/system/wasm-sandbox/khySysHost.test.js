'use strict';

// 契约测试：khySysHost.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('khySysHost：可加载且导出面稳定', () => {
  const mod = require('./khySysHost');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["createKhySysHost"]);
  assert.equal(typeof mod["createKhySysHost"], 'function');
  assert.equal(mod["createKhySysHost"].length, 0);
});
