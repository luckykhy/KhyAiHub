'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareToolUseTurn } = require('./toolUseLoopTurnPrep');

test('turn prep settles an externally cancelled request before model dispatch', async () => {
  const events = [];
  const ctx = {
    budget: { used: 2, consume: () => events.push('consume') },
    _gracePending: false,
    _turnCancelEnabled: true,
    externalSignal: { aborted: true, reason: 'user abort' },
    _loopBreadcrumb: (...args) => events.push(args),
    _jEnd: (...args) => events.push(args),
    lastResult: { reply: 'partial', provider: 'test' },
    toolCallLog: [],
    conversationMessages: [],
    _harnessProfile: {},
  };

  const result = await prepareToolUseTurn(ctx);

  assert.equal(result.__loopControl, 'return');
  assert.equal(result.value.cancelled, true);
  assert.equal(result.value.finalResponse, 'partial');
  assert.equal(result.value.iterations, 2);
  assert.deepEqual(events[0], 'consume');
  assert.deepEqual(events[1], ['turn-cancelled', { iteration: 2, reason: 'user abort' }]);
});
