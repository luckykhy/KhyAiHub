'use strict';

/**
 * apiAdapter pool markFailure/markSuccess 接线测试�?
 *
 * 背景修复:apiAdapter 此前只在远端模型列表探测�?markSuccess,chat 生成失败从不 markFailure →
 * 失败 key 永不�?cooldown,网关无限重试同一把抖�?失效 key(卡死根因)。修复后,generate 成功
 * →_poolMark('markSuccess'),失败 →_poolMark('markFailure', statusCode, error)�?
 *
 * 本测�?mock apiKeyPool.pick / markSuccess / markFailure,验证:
 *   1. 成功�?markSuccess 被调用?
 *   2. 失败�?markFailure 被调用?�?statusCode + error
 *   3. �?poolKey(非池模型)时不触碰 pool
 */

const mockInstances = [];
const mockPool = {
  init: jest.fn(),
  pick: jest.fn(),
  markSuccess: jest.fn(),
  markFailure: jest.fn(),
};

jest.mock('../src/services/fetchTimeout', () => ({
  fetchWithTimeout: async (runner) => runner({}),
}));

jest.mock('../src/services/multiFreeService', () => {
  return jest.fn().mockImplementation(() => {
    const inst = {
      providers: {
        openai: { name: 'OpenAI', apiKey: 'env-openai', enabled: true, model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com' },
      },
      generateResponse: jest.fn(async (prompt, options) => {
        // 失败还是成功由测试动态控�?
        const fail = global.__GATEWAY_FAKE_FAIL__;
        if (fail) {
          return {
            success: false,
            content: '',
            provider: options.provider || 'none',
            model: options.model || null,
            error: 'Request failed with status code 502',
            errorType: 'server_error',
            responseHeaders: global.__GATEWAY_FAKE_HEADERS__ || null,
            attempts: [{ provider: 'OpenAI', success: false, error: 'Request failed with status code 502', statusCode: 502 }],
          };
        }
        return {
          success: true,
          content: 'ok',
          provider: options.provider || 'none',
          model: options.model || null,
          attempts: [],
        };
      }),
      getAvailableProviders: jest.fn(() => [{ key: 'openai', name: 'OpenAI', model: 'gpt-4o-mini' }]),
      getStatus: jest.fn(() => ({ available: true })),
    };
    mockInstances.push(inst);
    return inst;
  });
});

jest.mock('../src/services/apiKeyPool', () => mockPool);

describe('apiAdapter pool markFailure/markSuccess wiring', () => {
  beforeEach(() => {
    jest.resetModules();
    mockInstances.length = 0;
    mockPool.pick.mockReset();
    mockPool.markSuccess.mockReset();
    mockPool.markFailure.mockReset();
    delete global.__GATEWAY_FAKE_FAIL__;
    delete global.__GATEWAY_FAKE_HEADERS__;
    // 默认:命中 pool key
    mockPool.pick.mockImplementation(() => ({ keyId: 'key-agnes-123', key: 'sk-test', endpoint: 'https://apihub.agnes-ai.com/v1' }));
  });

  test('generate failure calls pool.markFailure with statusCode + error', async () => {
    global.__GATEWAY_FAKE_FAIL__ = true;
    const adapter = require('../src/services/gateway/adapters/apiAdapter');
    const result = await adapter.generate('hello', {
      model: 'api:agnes:agnes-2.5-flash',
      apiPoolProvider: 'agnes',
    });

    expect(result.success).toBe(false);
    expect(mockPool.pick).toHaveBeenCalledWith('agnes', {});
    expect(mockPool.markFailure).toHaveBeenCalledTimes(1);
    // apiKeyPool.markFailure(keyId, statusCode, errorMsg, responseHeaders):
    // arg2 is the numeric HTTP status, arg3 the full error message (pool
    // stores it as entry.lastError). This line was written against a stale
    // signature that expected '502' in the message slot.
    expect(mockPool.markFailure.mock.calls[0][0]).toBe('key-agnes-123');
    expect(mockPool.markFailure.mock.calls[0][1]).toBe(502);
    expect(String(mockPool.markFailure.mock.calls[0][2])).toBe('Request failed with status code 502');
  });

  test('generate success calls pool.markSuccess', async () => {
    const adapter = require('../src/services/gateway/adapters/apiAdapter');
    const result = await adapter.generate('hello', {
      model: 'api:agnes:agnes-2.5-flash',
      apiPoolProvider: 'agnes',
    });

    expect(result.success).toBe(true);
    expect(mockPool.pick).toHaveBeenCalledWith('agnes', {});
    expect(mockPool.markSuccess).toHaveBeenCalledTimes(1);
    expect(mockPool.markSuccess.mock.calls[0][0]).toBe('key-agnes-123');
    expect(mockPool.markFailure).not.toHaveBeenCalled();
  });

  test('non-pool-suffixed model still marks the resolved pool key on failure', async () => {
    global.__GATEWAY_FAKE_FAIL__ = true;
    const adapter = require('../src/services/gateway/adapters/apiAdapter');
    const result = await adapter.generate('hello', {
      model: 'openai:gpt-4o-mini',
      apiKey: 'direct-key',
    });

    // openai 也是池别�?→失败�?markFailure �?openai pool key(这才是修复本�?任何�?key 失败都降�?�?
    expect(result.success).toBe(false);
    expect(mockPool.pick).toHaveBeenCalledWith('openai', {});
    expect(mockPool.markFailure).toHaveBeenCalledTimes(1);
    expect(mockPool.markFailure.mock.calls[0][0]).toBe('key-agnes-123');
  });

  test('Retry-After headers reach markFailure unchanged', async () => {
    global.__GATEWAY_FAKE_FAIL__ = true;
    global.__GATEWAY_FAKE_HEADERS__ = { 'retry-after': '45' };
    const adapter = require('../src/services/gateway/adapters/apiAdapter');
    const result = await adapter.generate('hello', { model: 'api:agnes:m', profileId: 'profile-a', profile: { keyRefs: ['key-agnes-123'] } });
    expect(result.responseHeaders).toEqual({ 'retry-after': '45' });
    expect(mockPool.markFailure.mock.calls[0][3]).toEqual({ 'retry-after': '45' });
    expect(mockPool.markFailure.mock.calls[0][4]).toEqual({ profileId: 'profile-a', keyRefs: ['key-agnes-123'] });
    expect(result.keyId).toBe('key-agnes-123');
    expect(result.profileId).toBe('profile-a');
  });

  test('profile direct vault credentials bypass pool picking and stay out of results', async () => {
    const adapter = require('../src/services/gateway/adapters/apiAdapter');
    const result = await adapter.generate('hello', {
      model: 'm', apiPoolProvider: 'openai', profileId: 'vault-profile',
      __familyKeyId: 'vault-key', apiKey: 'vault-only-secret', apiEndpoint: 'https://example.invalid/v1',
      profile: { keyRefs: ['vault-key'] },
    });
    expect(result.success).toBe(true);
    expect(mockPool.pick).not.toHaveBeenCalled();
    expect(result.keyId).toBe('vault-key');
    expect(result.profileId).toBe('vault-profile');
    expect(JSON.stringify(result).includes('vault-only-secret')).toBe(false);
  });

  test('concurrent attempts mark their captured keyIds and never re-pick', async () => {
    let n = 0;
    mockPool.pick.mockImplementation(() => ({ keyId: `key-${++n}`, key: 'sk-test', endpoint: 'https://example.invalid/v1' }));
    const adapter = require('../src/services/gateway/adapters/apiAdapter');
    const results = await Promise.all([1, 2].map(() => adapter.generate('hello', { model: 'api:agnes:m' })));
    expect(mockPool.pick).toHaveBeenCalledTimes(2);
    expect(mockPool.markSuccess.mock.calls.map((call) => call[0]).sort()).toEqual(['key-1', 'key-2']);
    expect(results.map((result) => result.keyId).sort()).toEqual(['key-1', 'key-2']);
  });
});

