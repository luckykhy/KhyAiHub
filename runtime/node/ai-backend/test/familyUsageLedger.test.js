'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');

const TMP_DB = path.join(os.tmpdir(), `khy-family-usage-ledger-${process.pid}.db`);
process.env.DB_TYPE = 'sqlite';
process.env.SQLITE_DB_PATH = TMP_DB;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-family-usage';
process.env.NODE_ENV = 'test';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { sequelize, User } = require('@khy/shared/models');
const vaultRouter = require('../src/routes/familyVault');
const usageRouter = require('../src/routes/familyUsage');
const { dayKeyFor } = require('../src/services/familyUsageLedgerService');

let app;
let owner;
let outsider;
let family;
let recoveryCode;
let deviceId;

function tokenFor(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

const auth = (user) => ['Authorization', `Bearer ${tokenFor(user.id)}`];
const device = () => ['X-Khy-Device-Id', deviceId];

function event(eventId, overrides = {}) {
  return {
    eventId,
    profileId: 'profile-a',
    occurredAt: '2026-03-01T12:00:00.000Z',
    provider: 'test-provider',
    model: 'test-model',
    inputTokens: 10,
    outputTokens: 5,
    cachedInputTokens: 2,
    amountMicroUsd: 1234,
    ...overrides,
  };
}

async function batch(events, user = owner) {
  return request(app)
    .post(`/api/family-usage/families/${family.id}/events:batch`)
    .set(...auth(user))
    .set(...device())
    .send({ events });
}

beforeAll(async () => {
  await sequelize.sync({ force: true });
  owner = await User.create({ username: 'usage-owner', email: 'usage-owner@test.local', password: 'pw-owner-123' });
  outsider = await User.create({ username: 'usage-outsider', email: 'usage-outsider@test.local', password: 'pw-outsider-123' });

  app = express();
  app.use(express.json());
  app.use('/api/family-vault', vaultRouter);
  app.use('/api/family-usage', usageRouter);

  const created = await request(app)
    .post('/api/family-vault/vaults')
    .set(...auth(owner))
    .send({ name: 'Usage family', timezone: 'America/New_York' });
  expect(created.status).toBe(201);
  family = created.body.data.vault;
  recoveryCode = created.body.data.recoveryCode;

  const joined = await request(app)
    .post(`/api/family-vault/vaults/${family.id}/devices/join`)
    .set(...auth(owner))
    .send({ recoveryCode, deviceName: 'usage-device' });
  expect(joined.status).toBe(201);
  deviceId = joined.body.data.device.id;
});

afterAll(async () => {
  await sequelize.close();
  try { fs.unlinkSync(TMP_DB); } catch { /* ignore */ }
});

describe('family usage ledger', () => {
  test('requires family membership and an active device', async () => {
    const res = await batch([event('outsider-event')], outsider);
    expect(res.status).toBe(403);
  });

  test('100 identical ingestions insert once and never double-count', async () => {
    const events = Array.from({ length: 100 }, () => event('repeat-100'));
    const first = await batch(events);
    expect(first.status).toBe(200);
    expect(first.body.data.results.filter((r) => r.status === 'inserted')).toHaveLength(1);
    expect(first.body.data.results.filter((r) => r.status === 'duplicate')).toHaveLength(99);

    const second = await batch(events);
    expect(second.status).toBe(200);
    expect(second.body.data.results.every((r) => r.status === 'duplicate')).toBe(true);

    const daily = await request(app)
      .get(`/api/family-usage/families/${family.id}/daily?profileId=profile-a`)
      .set(...auth(owner))
      .set(...device());
    expect(daily.status).toBe(200);
    const row = daily.body.data.find((r) => r.dayKey === '2026-03-01');
    expect(row.eventCount).toBe(1);
    expect(row.amountMicroUsd).toBe(1234);
  });

  test('same event id with different payload is a per-item conflict', async () => {
    const res = await batch([event('repeat-100', { amountMicroUsd: 9999 })]);
    expect(res.status).toBe(200);
    expect(res.body.data.results[0].status).toBe('conflict');

    const daily = await request(app)
      .get(`/api/family-usage/families/${family.id}/daily?profileId=profile-a`)
      .set(...auth(owner))
      .set(...device());
    const row = daily.body.data.find((r) => r.dayKey === '2026-03-01');
    expect(row.eventCount).toBe(1);
    expect(row.amountMicroUsd).toBe(1234);
  });

  test('out-of-order events aggregate by their own server-computed day', async () => {
    const res = await batch([
      event('out-of-order-2', { eventId: 'out-of-order-2', occurredAt: '2026-03-02T12:00:00.000Z' }),
      event('out-of-order-1', { eventId: 'out-of-order-1', occurredAt: '2026-03-01T12:00:00.000Z' }),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.data.results.map((r) => r.status)).toEqual(['inserted', 'inserted']);

    const daily = await request(app)
      .get(`/api/family-usage/families/${family.id}/daily?profileId=profile-a&from=2026-03-01&to=2026-03-02`)
      .set(...auth(owner))
      .set(...device());
    expect(daily.body.data.map((r) => r.dayKey)).toEqual(['2026-03-01', '2026-03-02']);
    expect(daily.body.data.map((r) => r.eventCount)).toEqual([2, 1]);
  });

  test('uses family timezone and preserves timezoneVersion across a timezone change', async () => {
    expect(dayKeyFor('America/New_York', new Date('2026-01-02T02:00:00.000Z'))).toBe('2026-01-01');

    const before = await batch([
      event('timezone-v1', {
        eventId: 'timezone-v1',
        occurredAt: '2026-01-02T02:00:00.000Z',
        amountMicroUsd: 100,
      }),
    ]);
    expect(before.body.data.results[0]).toMatchObject({ status: 'inserted', dayKey: '2026-01-01' });

    const changed = await request(app)
      .patch(`/api/family-vault/vaults/${family.id}`)
      .set(...auth(owner))
      .set(...device())
      .send({ timezone: 'UTC' });
    expect(changed.status).toBe(200);
    expect(changed.body.data.timezoneVersion).toBe(2);

    const after = await batch([
      event('timezone-v2', {
        eventId: 'timezone-v2',
        occurredAt: '2026-01-02T02:00:00.000Z',
        amountMicroUsd: 200,
      }),
    ]);
    expect(after.body.data.results[0]).toMatchObject({ status: 'inserted', dayKey: '2026-01-02' });

    const daily = await request(app)
      .get(`/api/family-usage/families/${family.id}/daily?profileId=profile-a&from=2026-01-01&to=2026-01-02`)
      .set(...auth(owner))
      .set(...device());
    expect(daily.body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ dayKey: '2026-01-01', timezoneVersion: 1, amountMicroUsd: 100 }),
      expect.objectContaining({ dayKey: '2026-01-02', timezoneVersion: 2, amountMicroUsd: 200 }),
    ]));
  });

  test('accepts canonical usage fields, aliases, millis time, and unknown cost', async () => {
    const occurredAt = Date.parse('2026-04-01T12:00:00.000Z');
    const canonical = {
      eventId: 'canonical-event',
      profileId: 'profile-a',
      occurredAt,
      provider: 'canonical-provider',
      model: 'canonical-model',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      costMicroUsd: 2500,
      costState: 'known',
      requestCount: 0,
      totalTokens: 20,
      operationId: 'op-1',
      attemptOrdinal: 2,
      keyId: 'opaque-key-id',
      adapter: 'test-adapter',
      outcome: 'not-sent',
      httpStatus: 429,
      failureKind: 'rate-limit',
      retryAfterUntil: '2026-04-01T12:00:05.000Z',
    };
    const ingested = await batch([canonical]);
    expect(ingested.status).toBe(200);
    expect(ingested.body.data.acceptedEventIds).toEqual(['canonical-event']);

    const events = await request(app)
      .get(`/api/family-usage/families/${family.id}/events?profileId=profile-a&eventId=canonical-event`)
      .set(...auth(owner))
      .set(...device());
    expect(events.body.data[0]).toMatchObject({
      cachedInputTokens: 3,
      cacheWriteTokens: 4,
      totalTokens: 20,
      requestCount: 0,
      amountMicroUsd: 2500,
      costMicroUsd: 2500,
      costState: 'known',
      operationId: 'op-1',
      attemptOrdinal: 2,
      keyId: 'opaque-key-id',
      adapter: 'test-adapter',
      outcome: 'not-sent',
      httpStatus: 429,
      failureKind: 'rate-limit',
    });

    const unknown = await batch([{
      eventId: 'unknown-cost-event',
      profileId: 'profile-a',
      occurredAt: '2026-04-01T13:00:00.000Z',
      costMicroUsd: null,
      requestCount: 0,
      totalTokens: 7,
    }]);
    expect(unknown.body.data.results[0].status).toBe('inserted');

    const daily = await request(app)
      .get(`/api/family-usage/families/${family.id}/daily?profileId=profile-a&from=2026-04-01&to=2026-04-01`)
      .set(...auth(owner))
      .set(...device());
    expect(daily.body.data[0]).toMatchObject({
      eventCount: 2,
      requestCount: 0,
      totalTokens: 27,
      amountMicroUsd: 2500,
      costMicroUsd: 2500,
      costState: 'unknown',
    });

    const today = await request(app)
      .get('/api/family-usage/profiles/profile-a/today')
      .set(...auth(owner))
      .set(...device());
    expect(today.body.data).toEqual(expect.objectContaining({
      dayKey: expect.any(String),
      costMicroUsd: expect.any(Number),
      totalTokens: expect.any(Number),
      requestCount: expect.any(Number),
      eventCount: expect.any(Number),
      costState: expect.any(String),
    }));
  });

  test('supports the CLI batch aliases and profile today summary', async () => {
    const res = await request(app)
      .post('/api/family-usage/events:batch')
      .set(...auth(owner))
      .set(...device())
      .send({ events: [event('cli-alias-event', { familyId: family.id })] });
    expect(res.status).toBe(200);
    expect(res.body.data.acceptedEventIds).toEqual(['cli-alias-event']);
    expect(res.body.data.duplicateEventIds).toEqual([]);
    expect(res.body.data.rejected).toEqual([]);

    const today = await request(app)
      .get('/api/family-usage/profiles/profile-a/today')
      .set(...auth(owner))
      .set(...device());
    expect(today.status).toBe(200);
    expect(today.body.data).toMatchObject({ familyId: family.id, profileId: 'profile-a' });
    expect(today.body.data.dayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('rejects forbidden fields and non-integer money per item', async () => {
    const res = await batch([
      event('forbidden-event', { apiKey: 'not-accepted' }),
      event('float-money', { amountMicroUsd: 1.5 }),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.data.results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  });
});
