'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAdapterCascade } = require('./aiGatewayAdapterCascade');

test('adapter cascade completes normally when there are no candidates', async () => {
  const result = await runAdapterCascade({
    _adapterIdx: 0,
    orderedAdapters: [],
  });
  assert.deepEqual(result, { __cascadeReturn: false });
});

test('adapter cascade propagates an early hard-timeout result to the host', async () => {
  const marker = { success: false, errorType: 'timeout' };
  const messages = [];
  const result = await runAdapterCascade({
    _adapterIdx: 0,
    orderedAdapters: [{ key: 'api' }],
    _relaxRestart: false,
    gatewayAbort: { signal: { aborted: true, reason: 'hard timeout' } },
    normalizeAbortReason: (reason) => reason,
    emitStatus: (message) => messages.push(message),
    finishResult: () => marker,
    allAttempts: [],
  });
  assert.equal(result.__cascadeReturn, true);
  assert.equal(result.value, marker);
  assert.ok(messages.some((message) => message.includes('硬超时')));
});
