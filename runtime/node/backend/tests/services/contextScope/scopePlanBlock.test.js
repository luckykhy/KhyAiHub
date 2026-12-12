'use strict';

/**
 * scopePlanBlock.test.js — single renderer for `[System Context Scope]`.
 *
 * Pins the deterministic block shape shared by agenticHarness and the TUI, the
 * gate-off byte-for-byte fallback, and fail-soft planning.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isEnabled,
  renderScopePlanBlock,
  buildScopePlanBlock,
} = require('../../../src/services/domain/session/contextScope/scopePlanBlock.js');

test('isEnabled defaults on and honours explicit off words', () => {
  assert.equal(isEnabled({}), true);
  assert.equal(isEnabled({ KHY_CONTEXT_SCOPE: '1' }), true);
  for (const v of ['0', 'false', 'off', 'no', ' OFF ']) {
    assert.equal(isEnabled({ KHY_CONTEXT_SCOPE: v }), false);
  }
});

test('renders files, reasons, greps and stop reason', () => {
  const block = renderScopePlanBlock({
    readPlan: {
      files: [
        { path: 'src/a.js', reasons: ['精确符号', '近期文件'] },
        { path: 'src/b.js', reasons: [] },
      ],
      stopReason: 'confidence_satisfied',
      confidence: 0.86,
    },
    searchPlan: { grepPatterns: ['handleLogin'] },
  });
  assert.match(block, /^\[System Context Scope\]/);
  assert.match(block, /1\. src\/a\.js — 精确符号; 近期文件/);
  assert.match(block, /2\. src\/b\.js/);
  assert.match(block, /建议搜索: handleLogin/);
  assert.match(block, /停止原因: confidence_satisfied; 置信度: 0\.86/);
});

test('empty / malformed plans render as empty string', () => {
  assert.equal(renderScopePlanBlock(null), '');
  assert.equal(renderScopePlanBlock({}), '');
  assert.equal(renderScopePlanBlock({ readPlan: { files: [] }, searchPlan: { grepPatterns: [] } }), '');
});

test('gate off: builder returns empty string without touching the planner', async () => {
  const prev = process.env.KHY_CONTEXT_SCOPE;
  process.env.KHY_CONTEXT_SCOPE = '0';
  try {
    assert.equal(await buildScopePlanBlock({ task: 'fix handleLogin' }), '');
  } finally {
    if (prev === undefined) delete process.env.KHY_CONTEXT_SCOPE;
    else process.env.KHY_CONTEXT_SCOPE = prev;
  }
});

test('builder is fail-soft on an empty task', async () => {
  assert.equal(await buildScopePlanBlock({}), '');
});
