'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { processToolUseResponse } = require('./toolUseLoopResponse');

test('response path forwards an urgent-steer retry from the error phase', async () => {
  const ctx = {
    aiResult: { errorType: 'cancelled' },
    URGENT_STEER_MAX: 2,
    consumeUrgentSteer: () => true,
    urgentSteerReissues: 0,
    currentMessage: 'original',
    _injectSteerIfPresent: (message) => `${message}\n[steer]`,
    getSteerMessages: () => [],
    traceAudit: null,
    _appLaunchInterruptPrecedenceEnabled: () => false,
  };

  const result = await processToolUseResponse(ctx);

  assert.deepEqual(result, { __loopControl: 'continue' });
  assert.equal(ctx.urgentSteerReissues, 1);
  assert.equal(ctx.currentMessage, 'original\n[steer]');
});
