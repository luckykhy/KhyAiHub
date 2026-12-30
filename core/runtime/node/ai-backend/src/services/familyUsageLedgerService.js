'use strict';

const crypto = require('crypto');
const { Op } = require('sequelize');
const {
  FamilyVault,
  FamilyUsageEvent,
  FamilyProfileDailyUsage,
} = require('@khy/shared/models');
const vaultService = require('./familyVaultService');

const { httpError, assertNoForbiddenFields, assertAllowedKeys, requiredString } = vaultService;
let schemaReady = null;

function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await vaultService.ensureSchema();
      // Additive only: existing event/aggregate rows are never rewritten.
      // eslint-disable-next-line no-await-in-loop
      await vaultService.ensureModelSchema(FamilyUsageEvent);
      // eslint-disable-next-line no-await-in-loop
      await vaultService.ensureModelSchema(FamilyProfileDailyUsage);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function dayKeyFor(timezone, date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function safeInteger(value, label, { optional = false, nullable = false } = {}) {
  if (value === undefined && optional) return 0;
  if (value === null && nullable) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw httpError(400, `${label} must be a non-negative safe integer${nullable ? ' or null' : ''}`);
  }
  return value;
}

function aliasedInteger(raw, canonicalKey, aliasKey, label, options = {}) {
  const canonical = raw[canonicalKey];
  const alias = raw[aliasKey];
  if (canonical !== undefined && alias !== undefined && canonical !== alias) {
    throw httpError(400, `${canonicalKey} and ${aliasKey} must match when both are provided`);
  }
  return safeInteger(canonical !== undefined ? canonical : alias, label, options);
}

function optionalText(value, label, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw httpError(400, `${label} must be a string of at most ${maxLength} characters or null`);
  }
  return value;
}

function parseOccurredAt(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw httpError(400, 'event.occurredAt milliseconds must be a safe integer');
  }
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(timestamp) || Number.isNaN(new Date(timestamp).getTime())) {
    throw httpError(400, 'event.occurredAt must be an ISO timestamp or milliseconds');
  }
  return new Date(timestamp);
}

function normalizeEvent(raw) {
  assertNoForbiddenFields(raw, 'event');
  assertAllowedKeys(raw, [
    'eventId',
    'profileId',
    'occurredAt',
    'provider',
    'model',
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'amountMicroUsd',
    'costMicroUsd',
    'costState',
    'requestCount',
    'totalTokens',
    'operationId',
    'attemptOrdinal',
    'keyId',
    'adapter',
    'outcome',
    'httpStatus',
    'failureKind',
    'retryAfterUntil',
  ], 'event');
  const eventId = requiredString(raw.eventId, 'event.eventId', 160);
  const profileId = requiredString(raw.profileId, 'event.profileId', 160);
  const occurredAt = parseOccurredAt(raw.occurredAt);
  const provider = raw.provider === undefined ? '' : requiredString(raw.provider, 'event.provider', 120);
  const model = raw.model === undefined ? '' : requiredString(raw.model, 'event.model', 200);
  const inputTokens = safeInteger(raw.inputTokens, 'event.inputTokens', { optional: true });
  const outputTokens = safeInteger(raw.outputTokens, 'event.outputTokens', { optional: true });
  const cachedInputTokens = aliasedInteger(
    raw, 'cacheReadTokens', 'cachedInputTokens', 'event.cacheReadTokens', { optional: true }
  );
  const cacheWriteTokens = safeInteger(raw.cacheWriteTokens, 'event.cacheWriteTokens', { optional: true });
  const costMicroUsd = aliasedInteger(
    raw, 'costMicroUsd', 'amountMicroUsd', 'event.costMicroUsd', { optional: true, nullable: true }
  );
  const requestCount = raw.requestCount === undefined
    ? 1
    : safeInteger(raw.requestCount, 'event.requestCount');
  if (requestCount !== 0 && requestCount !== 1) {
    throw httpError(400, 'event.requestCount must be 0 or 1');
  }
  const computedTotal = inputTokens + outputTokens;
  if (!Number.isSafeInteger(computedTotal)) throw httpError(400, 'event.totalTokens exceeds the safe integer range');
  const totalTokens = raw.totalTokens === undefined
    ? computedTotal
    : safeInteger(raw.totalTokens, 'event.totalTokens');
  let costState = raw.costState === undefined
    ? (costMicroUsd === null ? 'unknown' : 'known')
    : requiredString(raw.costState, 'event.costState', 24).toLowerCase();
  if (!['known', 'unknown', 'pending', 'estimated'].includes(costState)) {
    throw httpError(400, 'event.costState must be known, unknown, pending, or estimated');
  }
  if (costMicroUsd === null && costState === 'known') costState = 'unknown';
  const attemptOrdinal = raw.attemptOrdinal === undefined
    ? null
    : safeInteger(raw.attemptOrdinal, 'event.attemptOrdinal', { nullable: true });
  const httpStatus = raw.httpStatus === undefined
    ? null
    : safeInteger(raw.httpStatus, 'event.httpStatus', { nullable: true });
  if (httpStatus !== null && (httpStatus < 100 || httpStatus > 599)) {
    throw httpError(400, 'event.httpStatus must be between 100 and 599');
  }
  let retryAfterUntil = null;
  if (raw.retryAfterUntil !== undefined && raw.retryAfterUntil !== null) {
    if (typeof raw.retryAfterUntil === 'number' && !Number.isSafeInteger(raw.retryAfterUntil)) {
      throw httpError(400, 'event.retryAfterUntil milliseconds must be a safe integer');
    }
    const retryAt = typeof raw.retryAfterUntil === 'number'
      ? raw.retryAfterUntil
      : Date.parse(raw.retryAfterUntil);
    if (!Number.isFinite(retryAt) || Number.isNaN(new Date(retryAt).getTime())) {
      throw httpError(400, 'event.retryAfterUntil must be an ISO timestamp or milliseconds');
    }
    retryAfterUntil = new Date(retryAt);
  }
  const normalized = {
    eventId,
    profileId,
    occurredAt: occurredAt.toISOString(),
    provider,
    model,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    totalTokens,
    requestCount,
    amountMicroUsd: costMicroUsd === null ? 0 : costMicroUsd,
    costMicroUsd,
    costState,
    operationId: optionalText(raw.operationId, 'event.operationId', 160),
    attemptOrdinal,
    keyId: optionalText(raw.keyId, 'event.keyId', 160),
    adapter: optionalText(raw.adapter, 'event.adapter', 120),
    outcome: optionalText(raw.outcome, 'event.outcome', 120),
    httpStatus,
    failureKind: optionalText(raw.failureKind, 'event.failureKind', 120),
    retryAfterUntil: retryAfterUntil ? retryAfterUntil.toISOString() : null,
  };
  const canonical = JSON.stringify(normalized);
  normalized.payloadHash = crypto.createHash('sha256').update(canonical).digest('hex');
  normalized.occurredAt = occurredAt;
  normalized.retryAfterUntil = retryAfterUntil;
  return normalized;
}

function mergeCostState(current, next) {
  if (current === 'unknown' || next === 'unknown') return 'unknown';
  if (current === 'pending' || next === 'pending') return 'pending';
  if (current === 'estimated' || next === 'estimated') return 'estimated';
  return 'known';
}

async function ingestEvents(userId, familyId, deviceId, body) {
  assertNoForbiddenFields({ familyId: body.familyId });
  assertAllowedKeys(body, ['familyId', 'events'], 'batch');
  if (!Array.isArray(body.events) || body.events.length === 0 || body.events.length > 1000) {
    throw httpError(400, 'batch.events must contain between 1 and 1000 events');
  }
  let batchFamilyId = body.familyId;
  const events = body.events.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    if (raw.familyId === undefined) return raw;
    if (batchFamilyId === undefined) batchFamilyId = raw.familyId;
    if (raw.familyId !== batchFamilyId) throw httpError(400, 'All events must belong to one family');
    const { familyId: ignored, ...rest } = raw;
    return rest;
  });
  if (typeof batchFamilyId !== 'string' || batchFamilyId.length === 0) {
    throw httpError(400, 'familyId is required');
  }
  familyId = batchFamilyId;
  await ensureSchema();
  const { sequelize } = require('@khy/shared/models');
  await vaultService.authorizeFamilyAccess(userId, familyId, deviceId);
  const results = [];

  for (const raw of events) {
    let eventId = raw && raw.eventId;
    let profileId = raw && raw.profileId;
    try {
      const normalized = normalizeEvent(raw);
      eventId = normalized.eventId;
      profileId = normalized.profileId;
      const outcome = await sequelize.transaction(async (transaction) => {
        // Serialize ingestion per family so insert + aggregate update is atomic
        // and concurrent batches cannot double-count an idempotency key.
        // eslint-disable-next-line no-await-in-loop
        const currentVault = await FamilyVault.findByPk(familyId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!currentVault) throw httpError(404, 'Family vault not found');
        const dayKey = dayKeyFor(currentVault.timezone, normalized.occurredAt);
        // eslint-disable-next-line no-await-in-loop
        const existing = await FamilyUsageEvent.findOne({
          where: { familyId, profileId: normalized.profileId, eventId: normalized.eventId },
          transaction,
        });
        if (existing) {
          return {
            eventId: existing.eventId,
            profileId: existing.profileId,
            status: existing.payloadHash === normalized.payloadHash ? 'duplicate' : 'conflict',
          };
        }

        // eslint-disable-next-line no-await-in-loop
        await FamilyUsageEvent.create({
          familyId,
          profileId: normalized.profileId,
          eventId: normalized.eventId,
          occurredAt: normalized.occurredAt,
          dayKey,
          timezoneVersion: currentVault.timezoneVersion,
          provider: normalized.provider,
          model: normalized.model,
          inputTokens: normalized.inputTokens,
          outputTokens: normalized.outputTokens,
          cachedInputTokens: normalized.cachedInputTokens,
          cacheWriteTokens: normalized.cacheWriteTokens,
          totalTokens: normalized.totalTokens,
          requestCount: normalized.requestCount,
          amountMicroUsd: normalized.amountMicroUsd,
          costMicroUsd: normalized.costMicroUsd,
          costState: normalized.costState,
          operationId: normalized.operationId,
          attemptOrdinal: normalized.attemptOrdinal,
          keyId: normalized.keyId,
          adapter: normalized.adapter,
          outcome: normalized.outcome,
          httpStatus: normalized.httpStatus,
          failureKind: normalized.failureKind,
          retryAfterUntil: normalized.retryAfterUntil,
          payloadHash: normalized.payloadHash,
        }, { transaction });

        const where = {
          familyId,
          profileId: normalized.profileId,
          dayKey,
          timezoneVersion: currentVault.timezoneVersion,
        };
        // eslint-disable-next-line no-await-in-loop
        let daily = await FamilyProfileDailyUsage.findOne({ where, transaction });
        const deltas = {
          eventCount: 1,
          requestCount: normalized.requestCount,
          inputTokens: normalized.inputTokens,
          outputTokens: normalized.outputTokens,
          cachedInputTokens: normalized.cachedInputTokens,
          cacheWriteTokens: normalized.cacheWriteTokens,
          totalTokens: normalized.totalTokens,
          amountMicroUsd: normalized.amountMicroUsd,
          costMicroUsd: normalized.amountMicroUsd,
        };
        if (daily) {
          // eslint-disable-next-line no-await-in-loop
          await daily.increment(deltas, { transaction });
          // eslint-disable-next-line no-await-in-loop
          await daily.update({ costState: mergeCostState(daily.costState, normalized.costState) }, { transaction });
        } else {
          // eslint-disable-next-line no-await-in-loop
          daily = await FamilyProfileDailyUsage.create({
            ...where,
            ...deltas,
            costState: normalized.costMicroUsd === null ? 'unknown' : normalized.costState,
          }, { transaction });
        }
        return { eventId: normalized.eventId, profileId: normalized.profileId, status: 'inserted', dayKey };
      });
      results.push(outcome);
    } catch (err) {
      if (err && err.name === 'SequelizeUniqueConstraintError') {
        const existing = await FamilyUsageEvent.findOne({
          where: { familyId, profileId, eventId },
        });
        if (existing) {
          results.push({
            eventId: existing.eventId,
            profileId: existing.profileId,
            status: 'conflict',
          });
          continue;
        }
      }
      results.push({
        eventId: typeof eventId === 'string' ? eventId : null,
        profileId: typeof profileId === 'string' ? profileId : null,
        status: 'rejected',
        code: err && err.statusCode ? err.statusCode : 500,
        message: err && err.statusCode && err.statusCode < 500
          ? err.message
          : 'Ingestion failed',
      });
    }
  }
  const acceptedEventIds = results.filter((r) => r.status === 'inserted').map((r) => r.eventId);
  const duplicateEventIds = results.filter((r) => r.status === 'duplicate').map((r) => r.eventId);
  const rejected = results
    .filter((r) => r.status === 'rejected' || r.status === 'conflict')
    .map((r) => ({ ...r, reason: r.status === 'conflict' ? 'conflict' : r.message }));
  return { results, acceptedEventIds, duplicateEventIds, rejected };
}

function serializeAggregate(row) {
  const value = row.get({ plain: true });
  for (const key of [
    'eventCount', 'requestCount', 'inputTokens', 'outputTokens', 'cachedInputTokens',
    'cacheWriteTokens', 'totalTokens', 'amountMicroUsd', 'costMicroUsd',
  ]) {
    const n = Number(value[key]);
    value[key] = Number.isSafeInteger(n) ? n : value[key];
  }
  return value;
}

async function listDailyUsage(userId, familyId, deviceId, query = {}) {
  await ensureSchema();
  await vaultService.authorizeFamilyAccess(userId, familyId, deviceId);
  const where = { familyId };
  if (query.profileId !== undefined) where.profileId = requiredString(query.profileId, 'profileId', 160);
  if (query.timezoneVersion !== undefined) {
    const version = Number(query.timezoneVersion);
    if (!Number.isSafeInteger(version) || version < 1) throw httpError(400, 'timezoneVersion must be a positive integer');
    where.timezoneVersion = version;
  }
  if (query.from !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(query.from)) throw httpError(400, 'from must be YYYY-MM-DD');
    where.dayKey = { ...(where.dayKey || {}), [Op.gte]: query.from };
  }
  if (query.to !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(query.to)) throw httpError(400, 'to must be YYYY-MM-DD');
    where.dayKey = { ...(where.dayKey || {}), [Op.lte]: query.to };
  }
  const rows = await FamilyProfileDailyUsage.findAll({
    where,
    order: [['dayKey', 'ASC'], ['profileId', 'ASC'], ['timezoneVersion', 'ASC']],
    limit: 1000,
  });
  return rows.map(serializeAggregate);
}

async function listEvents(userId, familyId, deviceId, query = {}) {
  await ensureSchema();
  await vaultService.authorizeFamilyAccess(userId, familyId, deviceId);
  const where = { familyId };
  if (query.profileId !== undefined) where.profileId = requiredString(query.profileId, 'profileId', 160);
  if (query.eventId !== undefined) where.eventId = requiredString(query.eventId, 'eventId', 160);
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw httpError(400, 'limit must be between 1 and 500');
  const rows = await FamilyUsageEvent.findAll({
    where,
    order: [['occurredAt', 'DESC']],
    limit,
  });
  return rows.map((row) => {
    const value = row.get({ plain: true });
    delete value.payloadHash;
    for (const key of [
      'inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens',
      'totalTokens', 'requestCount', 'amountMicroUsd', 'costMicroUsd',
    ]) {
      if (value[key] === null) continue;
      const n = Number(value[key]);
      value[key] = Number.isSafeInteger(n) ? n : value[key];
    }
    return value;
  });
}

async function getToday(userId, familyId, deviceId, profileId) {
  await ensureSchema();
  const normalizedProfileId = requiredString(profileId, 'profileId', 160);
  const { vault } = await vaultService.authorizeFamilyAccess(userId, familyId, deviceId);
  const dayKey = dayKeyFor(vault.timezone, new Date());
  const row = await FamilyProfileDailyUsage.findOne({
    where: { familyId, profileId: normalizedProfileId, dayKey, timezoneVersion: vault.timezoneVersion },
  });
  const empty = {
    familyId,
    profileId: normalizedProfileId,
    dayKey,
    timezoneVersion: vault.timezoneVersion,
    eventCount: 0,
    requestCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    amountMicroUsd: 0,
    costMicroUsd: 0,
    costState: 'unknown',
  };
  return row ? serializeAggregate(row) : empty;
}

module.exports = {
  ensureSchema,
  dayKeyFor,
  normalizeEvent,
  ingestEvents,
  listDailyUsage,
  listEvents,
  getToday,
};
