'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildFamilyUsageEvent } = require('../src/services/familyUsageEvent');

const context = {
  familyId: 'f1',
  profileId: 'p1',
  deviceId: 'd1',
  requestId: 'r1',
  operationId: 'op1',
};

test('event id is stable per operation and attempt', () => {
  const first = buildFamilyUsageEvent({ context, attemptOrdinal: 1, model: 'unknown-model' });
  const second = buildFamilyUsageEvent({ context, attemptOrdinal: 1, model: 'unknown-model' });
  const retry = buildFamilyUsageEvent({ context, attemptOrdinal: 2, model: 'unknown-model' });
  assert.equal(first.eventId, second.eventId);
  assert.notEqual(first.eventId, retry.eventId);
});

test('tokens are summed and unknown cost is not reported as zero', () => {
  const event = buildFamilyUsageEvent({
    context,
    model: 'definitely-unknown-model',
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 3 },
  });
  assert.equal(event.totalTokens, 15);
  assert.equal(event.costMicroUsd, null);
  assert.equal(event.costState, 'unknown');
  assert.equal(event.requestCount, 1);
});

test('unsent attempts do not increment request count', () => {
  const event = buildFamilyUsageEvent({ context, sent: false, model: 'unknown-model' });
  assert.equal(event.requestCount, 0);
});

test('events never contain key secrets or authorization headers', () => {
  const event = buildFamilyUsageEvent({
    context,
    model: 'unknown-model',
    keyId: 'key-1',
    attempt: { apiKey: 'secret', headers: { Authorization: 'Bearer secret' } },
  });
  assert.equal(JSON.stringify(event).includes('secret'), false);
  assert.equal(event.keyId, 'key-1');
});
