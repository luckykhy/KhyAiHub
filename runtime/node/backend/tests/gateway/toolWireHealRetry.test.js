'use strict';

/**
 * toolWireHealRetry.test.js — 400/422 + 带工具 → 用 hard 档压缩一次并重试（只一次）。
 *
 * 事故背景：工具名超过 provider 上限时网关整包 400，错误体常被上游包成不可归因的
 * provider_error；只能按「带工具 + 非上下文超限」这个形状兜底。
 */

const rh = require('./_gatewayRetryHarness');
const { createAdapterEntry } = rh;

const ENV_KEYS = ['KHY_TOOL_WIRE_HEAL', 'KHY_TOOL_WIRE_FIT', 'GATEWAY_PREFERRED_ADAPTER', 'GATEWAY_PREFERRED_STRICT'];
const savedEnv = {};

const LONG_TOOL = {
  name: `mcp__${'p'.repeat(70)}__tool`,
  description: 'demo',
  parameters: { type: 'object', properties: {} },
};

describe('tool-wire heal retry', () => {
  let gateway;

  beforeEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
    Object.assign(savedEnv, rh.saveAndClearEnv(ENV_KEYS));
    gateway = rh.resetGatewayForTest();
    rh.neutralizeCuratedDefaultModel();
    rh.neutralizeCacheEconomyStore({ verdict: false });
  });

  afterEach(() => {
    rh.restoreEnv(ENV_KEYS, savedEnv);
    jest.restoreAllMocks();
  });

  test('400 with tools → compressed once and retried with names under the limit', async () => {
    let attempt = 0;
    const seenTools = [];
    const entry = createAdapterEntry('api', async (prompt, opts) => {
      attempt += 1;
      seenTools.push(Array.isArray(opts && opts.tools) ? opts.tools.map((t) => t.name) : null);
      if (attempt === 1) {
        return {
          success: false,
          error: 'provider_error: tool definition rejected',
          statusCode: 400,
          errorType: 'bad_request',
          provider: 'api',
          adapter: 'api',
        };
      }
      return { success: true, content: 'ok', provider: 'api', adapter: 'api', model: 'test-model' };
    });
    gateway._adapters = [entry];

    const result = await gateway.generate('hi', {
      preferredAdapter: 'api',
      preferredStrict: false,
      maxAdapterAttempts: 3,
      tools: [LONG_TOOL],
    });

    expect(result.success).toBe(true);
    expect(attempt).toBe(2);
    expect(seenTools[1]).not.toBeNull();
    expect(seenTools[1][0]).not.toBe(LONG_TOOL.name);
    for (const n of seenTools[1]) expect(n.length).toBeLessThanOrEqual(48);
  });

  test('gate off (KHY_TOOL_WIRE_HEAL=0) → no compressed retry', async () => {
    process.env.KHY_TOOL_WIRE_HEAL = '0';
    let attempt = 0;
    const entry = createAdapterEntry('api', async () => {
      attempt += 1;
      return {
        success: false,
        error: 'provider_error: tool definition rejected',
        statusCode: 400,
        errorType: 'bad_request',
        provider: 'api',
        adapter: 'api',
      };
    });
    gateway._adapters = [entry];

    const result = await gateway.generate('hi', {
      preferredAdapter: 'api',
      preferredStrict: false,
      maxAdapterAttempts: 3,
      retryBudgetJitterAutoBoost: false,
      tools: [LONG_TOOL],
    });

    expect(result.success).toBe(false);
    // 400 不可重试：不该出现「压缩后再来一次」的额外调用
    expect(attempt).toBe(1);
  });
});
