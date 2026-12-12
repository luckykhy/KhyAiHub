'use strict';

// 契约测试：customProviders.resource.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('customProviders.resource：可加载且导出面稳定', () => {
  const mod = require('./customProviders.resource');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["bind","capabilities","id","label","ops","schema","source","sourceDetail"]);
  assert.equal(typeof mod["bind"], 'function');
  assert.equal(mod["bind"].length, 1);
  assert.equal(typeof mod["capabilities"], 'object');
  assert.equal(typeof mod["id"], 'string');
  assert.equal(typeof mod["label"], 'string');
  assert.equal(typeof mod["ops"], 'object');
  assert.equal(typeof mod["schema"], 'object');
  assert.equal(typeof mod["source"], 'string');
  assert.equal(typeof mod["sourceDetail"], 'string');
});
