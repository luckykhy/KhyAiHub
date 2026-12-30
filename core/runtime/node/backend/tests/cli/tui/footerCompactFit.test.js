'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const FooterBar = require('../../../../../../../terminal/src/cli/tui/ink-components/FooterBar');

function parts() {
  return [
    { text: 'glyph-cluster:free · 中', kind: 'model' },
    { text: 'ctx 0/256k ░░░░░░░░░░ 0%', kind: 'ctx' },
    { text: '100%', kind: 'scrollPercent' },
    { text: '鼠标: 终端 · Alt+M 页内滚轮', kind: 'mouse' },
    { text: '权限：询问', kind: 'permission' },
  ];
}

test('_compactCtxText: 窄屏保留百分比,去掉 10 格条与 token 对', () => {
  assert.equal(FooterBar._compactCtxText('ctx 0/256k ░░░░░░░░░░ 0%'), 'ctx 0%');
  assert.equal(FooterBar._compactCtxText('ctx 12/200k ██████████ 6%'), 'ctx 6%');
  assert.equal(FooterBar._compactCtxText(''), '');
});

test('_fitCompactParts: 80 列先丢滚动百分比并压缩 ctx,模型名保留', () => {
  const out = FooterBar._fitCompactParts(parts(), 80);
  const kinds = out.map((p) => p.kind);
  assert.ok(kinds.includes('model'), '模型名应保留');
  assert.ok(kinds.includes('ctx'), 'ctx 应保留');
  assert.ok(!kinds.includes('scrollPercent'), '低优先级的滚动百分比应让位');
  assert.equal(out.find((p) => p.kind === 'ctx').text, 'ctx 0%');
});

test('_fitCompactParts: 宽屏逐段保留,不改动 ctx 文本', () => {
  const out = FooterBar._fitCompactParts(parts(), 160);
  assert.deepEqual(out, parts());
});

test('_fitCompactParts: 极窄屏仍保留鼠标与权限,模型最后让位', () => {
  const out = FooterBar._fitCompactParts(parts(), 60);
  const kinds = out.map((p) => p.kind);
  assert.ok(kinds.includes('mouse'));
  assert.ok(kinds.includes('permission'));
  assert.ok(!kinds.includes('model'));
  assert.ok(!kinds.includes('ctx'));
});

test('_contextUsageColor: 按 Claude Code status line 阈值变色', () => {
  assert.equal(FooterBar._contextUsageColor(0), 'gray');
  assert.equal(FooterBar._contextUsageColor(1), 'green');
  assert.equal(FooterBar._contextUsageColor(69), 'green');
  assert.equal(FooterBar._contextUsageColor(70), 'yellow');
  assert.equal(FooterBar._contextUsageColor(89), 'yellow');
  assert.equal(FooterBar._contextUsageColor(90), 'red');
  assert.equal(FooterBar._contextUsageColor(150), 'red');
});
