'use strict';

/**
 * relayWireSwap — relayApiAdapter 的两条新路径：
 *   1) 400 点名内容形状 -> 换线重试一次，成功后把学到的线记进 endpointWireStore；
 *   2) 同模型多上游 -> 主上游失败时按候选顺序切换。
 *
 * 用 _impl.generateOnce 这个既有测试接缝驱动，不起真实 HTTP。
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-wire-swap-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_WIRE_SWAP = '1';
process.env.KHY_SAME_MODEL_MULTI_UPSTREAM = '1';

const adapter = require('../../src/services/gateway/adapters/relayApiAdapter');
const wireStore = require('../../src/services/gateway/endpointWireStore');
const pools = require('../../src/services/gateway/sameModelUpstreamPools');

const ORIGINAL_ONCE = adapter._impl.generateOnce;

beforeEach(() => {
  wireStore._reset();
  pools._resetMemo();
  delete process.env.RELAY_API_ENDPOINT;
  delete process.env.RELAY_API_KEY;
});

afterEach(() => {
  adapter._impl.generateOnce = ORIGINAL_ONCE;
});

const ok = (content = 'PONG') => ({ success: true, content, adapter: 'relay_api' });
const fail400 = (msg) => ({
  success: false,
  error: msg,
  errorType: 'bad_request',
  statusCode: 400,
  adapter: 'relay_api',
});

describe('relayApiAdapter · 400 换线重试', () => {
  test('内容形状 400 -> 用另一条线重试一次并记录学到值', async () => {
    const calls = [];
    adapter._impl.generateOnce = async (_prompt, options) => {
      calls.push({ serviceType: options.serviceType });
      if (calls.length === 1) {
        return fail400('{"error":{"message":"Invalid input","param":"messages.12.content"}}');
      }
      return ok();
    };

    const result = await adapter.generate('hi', {
      apiEndpoint: 'https://relay.example.com/v1',
      apiKey: 'k-test',
      serviceType: 'openai',
      model: 'm',
    });

    assert.equal(result.success, true);
    assert.equal(calls.length, 2, '应恰好重试一次');
    assert.notEqual(calls[1].serviceType, 'openai');
    const learned = wireStore.getWire('https://relay.example.com/v1');
    assert.ok(learned && learned.wire === calls[1].serviceType, '成功线应被记住');
  });

  test('下一次同端点直接以学到的线开局（不再撞 400）', async () => {
    wireStore.recordWire('https://relay.example.com/v1', 'anthropic');
    const calls = [];
    adapter._impl.generateOnce = async (_prompt, options) => {
      calls.push({ serviceType: options.serviceType });
      return ok();
    };
    await adapter.generate('hi', {
      apiEndpoint: 'https://relay.example.com/v1',
      apiKey: 'k-test',
      serviceType: 'openai',
      model: 'm',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].serviceType, 'anthropic');
  });

  test('用户显式钉的线不被学到值覆盖', async () => {
    wireStore.recordWire('https://relay.example.com/v1', 'anthropic');
    const calls = [];
    adapter._impl.generateOnce = async (_prompt, options) => {
      calls.push({ serviceType: options.serviceType });
      return ok();
    };
    await adapter.generate('hi', {
      apiEndpoint: 'https://relay.example.com/v1',
      apiKey: 'k-test',
      serviceType: 'openai',
      _relayProtocolSource: 'slot',
      model: 'm',
    });
    assert.equal(calls[0].serviceType, 'openai');
  });

  test('非内容形状的 400 不重试', async () => {
    const calls = [];
    adapter._impl.generateOnce = async () => {
      calls.push(1);
      return fail400('invalid_request_error: max_tokens must be positive');
    };
    const result = await adapter.generate('hi', {
      apiEndpoint: 'https://relay.example.com/v1',
      apiKey: 'k-test',
      serviceType: 'openai',
      model: 'm',
    });
    assert.equal(result.success, false);
    assert.equal(calls.length, 1);
  });

  test('门关时不换线', async () => {
    process.env.KHY_WIRE_SWAP = '0';
    try {
      const calls = [];
      adapter._impl.generateOnce = async () => {
        calls.push(1);
        return fail400('{"error":{"message":"Invalid input","param":"messages.1.content"}}');
      };
      await adapter.generate('hi', {
        apiEndpoint: 'https://relay.example.com/v1',
        apiKey: 'k-test',
        serviceType: 'openai',
        model: 'm',
      });
      assert.equal(calls.length, 1);
      assert.equal(wireStore.getWire('https://relay.example.com/v1'), null);
    } finally {
      process.env.KHY_WIRE_SWAP = '1';
    }
  });
});

describe('relayApiAdapter · 同模型多上游切换', () => {
  const candidates = [
    {
      cardId: 'c_a',
      cardName: 'Card A',
      poolId: 'pool_a',
      endpoint: 'https://a.example.com/v1',
      key: 'k-a',
      protocol: 'openai',
      serviceType: 'openai',
      model: 'deepseek/deepseek-v4.1-flash',
    },
    {
      cardId: 'c_b',
      cardName: 'Card B',
      poolId: 'pool_b',
      endpoint: 'https://b.example.com/v1',
      key: 'k-b',
      protocol: 'openai',
      serviceType: 'openai',
      model: 'deepseek/deepseek-v4.1-flash',
    },
  ];

  test('主上游可切换失败 -> 切到第二上游并成功', async () => {
    const used = [];
    adapter._impl.generateOnce = async (_prompt, options) => {
      used.push(options.apiEndpoint);
      if (options.apiEndpoint.includes('a.example.com')) {
        return { success: false, error: 'upstream 503', errorType: 'server_error', statusCode: 503 };
      }
      return ok();
    };
    const statuses = [];
    const result = await adapter.generate('hi', {
      apiEndpoint: candidates[0].endpoint,
      apiKey: candidates[0].key,
      serviceType: 'openai',
      model: candidates[0].model,
      _upstreamCandidates: candidates,
      onChunk: (c) => statuses.push(c),
    });
    assert.equal(result.success, true);
    assert.deepEqual(used, ['https://a.example.com/v1', 'https://b.example.com/v1']);
    assert.ok(
      statuses.some((s) => s.type === 'status' && /切换上游/.test(s.text || '')),
      '切换应有状态行'
    );
  });

  test('auth 失败不换上游（换条路也一样失败）', async () => {
    const used = [];
    adapter._impl.generateOnce = async (_prompt, options) => {
      used.push(options.apiEndpoint);
      return { success: false, error: 'invalid api key', errorType: 'auth', statusCode: 401 };
    };
    const result = await adapter.generate('hi', {
      apiEndpoint: candidates[0].endpoint,
      apiKey: candidates[0].key,
      serviceType: 'openai',
      model: candidates[0].model,
      _upstreamCandidates: candidates,
    });
    assert.equal(result.success, false);
    assert.deepEqual(used, ['https://a.example.com/v1']);
  });

  test('只有单个上游时候选循环不介入', async () => {
    const used = [];
    adapter._impl.generateOnce = async (_prompt, options) => {
      used.push(options.apiEndpoint);
      return ok();
    };
    await adapter.generate('hi', {
      apiEndpoint: candidates[0].endpoint,
      apiKey: candidates[0].key,
      serviceType: 'openai',
      model: candidates[0].model,
      _upstreamCandidates: [candidates[0]],
    });
    assert.equal(used.length, 1);
  });
});

describe('relayApiAdapter · sticky 端点不跨卡片串台', () => {
  test('显式 apiEndpoint 时上一次成功的端点不会排到本次前面', async () => {
    adapter._resetEndpointState();
    const used = [];
    adapter._impl.generateOnce = async (_prompt, options) => {
      used.push(options.apiEndpoint);
      return ok();
    };
    // 第一次：卡片 A 成功 → 旧实现会把 A 记为 sticky
    await adapter.generate('hi', {
      apiEndpoint: 'https://a.example.com/v1',
      apiKey: 'k-a',
      serviceType: 'openai',
      model: 'm',
    });
    // 第二次：卡片 B 必须只打 B，绝不能被 sticky 拐去 A
    await adapter.generate('hi', {
      apiEndpoint: 'https://b.example.com/v1',
      apiKey: 'k-b',
      serviceType: 'openai',
      model: 'm',
    });
    assert.deepEqual(used, ['https://a.example.com/v1', 'https://b.example.com/v1']);
  });
});
