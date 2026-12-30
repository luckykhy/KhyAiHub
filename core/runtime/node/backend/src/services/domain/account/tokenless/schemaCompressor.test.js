'use strict';

// 契约测试：schemaCompressor.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('schemaCompressor：可加载且导出面稳定', () => {
  const mod = require('./schemaCompressor');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["compressSchema","compressTools","decompressSchema"]);
  assert.equal(typeof mod["compressSchema"], 'function');
  assert.equal(mod["compressSchema"].length, 1);
  assert.equal(typeof mod["compressTools"], 'function');
  assert.equal(mod["compressTools"].length, 1);
  assert.equal(typeof mod["decompressSchema"], 'function');
  assert.equal(mod["decompressSchema"].length, 1);
});
