'use strict';

/**
 * Build immutable, secret-free usage events at the upstream attempt boundary.
 */

const crypto = require('crypto');
const { estimateCostDetailed } = require('./modelPricing');

function _integer(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function buildFamilyUsageEvent(input = {}) {
  const context = input.context || {};
  const attempt = input.attempt || {};
  const usage = input.usage || attempt.usage || {};
  const operationId = String(input.operationId || context.operationId || context.requestId || '');
  const attemptOrdinal = _integer(input.attemptOrdinal ?? attempt.ordinal) || 1;
  if (!operationId) throw new TypeError('operationId is required');
  const eventId = crypto
    .createHash('sha256')
    .update(`${operationId}:${attemptOrdinal}`)
    .digest('hex');

  const model = String(input.model || attempt.model || context.model || '').slice(0, 200);
  const pricing = estimateCostDetailed(
    _integer(usage.inputTokens || usage.promptTokens),
    _integer(usage.outputTokens || usage.completionTokens),
    model,
    input.pricingOptions || {}
  );
  const costMicroUsd =
    pricing.costUSD === null || pricing.costUSD === undefined
      ? null
      : Math.round(Number(pricing.costUSD) * 1_000_000);
  const costState = costMicroUsd === null
    ? 'unknown'
    : pricing.state === 'assumed' || pricing.state === 'flat'
      ? 'estimated'
      : 'known';
  const sent = input.sent !== false && attempt.sent !== false;
  const inputTokens = _integer(usage.inputTokens || usage.promptTokens);
  const outputTokens = _integer(usage.outputTokens || usage.completionTokens);
  const cacheReadTokens = _integer(usage.cacheReadTokens);
  const cacheWriteTokens = _integer(usage.cacheWriteTokens);

  return {
    eventId,
    familyId: String(context.familyId || ''),
    profileId: String(context.profileId || ''),
    deviceId: String(context.deviceId || ''),
    requestId: String(context.requestId || operationId),
    operationId,
    attemptOrdinal,
    keyId: String(input.keyId || attempt.keyId || context.keyId || ''),
    occurredAt: Number(input.occurredAt || Date.now()),
    adapter: String(input.adapter || attempt.adapter || '').slice(0, 120),
    provider: String(input.provider || attempt.provider || '').slice(0, 120),
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens,
    costMicroUsd,
    costState,
    requestCount: sent ? 1 : 0,
    outcome: String(input.outcome || attempt.outcome || (attempt.error ? 'error' : 'success')),
    httpStatus: Number(input.httpStatus || attempt.status || 0) || null,
    failureKind: String(input.failureKind || attempt.failureKind || '').slice(0, 120),
    retryAfterUntil: Number(input.retryAfterUntil || attempt.retryAfterUntil || 0) || null,
  };
}

module.exports = { buildFamilyUsageEvent };
