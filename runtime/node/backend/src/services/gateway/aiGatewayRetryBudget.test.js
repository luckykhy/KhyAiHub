'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRetryBudget } = require('./aiGatewayRetryBudget');

function fixture(overrides = {}) {
  const route = {
    strictPreferredOnly: false,
    preferredAdapter: 'api',
    firstTriedAdapter: 'api',
    failedPreferredReason: null,
    allAttempts: [],
  };
  const messages = [];
  const budget = createRetryBudget({
    options: { retryBudgetJitterAutoBoost: true },
    isLargeTask: false,
    isSmallTask: true,
    isKhyInteractiveRuntime: false,
    parsePositiveInt: (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    parseMs: (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    emitStatus: (text) => messages.push(text),
    getRouteSnapshot: () => route,
    getAbortReason: () => 'test-abort',
    getHardDeadline: () => ({ deadlineMs: 300000 }),
    finishResult: (result) => result,
    prependFailureReason: (content) => content,
    ...overrides,
  });
  return { budget, route, messages };
}

test('retry budget starts with task-scaled defaults', () => {
  const { budget } = fixture();
  assert.equal(budget.state.baseMaxTotalAttempts, 3);
  assert.equal(budget.state.baseMaxRetryDelayBudgetMs, 5000);
  assert.equal(budget.state.totalAdapterAttempts, 0);
});

test('network jitter boosts the budget once and respects strict pinning', () => {
  const { budget, route } = fixture();
  assert.equal(budget.maybeBoostRetryBudgetForNetworkJitter('network', 'socket hang up', 502, 'api'), true);
  const boosted = budget.state.maxTotalAttempts;
  assert.ok(boosted > budget.state.baseMaxTotalAttempts);
  assert.equal(budget.maybeBoostRetryBudgetForNetworkJitter('network', 'socket hang up', 502, 'api'), false);
  route.strictPreferredOnly = true;
  route.preferredAdapter = 'api';
  const strictRoute = {
    strictPreferredOnly: true,
    preferredAdapter: 'api',
    firstTriedAdapter: null,
    failedPreferredReason: null,
    allAttempts: [],
  };
  const second = fixture({ getRouteSnapshot: () => strictRoute }).budget;
  assert.equal(second.maybeBoostRetryBudgetForNetworkJitter('network', 'socket hang up', 502, 'api'), false);
});

test('rate-limit boost and exponential backoff are bounded', () => {
  const { budget } = fixture();
  assert.equal(budget.maybeBoostRetryBudgetForRateLimit('rate_limit', 'too many requests', 429, 'api'), 4);
  assert.ok(budget.state.maxRetryDelayBudgetMs >= 120000);
  assert.equal(budget.maybeBoostRetryBudgetForRateLimit('rate_limit', 'too many requests', 429, 'api'), 0);
  assert.equal(budget.rateLimitBackoffMs('rate_limit', 0, 3000), 3000);
  assert.equal(budget.rateLimitBackoffMs('rate_limit', 2, 3000), 12000);
  assert.equal(budget.rateLimitBackoffMs('rate_limit', 10, 3000), 30000);
  assert.equal(budget.rateLimitBackoffMs('network', 2, 3000), 3000);
});

test('hard deterministic attempts skip self-healing but transient statuses do not', () => {
  const { budget } = fixture();
  assert.equal(budget.isHardDeterministicAttempt({ errorType: 'auth' }), true);
  assert.equal(budget.isHardDeterministicAttempt({ statusCode: 404 }), true);
  assert.equal(budget.isHardDeterministicAttempt({ statusCode: 429 }), false);
  assert.equal(budget.isHardDeterministicAttempt({ errorType: 'network', statusCode: 502 }), false);
});

test('attempt and delay budgets fail closed and reset deterministically', async () => {
  const { budget } = fixture();
  assert.equal(budget.reserveAttemptBudget(), null);
  assert.equal(budget.state.totalAdapterAttempts, 1);
  budget.releaseAttemptBudget();
  assert.equal(budget.state.totalAdapterAttempts, 0);
  budget.state.maxTotalAttempts = 1;
  budget.reserveAttemptBudget();
  const exceeded = budget.reserveAttemptBudget();
  assert.equal(exceeded.errorType, 'retry_budget_exceeded');
  budget.state.maxRetryDelayBudgetMs = 1;
  const delay = await budget.waitWithRetryDelayBudget(2);
  assert.equal(delay.errorType, 'retry_budget_exceeded');
});
