'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { formatToolCardHeader } = require('./toolCard');

test('tool card header carries ▸ target ✓ duration quantity [Enter 展开]', () => {
  const out = formatToolCardHeader({
    name: 'Read',
    input: { file_path: 'package.json' },
    result: { success: true, text: 'ok', lines: 120 },
    durationMs: 2,
  });
  assert.ok(out.header.startsWith('▸ 读取 package.json'));
  assert.ok(out.header.includes('✓ 2ms'));
  assert.ok(out.header.includes('120 行'));
  assert.ok(out.header.includes('[Enter 展开]'));
});

test('running / error state marks stay honest', () => {
  const run = formatToolCardHeader({ name: 'Bash', input: { command: 'ls' } });
  assert.ok(run.header.includes('●'));
  const err = formatToolCardHeader({
    name: 'Bash',
    input: { command: 'false' },
    result: { success: false, error: 'EXIT_1' },
  });
  assert.ok(err.header.includes('✗') || err.reason.includes('EXIT_1'));
});
