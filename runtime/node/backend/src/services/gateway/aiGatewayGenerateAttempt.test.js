'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createForwardGatewayChunk,
  createMaybeRecoverFromRefusal,
} = require('./aiGatewayGenerateAttempt');

test('forwardGatewayChunk reads context lazily and forwards visible text once', () => {
  let reads = 0;
  let firstChunkLogged = false;
  let forwardedVisibleTextLen = 0;
  let activity = 0;
  const diag = [];
  const chunks = [];
  const forward = createForwardGatewayChunk(() => {
    reads += 1;
    return {
      gatewayAbort: { signal: { aborted: false } },
      get _attemptAborted() { return false; },
      set _attemptAborted(_) {},
      get _firstChunkLogged() { return firstChunkLogged; },
      set _firstChunkLogged(value) { firstChunkLogged = value; },
      get _forwardedVisibleTextLen() { return forwardedVisibleTextLen; },
      set _forwardedVisibleTextLen(value) { forwardedVisibleTextLen = value; },
      _logGenerateDiagEvent: (...args) => diag.push(args),
      _shouldResetIdleForProgress: () => true,
      _touchGatewayActivity: () => { activity += 1; },
      languageTracker: null,
      languageChunkGate: null,
      originalOnChunk: (chunk) => chunks.push(chunk),
      startTime: Date.now(),
    };
  });
  assert.equal(reads, 0);
  const chunk = { type: 'text', text: 'hello' };
  forward(chunk);
  forward(chunk);
  assert.equal(reads, 1);
  assert.equal(firstChunkLogged, true);
  assert.equal(forwardedVisibleTextLen, 10);
  assert.equal(activity, 2);
  assert.equal(diag.length, 1);
  assert.deepEqual(chunks, [chunk, chunk]);
});

test('forwardGatewayChunk drops chunks after the language gate rejects them', () => {
  let attemptAborted = false;
  const chunks = [];
  const forward = createForwardGatewayChunk(() => ({
    gatewayAbort: { signal: { aborted: false } },
    get _attemptAborted() { return attemptAborted; },
    set _attemptAborted(value) { attemptAborted = value; },
    _firstChunkLogged: true,
    _forwardedVisibleTextLen: 0,
    _shouldResetIdleForProgress: () => false,
    languageTracker: null,
    languageChunkGate: { handleChunk: () => ({ forward: false }) },
    originalOnChunk: (chunk) => chunks.push(chunk),
  }));
  forward({ type: 'text', text: 'drop' });
  assert.equal(attemptAborted, true);
  assert.deepEqual(chunks, []);
});

test('maybeRecoverFromRefusal leaves unsuccessful results untouched', async () => {
  const result = { success: false, content: 'error' };
  const recover = createMaybeRecoverFromRefusal(() => ({ options: {} }));
  assert.equal(await recover(result), result);
  assert.deepEqual(result, { success: false, content: 'error' });
});
