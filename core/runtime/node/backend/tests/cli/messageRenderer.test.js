'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageRenderer, render, MESSAGE_TYPES } = require('../../../../../../terminal/src/cli/messageRenderer');

const PLAIN = { interactive: false, ansi: false, wide: false };
const TUI = { interactive: true, ansi: true, wide: true };

test('MessageRenderer implements every declared message type', () => {
  const renderer = new MessageRenderer();
  assert.deepEqual([...MESSAGE_TYPES], ['user', 'assistant', 'system', 'error', 'tool-call', 'failover']);
  for (const type of MESSAGE_TYPES) {
    const lines = renderer.render({ type, content: '样例内容', action: '读取', target: 'a.js' }, PLAIN);
    assert.ok(Array.isArray(lines) && lines.length > 0, `${type} must produce string[]`);
  }
});

test('user/assistant/system/failover snapshots', () => {
  const out = {
    user: render({ type: 'user', content: '你好\n第二行' }, PLAIN),
    assistant: render({ type: 'assistant', content: '回答' }, PLAIN),
    system: render({ type: 'system', content: '请求 AI' }, PLAIN),
    failover: render({ type: 'failover', content: '已从 A 切换到 B' }, PLAIN),
  };
  assert.deepEqual(out.user, ['› 你好', '  第二行']);
  assert.deepEqual(out.system, ['· 请求 AI']);
  assert.deepEqual(out.failover, ['⟲ 已从 A 切换到 B']);
  assert.equal(out.assistant.join('\n'), '回答');
});

test('error messages are never truncated', () => {
  const long = 'E'.repeat(5000) + '\n第二行';
  const lines = render({ type: 'error', content: long }, PLAIN);
  assert.equal(lines.length, 2);
  assert.ok(lines[0].length >= 5000, 'first line must stay complete');
  assert.ok(lines[0].startsWith('│ '));
});

test('tool-call is one line with action · target · status code · duration · summary', () => {
  const lines = render(
    {
      type: 'tool-call',
      action: '读取',
      target: 'src/a.js',
      statusCode: 200,
      durationMs: 1200,
      summary: '12 行',
      status: 'success',
    },
    TUI
  );
  const plain = lines[0].replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(plain, /^▸ ✓ 读取 · src\/a\.js · 200 · 1\.2s · 12 行 \[Enter 展开\]$/);
});

test('failed tool-call shows ✗ and indented reason, never ✓', () => {
  const lines = render(
    { type: 'tool-call', action: '执行', target: 'npm test', status: 'failed', statusCode: 500, reason: 'timeout after 30s' },
    PLAIN
  );
  assert.match(lines[0], /^▸ ✗ /);
  assert.ok(!lines[0].includes('✓'));
  assert.equal(lines[1], '  timeout after 30s');
});

test('ansi capability controls colour, not text', () => {
  const plain = render({ type: 'user', content: 'hi' }, PLAIN).join('\n');
  const coloured = render({ type: 'user', content: 'hi' }, TUI).join('\n');
  assert.ok(!plain.includes('\x1b['));
  assert.ok(coloured.includes('\x1b['));
});
