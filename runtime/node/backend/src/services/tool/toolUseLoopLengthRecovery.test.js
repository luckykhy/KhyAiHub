'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLengthRecoveryPath } = require('./toolUseLoopLengthRecovery');

test('length recovery escalates the token cap and requests continuation', async () => {
  const ctx = {
    effectiveChatOpts: { contextWindowTokens: 8192, maxTokens: 1024 },
    normalizedStopReason: 'length',
    _truncationContinuations: 0,
    _truncationAccumulator: '',
    _maxTokensRecovery: {
      shouldRecover: () => ({ shouldEscalate: true, nextMax: 4096 }),
      isNegligibleContinuation: () => false,
      isRepetitiveContinuation: () => false,
      buildContinuationPrompt: (text) => `continue:${text}`,
      resolveMaxRecoveryAttempts: () => 3,
    },
    _truncationMinChars: 10,
    _negligibleContinuations: 0,
    _maxNegligibleContinuations: 2,
    aiResult: { reply: 'half answer' },
    iteration: 1,
    currentMessage: '',
    lastActivityTime: 0,
  };

  const result = await runLengthRecoveryPath(ctx);

  assert.deepEqual(result, { __loopControl: 'continue' });
  assert.equal(ctx.effectiveChatOpts.maxTokens, 4096);
  assert.equal(ctx._truncationContinuations, 1);
  assert.equal(ctx.currentMessage, 'continue:half answer');
  assert.ok(ctx.lastActivityTime > 0);
});
