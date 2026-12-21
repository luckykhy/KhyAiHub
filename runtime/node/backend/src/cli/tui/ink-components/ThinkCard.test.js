'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { buildThinkCardLines } = require('./ThinkCard');

test('ThinkCard exports the pure row builder', () => {
  const rows = buildThinkCardLines({
    steps: [{ index: 1, summary: '读取用户意图：打招呼', durationMs: 400 }],
    totalMs: 3200,
    cols: 80,
  });
  assert.ok(rows[0].includes('思考 · 1 步 · 3.2s · 已完成'));
  assert.ok(rows[1].includes('1. 读取用户意图：打招呼'));
  assert.equal(rows[2], '╰');
});
