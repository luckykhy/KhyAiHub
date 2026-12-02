'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { assessProfileBudget } = require('../src/services/familyBudgetAssessment');

const profile = {
  profileId: 'p1',
  timezone: 'Asia/Shanghai',
  budget: { daily: { costMicroUsd: 1_000_000, tokens: 1000, requests: 10 } },
};

test('remote usage and pending local events are combined without blocking', () => {
  const result = assessProfileBudget({
    profile,
    now: new Date('2026-11-30T16:30:00Z'),
    remoteUsage: { dayKey: '2026-12-01', costMicroUsd: 900_000, totalTokens: 900, requestCount: 9 },
    pendingEvents: [
      {
        profileId: 'p1',
        occurredAt: new Date('2026-11-30T16:31:00Z').getTime(),
        costMicroUsd: 100_000,
        totalTokens: 100,
        requestCount: 1,
      },
    ],
  });
  assert.equal(result.dayKey, '2026-12-01');
  assert.equal(result.state, 'exceeded');
  assert.equal(result.action, 'notify_allow');
  assert.equal(result.complete, true);
  assert.equal(result.pendingEvents, 1);
});

test('missing remote usage is marked incomplete instead of zero', () => {
  const result = assessProfileBudget({ profile, pendingEvents: [] });
  assert.equal(result.complete, false);
  assert.equal(result.dimensions.requests.used, 0);
});

test('events from another profile do not affect the budget', () => {
  const result = assessProfileBudget({
    profile,
    remoteUsage: { dayKey: resultDay(), costMicroUsd: 0, totalTokens: 0, requestCount: 0 },
    pendingEvents: [
      {
        profileId: 'p2',
        occurredAt: Date.now(),
        costMicroUsd: 999,
        totalTokens: 999,
        requestCount: 9,
      },
    ],
  });
  assert.equal(result.pendingEvents, 0);
  assert.equal(result.dimensions.requests.used, 0);
});

function resultDay() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
