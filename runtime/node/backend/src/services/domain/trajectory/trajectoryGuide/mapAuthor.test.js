'use strict';

// 契约测试：mapAuthor.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('mapAuthor：可加载且导出面稳定', () => {
  const mod = require('./mapAuthor');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["_qualityScore","_stepIntent","authorMap","renderSkillMd"]);
  assert.equal(typeof mod["_qualityScore"], 'function');
  assert.equal(mod["_qualityScore"].length, 1);
  assert.equal(typeof mod["_stepIntent"], 'function');
  assert.equal(mod["_stepIntent"].length, 1);
  assert.equal(typeof mod["authorMap"], 'function');
  assert.equal(mod["authorMap"].length, 1);
  assert.equal(typeof mod["renderSkillMd"], 'function');
  assert.equal(mod["renderSkillMd"].length, 1);
});
