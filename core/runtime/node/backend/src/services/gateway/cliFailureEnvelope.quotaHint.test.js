'use strict';

/**
 * cliFailureEnvelope.quotaHint.test.js — [T-027] 额度耗尽 → 已配 key 且当前可用通道建议。
 *
 * 断桥（2026-11-22 用户实测）：钉选 api 通道（opencode-zen 免费池）额度按出口 IP
 * 用尽后硬失败，hint 只列出不可用的 IDE 通道，而用户手里有现成的付费 key。
 * 本套件锁四件事：
 *   ① 额度耗尽 + 存在可用带 key 通道 → hint 首位含通道名与 /model 操作；
 *   ② 无可用带 key 通道 → 不追加（维持现状）；
 *   ③ 门 KHY_QUOTA_HINT_PAID_CHANNELS 关 → hint 逐字节回退；
 *   ④ 数据只来自调用方已有状态（注入快照 / require.cache 已加载的池与网关），
 *      本轮真失败过的适配器绝不被推荐（零假阳性）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const envelope = require('./cliFailureEnvelope');

const QUOTA_BODY =
  '{"error":{"type":"FreeUsageLimitError","message":"FreeUsageLimitError: free usage limit reached"}}';

const BASELINE_HINT = ['降低并发、别连发', '稍等几分钟待限流窗口重置后重试'];

/** 钉选 api 免费池额度用尽 + 级联里 IDE 通道未安装的最小失败 result。 */
function quotaResult(overrides = {}) {
  return {
    success: false,
    content: '所有 AI 通道均不可用。',
    provider: 'none',
    adapter: 'none',
    preferredAdapter: 'api',
    attempts: [
      {
        provider: 'API',
        adapterKey: 'api',
        success: false,
        error: QUOTA_BODY,
        statusCode: 429,
        errorType: 'rate_limit',
      },
      {
        provider: 'Kiro',
        adapterKey: 'kiro',
        success: false,
        error: 'kiro unavailable: Kiro IDE not installed',
        statusCode: 0,
        errorType: 'unavailable',
      },
    ],
    errorType: 'rate_limit',
    ...overrides,
  };
}

test('①额度耗尽 + 存在可用带 key 通道 → hint 首位含通道名与 /model 操作,既有行保留', () => {
  const snap = { poolProviders: [{ key: 'deepseek', name: 'DeepSeek', hasKeys: true, provenOk: true }] };
  const e = envelope.buildCliFailureEnvelope({ result: quotaResult(), env: {}, channelSnapshot: snap });
  assert.equal(e.enabled, true);
  assert.equal(e.code, 'RATE_LIMITED');
  assert.match(e.hint[0], /DeepSeek/);
  assert.match(e.hint[0], /\/model/);
  assert.deepEqual(e.hint.slice(1), BASELINE_HINT);
});

test('②无可用带 key 通道 → 不追加(维持现状)', () => {
  const e = envelope.buildCliFailureEnvelope({ result: quotaResult(), env: {}, channelSnapshot: {} });
  assert.deepEqual(e.hint, BASELINE_HINT);
});

test('②b 额度死者(全部 key lastError 落额度词族/被点名)不出现在建议里', () => {
  const r = quotaResult({
    attempts: [
      {
        provider: 'API',
        adapterKey: 'api',
        success: false,
        error: 'opencode-zen FreeUsageLimitError: free usage limit reached',
        statusCode: 429,
        errorType: 'rate_limit',
      },
    ],
  });
  const snap = {
    poolProviders: [
      { key: 'opencode-zen', name: 'OpenCode Zen', hasKeys: true },
      { key: 'deepseek', name: 'DeepSeek', hasKeys: true },
    ],
  };
  const e = envelope.buildCliFailureEnvelope({ result: r, env: {}, channelSnapshot: snap });
  assert.match(e.hint[0], /DeepSeek/);
  assert.doesNotMatch(e.hint[0], /OpenCode Zen/);
});

test('③门控关 → hint 逐字节回退', () => {
  const snap = { poolProviders: [{ key: 'deepseek', name: 'DeepSeek', hasKeys: true }] };
  const e = envelope.buildCliFailureEnvelope({
    result: quotaResult(),
    env: { KHY_QUOTA_HINT_PAID_CHANNELS: '0' },
    channelSnapshot: snap,
  });
  assert.deepEqual(e.hint, BASELINE_HINT);
});

test('③b 非额度类失败(普通限流) → 不追加', () => {
  const r = quotaResult({
    attempts: [
      {
        provider: 'API',
        adapterKey: 'api',
        success: false,
        error: 'Too many requests, please slow down',
        statusCode: 429,
        errorType: 'rate_limit',
      },
    ],
  });
  const snap = { poolProviders: [{ key: 'deepseek', name: 'DeepSeek', hasKeys: true }] };
  const e = envelope.buildCliFailureEnvelope({ result: r, env: {}, channelSnapshot: snap });
  assert.deepEqual(e.hint, BASELINE_HINT);
});

test('④本轮真失败过的适配器(401)不被推荐;环境噪音(未安装)不阻碍其它候选', () => {
  const r = quotaResult();
  r.attempts.push({
    provider: 'Claude Code',
    adapterKey: 'claude',
    success: false,
    error: 'HTTP 401: invalid api key',
    statusCode: 401,
    errorType: 'auth',
  });
  const snap = {
    adapters: [
      { key: 'claude', name: 'Claude Code', available: true, configured: true, cooldownActive: false },
    ],
    poolProviders: [{ key: 'deepseek', name: 'DeepSeek', hasKeys: true }],
  };
  const e = envelope.buildCliFailureEnvelope({ result: r, env: {}, channelSnapshot: snap });
  assert.match(e.hint[0], /DeepSeek/);
  assert.doesNotMatch(e.hint[0], /Claude Code/);
});

test('④b 冷却中的适配器不推荐 → 无候选时逐字节回退', () => {
  const snap = {
    adapters: [{ key: 'ollama', name: 'Ollama', available: true, configured: true, cooldownActive: true }],
    poolProviders: [],
  };
  const e = envelope.buildCliFailureEnvelope({ result: quotaResult(), env: {}, channelSnapshot: snap });
  assert.deepEqual(e.hint, BASELINE_HINT);
});

test('⑤proven(实测成功过)候选排前,名字去重,最多 3 个', () => {
  const snap = {
    poolProviders: [
      { key: 'ccswitch', name: 'CC Switch', hasKeys: true, provenOk: false },
      { key: 'deepseek', name: 'DeepSeek', hasKeys: true, provenOk: true },
    ],
    adapters: [{ key: 'claude', name: 'Claude Code', available: true, configured: true }],
  };
  const e = envelope.buildCliFailureEnvelope({ result: quotaResult(), env: {}, channelSnapshot: snap });
  assert.match(e.hint[0], /DeepSeek、CC Switch、Claude Code — 运行 \/model/);
});

test('⑥self-serve:require.cache 命中 apiKeyPool/名称表时读池状态,额度死者出局', () => {
  const poolPath = require.resolve('../apiKeyPool');
  const cprPath = require.resolve('../customProviderRegistry');
  const fakePool = {
    getProviders: () => ['opencode-zen', 'deepseek', 'anthropic'],
    hasAvailableKeys: (p) => p !== 'opencode-zen',
    getPoolStatus: (p) => {
      if (p === 'deepseek') return [{ totalRequests: 3, totalFailures: 0, lastError: null }];
      if (p === 'anthropic') return [{ totalRequests: 0, totalFailures: 0, lastError: null }];
      return [{ totalRequests: 5, totalFailures: 5, lastError: 'FreeUsageLimitError: free usage limit reached' }];
    },
  };
  const fakeCpr = { listProviders: () => [{ poolKey: 'deepseek', name: 'DeepSeek 官方' }] };
  const realPool = require.cache[poolPath];
  const realCpr = require.cache[cprPath];
  require.cache[poolPath] = { exports: fakePool };
  require.cache[cprPath] = { exports: fakeCpr };
  try {
    const e = envelope.buildCliFailureEnvelope({ result: quotaResult(), env: {} });
    // deepseek(有 key 且实测成功过,登记名)排前;anthropic 有 key 未证实次之;opencode-zen 出局。
    assert.equal(
      e.hint[0],
      '你已配置且当前可用的通道: DeepSeek 官方、anthropic — 运行 /model 切换到其中任一通道即可恢复'
    );
  } finally {
    if (realPool) require.cache[poolPath] = realPool;
    else delete require.cache[poolPath];
    if (realCpr) require.cache[cprPath] = realCpr;
    else delete require.cache[cprPath];
  }
});

test('⑦self-serve:池与网关都未加载 → 空候选(降级不追加)', () => {
  const poolPath = require.resolve('../apiKeyPool');
  const gwPath = require.resolve('./aiGateway');
  if (require.cache[poolPath] || require.cache[gwPath]) {
    return; // 本进程已被其它加载拉入 → 该用例前提不成立,跳过
  }
  const names = envelope._paidChannelNames({
    quotaAdapter: 'api',
    quotaText: QUOTA_BODY,
    result: quotaResult(),
  });
  assert.deepEqual(names, []);
  const e = envelope.buildCliFailureEnvelope({ result: quotaResult(), env: {} });
  assert.deepEqual(e.hint, BASELINE_HINT);
});

test('⑧_quotaExhaustion:主因 detail 优先,attempts 兜底,非额度 → null', () => {
  const r = quotaResult();
  const primary = { adapter: 'api', detail: QUOTA_BODY };
  const hit = envelope._quotaExhaustion(r, primary);
  assert.equal(hit.adapter, 'api');
  assert.match(hit.text, /free usage limit/i);

  const miss = envelope._quotaExhaustion(
    quotaResult({
      attempts: [
        { provider: 'API', adapterKey: 'api', success: false, error: 'connection refused', statusCode: 0, errorType: 'network' },
      ],
    }),
    { adapter: 'api', detail: 'connection refused' }
  );
  assert.equal(miss, null);
});
