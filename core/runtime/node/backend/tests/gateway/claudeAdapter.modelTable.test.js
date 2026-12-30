'use strict';

/**
 * claudeAdapter.modelTable.test.js — 锁定 T-029 模型表治理的行为面：
 *   - KNOWN_MODELS：5-5 家族 + fable-5-1/haiku-5-5 在表、4.x 标 legacy、默认型号不变；
 *   - listModels 回退路径：无 key → 全 builtin、::auto/::bridge 展开、无 ::direct；
 *   - 探测成功 → probed 整表替换（幽灵剔除）、isDefault 不变式、::direct 出现；
 *   - 探测失败 → 静默回退 builtin；TTL 内不重复探测。
 *
 * 零网络：探测 fetch 经 anthropicModelProbe.setFetchImplForTest 注入；
 * apiKeyPool jest.mock 成空池，保证 _hasAnthropicKey 只由 env 决定。
 */

jest.mock('../../src/services/apiKeyPool', () => ({
  init: () => {},
  hasAvailableKeys: () => false,
  pick: () => null,
}));

const adapter = require('../../src/services/gateway/adapters/claudeAdapter');
const probe = require('../../src/services/gateway/anthropicModelProbe');

const ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
  'ANTHROPIC_BASE_URL',
  'KHY_ANTHROPIC_MODEL_PROBE',
  'KHY_ANTHROPIC_MODEL_PROBE_TTL_MS',
  'KHY_MODEL_PICKER_VERIFIED_FIRST',
];
let savedEnv = {};

const PROBED_PAGE = {
  status: 200,
  data: {
    data: [
      { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' },
      { id: 'claude-fable-5-1', display_name: 'Claude Fable 5.1' },
    ],
    has_more: false,
  },
};

function settleProbe() {
  const p = probe.currentProbe();
  return p ? p : Promise.resolve(null);
}

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  probe.resetForTest();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = savedEnv[k];
    }
  }
  probe.resetForTest();
});

describe('KNOWN_MODELS 代际补全（步骤 1）', () => {
  test('5-5 家族 + fable-5-1 在表且排在最前', () => {
    const table = adapter.__test__.resolveModelTable(false);
    expect(table[0].id).toBe('claude-opus-5-5');
    expect(table[1].id).toBe('claude-sonnet-5-5');
    expect(table[2].id).toBe('claude-haiku-5-5');
    expect(table[3].id).toBe('claude-fable-5-1');
  });

  test('4.x 旧条目标 legacy，5.0/5.5 不标', () => {
    const table = adapter.__test__.resolveModelTable(false);
    const byId = new Map(table.map((m) => [m.id, m]));
    for (const id of ['claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5-latest']) {
      expect(byId.get(id).legacy).toBe(true);
    }
    for (const id of ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1']) {
      expect(byId.get(id).legacy).toBeUndefined();
    }
    // 既有字段语义不变：default 仍钉在 claude-opus-5
    const defaults = table.filter((m) => m.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0].id).toBe('claude-opus-5');
  });
});

describe('listModels 回退路径（无 key / 探测失败）', () => {
  test('无 key：全 builtin、::auto/::bridge 展开、无 ::direct', async () => {
    const models = await adapter.listModels();
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) {
      expect(m.discoverySource).toBe('builtin');
      expect(m.id.endsWith('::auto') || m.id.endsWith('::bridge')).toBe(true);
      expect(m.connectionMode === 'auto' || m.connectionMode === 'bridge').toBe(true);
    }
    const autos = models.filter((m) => m.connectionMode === 'auto');
    const autosIds = autos.map((m) => m._baseModelId);
    expect(autosIds).toContain('claude-opus-5-5');
    expect(autosIds).toContain('claude-fable-5-1');
  });

  test('探测失败（HTTP 500）：静默回退硬编码表，标注不变', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    let calls = 0;
    probe.setFetchImplForTest(async () => {
      calls += 1;
      return { status: 500, data: {} };
    });
    await adapter.listModels();
    await settleProbe();
    expect(calls).toBe(1);
    const models = await adapter.listModels();
    // 负缓存 60s 内不再探测
    await adapter.listModels();
    expect(calls).toBe(1);
    for (const m of models) {
      expect(m.discoverySource).toBe('builtin');
    }
  });
});

describe('listModels 探测路径（有 key，步骤 2）', () => {
  test('首次调用回 builtin 并后台探测；缓存命中后切 probed 表（幽灵剔除）', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    let calls = 0;
    probe.setFetchImplForTest(async () => {
      calls += 1;
      return PROBED_PAGE;
    });

    // 首次：fire-and-forget —— 当次仍是 builtin 硬编码表，探测在后台落缓存
    const first = await adapter.listModels();
    expect(first.some((m) => m.discoverySource !== 'builtin')).toBe(false);
    await settleProbe();
    expect(calls).toBe(1);

    // 第二次：缓存命中 → probed 整表替换，4.x 幽灵不再出现
    const second = await adapter.listModels();
    expect(second.length).toBeGreaterThan(0);
    for (const m of second) {
      expect(m.discoverySource).toBe('probed');
    }
    const baseIds = new Set(second.map((m) => m._baseModelId));
    expect(baseIds).toEqual(
      new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'])
    );
    // 有 key → ::direct 出现
    expect(second.some((m) => m.connectionMode === 'direct')).toBe(true);
    // TTL 内不重复探测
    await adapter.listModels();
    expect(calls).toBe(1);
  });

  test('探测成功但已知默认缺席 → 首条顶上保住 isDefault 不变式', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    probe.setFetchImplForTest(async () => PROBED_PAGE);
    await adapter.listModels();
    await settleProbe();
    const table = adapter.__test__.resolveModelTable(true);
    const defaults = table.filter((m) => m.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0].id).toBe('claude-opus-5-5');
    // 5.0 家族不在上游表 → 整表替换后不存在
    expect(table.some((m) => m.id === 'claude-opus-5')).toBe(false);
  });

  test('probed 合并保留 KNOWN_MODELS 元数据（id 命中时）', () => {
    const merged = adapter.__test__.probedModelTable([
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
    ]);
    const opus55 = merged.find((m) => m.id === 'claude-opus-5-5');
    expect(opus55.discoverySource).toBe('probed');
    expect(opus55.tier).toBe('ultra');
    expect(opus55.category).toBe('reasoning');
    expect(opus55.legacy).toBeUndefined();
    const opus46 = merged.find((m) => m.id === 'claude-opus-4-6');
    expect(opus46.legacy).toBe(true);
    expect(opus46.tier).toBe('ultra');
    // 幽灵不在：KNOWN_MODELS 里未被上游证实的条目不回流
    expect(merged.some((m) => m.id === 'claude-sonnet-5')).toBe(false);
  });
});
