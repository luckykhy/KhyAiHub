'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runErrorPath } = require('./toolUseLoopError');

test('cancelled turn with urgent steer reissues the current message', async () => {
  const ctx = {
    aiResult: { errorType: 'cancelled' },
    consumeUrgentSteer: () => true,
    urgentSteerReissues: 0,
    URGENT_STEER_MAX: 2,
    currentMessage: 'original',
    _injectSteerIfPresent: (message) => `${message}\n[steer correction]`,
    getSteerMessages: () => [],
    traceAudit: null,
  };

  const result = await runErrorPath(ctx);

  assert.deepEqual(result, { __loopControl: 'continue' });
  assert.equal(ctx.urgentSteerReissues, 1);
  assert.equal(ctx.currentMessage, 'original\n[steer correction]');
});
