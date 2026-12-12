'use strict';

// 契约测试：storyCollect.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('storyCollect：可加载且导出面稳定', () => {
  const mod = require('./storyCollect');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["KIND","collectStory"]);
  assert.equal(typeof mod["KIND"], 'object');
  assert.equal(Object.isFrozen(mod["KIND"]), true);
  assert.equal(typeof mod["collectStory"], 'function');
  assert.equal(mod["collectStory"].length, 1);
});
