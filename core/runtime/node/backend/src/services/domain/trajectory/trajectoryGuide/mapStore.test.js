'use strict';

// 契约测试：mapStore.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('mapStore：可加载且导出面稳定', () => {
  const mod = require('./mapStore');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["listMaps","mapsDir","pathFor","readMap","saveMap"]);
  assert.equal(typeof mod["listMaps"], 'function');
  assert.equal(mod["listMaps"].length, 0);
  assert.equal(typeof mod["mapsDir"], 'function');
  assert.equal(mod["mapsDir"].length, 0);
  assert.equal(typeof mod["pathFor"], 'function');
  assert.equal(mod["pathFor"].length, 1);
  assert.equal(typeof mod["readMap"], 'function');
  assert.equal(mod["readMap"].length, 1);
  assert.equal(typeof mod["saveMap"], 'function');
  assert.equal(mod["saveMap"].length, 1);
});
