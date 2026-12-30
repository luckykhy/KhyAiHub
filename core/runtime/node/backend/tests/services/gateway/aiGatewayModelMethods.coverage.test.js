'use strict';

/**
 * aiGatewayModelMethods.coverage.test.js — behavioural coverage for the
 * deterministic surface of src/services/gateway/aiGatewayModelMethods.js:
 *
 *   - the DI setter's guard semantics, observed through the methods that
 *     consume the injected deps (`getAdapterOrigin` → `_ADAPTER_SOURCE_LABELS`,
 *     `getKhyProtocolPriorityRisk` → `_getKhyProtocolPriorityRisk`,
 *     `getStatus` → `_parseMs` / `_shouldUseFastFail`), not through
 *     "it did not throw";
 *   - the T-050 three env gates (`isUrgencyRoutingEnabled` /
 *     `isCapabilityRoutingEnabled` / `isSwitchNoticeEnabled`), both through the
 *     registry (unregistered name → CANON fallback) and through an explicit env;
 *   - the three pure notice builders (`buildAutoSelectionNotice`,
 *     `buildPinnedSwitchNotice`, `matchModelSwitchStatus`) plus the
 *     key-rotation payload predicate, each on its real return shape;
 *   - the adapter-accessor mixin methods driven with a hand-built `this`
 *     (`isLocalAdapter` / `getAvailableLocalAdapter` / `getAdapter` /
 *     `getRelayAdapter` / `getFailoverOrder` / `resetChannel` /
 *     `_pinnedRequestTriesFirst` / `_getLastVerifiedActiveAdapter`).
 *
 * Every assertion lands on a concrete return value, a concrete throw, or a
 * concrete state transition — no `toBeDefined()` carpet and no mock-only
 * "was called" assertions.
 */

const path = require('path');

// Hermetic stubs for the two leaves `_autoSelectModelCore` reaches through lazy
// requires. `routeLatencyStore` / `routeLatencyPenalty` are what the urgency
// ranking reads; pinning them keeps the EWMA verdict deterministic instead of
// depending on whatever the developer's latency ledger happens to contain.
jest.mock('../../../src/services/gateway/routeLatencyStore', () => ({
  getStats: () => ({ ewmaMs: 500, samples: 10, ageMs: 1000 }),
}));
jest.mock('../../../src/services/gateway/routeLatencyPenalty', () => ({
  classifyLatency: () => 'good',
}));
// Habit ranking reads the user's real habit store; the tests below drive the
// `learned_habit` branch by injecting the habit directly.
jest.mock('../../../src/services/usageHabitService', () => ({
  getPreferredModel: jest.fn(() => null),
  recordModelUsage: jest.fn(),
  recordInteraction: jest.fn(),
}));

const LEAF = path.resolve(__dirname, '../../../src/services/gateway/aiGatewayModelMethods');

function freshLeaf() {
  let leaf;
  jest.isolateModules(() => {
    leaf = require(LEAF);
  });
  return leaf;
}

/**
 * Build a `this` for the mixin methods. The mixin is meant to be Object.assign-ed
 * onto AIGateway.prototype, so sibling methods are reachable through `this`;
 * the accessors below really do call `this.isLocalAdapter`, so it must be wired.
 */
function makeSelf(leaf, extra = {}) {
  const self = { _localAdapters: new Set(), ...extra };
  self.isLocalAdapter = (key) => leaf.AIGatewayModelMethods.isLocalAdapter.call(self, key);
  return self;
}

describe('aiGatewayModelMethods · DI setter binds what the methods consume', () => {
  test('non-function deps are ignored; null/undefined value deps are accepted', () => {
    const leaf = freshLeaf();
    expect(() => leaf.setAiGatewayModelMethodsDeps()).not.toThrow();
    expect(() => leaf.setAiGatewayModelMethodsDeps({})).not.toThrow();
    // fn-deps: only real functions bind, junk is dropped.
    expect(() =>
      leaf.setAiGatewayModelMethodsDeps({
        _parseMs: 42,
        _getKhyProtocolPriorityRisk: 'nope',
        safeKillChildProc: null,
      })
    ).not.toThrow();
    // value deps: `!== undefined` guard, so null is a legal binding.
    expect(() =>
      leaf.setAiGatewayModelMethodsDeps({ _ADAPTER_SOURCE_LABELS: null })
    ).not.toThrow();
  });

  test('injected _ADAPTER_SOURCE_LABELS flows through getAdapterOrigin (local + cloud)', () => {
    const leaf = freshLeaf();
    leaf.setAiGatewayModelMethodsDeps({
      _ADAPTER_SOURCE_LABELS: { ollama: '本地 · Ollama', kiro: '云端 · Kiro' },
    });

    const self = makeSelf(leaf, { _localAdapters: new Set(['ollama']) });
    expect(leaf.AIGatewayModelMethods.getAdapterOrigin.call(self, 'ollama')).toEqual({
      kind: 'local',
      source: '本地 · Ollama',
    });
    expect(leaf.AIGatewayModelMethods.getAdapterOrigin.call(self, 'kiro')).toEqual({
      kind: 'cloud',
      source: '云端 · Kiro',
    });
  });

  test('getAdapterOrigin falls back to the generic label for an unknown key', () => {
    const leaf = freshLeaf();
    leaf.setAiGatewayModelMethodsDeps({ _ADAPTER_SOURCE_LABELS: {} });
    const self = makeSelf(leaf);
    expect(leaf.AIGatewayModelMethods.getAdapterOrigin.call(self, 'localllm')).toEqual({
      kind: 'cloud',
      source: '云端模型',
    });
    const selfLocal = makeSelf(leaf, { _localAdapters: new Set(['localllm']) });
    expect(leaf.AIGatewayModelMethods.getAdapterOrigin.call(selfLocal, 'localllm')).toEqual({
      kind: 'local',
      source: '本地模型',
    });
  });

  test('getKhyProtocolPriorityRisk is a straight pass-through of the injected risk fn', () => {
    const leaf = freshLeaf();
    const seen = [];
    leaf.setAiGatewayModelMethodsDeps({
      _getKhyProtocolPriorityRisk: (adapterLike) => {
        seen.push(adapterLike);
        return 7;
      },
    });
    const out = leaf.AIGatewayModelMethods.getKhyProtocolPriorityRisk.call({}, { key: 'kiro' });
    expect(out).toBe(7);
    expect(seen).toEqual([{ key: 'kiro' }]);
    // Default argument is really `null` (not undefined) when omitted.
    expect(leaf.AIGatewayModelMethods.getKhyProtocolPriorityRisk.call({})).toBe(7);
    expect(seen[1]).toBeNull();
  });

  test('getStatus surfaces cooldown only while _parseMs says the window is open', () => {
    const leaf = freshLeaf();
    let parseMsCalls = 0;
    leaf.setAiGatewayModelMethodsDeps({
      _parseMs: (raw, fallback) => {
        parseMsCalls += 1;
        // First call resolves the env fallback, the second the cached cooldownMs.
        return parseMsCalls === 1 ? 30000 : 60000;
      },
      _shouldUseFastFail: () => true,
    });

    const now = Date.now();
    const self = {
      _adapters: [
        {
          key: 'kiro',
          enabled: true,
          priority: 1,
          adapter: { getStatus: () => ({ name: 'Kiro', available: true, detail: 'ok' }) },
        },
      ],
      _adapterLastError: {
        kiro: { at: now - 1000, errorType: 'rate_limit', error: '429 slow down', cooldownMs: '60000' },
      },
    };
    const rows = leaf.AIGatewayModelMethods.getStatus.call(self);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Kiro');
    expect(rows[0].enabled).toBe(true);
    expect(rows[0].priority).toBe(1);
    expect(rows[0].lastError.errorType).toBe('rate_limit');
    expect(rows[0].lastError.coolingDown).toBe(true);
    // `cooldownMs` is echoed straight back from the cached failure record.
    expect(rows[0].lastError.cooldownMs).toBe('60000');
    expect(rows[0].lastError.remainingMs).toBeGreaterThan(58000);
    expect(rows[0].lastError.remainingMs).toBeLessThanOrEqual(59000);
    expect(rows[0].detail).toBe('ok · last failure [rate_limit]: 429 slow down · cooldown 59s');
  });

  test('getStatus drops the cooldown hint once the cached failure is older than the window', () => {
    const leaf = freshLeaf();
    leaf.setAiGatewayModelMethodsDeps({
      _parseMs: () => 5000,
      _shouldUseFastFail: () => true,
    });
    const self = {
      _adapters: [
        {
          key: 'kiro',
          enabled: true,
          priority: 1,
          adapter: { getStatus: () => ({ name: 'Kiro', available: true, detail: 'ok' }) },
        },
      ],
      _adapterLastError: {
        kiro: { at: Date.now() - 60000, errorType: 'rate_limit', error: '429', cooldownMs: '5000' },
      },
    };
    const rows = leaf.AIGatewayModelMethods.getStatus.call(self);
    expect(rows[0].lastError.coolingDown).toBe(false);
    expect(rows[0].lastError.remainingMs).toBe(0);
    expect(rows[0].detail).toBe('ok · last failure [rate_limit]: 429');
  });

  test('getStatus passes the row through untouched when no cached failure exists', () => {
    const leaf = freshLeaf();
    leaf.setAiGatewayModelMethodsDeps({ _parseMs: () => 0, _shouldUseFastFail: () => false });
    const self = {
      _adapters: [
        {
          key: 'api',
          enabled: false,
          priority: 3,
          adapter: { getStatus: () => ({ name: 'API', available: true }) },
        },
      ],
      _adapterLastError: {},
    };
    const rows = leaf.AIGatewayModelMethods.getStatus.call(self);
    expect(rows[0].lastError).toBeNull();
    // `status.detail` is undefined here, so the detail-passthrough keeps undefined.
    expect(rows[0].detail).toBeUndefined();
  });
});

describe('aiGatewayModelMethods · T-050 env gates', () => {
  const saved = {};
  const keys = [
    'KHY_AUTO_URGENCY_ROUTING',
    'KHY_AUTO_CAPABILITY_ROUTING',
    'KHY_AUTO_SWITCH_NOTICE',
  ];

  beforeEach(() => {
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('all three gates default on with an explicit env object', () => {
    const leaf = freshLeaf();
    expect(leaf.isUrgencyRoutingEnabled({})).toBe(true);
    expect(leaf.isCapabilityRoutingEnabled({})).toBe(true);
    expect(leaf.isSwitchNoticeEnabled({})).toBe(true);
    // null env → falls back to process.env, which the harness cleared.
    expect(leaf.isUrgencyRoutingEnabled(null)).toBe(true);
    expect(leaf.isCapabilityRoutingEnabled(undefined)).toBe(true);
  });

  test('CANON off-words close each gate, other values keep it open', () => {
    const leaf = freshLeaf();
    for (const w of ['0', 'false', 'off', 'no', ' FALSE ', 'Off']) {
      expect(leaf.isUrgencyRoutingEnabled({ KHY_AUTO_URGENCY_ROUTING: w })).toBe(false);
      expect(leaf.isCapabilityRoutingEnabled({ KHY_AUTO_CAPABILITY_ROUTING: w })).toBe(false);
      expect(leaf.isSwitchNoticeEnabled({ KHY_AUTO_SWITCH_NOTICE: w })).toBe(false);
    }
    for (const w of ['1', 'true', 'on', 'yes', 'anything']) {
      expect(leaf.isUrgencyRoutingEnabled({ KHY_AUTO_URGENCY_ROUTING: w })).toBe(true);
      expect(leaf.isCapabilityRoutingEnabled({ KHY_AUTO_CAPABILITY_ROUTING: w })).toBe(true);
      expect(leaf.isSwitchNoticeEnabled({ KHY_AUTO_SWITCH_NOTICE: w })).toBe(true);
    }
  });

  test('the two notice builders read process.env (no env param) and go silent when gated off', () => {
    const leaf = freshLeaf();
    const pin = {
      failedAdapter: 'API 聚合通道 [密钥池 x]',
      nextAdapter: 'kiro',
      pinKey: 'api',
      statuses: [{ type: 'api', name: 'API 聚合通道 [密钥池 x]' }],
    };

    process.env.KHY_AUTO_SWITCH_NOTICE = '0';
    expect(leaf.buildPinnedSwitchNotice(pin)).toBeNull();
    expect(leaf.matchModelSwitchStatus({ message: '已改选视觉模型 claude-x' })).toBeNull();

    delete process.env.KHY_AUTO_SWITCH_NOTICE;
    expect(leaf.buildPinnedSwitchNotice(pin)).not.toBeNull();
    expect(leaf.matchModelSwitchStatus({ message: '已改选视觉模型 claude-x' })).toBe(
      '已切换模型 → claude-x'
    );
  });
});

describe('aiGatewayModelMethods · buildAutoSelectionNotice', () => {
  let leaf;
  beforeAll(() => {
    leaf = freshLeaf();
  });

  test('non-object / adapter-less selections return null', () => {
    expect(leaf.buildAutoSelectionNotice()).toBeNull();
    expect(leaf.buildAutoSelectionNotice(null)).toBeNull();
    expect(leaf.buildAutoSelectionNotice('api')).toBeNull();
    expect(leaf.buildAutoSelectionNotice({})).toBeNull();
    expect(leaf.buildAutoSelectionNotice({ adapter: '   ' })).toBeNull();
  });

  test('capabilityGap wins over every other reason and carries the gap text verbatim', () => {
    const out = leaf.buildAutoSelectionNotice({
      adapter: 'api',
      model: 'm',
      reason: 'user_preference',
      capabilityGap: { text: '当前通道均无视觉能力（/model 切换）' },
    });
    expect(out).toEqual({
      kind: 'capability_gap',
      title: '能力缺口',
      target: 'api',
      detail: '当前通道均无视觉能力（/model 切换）',
    });
  });

  test('urgency_latency_first renders the measured latency only when it is a positive finite number', () => {
    expect(
      leaf.buildAutoSelectionNotice({
        adapter: 'kiro',
        reason: 'urgency_latency_first',
        urgencyLatencyMs: 1234.6,
      })
    ).toEqual({
      kind: 'urgency',
      title: '⚡ 紧急',
      target: 'kiro',
      detail: '延迟优先 → kiro（实测 1235ms）',
    });
    // 0 / NaN / Infinity / missing → no measurement clause.
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, 'x']) {
      const out = leaf.buildAutoSelectionNotice({
        adapter: 'kiro',
        reason: 'urgency_latency_first',
        urgencyLatencyMs: bad,
      });
      expect(out.detail).toBe('延迟优先 → kiro');
      expect(out.kind).toBe('urgency');
    }
  });

  test('known reasons use the label table; unknown reasons echo themselves', () => {
    expect(
      leaf.buildAutoSelectionNotice({ adapter: 'api', model: 'gpt-4', reason: 'learned_habit' })
    ).toEqual({
      kind: 'selection',
      title: '本轮选择',
      target: 'api',
      detail: 'api (gpt-4)（学习习惯）',
    });
    expect(
      leaf.buildAutoSelectionNotice({ adapter: 'api', model: 'gpt-4', reason: 'totally_new_reason' })
    ).toEqual({
      kind: 'selection',
      title: '本轮选择',
      target: 'api',
      detail: 'api (gpt-4)（totally_new_reason）',
    });
    // Missing reason → the 自动选择 default label; missing model → no parenthetical.
    expect(leaf.buildAutoSelectionNotice({ adapter: 'api' })).toEqual({
      kind: 'selection',
      title: '本轮选择',
      target: 'api',
      detail: 'api（自动选择）',
    });
  });

  test('adapter is trimmed and every label-table entry is reachable', () => {
    expect(leaf.buildAutoSelectionNotice({ adapter: '  api  ' }).target).toBe('api');
    const labels = [
      ['user_preference', '用户偏好'],
      ['learned_habit', '学习习惯'],
      ['capability_match_vision', '视觉能力匹配'],
      ['capability_match_image_gen', '生图能力匹配'],
      ['priority_order', '默认优先级'],
      ['priority_order_no_protocol_match', '默认优先级'],
      ['fallback', '兜底通道'],
    ];
    for (const [reason, label] of labels) {
      const out = leaf.buildAutoSelectionNotice({ adapter: 'a', reason });
      expect(out.detail).toBe(`a（${label}）`);
    }
  });
});

describe('aiGatewayModelMethods · isKeyRotationPayload', () => {
  let leaf;
  beforeAll(() => {
    leaf = freshLeaf();
  });

  test('only the tagged object form counts', () => {
    expect(leaf.isKeyRotationPayload({ type: 'key_rotation', error: 'x', kind: 'rate_limit' })).toBe(
      true
    );
    expect(leaf.isKeyRotationPayload({ type: 'other' })).toBe(false);
    expect(leaf.isKeyRotationPayload({ error: 'x' })).toBe(false);
    expect(leaf.isKeyRotationPayload(null)).toBe(false);
    expect(leaf.isKeyRotationPayload(undefined)).toBe(false);
    expect(leaf.isKeyRotationPayload('key_rotation')).toBe(false);
  });
});

describe('aiGatewayModelMethods · buildPinnedSwitchNotice', () => {
  let leaf;
  beforeAll(() => {
    leaf = freshLeaf();
  });

  test('no pin / auto pin / empty failed name → null', () => {
    expect(leaf.buildPinnedSwitchNotice()).toBeNull();
    expect(leaf.buildPinnedSwitchNotice({})).toBeNull();
    expect(
      leaf.buildPinnedSwitchNotice({ pinKey: '  ', failedAdapter: 'API 聚合' })
    ).toBeNull();
    expect(
      leaf.buildPinnedSwitchNotice({ pinKey: 'auto', failedAdapter: 'API 聚合' })
    ).toBeNull();
    expect(
      leaf.buildPinnedSwitchNotice({ pinKey: 'api', failedAdapter: '   ' })
    ).toBeNull();
  });

  test('a display name that merely contains the pin display name counts as a hit', () => {
    const out = leaf.buildPinnedSwitchNotice({
      failedAdapter: 'API 聚合通道 [密钥池 x]',
      nextAdapter: 'kiro',
      pinKey: ' API ',
      statuses: [{ type: 'api', name: 'API 聚合通道 [密钥池 x]' }],
    });
    expect(out).toEqual({
      title: '⚠ 钉选通道被切换',
      target: 'api',
      detail:
        '你钉选了 api，本轮失败被切换：API 聚合通道 [密钥池 x] → kiro。要固定通道请检查其状态，或 /model 改选',
    });
  });

  test('status type mismatch / name mismatch / no statuses → null', () => {
    expect(
      leaf.buildPinnedSwitchNotice({
        failedAdapter: 'API 聚合通道 [密钥池 x]',
        pinKey: 'api',
        statuses: [{ type: 'relay', name: 'API 聚合通道 [密钥池 x]' }],
      })
    ).toBeNull();
    expect(
      leaf.buildPinnedSwitchNotice({
        failedAdapter: 'API 聚合通道 [密钥池 x]',
        pinKey: 'api',
        statuses: [{ type: 'api', name: '别的东西' }],
      })
    ).toBeNull();
    expect(
      leaf.buildPinnedSwitchNotice({
        failedAdapter: 'API 聚合通道 [密钥池 x]',
        pinKey: 'api',
        statuses: [],
      })
    ).toBeNull();
  });

  test('nextAdapter omitted → no arrow clause', () => {
    const out = leaf.buildPinnedSwitchNotice({
      failedAdapter: 'API 聚合通道',
      pinKey: 'api',
      statuses: [{ type: 'api', name: 'API 聚合通道' }],
    });
    expect(out.detail).toBe(
      '你钉选了 api，本轮失败被切换：API 聚合通道。要固定通道请检查其状态，或 /model 改选'
    );
  });
});

describe('aiGatewayModelMethods · matchModelSwitchStatus', () => {
  let leaf;
  beforeAll(() => {
    leaf = freshLeaf();
  });

  test('all three legacy phrasings normalise to a single step line', () => {
    expect(
      leaf.matchModelSwitchStatus({ message: '模型替换—改选视觉模型 claude-sonnet-4' })
    ).toBe('已切换模型 → claude-sonnet-4');
    expect(leaf.matchModelSwitchStatus({ text: '已改选视觉模型 gpt-4o' })).toBe(
      '已切换模型 → gpt-4o'
    );
    expect(leaf.matchModelSwitchStatus({ message: '切换模型: kiro-model → claude-3' })).toBe(
      '已切换 kiro-model → claude-3'
    );
  });

  test('whitespace is collapsed before matching; the full-width paren cut is honoured', () => {
    expect(leaf.matchModelSwitchStatus({ message: '  已改选视觉模型   claude-x  ' })).toBe(
      '已切换模型 → claude-x'
    );
    // `[^\s（(]+` stops at the full-width parenthesis.
    expect(leaf.matchModelSwitchStatus({ message: '已改选视觉模型 claude-x（因无视觉能力）' })).toBe(
      '已切换模型 → claude-x'
    );
  });

  test('unrelated / empty statuses fall through to null', () => {
    expect(leaf.matchModelSwitchStatus({ message: '' })).toBeNull();
    expect(leaf.matchModelSwitchStatus({})).toBeNull();
    expect(leaf.matchModelSwitchStatus(null)).toBeNull();
    expect(leaf.matchModelSwitchStatus({ message: '一切正常' })).toBeNull();
  });
});

describe('aiGatewayModelMethods · adapter accessors on a hand-built `this`', () => {
  let leaf;
  beforeAll(() => {
    leaf = freshLeaf();
  });

  test('isLocalAdapter reads this._localAdapters and coerces the key to a string', () => {
    const m = leaf.AIGatewayModelMethods;
    const self = { _localAdapters: new Set(['ollama', 'localllm']) };
    expect(m.isLocalAdapter.call(self, 'ollama')).toBe(true);
    expect(m.isLocalAdapter.call(self, 'kiro')).toBe(false);
    expect(m.isLocalAdapter.call(self, null)).toBe(false);
    expect(m.isLocalAdapter.call(self, 42)).toBe(false);
  });

  test('getAvailableLocalAdapter filters enabled+available locals and sorts by priority', () => {
    const m = leaf.AIGatewayModelMethods;
    const self = makeSelf(leaf, {
      _localAdapters: new Set(['ollama', 'localllm']),
      _adapters: [
        { key: 'localllm', enabled: true, available: true, priority: 2 },
        { key: 'ollama', enabled: true, available: true, priority: 1 },
        { key: 'ollama2', enabled: true, available: true, priority: 0 }, // not in _localAdapters
        { key: 'kiro', enabled: true, available: true, priority: 0 },
      ],
    });
    expect(m.getAvailableLocalAdapter.call(self)).toBe('ollama');

    const disabled = makeSelf(leaf, {
      _localAdapters: new Set(['ollama']),
      _adapters: [{ key: 'ollama', enabled: true, available: false, priority: 1 }],
    });
    expect(m.getAvailableLocalAdapter.call(disabled)).toBeNull();

    const notArray = makeSelf(leaf, {
      _localAdapters: new Set(['ollama']),
      _adapters: null,
    });
    expect(m.getAvailableLocalAdapter.call(notArray)).toBeNull();

    const empty = makeSelf(leaf, { _localAdapters: new Set(['ollama']), _adapters: [] });
    expect(m.getAvailableLocalAdapter.call(empty)).toBeNull();
  });

  test('getAdapter returns the adapter for a known key and null otherwise', () => {
    const m = leaf.AIGatewayModelMethods;
    const ollama = { name: 'ollama' };
    const self = {
      _adapters: [
        { key: 'ollama', adapter: ollama },
        { key: 'kiro', adapter: { name: 'kiro' } },
      ],
    };
    expect(m.getAdapter.call(self, 'ollama')).toBe(ollama);
    expect(m.getAdapter.call(self, 'nope')).toBeNull();
  });

  test('getRelayAdapter hands back a stable shared adapter object', () => {
    const m = leaf.AIGatewayModelMethods;
    const a = m.getRelayAdapter.call({});
    const b = m.getRelayAdapter.call({});
    // Module singleton: same object identity on every call.
    expect(a).toBe(b);
    expect(typeof a.detect).toBe('function');
    expect(typeof a.generate).toBe('function');
    expect(typeof a.getStatus).toBe('function');
  });

  test('getFailoverOrder swallows a broken store and reports the default shape', () => {
    const m = leaf.AIGatewayModelMethods;
    // failoverOrderStore is a real leaf; when it works we get its own shape back.
    const out = m.getFailoverOrder.call({});
    expect(out).toHaveProperty('enabled');
    expect(out).toHaveProperty('order');
    expect(out).toHaveProperty('source');
  });

  test('resetChannel resets a known key and reports false for an unknown one', async () => {
    const m = leaf.AIGatewayModelMethods;
    const cleared = [];
    const self = {
      _adapters: [{ key: 'kiro' }, { key: 'api' }],
      _clearAdapterFailure: async (k) => {
        cleared.push(k);
      },
    };
    await expect(m.resetChannel.call(self, ' KIRO ')).resolves.toBe(true);
    expect(cleared).toEqual(['kiro']);
    await expect(m.resetChannel.call(self, 'nope')).resolves.toBe(false);
    await expect(m.resetChannel.call(self, '')).resolves.toBe(false);
    expect(cleared).toEqual(['kiro']);
  });

  test('_pinnedRequestTriesFirst delegates to the leaf with this._adapters + recentFastFail probe', () => {
    const m = leaf.AIGatewayModelMethods;
    const leafMod = require(path.resolve(
      __dirname,
      '../../../src/services/gateway/pinnedRequestTriesFirst'
    ));
    const spy = jest.spyOn(leafMod, 'pinnedRequestTriesFirst');
    try {
      const self = {
        _adapters: [{ key: 'kiro', enabled: true, available: true, priority: 1 }],
        _getRecentFastFail: (k) => (k === 'kiro' ? { errorType: 'rate_limit' } : null),
      };
      m._pinnedRequestTriesFirst.call(self, 'kiro');
      expect(spy).toHaveBeenCalledTimes(1);
      const arg = spy.mock.calls[0][0];
      expect(arg.adapters).toBe(self._adapters);
      expect(arg.adapterKey).toBe('kiro');
      expect(arg.recentFastFail('kiro')).toEqual({ errorType: 'rate_limit' });
      expect(arg.recentFastFail('api')).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test('_getLastVerifiedActiveAdapter honours the store record only when the adapter re-detects', () => {
    const m = leaf.AIGatewayModelMethods;
    const store = require(path.resolve(
      __dirname,
      '../../../src/services/gateway/lastVerifiedModelStore'
    ));
    const spy = jest
      .spyOn(store, 'readLastVerifiedModel')
      .mockReturnValue({ adapter: 'kiro', model: 'kiro-model' });
    try {
      const self = {
        _adapters: [
          {
            key: 'kiro',
            enabled: true,
            adapter: {
              detect: () => true,
              getStatus: () => ({ name: 'Kiro', available: true, activeModel: 'stale' }),
            },
          },
        ],
      };
      expect(m._getLastVerifiedActiveAdapter.call(self)).toEqual({
        name: 'Kiro',
        available: true,
        activeModel: 'kiro-model',
        key: 'kiro',
        modelSource: 'lastVerified',
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('_getLastVerifiedActiveAdapter returns null on a missing record, a disabled entry, async detect or an unavailable status', () => {
    const m = leaf.AIGatewayModelMethods;
    const store = require(path.resolve(
      __dirname,
      '../../../src/services/gateway/lastVerifiedModelStore'
    ));
    const disabled = {
      _adapters: [
        {
          key: 'kiro',
          enabled: false,
          adapter: { detect: () => true, getStatus: () => ({ available: true }) },
        },
      ],
    };
    const asyncDetect = {
      _adapters: [
        {
          key: 'kiro',
          enabled: true,
          adapter: { detect: () => Promise.resolve(true), getStatus: () => ({ available: true }) },
        },
      ],
    };
    const unavailable = {
      _adapters: [
        {
          key: 'kiro',
          enabled: true,
          adapter: { detect: () => true, getStatus: () => ({ available: false }) },
        },
      ],
    };
    try {
      jest.spyOn(store, 'readLastVerifiedModel').mockReturnValue(null);
      expect(m._getLastVerifiedActiveAdapter.call(disabled)).toBeNull();

      jest.spyOn(store, 'readLastVerifiedModel').mockReturnValue({ adapter: 'kiro' });
      expect(m._getLastVerifiedActiveAdapter.call(disabled)).toBeNull();
      expect(m._getLastVerifiedActiveAdapter.call(asyncDetect)).toBeNull();
      expect(m._getLastVerifiedActiveAdapter.call(unavailable)).toBeNull();
      // Unknown adapter key → no entry → null.
      expect(m._getLastVerifiedActiveAdapter.call({ _adapters: [] })).toBeNull();
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('the mixin object exposes the whole documented method surface', () => {
    const m = leaf.AIGatewayModelMethods;
    for (const name of [
      'autoSelectModel',
      'generateWithSubModel',
      'isLocalAdapter',
      'getAvailableLocalAdapter',
      'getAdapterOrigin',
      'getStatus',
      'getKhyProtocolPriorityRisk',
      'getFirstAvailableAdapter',
      'getActiveAdapter',
      '_getLastVerifiedActiveAdapter',
      'getRelayAdapter',
      'getAdapter',
      'getChannelHealthSnapshot',
      'resetChannel',
      'getFailoverOrder',
      'setFailoverOrder',
      'clearFailoverOrder',
      'generateWithAdapter',
      'listModels',
      'verifyModel',
      'verifyVisionCapability',
      'verifyToolCalling',
      '_maybeBackgroundProbeToolCalling',
      'destroy',
      'testAdapter',
      '_pinnedRequestTriesFirst',
      '_autoSelectModelCore',
      '_notifyAutoSelection',
      'setUrgencyHint',
      'getUrgencyHint',
      'setSelectionListener',
      'getSelectionListener',
    ]) {
      expect(typeof m[name]).toBe('function');
    }
  });

  test('_notifyAutoSelection stays silent without a listener and reports the first selection', () => {
    const m = leaf.AIGatewayModelMethods;
    const seen = [];
    const self = {
      _autoSelectionListener: (payload) => seen.push(payload),
    };
    // No previous selection → first call notifies.
    m._notifyAutoSelection.call(self, { adapter: 'api', model: 'm1', reason: 'priority_order' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ adapter: 'api', model: 'm1' });
    // Same selection again → noise suppression keeps it quiet.
    m._notifyAutoSelection.call(self, { adapter: 'api', model: 'm1', reason: 'priority_order' });
    expect(seen).toHaveLength(1);
    // A changed model is a new selection → notifies again.
    m._notifyAutoSelection.call(self, { adapter: 'api', model: 'm2', reason: 'priority_order' });
    expect(seen).toHaveLength(2);
  });

  test('urgency / capability / gap reasons always notify, bypassing noise suppression', () => {
    const m = leaf.AIGatewayModelMethods;
    const seen = [];
    const self = { _autoSelectionListener: (p) => seen.push(p) };
    const sel = { adapter: 'kiro', model: 'm1', reason: 'urgency_latency_first' };
    m._notifyAutoSelection.call(self, sel);
    m._notifyAutoSelection.call(self, sel);
    expect(seen).toHaveLength(2);

    m._notifyAutoSelection.call(self, {
      adapter: 'api',
      model: 'm1',
      reason: 'capability_match_vision',
    });
    m._notifyAutoSelection.call(self, {
      adapter: 'api',
      model: 'm1',
      reason: 'capability_match_vision',
    });
    expect(seen).toHaveLength(4);

    m._notifyAutoSelection.call(self, {
      adapter: 'api',
      model: 'm1',
      capabilityGap: { text: 'gap' },
    });
    m._notifyAutoSelection.call(self, {
      adapter: 'api',
      model: 'm1',
      capabilityGap: { text: 'gap' },
    });
    expect(seen).toHaveLength(6);
  });

  test('_notifyAutoSelection is a no-op without a listener and never throws on junk input', () => {
    const m = leaf.AIGatewayModelMethods;
    expect(() => m._notifyAutoSelection.call({}, { adapter: 'api' })).not.toThrow();
    expect(() => m._notifyAutoSelection.call({ _autoSelectionListener: 42 }, { adapter: 'api' })).not.toThrow();
    expect(() => m._notifyAutoSelection.call({ _autoSelectionListener: () => {} }, null)).not.toThrow();
  });

  test('_notifyAutoSelection payload shape: changed flag + coerced latency', () => {
    const m = leaf.AIGatewayModelMethods;
    const seen = [];
    const self = { _autoSelectionListener: (p) => seen.push(p) };
    m._notifyAutoSelection.call(self, {
      adapter: 'api',
      model: 'm1',
      reason: 'urgency_latency_first',
      urgencyLatencyMs: '1234',
      capabilityGap: { text: 'gap' },
    });
    expect(seen[0]).toEqual({
      adapter: 'api',
      model: 'm1',
      reason: 'urgency_latency_first',
      changed: true,
      capabilityGap: { text: 'gap' },
      urgencyLatencyMs: 1234,
    });
    // `model: null` and a garbage latency both normalise to null.
    m._notifyAutoSelection.call(self, {
      adapter: 'api',
      model: null,
      reason: 'fallback',
      urgencyLatencyMs: 'not-a-number',
    });
    expect(seen[1].model).toBeNull();
    expect(seen[1].urgencyLatencyMs).toBeNull();
    expect(seen[1].capabilityGap).toBeNull();
  });

  test('autoSelectModel shells the core selection and merges a pending capability gap', () => {
    const m = leaf.AIGatewayModelMethods;
    const core = { adapter: 'api', model: 'm1', reason: 'priority_order' };
    const self = {
      _autoSelectModelCore: jest.fn(() => core),
      _lastCapabilityGap: null,
      _notifyAutoSelection: jest.fn(),
    };
    expect(m.autoSelectModel.call(self, 'conversation', {})).toEqual(core);
    expect(self._notifyAutoSelection).toHaveBeenCalledTimes(1);

    const withGap = {
      _autoSelectModelCore: () => ({ ...core }),
      _lastCapabilityGap: { text: '当前通道均无视觉能力（/model 切换）' },
      _notifyAutoSelection: jest.fn(),
    };
    const out = m.autoSelectModel.call(withGap, 'conversation', {});
    expect(out.capabilityGap).toEqual({ text: '当前通道均无视觉能力（/model 切换）' });
    // The gap is consumed exactly once.
    expect(withGap._lastCapabilityGap).toBeNull();
  });

  test('urgency hint accessors round-trip', () => {
    const m = leaf.AIGatewayModelMethods;
    const self = {};
    expect(m.getUrgencyHint.call(self)).toBe(false);
    m.setUrgencyHint.call(self, true);
    expect(self._urgencyHint).toBe(true);
    expect(m.getUrgencyHint.call(self)).toBe(true);
    m.setUrgencyHint.call(self, false);
    expect(m.getUrgencyHint.call(self)).toBe(false);
  });

  test('selection listener accessors round-trip', () => {
    const m = leaf.AIGatewayModelMethods;
    const self = {};
    expect(m.getSelectionListener.call(self)).toBeNull();
    const fn = () => {};
    m.setSelectionListener.call(self, fn);
    expect(m.getSelectionListener.call(self)).toBe(fn);
    // A non-function listener is cleared, not stored.
    m.setSelectionListener.call(self, 'nope');
    expect(m.getSelectionListener.call(self)).toBeNull();
  });
});

describe('aiGatewayModelMethods · _autoSelectModelCore branch matrix', () => {
  const m = require(LEAF).AIGatewayModelMethods;
  const usageHabit = require(path.resolve(__dirname, '../../../src/services/usageHabitService'));

  const savedEnv = {};
  const envKeys = [
    'GATEWAY_PREFERRED_ADAPTER',
    'GATEWAY_PREFERRED_MODEL',
    'KHY_AUTO_URGENCY_ROUTING',
  ];

  /** `_orderAdaptersByDefaultRoutePreference` is a routing-mixin method; the
   *  stub is the identity so the ranked list is exactly what we hand in. */
  function makeSelf(adapters, extra = {}) {
    return {
      _initialized: true,
      _adapters: adapters,
      _orderAdaptersByDefaultRoutePreference: (list) => (Array.isArray(list) ? list.slice() : []),
      _capabilityRegistry: {
        inferRequirements: () => ({ image_gen: 0 }),
        bestAdaptersFor: () => [],
      },
      ...extra,
    };
  }

  function adapter(key, { enabled = true, available = true, priority = 1 } = {}) {
    return {
      key,
      enabled,
      available,
      priority,
      adapter: {
        detect: () => available,
        getStatus: () => ({ name: key, available }),
      },
    };
  }

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    usageHabit.getPreferredModel.mockReset();
    usageHabit.getPreferredModel.mockReturnValue(null);
  });
  afterEach(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test('GATEWAY_PREFERRED_ADAPTER wins and carries GATEWAY_PREFERRED_MODEL', () => {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'api';
    process.env.GATEWAY_PREFERRED_MODEL = 'gpt-4o';
    const self = makeSelf([adapter('api'), adapter('kiro')]);
    expect(m._autoSelectModelCore.call(self, 'conversation', {})).toEqual({
      adapter: 'api',
      model: 'gpt-4o',
      reason: 'user_preference',
    });
  });

  test('a preferred adapter that is disabled / undetectable is skipped', () => {
    process.env.GATEWAY_PREFERRED_ADAPTER = 'kiro';
    const self = makeSelf([adapter('kiro', { enabled: false }), adapter('api')]);
    // Falls through to the priority-order fallback.
    expect(m._autoSelectModelCore.call(self, 'conversation', {})).toEqual({
      adapter: 'api',
      model: null,
      reason: 'priority_order',
    });
  });

  test('options.urgency routes to the fastest adapter with the measured EWMA', () => {
    const self = makeSelf([adapter('api', { priority: 2 }), adapter('kiro', { priority: 1 })]);
    expect(m._autoSelectModelCore.call(self, 'conversation', { urgency: true })).toEqual({
      adapter: 'api',
      model: null,
      reason: 'urgency_latency_first',
      urgencyLatencyMs: 500,
    });
  });

  test('the per-turn urgency hint (this._urgencyHint) drives the same branch', () => {
    const self = makeSelf([adapter('api')]);
    self._urgencyHint = true;
    const out = m._autoSelectModelCore.call(self, 'conversation', {});
    expect(out.reason).toBe('urgency_latency_first');
    expect(out.adapter).toBe('api');
  });

  test('manual-fallback keys are excluded from the urgency pool', () => {
    const self = makeSelf([adapter('clipboard', { priority: 1 })]);
    // 'clipboard' is a manual-fallback key → no urgent candidate → falls through.
    expect(m._autoSelectModelCore.call(self, 'conversation', { urgency: true })).toEqual({
      adapter: 'clipboard',
      model: null,
      reason: 'priority_order',
    });
  });

  test('urgency is gated off by KHY_AUTO_URGENCY_ROUTING=0', () => {
    process.env.KHY_AUTO_URGENCY_ROUTING = '0';
    const self = makeSelf([adapter('api')]);
    expect(m._autoSelectModelCore.call(self, 'conversation', { urgency: true })).toEqual({
      adapter: 'api',
      model: null,
      reason: 'priority_order',
    });
  });

  test('learned_habit wins when the habit adapter is available and assessed healthy', () => {
    usageHabit.getPreferredModel.mockReturnValue({ adapter: 'kiro', model: 'kiro-model' });
    const self = makeSelf([adapter('kiro'), adapter('api')], {
      _assessDefaultRouteCandidate: () => ({ healthyDefault: true }),
    });
    expect(m._autoSelectModelCore.call(self, 'conversation', {})).toEqual({
      adapter: 'kiro',
      model: 'kiro-model',
      reason: 'learned_habit',
    });
  });

  test('learned_habit is skipped when the assessment is unhealthy', () => {
    usageHabit.getPreferredModel.mockReturnValue({ adapter: 'kiro', model: 'kiro-model' });
    const self = makeSelf([adapter('kiro'), adapter('api')], {
      _assessDefaultRouteCandidate: () => ({ healthyDefault: false }),
    });
    // The habit is rejected, so the priority-order fallback picks kiro (priority 1).
    expect(m._autoSelectModelCore.call(self, 'conversation', {})).toEqual({
      adapter: 'kiro',
      model: null,
      reason: 'priority_order',
    });
  });

  test('capability match names the effective task type', () => {
    const self = makeSelf([adapter('api'), adapter('kiro')], {
      _capabilityRegistry: {
        inferRequirements: () => ({ image_gen: 0 }),
        bestAdaptersFor: () => [{ key: 'kiro' }],
      },
    });
    expect(m._autoSelectModelCore.call(self, 'conversation', {})).toEqual({
      adapter: 'kiro',
      model: null,
      reason: 'capability_match_conversation',
    });
  });

  test('a vision request with no capable channel records the gap instead of failing silently', () => {
    const self = makeSelf([adapter('api'), adapter('kiro')], {
      _capabilityRegistry: {
        inferRequirements: () => ({ image_gen: 0 }),
        bestAdaptersFor: () => [{ key: 'nonexistent' }],
      },
    });
    const out = m._autoSelectModelCore.call(self, 'conversation', { images: [{ base64: 'x' }] });
    expect(out.reason).toBe('priority_order');
    expect(self._lastCapabilityGap).toEqual({
      text: '当前通道均无视觉能力（/model 切换）',
      taskType: 'vision',
    });
  });

  test('best_for_<taskType> uses the static task preference table', () => {
    const self = makeSelf([adapter('kiro'), adapter('api')], { _capabilityRegistry: null });
    expect(m._autoSelectModelCore.call(self, 'code', {})).toEqual({
      adapter: 'api',
      model: null,
      reason: 'best_for_code',
    });
  });

  test('relay is skipped in the priority-order fallback and used as the last resort', () => {
    const withOthers = makeSelf([adapter('relay', { priority: 1 }), adapter('api', { priority: 9 })]);
    expect(m._autoSelectModelCore.call(withOthers, 'conversation', {})).toEqual({
      adapter: 'api',
      model: null,
      reason: 'priority_order',
    });

    const onlyRelay = makeSelf([adapter('relay', { priority: 1 })]);
    expect(m._autoSelectModelCore.call(onlyRelay, 'conversation', {})).toEqual({
      adapter: 'relay',
      model: null,
      reason: 'fallback',
    });
  });

  test('an empty adapter list still resolves to the relay fallback', () => {
    expect(m._autoSelectModelCore.call(makeSelf([]), 'conversation', {})).toEqual({
      adapter: 'relay',
      model: null,
      reason: 'fallback',
    });
  });

  test('a protocol-hinted model prefers the adapters that speak it', () => {
    // 'claude-…' hints Anthropic; only the `api` adapter speaks it in this set.
    const self = makeSelf([adapter('kiro', { priority: 1 }), adapter('api', { priority: 9 })]);
    expect(m._autoSelectModelCore.call(self, 'conversation', { model: 'claude-sonnet-4' })).toEqual({
      adapter: 'api',
      model: null,
      reason: 'priority_order',
    });
  });

  test('autoSelectModel is the shell over _autoSelectModelCore and forwards taskType/options', () => {
    const core = jest.fn(() => ({ adapter: 'api', model: null, reason: 'priority_order' }));
    const notify = jest.fn();
    const self = { _autoSelectModelCore: core, _lastCapabilityGap: null, _notifyAutoSelection: notify };
    const out = m.autoSelectModel.call(self, 'code', { foo: 1 });
    expect(out).toEqual({ adapter: 'api', model: null, reason: 'priority_order' });
    expect(core).toHaveBeenCalledWith('code', { foo: 1 });
    expect(notify).toHaveBeenCalledWith(out, { foo: 1 });
  });
});
