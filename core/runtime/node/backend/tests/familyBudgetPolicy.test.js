'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateBudget, dayKeyInTimezone } = require('../src/services/familyBudgetPolicy');

test('all three budget dimensions warn and exceed without blocking', () => {
  const budget = {
    warnRatio: 0.8,
    daily: { costMicroUsd: 1_000_000, tokens: 1000, requests: 10 },
  };
  const warning = evaluateBudget({
    budget,
    usage: { costMicroUsd: 800_000, totalTokens: 800, requestCount: 8 },
  });
  assert.equal(warning.state, 'warn');
  assert.equal(warning.action, 'notify_allow');
  assert.equal(warning.messages.length, 3);

  const exceeded = evaluateBudget({
    budget,
    usage: { costMicroUsd: 1_000_001, totalTokens: 1001, requestCount: 11 },
  });
  assert.equal(exceeded.state, 'exceeded');
  assert.equal(exceeded.action, 'notify_allow');
});

test('zero or missing limits are unlimited', () => {
  const result = evaluateBudget({ budget: { daily: {} }, usage: { totalTokens: 999999 } });
  assert.equal(result.state, 'ok');
  assert.equal(result.dimensions.tokens.state, 'unlimited');
});

test('USD aliases are converted to integer microUSD', () => {
  const result = evaluateBudget({
    budget: { daily: { dailyCostUsd: 1 } },
    usage: { costMicroUsd: 900_000 },
  });
  assert.equal(result.dimensions.costUsd.limit, 1_000_000);
  assert.equal(result.dimensions.costUsd.state, 'warn');
});

test('day key uses family timezone rather than device local time', () => {
  const instant = new Date('2026-11-30T16:30:00.000Z');
  assert.equal(dayKeyInTimezone(instant, 'Asia/Shanghai'), '2026-12-01');
  assert.equal(dayKeyInTimezone(instant, 'UTC'), '2026-11-30');
  assert.equal(dayKeyInTimezone(instant, 'Not/AZone'), '2026-11-30');
});
