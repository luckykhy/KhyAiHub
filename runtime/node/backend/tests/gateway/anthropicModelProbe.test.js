'use strict';

/**
 * anthropicModelProbe.test.js — 锁定 /v1/models 探测叶子（T-029）的行为面：
 * 解析 + 翻页、成功缓存 TTL、失败负缓存、in-flight 去重、门控。
 * 零网络：fetch 经 setFetchImplForTest 注入；时钟用真实 Date.now + 毫秒级睡眠。
 */
const probe = require('../../src/services/gateway/anthropicModelProbe');

const BASE_SPEC = () => ({
  baseUrl: 'https://api.anthropic.com',
  headers: { 'x-api-key': 'sk-test', 'anthropic-version': '2024-10-22' },
});

function pageResponse(data, extra = {}) {
  return { status: 200, data: { data, ...extra } };
}

describe('probeAnthropicModels（解析层）', () => {
  beforeEach(() => probe.resetForTest());
  afterEach(() => probe.resetForTest());

  test('解析 data[]：display_name 缺失回退 id、重复 id 去重', async () => {
    let seenUrl = '';
    let seenHeaders = null;
    probe.setFetchImplForTest(async (url, opts) => {
      seenUrl = url;
      seenHeaders = opts.headers;
      return pageResponse([
        { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        { id: 'claude-sonnet-5-5' },
        { id: 'claude-opus-5-5', display_name: 'duplicate' },
        { nope: true },
      ]);
    });
    const result = await probe.probeAnthropicModels(BASE_SPEC());
    expect(result.ok).toBe(true);
    expect(result.models).toEqual([
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' },
    ]);
    expect(seenUrl).toBe('https://api.anthropic.com/v1/models?limit=100');
    expect(seenHeaders['anthropic-version']).toBe('2024-10-22');
    expect(seenHeaders['x-api-key']).toBe('sk-test');
  });

  test('翻页：has_more + last_id → starting_after 续拉并合并', async () => {
    const urls = [];
    probe.setFetchImplForTest(async (url) => {
      urls.push(url);
      if (urls.length === 1) {
        return pageResponse([{ id: 'm-1' }], { has_more: true, last_id: 'm-1' });
      }
      return pageResponse([{ id: 'm-2' }], { has_more: false });
    });
    const result = await probe.probeAnthropicModels(BASE_SPEC());
    expect(result.ok).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(['m-1', 'm-2']);
    expect(urls[1]).toContain('starting_after=m-1');
    expect(urls[1]).toContain('limit=100');
  });

  test('非 2xx / 网络抛错 / 响应形状异常 / 空列表 → ok:false', async () => {
    probe.setFetchImplForTest(async () => ({ status: 401, data: {} }));
    expect((await probe.probeAnthropicModels(BASE_SPEC())).ok).toBe(false);

    probe.setFetchImplForTest(async () => {
      throw new Error('Request timed out');
    });
    const t = await probe.probeAnthropicModels(BASE_SPEC());
    expect(t.ok).toBe(false);
    expect(t.error).toBe('Request timed out');

    probe.setFetchImplForTest(async () => ({ status: 200, data: { unexpected: true } }));
    expect((await probe.probeAnthropicModels(BASE_SPEC())).ok).toBe(false);

    probe.setFetchImplForTest(async () => pageResponse([]));
    expect((await probe.probeAnthropicModels(BASE_SPEC())).ok).toBe(false);
  });
});

describe('probeAndCache（缓存层）', () => {
  beforeEach(() => probe.resetForTest());
  afterEach(() => probe.resetForTest());

  test('成功落缓存 → getCachedModels 命中；TTL 内不重复探测', async () => {
    let calls = 0;
    probe.setFetchImplForTest(async () => {
      calls += 1;
      return pageResponse([{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }]);
    });
    const first = await probe.probeAndCache(BASE_SPEC());
    expect(first.ok).toBe(true);
    expect(calls).toBe(1);
    expect(probe.getCachedModels()).toEqual([{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }]);

    const second = await probe.probeAndCache(BASE_SPEC());
    expect(second.ok).toBe(true);
    expect(second.cached).toBe(true);
    expect(calls).toBe(1);
  });

  test('TTL 过期后重新探测（TTL 经 env 可调）', async () => {
    let calls = 0;
    probe.setFetchImplForTest(async () => {
      calls += 1;
      return pageResponse([{ id: 'm-1' }]);
    });
    const env = { KHY_ANTHROPIC_MODEL_PROBE_TTL_MS: '30000' };
    expect((await probe.probeAndCache(BASE_SPEC(), env)).ok).toBe(true);
    expect(probe.getCachedModels(env)).toBeTruthy();
    // 回拨时间戳模拟过期（ttlMs 有 10s 下限，真睡眠太慢；仿 expireBetaOptOut 惯例）
    probe.expireCacheForTest();
    expect(probe.getCachedModels(env)).toBeNull();
    expect((await probe.probeAndCache(BASE_SPEC(), env)).ok).toBe(true);
    expect(calls).toBe(2);
  });

  test('失败负缓存：短窗口内重试不再发请求', async () => {
    let calls = 0;
    probe.setFetchImplForTest(async () => {
      calls += 1;
      return { status: 500, data: {} };
    });
    expect((await probe.probeAndCache(BASE_SPEC())).ok).toBe(false);
    expect(probe.getCachedModels()).toBeNull();
    const retry = await probe.probeAndCache(BASE_SPEC());
    expect(retry.ok).toBe(false);
    expect(retry.cached).toBe(true);
    expect(calls).toBe(1);
  });

  test('in-flight 去重：并发触发只发一次请求', async () => {
    let calls = 0;
    probe.setFetchImplForTest(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return pageResponse([{ id: 'm-1' }]);
    });
    const [a, b] = await Promise.all([
      probe.probeAndCache(BASE_SPEC()),
      probe.probeAndCache(BASE_SPEC()),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(calls).toBe(1);
    expect(probe.currentProbe()).toBeNull();
  });

  test('门控关 / 无凭据 spec → skipped 且零请求', async () => {
    let calls = 0;
    probe.setFetchImplForTest(async () => {
      calls += 1;
      return pageResponse([{ id: 'm-1' }]);
    });
    const off = await probe.probeAndCache(BASE_SPEC(), { KHY_ANTHROPIC_MODEL_PROBE: 'off' });
    expect(off.skipped).toBe(true);
    expect(off.ok).toBe(false);
    expect((await probe.probeAndCache(null)).skipped).toBe(true);
    expect((await probe.probeAndCache({ baseUrl: 'https://x' })).skipped).toBe(true);
    expect(calls).toBe(0);
    // 门控恢复后正常探测
    expect((await probe.probeAndCache(BASE_SPEC())).ok).toBe(true);
    expect(calls).toBe(1);
  });

  test('isEnabled 默认开；0/false/off/no 关', () => {
    expect(probe.isEnabled({})).toBe(true);
    expect(probe.isEnabled({ KHY_ANTHROPIC_MODEL_PROBE: '1' })).toBe(true);
    for (const off of ['0', 'false', 'off', 'no']) {
      expect(probe.isEnabled({ KHY_ANTHROPIC_MODEL_PROBE: off })).toBe(false);
    }
    expect(probe.ttlMs({})).toBe(10 * 60 * 1000);
    expect(probe.ttlMs({ KHY_ANTHROPIC_MODEL_PROBE_TTL_MS: '5000' })).toBe(10 * 1000);
    expect(probe.ttlMs({ KHY_ANTHROPIC_MODEL_PROBE_TTL_MS: '120000' })).toBe(120000);
  });
});
