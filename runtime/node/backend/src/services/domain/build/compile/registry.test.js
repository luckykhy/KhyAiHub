'use strict';

// 契约测试：registry.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('registry：可加载且导出面稳定', () => {
  const mod = require('./registry');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["LANGUAGES","_canon","_exe","_javaClass","defaultExtension","getLanguage","languageForFile","listLanguages"]);
  assert.equal(typeof mod["LANGUAGES"], 'object');
  assert.equal(typeof mod["_canon"], 'function');
  assert.equal(mod["_canon"].length, 1);
  assert.equal(typeof mod["_exe"], 'function');
  assert.equal(mod["_exe"].length, 1);
  assert.equal(typeof mod["_javaClass"], 'function');
  assert.equal(mod["_javaClass"].length, 1);
  assert.equal(typeof mod["defaultExtension"], 'function');
  assert.equal(mod["defaultExtension"].length, 1);
  assert.equal(typeof mod["getLanguage"], 'function');
  assert.equal(mod["getLanguage"].length, 1);
  assert.equal(typeof mod["languageForFile"], 'function');
  assert.equal(mod["languageForFile"].length, 1);
  assert.equal(typeof mod["listLanguages"], 'function');
  assert.equal(mod["listLanguages"].length, 0);
});
