'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReplChunkHandler } = require('./replSessionChunk');

test('chunk handler reads context lazily', () => {
  let reads = 0;
  const handler = createReplChunkHandler(() => {
    reads += 1;
    throw new Error('context read');
  });
  assert.equal(reads, 0);
  assert.throws(() => handler({ type: 'cost', cost: {} }), /context read/);
  assert.equal(reads, 1);
});

test('cost chunks update session tokens and spinner counters', () => {
  let sessionTokens = 0;
  let timerResetDone = false;
  const tokenCalls = [];
  const streamState = {};
  const handler = createReplChunkHandler(() => ({
    get _sessionTokens() { return sessionTokens; },
    set _sessionTokens(value) { sessionTokens = value; },
    get _timerResetDone() { return timerResetDone; },
    set _timerResetDone(value) { timerResetDone = value; },
    _tuiCtrl: null,
    _firstResponseAckScheduler: null,
    _briefRenderedLines: 0,
    spinner: {
      resetTimer() {},
      setTokens: (...args) => tokenCalls.push(args),
    },
    streamState,
  }));
  handler({ type: 'cost', cost: { totalTokens: 42, inputTokens: 10, outputTokens: 32 } });
  assert.equal(timerResetDone, true);
  assert.equal(sessionTokens, 42);
  assert.deepEqual(streamState.cost, { totalTokens: 42, inputTokens: 10, outputTokens: 32 });
  assert.deepEqual(tokenCalls, [[10, 'input'], [32, 'output']]);
});
