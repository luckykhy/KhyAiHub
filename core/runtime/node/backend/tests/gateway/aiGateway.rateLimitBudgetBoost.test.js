'use strict';

/**
 * Tests for the rate-limit retry budget (GATEWAY_RATE_LIMIT_BUDGET_BOOST, default on)
 * and the result-path retry gate it feeds, in aiGatewayGenerateMethod.js.
 *
 * Two defects are covered here:
 *
 *  1. The result-path retry gate (`_isRetryableResultErrorType`) was fed an
 *     error-TYPE string but delegated to `retryWithBackoff.isRetryableError`, an
 *     error-OBJECT predicate (reads err.status / err.message). A string never
 *     satisfies it, so the gate returned false for EVERY error type and the whole
 *     "retry non-throwing transient failures" branch was dead code. A 429 *result*
 *     (the api adapter does not throw) therefore never retried the same adapter —
 *     it broke straight to the next adapter and, with one channel, straight into
 *     the「所有 AI 通道均不可用」wall.
 *
 *  2. Even with the gate live, the rate-limit retry budget was far too small to
 *     span a real limit window: default wait budget 5s/15s/45s by task scale,
 *     2–3 adapter attempts, fixed 3s backoff. A 30s+ window burned through in
 *     ~10s. GATEWAY_RATE_LIMIT_BUDGET_BOOST raises the wait budget to
 *     window-scale, raises the adapter attempt ceiling, and spreads the backoff
 *     exponentially (3s→6s→12s→24s, cap 30s), Retry-After still winning.
 *
 * The gate fix is asserted in tests/services/gateway/_aiGatewayHelpers.test.js
 * (contract level). This file asserts the end-to-end consequence at generate().
 */

const rh = require('./_gatewayRetryHarness');
const { createAdapterEntry } = rh;

const ENV_KEYS = [
  'GATEWAY_MAX_TOTAL_ATTEMPTS',
  'GATEWAY_MAX_RETRY_DELAY_BUDGET_MS',
  'GATEWAY_ADAPTER_MAX_ATTEMPTS',
  'GATEWAY_RATE_LIMIT_BUDGET_BOOST',
  'GATEWAY_CASCADE_JITTER_RETRY_ROUNDS',
  'GATEWAY_PREFERRED_ADAPTER',
  'GATEWAY_PREFERRED_STRICT',
  'KHY_GATEWAY_HARD_TIMEOUT',
  'KHY_GATEWAY_MAX_TOTAL_ATTEMPTS',
  'KHY_GATEWAY_NETWORK_RESUME',
];

const savedEnv = {};

// 429 as a *result* (not a throw) — this is the shape the api adapter returns,
// and the one the dead gate used to swallow.
const rateLimited = (key, message = '请求被限流：上游单位时间内的请求数超限') => ({
  success: false,
  error: message,
  statusCode: 429,
  errorType: 'rate_limit',
  provider: key,
  adapter: key,
  attempts: [],
});

describe('Gateway rate-limit retry budget', () => {
  let gateway;

  beforeEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();

    Object.assign(savedEnv, rh.saveAndClearEnv(ENV_KEYS));
    // Network-resume wait is tested in aiGateway.networkResume.test.js; keep it off
    // here so the timings under test are only the rate-limit backoff.
    process.env.KHY_GATEWAY_NETWORK_RESUME = '0';

    gateway = rh.resetGatewayForTest();
    rh.neutralizeCuratedDefaultModel();
    rh.neutralizeCacheEconomyStore();
    rh.neutralizeApiKeyPool('apiKeyPool disabled for hermetic rate-limit tests');
  });

  afterEach(() => {
    rh.restoreEnv(ENV_KEYS, savedEnv);
    jest.restoreAllMocks();
  });

  test('retries a 429 result past the legacy 2-attempt ceiling and recovers', async () => {
    // Legacy: maxAdapterAttempts=2 → at most 2 calls, then break → failure wall.
    // With the boost the ceiling rises, so a limit window that clears on the 3rd
    // try is ridden out instead of surfaced as「所有 AI 通道均不可用」.
    let calls = 0;
    const a = createAdapterEntry('a', async () => {
      calls++;
      if (calls <= 2) return rateLimited('a');
      return { success: true, content: 'recovered', provider: 'a', adapter: 'a', model: 'a-1' };
    });
    gateway._adapters = [a];

    const statuses = [];
    const result = await gateway.generate('ping', {
      maxAdapterAttempts: 2,
      onChunk: (c) => {
        if (c && c.type === 'status') statuses.push(String(c.text || ''));
      },
    });

    expect(result.success).toBe(true);
    expect(result.provider).toBe('a');
    expect(calls).toBe(3);
    // The budget raise must be disclosed, not silent. The exact ceiling depends on
    // the task scale's hard deadline (small task → 60% of 180s = 108s), so assert
    // the shape: a window-scale raise, not the 5s small-task default.
    const boostLine = statuses.find((s) => s.includes('检测到限流')) || '';
    expect(boostLine).toMatch(/attempts \d+->\d+/);
    const m = boostLine.match(/retry-delay (\d+)ms->(\d+)ms/);
    expect(m).not.toBeNull();
    expect(Number(m[2])).toBeGreaterThanOrEqual(60000);
    expect(Number(m[2])).toBeLessThanOrEqual(180000);
    expect(Number(m[2])).toBeGreaterThan(Number(m[1]));
  }, 60000);

  test('rateLimitBudgetBoost: false restores the legacy ceiling (byte-revert)', async () => {
    let calls = 0;
    const a = createAdapterEntry('a', async () => {
      calls++;
      return rateLimited('a');
    });
    gateway._adapters = [a];

    const statuses = [];
    const result = await gateway.generate('ping', {
      maxAdapterAttempts: 2,
      rateLimitBudgetBoost: false,
      onChunk: (c) => {
        if (c && c.type === 'status') statuses.push(String(c.text || ''));
      },
    });

    expect(result.success).toBe(false);
    expect(calls).toBe(2);
    expect(statuses.some((s) => s.includes('检测到限流'))).toBe(false);
    expect(String(result.content || '')).toContain('所有 AI 通道均不可用');
  }, 60000);

  test('env GATEWAY_RATE_LIMIT_BUDGET_BOOST=0 disables the boost', async () => {
    process.env.GATEWAY_RATE_LIMIT_BUDGET_BOOST = '0';
    jest.resetModules();
    gateway = rh.resetGatewayForTest();
    rh.neutralizeCuratedDefaultModel();
    rh.neutralizeCacheEconomyStore();
    rh.neutralizeApiKeyPool();

    let calls = 0;
    const a = createAdapterEntry('a', async () => {
      calls++;
      return rateLimited('a');
    });
    gateway._adapters = [a];

    const result = await gateway.generate('ping', { maxAdapterAttempts: 2 });

    expect(result.success).toBe(false);
    expect(calls).toBe(2);
  }, 60000);

  test('deterministic failures never raise the rate-limit budget', async () => {
    let calls = 0;
    const a = createAdapterEntry('a', async () => {
      calls++;
      return {
        success: false,
        error: 'model not found',
        statusCode: 404,
        errorType: 'model_not_found',
        provider: 'a',
        adapter: 'a',
      };
    });
    gateway._adapters = [a];

    const statuses = [];
    const result = await gateway.generate('ping', {
      maxAdapterAttempts: 4,
      onChunk: (c) => {
        if (c && c.type === 'status') statuses.push(String(c.text || ''));
      },
    });

    expect(result.success).toBe(false);
    expect(calls).toBe(1);
    expect(statuses.some((s) => s.includes('检测到限流'))).toBe(false);
  }, 60000);

  test('a non-rate-limit transient result retries without claiming a rate-limit boost', async () => {
    // server_error is retryable (RETRYABLE_KINDS) but must NOT be reported as 限流.
    let calls = 0;
    const a = createAdapterEntry('a', async () => {
      calls++;
      if (calls === 1) {
        return {
          success: false,
          error: 'bad gateway',
          statusCode: 503,
          errorType: 'server_error',
          provider: 'a',
          adapter: 'a',
          attempts: [],
        };
      }
      return { success: true, content: 'ok', provider: 'a', adapter: 'a', model: 'a-1' };
    });
    gateway._adapters = [a];

    const statuses = [];
    const result = await gateway.generate('ping', {
      maxAdapterAttempts: 3,
      onChunk: (c) => {
        if (c && c.type === 'status') statuses.push(String(c.text || ''));
      },
    });

    expect(result.success).toBe(true);
    expect(calls).toBe(2);
    expect(statuses.some((s) => s.includes('检测到限流'))).toBe(false);
  }, 60000);
});
