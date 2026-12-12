'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runNoToolsPath } = require('./toolUseLoopNoTools');

test('no-tools path requests one bounded continuation for truncated replies', async () => {
  const events = [];
  const ctx = {
    _loopFsm: { fire: (...args) => events.push(args) },
    _answerEchoFinalizing: false,
    _stripToolCalls: (text) => text,
    _stripExecutionPlan: (text) => text,
    aiResult: { reply: 'partial answer' },
    _replyDedup: { collapseDuplicatedReply: (text) => text },
    _looksLikeProgressOnlyReply: () => false,
    normalizedStopReason: 'length',
    _lengthAutoContinueEnabled: true,
    _lengthRecoveryExhausted: false,
    _repetitionHandled: false,
    _lengthAutoContinueUsed: 0,
    _LENGTH_AUTO_CONTINUE_MAX: 1,
    _loopBreadcrumb: (...args) => events.push(args),
    currentMessage: '',
    lastActivityTime: 0,
  };

  const result = await runNoToolsPath(ctx);

  assert.deepEqual(result, { __loopControl: 'continue' });
  assert.equal(ctx._lengthAutoContinueUsed, 1);
  assert.match(ctx.currentMessage, /Continue EXACTLY/);
  assert.ok(ctx.lastActivityTime > 0);
  assert.deepEqual(events[0], ['no_tools', { iteration: undefined }]);
});
