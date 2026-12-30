'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReplChatFunction } = require('./replSessionChat');

test('chat function reads context lazily and resets stream state', async () => {
  let reads = 0;
  let busyStreaming = true;
  let streamState;
  const chat = createReplChatFunction(() => {
    reads += 1;
    return {
      get _busyStreaming() { return busyStreaming; },
      set _busyStreaming(value) { busyStreaming = value; },
      get streamState() { return streamState; },
      set streamState(value) { streamState = value; },
      _flushDeferredStatuses() {},
      _createStreamingMdState() { throw new Error('stop after reset'); },
    };
  });
  assert.equal(reads, 0);
  await assert.rejects(() => chat('hello'), /stop after reset/);
  assert.equal(reads, 1);
  assert.equal(busyStreaming, false);
  assert.equal(streamState.phase, 'idle');
  assert.equal(streamState._inToolLoop, true);
});
