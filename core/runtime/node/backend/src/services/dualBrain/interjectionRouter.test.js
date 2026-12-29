'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const router = require('./interjectionRouter');

test('classifies core directions deterministically', () => {
  assert.equal(router.classifyInterjection('暂停').kind, 'pause');
  assert.equal(router.classifyInterjection('继续').kind, 'continue');
  assert.equal(router.classifyInterjection('改用 TypeScript').kind, 'redirect');
  assert.equal(router.classifyInterjection('是的').kind, 'answer');
  assert.equal(router.classifyInterjection('新任务：整理桌面').kind, 'new_task');
});

test('buildSteerBlock keeps legacy header and can fall back', () => {
  const block = router.buildSteerBlock(['暂停']);
  assert.match(block, /^\[用户方向修正/);
  assert.match(block, /pause · 暂停/);
  const off = router.buildSteerBlock(['改用表格'], { routing: false });
  assert.equal(off, '[用户方向修正 — 请仔细阅读并调整后续方案]\n改用表格\n[方向修正结束]');
});
