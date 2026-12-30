'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { buildThinkCardLines } = require('./ThinkCard');

test('ThinkCard exports the pure row builder (collapsed summary, details on expand)', () => {
  const opts = {
    steps: [{ index: 1, summary: '读取用户意图：打招呼', durationMs: 400 }],
    totalMs: 3200,
    cols: 80,
  };
  const collapsed = buildThinkCardLines(opts);
  assert.ok(collapsed[0].includes('思考 · 1 步'));
  assert.ok(collapsed[0].includes('3.2s'));
  assert.ok(collapsed[0].includes('已完成'));
  assert.ok(!collapsed.some((l) => l.includes('1. 读取用户意图：打招呼')));
  assert.equal(collapsed[collapsed.length - 1], '╰');
  const expanded = buildThinkCardLines({ ...opts, expanded: true });
  assert.ok(expanded[1].includes('1. 读取用户意图：打招呼'));
  assert.equal(expanded[expanded.length - 1], '╰');
});
