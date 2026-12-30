'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResultFinalizer } = require('./aiGatewayResultFinalizer');

function fixture(overrides = {}) {
  const calls = { stop: 0, clearGate: 0, endTrace: 0, complete: 0 };
  const finalize = createResultFinalizer({
    host: {},
    getOptions: () => ({}),
    getPrompt: () => 'prompt',
    getHasImageInput: () => false,
    getLanguageTracker: () => ({ finalize: () => ({ mode: 'strict' }) }),
    clearLanguageChunkGate: () => { calls.clearGate += 1; },
    getUcbPick: () => null,
    startTime: Date.now(),
    traceAudit: null,
    endTraceOnce: () => { calls.endTrace += 1; },
    completeGenerationOnce: () => { calls.complete += 1; },
    isNewRequest: false,
    dedupFp: null,
    failureExplainer: { buildFailureExplanation: () => null },
    defaultModelForApiPoolProvider: () => null,
    mergeAntiHallucinationNote: () => null,
    stopGatewayIdleWatchdog: () => { calls.stop += 1; },
    ...overrides,
  });
  return { finalize, calls };
}

test('result finalizer attaches route facts and language consistency exactly once', () => {
  const { finalize, calls } = fixture();
  const result = finalize({ success: false, content: 'cancelled', errorType: 'cancelled', attempts: [] }, { error: 'cancelled' });
  assert.equal(result.routeFact.attempted.adapter, '');
  assert.deepEqual(result.languageConsistency, { mode: 'strict' });
  assert.equal(calls.stop, 1);
  assert.equal(calls.clearGate, 1);
  assert.equal(calls.endTrace, 1);
  assert.equal(calls.complete, 1);
});

test('result finalizer reads mutable request state at call time', () => {
  let options = { requestId: 'first' };
  let prompt = 'first prompt';
  let hasImageInput = false;
  const { finalize } = fixture({
    getOptions: () => options,
    getPrompt: () => prompt,
    getHasImageInput: () => hasImageInput,
    failureExplainer: {
      buildFailureExplanation: (input) => {
        assert.equal(input.hasImage, hasImageInput);
        return null;
      },
    },
  });
  options = { requestId: 'second' };
  prompt = 'second prompt';
  hasImageInput = true;
  assert.doesNotThrow(() => finalize({ success: false, content: 'x', errorType: 'unknown', attempts: [] }));
});
