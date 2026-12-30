'use strict';

const { evaluateBudget, dayKeyInTimezone } = require('./familyBudgetPolicy');

function _sumEvents(events) {
  return events.reduce(
    (total, event) => ({
      costMicroUsd: total.costMicroUsd + Number(event.costMicroUsd || 0),
      totalTokens: total.totalTokens + Number(event.totalTokens || 0),
      requestCount: total.requestCount + Number(event.requestCount || 0),
      unknownCost: total.unknownCost || event.costMicroUsd === null || event.costState === 'unknown',
    }),
    { costMicroUsd: 0, totalTokens: 0, requestCount: 0, unknownCost: false }
  );
}

function assessProfileBudget({ profile, remoteUsage, pendingEvents = [], now = Date.now() } = {}) {
  const timezone = (profile && profile.timezone) || 'UTC';
  const dayKey = dayKeyInTimezone(now, timezone);
  const remote = remoteUsage && remoteUsage.dayKey === dayKey ? remoteUsage : null;
  const pending = (pendingEvents || []).filter((event) => {
    if (event.profileId !== profile.profileId) return false;
    return dayKeyInTimezone(event.occurredAt, timezone) === dayKey;
  });
  const remoteSum = _sumEvents(
    remote
      ? [
          {
            costMicroUsd: remote.costMicroUsd,
            totalTokens: remote.totalTokens,
            requestCount: remote.requestCount,
            costState: remote.costState,
          },
        ]
      : []
  );
  const pendingSum = _sumEvents(pending);
  const usage = {
    costMicroUsd: remoteSum.costMicroUsd + pendingSum.costMicroUsd,
    totalTokens: remoteSum.totalTokens + pendingSum.totalTokens,
    requestCount: remoteSum.requestCount + pendingSum.requestCount,
  };
  const assessment = evaluateBudget({ budget: profile.budget, usage });
  return {
    ...assessment,
    dayKey,
    timezone,
    pendingEvents: pending.length,
    complete: Boolean(remote),
    unknownCost: remoteSum.unknownCost || pendingSum.unknownCost,
  };
}

module.exports = { assessProfileBudget };
