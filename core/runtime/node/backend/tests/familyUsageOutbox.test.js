'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FamilyUsageOutbox } = require('../src/services/familyUsageOutbox');

async function withOutbox(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-outbox-'));
  const outbox = new FamilyUsageOutbox({ filePath: path.join(dir, 'outbox.db') });
  try {
    return await run(outbox, dir);
  } finally {
    outbox.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function event(eventId, overrides = {}) {
  return {
    eventId,
    familyId: 'family-1',
    profileId: 'profile-1',
    deviceId: 'device-1',
    requestId: 'request-1',
    attemptOrdinal: 1,
    occurredAt: 1700000000000,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costMicroUsd: 2,
    requestCount: 1,
    ...overrides,
  };
}

test('enqueue is idempotent for identical events and rejects payload mutation', async () => {
  await withOutbox((outbox) => {
    assert.deepEqual(outbox.enqueue(event('e1')), { inserted: true, eventId: 'e1' });
    assert.deepEqual(outbox.enqueue(event('e1')), { inserted: false, eventId: 'e1' });
    assert.throws(() => outbox.enqueue(event('e1', { totalTokens: 16 })), /payload conflict/);
    assert.equal(outbox.pending().length, 1);
  });
});

test('flush acknowledges accepted and duplicate events exactly once', async () => {
  await withOutbox(async (outbox) => {
    outbox.enqueue(event('e1'));
    outbox.enqueue(event('e2'));
    const result = await outbox.flush(async (events) => ({
      acceptedEventIds: [events[0].eventId],
      duplicateEventIds: [events[1].eventId],
    }));
    assert.deepEqual(result, { sent: 2, remaining: 0 });
    assert.equal(outbox.pending().length, 0);
    const states = Object.fromEntries(outbox.stats().map((row) => [row.state, row.count]));
    assert.equal(states.synced, 2);
  });
});

test('failed events remain durable and retry later', async () => {
  await withOutbox(async (outbox) => {
    outbox.enqueue(event('e1'));
    await outbox.flush(async () => ({ rejected: [{ eventId: 'e1', error: 'offline' }] }));
    assert.equal(outbox.pending({ now: Date.now() + 1 }).length, 0);
    assert.equal(outbox.pending({ now: Date.now() + 600000 }).length, 1);
    assert.equal(outbox.stats().find((row) => row.state === 'retry').count, 1);
  });
});

test('restart preserves pending events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-family-outbox-'));
  const filePath = path.join(dir, 'outbox.db');
  let outbox = new FamilyUsageOutbox({ filePath });
  outbox.enqueue(event('e1'));
  outbox.close();
  outbox = new FamilyUsageOutbox({ filePath });
  try {
    assert.equal(outbox.pending().length, 1);
    assert.equal(outbox.pending()[0].event.totalTokens, 15);
  } finally {
    outbox.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
