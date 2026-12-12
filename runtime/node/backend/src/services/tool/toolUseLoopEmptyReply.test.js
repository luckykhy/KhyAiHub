'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runEmptyReplyPath } = require('./toolUseLoopEmptyReply');

test('empty grace turn returns the honest fallback without another retry', async () => {
  const ctx = {
    externalSignal: null,
    _graceTurnUsed: true,
    _loopBreadcrumb: () => {},
    iteration: 3,
    totalToolCalls: 1,
    _finalExit: (reason, ok, value) => ({ reason, ok, value }),
    _buildLoopEndFallbackReply: () => 'No final answer was produced.',
    toolCallLog: [],
    originalUserMessage: 'task',
    _strayMalformedCallDropped: false,
    aiResult: { provider: 'test', tokenUsage: { total: 4 } },
    _usageTotals: {},
    _cumulativeUsage: (_totals, usage) => usage,
    conversationMessages: [],
    _harnessProfile: {},
  };

  const result = await runEmptyReplyPath(ctx);

  assert.equal(result.__loopControl, 'return');
  assert.equal(result.value.reason, 'grace-empty-fallback');
  assert.equal(result.value.value.finalResponse, 'No final answer was produced.');
  assert.equal(result.value.value.graceFallback, true);
});
