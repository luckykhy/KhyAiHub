'use strict';

/**
 * aiGatewayRoutingMethods.coverage.test.js — behavioural coverage for the
 * deterministic surface of src/services/gateway/aiGatewayRoutingMethods.js:
 *
 *   - `feedContextWindowFromCatalogById` (the exported free-catalog direct
 *     query) across every guard, the bare-id candidate ladder, the alias
 *     cache write and the cache-memoization-by-array-reference path;
 *   - the mixin method `_feedContextWindowCacheFromFreeCatalog` that feeds
 *     adapter listModels rows from the same catalog;
 *   - the pure routing mixin methods driven on a hand-built `this`
 *     (`_resolveAdapterTimeoutMs`, `_shouldSerializeAdapter`,
 *     `_getDefaultRouteBasePriority`, `_isManualFallbackOnlyKey`,
 *     `_collectAdapterRuntimeDiagnostics`, `_assessDefaultRouteCandidate`,
 *     `_rankAdaptersForDefaultRoute`, `_ucbRoutingEnabled`,
 *     `_applyUcbRouting`, `_recordAdapterOutcome`, `_getFailoverOrderMap`,
 *     `_orderAdaptersByDefaultRoutePreference`);
 *   - the DI setter's guard semantics, observed through the methods that
 *     consume the injected tables rather than through "it did not throw".
 *
 * No real network, no real clock skew (only `Date.now()` deltas), no real
 * ledger files: routeLatencyStore / routeLatencyPenalty / cacheEconomyStore /
 * failoverOrderStore / ucbRouter are all pinned to in-memory stubs.
 */

const path = require('path');

// ── hermetic stubs for the leaves the routing methods reach through lazily ──
jest.mock('../../../src/services/gateway/routeLatencyStore', () => ({
  getStats: jest.fn(() => ({ ewmaMs: null, samples: 0, ageMs: Number.POSITIVE_INFINITY })),
}));
jest.mock('../../../src/services/gateway/routeLatencyPenalty', () => ({
  isRouteLatencyAwareEnabled: jest.fn(() => false),
  buildLatencyReason: jest.fn(() => null),
  classifyLatency: jest.fn(() => 'insufficient_data'),
}));
jest.mock('../../../src/services/gateway/cacheEconomyStore', () => ({
  getVerdict: jest.fn(() => 'insufficient_data'),
  getReport: jest.fn(() => ({ adapters: {} })),
  record: jest.fn(),
}));
jest.mock('../../../src/services/gateway/failoverOrderStore', () => ({
  getFailoverOrder: jest.fn(() => ({ enabled: false, order: [], source: 'default' })),
  setFailoverOrder: jest.fn(() => ({ enabled: true, order: [], source: 'user' })),
}));
jest.mock('../../../src/services/gateway/ucbRouter', () => ({
  rank: jest.fn(() => []),
  recordOutcome: jest.fn(),
}));
// `_setContextWindowCache` is the single convergence point for the on-disk
// context-window memory; pin it so no test writes the developer's real file.
jest.mock('../../../src/services/gateway/contextWindowStore', () => ({
  recordLearnedContextWindow: jest.fn(),
}));
jest.mock('../../../src/services/apiKeyPool', () => ({
  pick: jest.fn(() => null),
}));
jest.mock('../../../src/services/gateway/upstreamModelProbe', () => ({
  probeContextWindow: jest.fn(async () => ({ contextWindow: 0, maxOutputTokens: 0 })),
}));
// The default free-catalog loader reaches out to models.dev / zen; the suites
// below always inject `_freeCatalogGetter`, and this stub keeps any stray
// fallback path offline instead of hitting the network after teardown.
jest.mock('../../../src/services/dynamicFreeModelService', () => ({
  listCatalogModels: jest.fn(async () => ({ models: [] })),
  listFreeModels: jest.fn(async () => ({ models: [] })),
}));

const LEAF = path.resolve(__dirname, '../../../src/services/gateway/aiGatewayRoutingMethods');
const SRC = (rel) => path.resolve(__dirname, '../../../src', rel);

const TUNING = {
  codexCliPenalty: 45,
  recentFailurePenalty: 70,
  stallPenalty: 120,
  transportPenalty: 70,
  recoveryPenalty: 20,
  protocolRiskPenalty: 15,
  cacheGougingPenalty: 30,
  stallWindowMs: 1800000,
  transportWindowMs: 900000,
  recoveryQuietMs: 300000,
  healthyPenaltyCeiling: 40,
  summaryPenaltyFloor: 25,
};

function freshLeaf() {
  let leaf;
  jest.isolateModules(() => {
    leaf = require(LEAF);
  });
  return leaf;
}

/** Full production-shaped injection, so every mixin method is callable. */
function injectDefaults(leaf) {
  leaf.setAiGatewayRoutingMethodsDeps({
    _parseMs: (raw, fallback) => {
      const n = parseInt(String(raw), 10);
      return Number.isFinite(n) ? n : fallback;
    },
    _formatRouteAgeMs: (ms) => `${ms}ms`,
    _getKhyProtocolPriorityRisk: () => ({ risky: false }),
    _resolveDefaultRouteTuning: () => ({ ...TUNING }),
    DEFAULT_ROUTE_BASE_PRIORITY: { api: 10, kiro: 30, codex: 50, relay: 90 },
    DEFAULT_ROUTE_MANUAL_FALLBACK_KEYS: new Set(['relay', 'clipboard']),
    localLLMService: null,
    ollamaAdapter: null,
  });
  return leaf;
}

function adapterEntry(key, { enabled = true, available = true, priority = 1 } = {}) {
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

describe('aiGatewayRoutingMethods · setAiGatewayRoutingMethodsDeps guards', () => {
  test('no-arg / empty / junk deps are accepted; value deps accept null', () => {
    const leaf = freshLeaf();
    expect(() => leaf.setAiGatewayRoutingMethodsDeps()).not.toThrow();
    expect(() => leaf.setAiGatewayRoutingMethodsDeps({})).not.toThrow();
    expect(() =>
      leaf.setAiGatewayRoutingMethodsDeps({ _parseMs: 1, DEFAULT_ROUTE_BASE_PRIORITY: null })
    ).not.toThrow();
    expect(() =>
      leaf.setAiGatewayRoutingMethodsDeps({ localLLMService: null, ollamaAdapter: null })
    ).not.toThrow();
  });

  test('the injected DEFAULT_ROUTE_BASE_PRIORITY table is what _getDefaultRouteBasePriority reads', () => {
    const leaf = injectDefaults(freshLeaf());
    const m = leaf.AIGatewayRoutingMethods;
    expect(m._getDefaultRouteBasePriority.call({}, 'api')).toBe(10);
    expect(m._getDefaultRouteBasePriority.call({}, 'API')).toBe(10);
    expect(m._getDefaultRouteBasePriority.call({}, '  kiro ')).toBe(30);
    // Unknown key and empty key both land on the 999 sentinel.
    expect(m._getDefaultRouteBasePriority.call({}, 'nope')).toBe(999);
    expect(m._getDefaultRouteBasePriority.call({}, '')).toBe(999);
    expect(m._getDefaultRouteBasePriority.call({})).toBe(999);
    expect(m._getDefaultRouteBasePriority.call({}, null)).toBe(999);
  });

  test('the injected DEFAULT_ROUTE_MANUAL_FALLBACK_KEYS set drives _isManualFallbackOnlyKey', () => {
    const leaf = injectDefaults(freshLeaf());
    const m = leaf.AIGatewayRoutingMethods;
    expect(m._isManualFallbackOnlyKey.call({}, 'relay')).toBe(true);
    expect(m._isManualFallbackOnlyKey.call({}, 'CLIPBOARD')).toBe(true);
    expect(m._isManualFallbackOnlyKey.call({}, 'api')).toBe(false);
    expect(m._isManualFallbackOnlyKey.call({}, '')).toBe(false);
    expect(m._isManualFallbackOnlyKey.call({})).toBe(false);
  });
});

describe('aiGatewayRoutingMethods · _resolveAdapterTimeoutMs', () => {
  const saved = {};
  const keys = [
    'GATEWAY_API_TIMEOUT_MS',
    'GATEWAY_PER_ADAPTER_TIMEOUT_MS',
    'GATEWAY_LOCALLLM_TIMEOUT_MS',
    'GATEWAY_LOCAL_LLM_COLD_TIMEOUT_MS',
    'GATEWAY_LOCAL_LLM_WARM_TIMEOUT_MS',
    'GATEWAY_LOCAL_LLM_DEGRADED_TIMEOUT_MS',
    'GATEWAY_OLLAMA_WARM_TIMEOUT_MS',
    'GATEWAY_OLLAMA_COLD_TIMEOUT_MS',
    'GATEWAY_OLLAMA_DEGRADED_TIMEOUT_MS',
  ];
  let leaf;
  let m;

  beforeAll(() => {
    leaf = injectDefaults(freshLeaf());
    m = leaf.AIGatewayRoutingMethods;
  });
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

  test('per-adapter env wins over the per-adapter default and the global default', () => {
    process.env.GATEWAY_API_TIMEOUT_MS = '1234';
    expect(m._resolveAdapterTimeoutMs.call({}, 'api', 60000)).toBe(1234);
  });

  test('a junk per-adapter env value falls back to the caller-supplied default', () => {
    process.env.GATEWAY_API_TIMEOUT_MS = 'not-a-number';
    expect(m._resolveAdapterTimeoutMs.call({}, 'api', 60000)).toBe(60000);
  });

  test('the global default applies to non-local adapters', () => {
    process.env.GATEWAY_PER_ADAPTER_TIMEOUT_MS = '42000';
    expect(m._resolveAdapterTimeoutMs.call({}, 'kiro', 60000)).toBe(42000);
  });

  test('an empty per-adapter env value is ignored (falls through to the global default)', () => {
    process.env.GATEWAY_API_TIMEOUT_MS = '   ';
    process.env.GATEWAY_PER_ADAPTER_TIMEOUT_MS = '42000';
    expect(m._resolveAdapterTimeoutMs.call({}, 'api', 60000)).toBe(42000);
  });

  test('a non-local adapter never consults localLLMService / ollamaAdapter', () => {
    const leaf2 = injectDefaults(freshLeaf());
    leaf2.setAiGatewayRoutingMethodsDeps({
      localLLMService: {
        getStatus: () => {
          throw new Error('must not be consulted for a cloud adapter');
        },
      },
      ollamaAdapter: {
        getStatus: () => {
          throw new Error('must not be consulted for a cloud adapter');
        },
      },
    });
    expect(leaf2.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call({}, 'api', 60000)).toBe(60000);
  });

  test('localLLM: unavailable service keeps the resolved default', () => {
    const leaf2 = injectDefaults(freshLeaf());
    leaf2.setAiGatewayRoutingMethodsDeps({
      localLLMService: { getStatus: () => ({ available: false }) },
    });
    expect(leaf2.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call({}, 'localllm', 60000)).toBe(
      60000
    );
  });

  test('localLLM: cold / warm / degraded tiers are honoured', () => {
    const leaf2 = injectDefaults(freshLeaf());
    leaf2.setAiGatewayRoutingMethodsDeps({
      localLLMService: { getStatus: () => ({ available: true, loaded: false, lastError: null }) },
    });
    expect(leaf2.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call({}, 'localLLM', 60000)).toBe(
      180000
    );

    const warm = injectDefaults(freshLeaf());
    warm.setAiGatewayRoutingMethodsDeps({
      localLLMService: { getStatus: () => ({ available: true, loaded: true, lastError: null }) },
    });
    expect(warm.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call({}, 'localLLM', 60000)).toBe(
      90000
    );

    const degraded = injectDefaults(freshLeaf());
    degraded.setAiGatewayRoutingMethodsDeps({
      localLLMService: { getStatus: () => ({ available: true, loaded: true, lastError: 'boom' }) },
    });
    expect(
      degraded.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call({}, 'localLLM', 60000)
    ).toBe(210000);
  });

  test('ollama: warm by default, cold when the probe reports available, degraded on recent fail', () => {
    const warm = injectDefaults(freshLeaf());
    warm.setAiGatewayRoutingMethodsDeps({ ollamaAdapter: { getStatus: () => ({ available: false }) } });
    const selfWarm = { _getRecentFastFail: () => null };
    expect(
      warm.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call(selfWarm, 'ollama', 60000)
    ).toBe(120000);

    const cold = injectDefaults(freshLeaf());
    cold.setAiGatewayRoutingMethodsDeps({ ollamaAdapter: { getStatus: () => ({ available: true }) } });
    expect(
      cold.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call(selfWarm, 'ollama', 60000)
    ).toBe(180000);

    const degraded = injectDefaults(freshLeaf());
    degraded.setAiGatewayRoutingMethodsDeps({
      ollamaAdapter: {
        getStatus: () => {
          throw new Error('status exploded');
        },
      },
    });
    const selfFail = { _getRecentFastFail: () => ({ remainingMs: 1000, cooldownMs: 5000 }) };
    expect(
      degraded.AIGatewayRoutingMethods._resolveAdapterTimeoutMs.call(selfFail, 'ollama', 60000)
    ).toBe(210000);
  });
});

describe('aiGatewayRoutingMethods · small pure mixin helpers', () => {
  let leaf;
  let m;
  beforeAll(() => {
    leaf = injectDefaults(freshLeaf());
    m = leaf.AIGatewayRoutingMethods;
  });

  test('_shouldSerializeAdapter matches exact and case-insensitive keys, empty → false', () => {
    const self = { _serializedAdapterKeys: new Set(['kiro', 'Codex']) };
    expect(m._shouldSerializeAdapter.call(self, 'kiro')).toBe(true);
    expect(m._shouldSerializeAdapter.call(self, 'KIRO')).toBe(true);
    expect(m._shouldSerializeAdapter.call(self, 'codex')).toBe(true);
    expect(m._shouldSerializeAdapter.call(self, 'api')).toBe(false);
    expect(m._shouldSerializeAdapter.call(self, '')).toBe(false);
    expect(m._shouldSerializeAdapter.call(self, null)).toBe(false);
    expect(m._shouldSerializeAdapter.call({ _serializedAdapterKeys: new Set() }, 'kiro')).toBe(false);
  });

  test('_collectAdapterRuntimeDiagnostics returns null without getRuntimeDiagnostics', () => {
    expect(m._collectAdapterRuntimeDiagnostics.call({}, { adapter: {} })).toBeNull();
    expect(m._collectAdapterRuntimeDiagnostics.call({}, null)).toBeNull();
    expect(m._collectAdapterRuntimeDiagnostics.call({}, {})).toBeNull();
  });

  test('_collectAdapterRuntimeDiagnostics forwards the merged options and drops a zero `at`', () => {
    const seen = [];
    const entry = {
      adapter: {
        getRuntimeDiagnostics: (opts) => {
          seen.push(opts);
          return { at: 1234, trigger: 'stall' };
        },
      },
    };
    expect(m._collectAdapterRuntimeDiagnostics.call({}, entry)).toEqual({
      at: 1234,
      trigger: 'stall',
    });
    expect(seen[0]).toEqual({ includePersisted: true });
    expect(m._collectAdapterRuntimeDiagnostics.call({}, entry, { preferCategory: 'stall' })).toEqual({
      at: 1234,
      trigger: 'stall',
    });
    expect(seen[1]).toEqual({ includePersisted: true, preferCategory: 'stall' });

    const stale = {
      adapter: { getRuntimeDiagnostics: () => ({ at: 0, trigger: 'stall' }) },
    };
    expect(m._collectAdapterRuntimeDiagnostics.call({}, stale)).toBeNull();
  });

  test('_collectAdapterRuntimeDiagnostics swallows a throwing adapter', () => {
    const entry = {
      adapter: {
        getRuntimeDiagnostics: () => {
          throw new Error('boom');
        },
      },
    };
    expect(m._collectAdapterRuntimeDiagnostics.call({}, entry)).toBeNull();
  });
});

describe('aiGatewayRoutingMethods · _assessDefaultRouteCandidate', () => {
  let leaf;
  let m;
  beforeAll(() => {
    leaf = injectDefaults(freshLeaf());
    m = leaf.AIGatewayRoutingMethods;
  });

  function self(extra = {}) {
    return {
      _getDefaultRouteBasePriority: (k) =>
        ({ api: 10, kiro: 30, codex: 50, relay: 90 })[String(k).toLowerCase()] ?? 999,
      _getRecentFastFail: () => null,
      _collectAdapterRuntimeDiagnostics: () => null,
      ...extra,
    };
  }

  test('a missing entry / a missing adapter yields null', () => {
    expect(m._assessDefaultRouteCandidate.call(self(), null)).toBeNull();
    expect(m._assessDefaultRouteCandidate.call(self(), {})).toBeNull();
    expect(m._assessDefaultRouteCandidate.call(self(), { key: 'api' })).toBeNull();
  });

  test('a disabled adapter is blocked with reason "disabled"', () => {
    const out = m._assessDefaultRouteCandidate.call(self(), adapterEntry('api', { enabled: false }));
    expect(out).toMatchObject({
      adapter: 'api',
      type: 'api',
      name: 'api',
      available: false,
      enabled: false,
      blocked: true,
      blockReason: 'disabled',
      basePriority: 10,
      totalPenalty: 0,
      score: 100,
      healthyDefault: false,
    });
  });

  test('an unavailable adapter is blocked with reason "unavailable"', () => {
    const out = m._assessDefaultRouteCandidate.call(
      self(),
      adapterEntry('kiro', { available: false })
    );
    expect(out.blocked).toBe(true);
    expect(out.blockReason).toBe('unavailable');
    expect(out.score).toBe(300);
  });

  test('a manual-fallback adapter is blocked unless includeManualFallback is set', () => {
    const blocked = m._assessDefaultRouteCandidate.call(self(), adapterEntry('relay'));
    expect(blocked.blockReason).toBe('manual_fallback_only');
    expect(blocked.manualFallbackOnly).toBe(true);

    const included = m._assessDefaultRouteCandidate.call(self(), adapterEntry('relay'), {
      includeManualFallback: true,
    });
    expect(included.blocked).toBe(false);
    expect(included.manualFallbackOnly).toBe(true);
    expect(included.healthyDefault).toBe(true);
  });

  test('a recent fast-fail adds the recentFailure penalty and pushes healthyDefault false', () => {
    const s = self({
      _getRecentFastFail: () => ({ at: Date.now() - 1000, errorType: 'rate_limit' }),
    });
    const out = m._assessDefaultRouteCandidate.call(s, adapterEntry('api'));
    expect(out.blocked).toBe(false);
    expect(out.totalPenalty).toBe(TUNING.recentFailurePenalty);
    expect(out.score).toBe(100 + TUNING.recentFailurePenalty);
    expect(out.healthyDefault).toBe(false);
    expect(out.reasons).toEqual([
      {
        code: 'recent_fast_fail',
        penalty: TUNING.recentFailurePenalty,
        text: '最近 1000ms 内命中过 rate_limit 冷却',
      },
    ]);
  });

  test('runtime diagnostics feed the stall / transport / recovery penalties', () => {
    const now = Date.now();
    const s = self({
      _collectAdapterRuntimeDiagnostics: (_entry, opts) => {
        if (opts && opts.preferCategory === 'stall') {
          return { at: now - 1000, trigger: 'stall', diagnosis: 'hung' };
        }
        if (opts && opts.preferCategory === 'transport') {
          return { at: now - 1000, trigger: 'transport', summary: 'conn reset' };
        }
        if (opts && opts.preferCategory === 'recovery') {
          return { at: now - 1000 };
        }
        return { at: now - 1000, trigger: 'any' };
      },
    });
    const out = m._assessDefaultRouteCandidate.call(s, adapterEntry('api'));
    const codes = out.reasons.map((r) => r.code);
    expect(codes).toEqual(['recent_stall', 'recent_transport', 'recovery_quiet_period']);
    expect(out.totalPenalty).toBe(TUNING.stallPenalty + TUNING.transportPenalty + TUNING.recoveryPenalty);
    // latestRuntime is the un-categorised snapshot.
    expect(out.latestRuntime).toEqual({ at: now - 1000, trigger: 'any' });
  });

  test('a stale stall/transport/recovery snapshot outside its window is not penalised', () => {
    const old = Date.now() - 10 * 60 * 60 * 1000;
    const s = self({
      _collectAdapterRuntimeDiagnostics: (_entry, opts) => ({
        at: old,
        preferCategory: opts && opts.preferCategory,
      }),
    });
    const out = m._assessDefaultRouteCandidate.call(s, adapterEntry('api'));
    expect(out.reasons).toEqual([]);
    expect(out.totalPenalty).toBe(0);
    expect(out.healthyDefault).toBe(true);
  });

  test('the codex CLI bridge is deprioritised', () => {
    const out = m._assessDefaultRouteCandidate.call(self(), adapterEntry('codex'));
    expect(out.reasons).toEqual([
      {
        code: 'codex_cli_deprioritized',
        penalty: TUNING.codexCliPenalty,
        text: 'Codex CLI 默认降级为次级兜底，优先更稳定的 API/远端通道',
      },
    ]);
    expect(out.totalPenalty).toBe(TUNING.codexCliPenalty);
  });

  test('a risky protocol adds the protocol-risk penalty', () => {
    const leaf2 = injectDefaults(freshLeaf());
    leaf2.setAiGatewayRoutingMethodsDeps({ _getKhyProtocolPriorityRisk: () => ({ risky: true }) });
    const m2 = leaf2.AIGatewayRoutingMethods;
    const out = m2._assessDefaultRouteCandidate.call(self(), adapterEntry('api'));
    expect(out.protocolRisk).toEqual({ risky: true });
    expect(out.totalPenalty).toBe(TUNING.protocolRiskPenalty);
    expect(out.reasons[0].code).toBe('protocol_risk');
  });

  test('an opaque cache-economy verdict adds the soft gouging penalty but never blocks', () => {
    const cacheStore = require(SRC('services/gateway/cacheEconomyStore'));
    cacheStore.getVerdict.mockReturnValue('opaque_suspected_gouging');
    try {
      const out = m._assessDefaultRouteCandidate.call(self(), adapterEntry('api'));
      expect(out.blocked).toBe(false);
      expect(out.totalPenalty).toBe(TUNING.cacheGougingPenalty);
      expect(out.reasons.map((r) => r.code)).toEqual(['cache_gouging']);
    } finally {
      cacheStore.getVerdict.mockReturnValue('insufficient_data');
    }
  });

  test('detectIfNeeded probes an adapter whose `available` is undefined', () => {
    const entry = {
      key: 'api',
      enabled: true,
      available: undefined,
      priority: 1,
      adapter: {
        // No `available` in the status → the detectIfNeeded probe is the only source.
        detect: () => true,
        getStatus: () => ({ name: 'api' }),
      },
    };
    const out = m._assessDefaultRouteCandidate.call(self(), entry, { detectIfNeeded: true });
    expect(out.available).toBe(true);
    expect(entry.available).toBe(true);
    expect(out.blocked).toBe(false);
  });

  test('a throwing detect() during detectIfNeeded is treated as unavailable', () => {
    const entry = {
      key: 'api',
      enabled: true,
      available: undefined,
      priority: 1,
      adapter: {
        detect: () => {
          throw new Error('boom');
        },
        getStatus: () => ({ name: 'api' }),
      },
    };
    const out = m._assessDefaultRouteCandidate.call(self(), entry, { detectIfNeeded: true });
    expect(out.blocked).toBe(true);
    expect(out.blockReason).toBe('unavailable');
  });

  test('without detectIfNeeded an undefined `available` and a status-less boolean is blocked as unavailable', () => {
    const entry = {
      key: 'api',
      enabled: true,
      available: undefined,
      priority: 1,
      adapter: { detect: () => true, getStatus: () => ({ name: 'api' }) },
    };
    const out = m._assessDefaultRouteCandidate.call(self(), entry, {});
    expect(out.blocked).toBe(true);
    expect(out.blockReason).toBe('unavailable');
    // detect() was never consulted.
    expect(entry.available).toBeUndefined();
  });

  test('a throwing getStatus() degrades to an empty status object', () => {
    const entry = adapterEntry('api');
    entry.adapter.getStatus = () => {
      throw new Error('boom');
    };
    const out = m._assessDefaultRouteCandidate.call(self(), entry);
    expect(out.name).toBe('api');
    expect(out.available).toBe(true);
  });
});

describe('aiGatewayRoutingMethods · ranking + UCB bypass read-out', () => {
  let leaf;
  let m;
  beforeAll(() => {
    leaf = injectDefaults(freshLeaf());
    m = leaf.AIGatewayRoutingMethods;
  });

  function self(extra = {}) {
    const s = {
      _getDefaultRouteBasePriority: (k) =>
        ({ api: 10, kiro: 30, codex: 50, relay: 90 })[String(k).toLowerCase()] ?? 999,
      _getRecentFastFail: () => null,
      _collectAdapterRuntimeDiagnostics: () => null,
    };
    // The mixin is Object.assign-ed onto AIGateway.prototype, so sibling methods
    // are reachable through `this`; wire the ones under test to this very object.
    for (const name of [
      '_ucbRoutingEnabled',
      '_applyUcbRouting',
      '_recordAdapterOutcome',
      '_getFailoverOrderMap',
      '_invalidateFailoverOrderCache',
      '_rankAdaptersForDefaultRoute',
      '_orderAdaptersByDefaultRoutePreference',
      '_assessDefaultRouteCandidate',
    ]) {
      s[name] = (...args) => m[name].call(s, ...args);
    }
    return Object.assign(s, extra);
  }

  test('_rankAdaptersForDefaultRoute sorts eligible adapters by score, then base priority, then key', () => {
    const entries = [
      adapterEntry('relay', { priority: 9 }),
      adapterEntry('codex', { priority: 8 }),
      adapterEntry('api', { priority: 7 }),
    ];
    const { ranking, assessments } = m._rankAdaptersForDefaultRoute.call(self(), { entries });
    expect(assessments).toHaveLength(3);
    expect(ranking.map((r) => r.adapter)).toEqual(['api', 'codex']);
    // The relay entry is manual-fallback-only → not eligible, but still assessed.
    expect(assessments.find((a) => a.adapter === 'relay').blocked).toBe(true);
  });

  test('_rankAdaptersForDefaultRoute falls back to the manual set when nothing is eligible', () => {
    const entries = [adapterEntry('relay', { priority: 1 }), adapterEntry('clipboard', { priority: 2 })];
    const { ranking } = m._rankAdaptersForDefaultRoute.call(self(), { entries });
    // Both are manual-fallback-only → the eligible set is empty → manual order by
    // base priority (relay 90 before the unknown-key clipboard 999).
    expect(ranking.map((r) => r.adapter)).toEqual(['relay', 'clipboard']);
  });

  test('_ucbRoutingEnabled is off unless KHY_UCB_ROUTING is exactly "true"', () => {
    const saved = process.env.KHY_UCB_ROUTING;
    try {
      process.env.KHY_UCB_ROUTING = 'true';
      expect(m._ucbRoutingEnabled.call(self())).toBe(true);
      process.env.KHY_UCB_ROUTING = 'True';
      expect(m._ucbRoutingEnabled.call(self())).toBe(true);
      process.env.KHY_UCB_ROUTING = '1';
      expect(m._ucbRoutingEnabled.call(self())).toBe(false);
      process.env.KHY_UCB_ROUTING = 'yes';
      expect(m._ucbRoutingEnabled.call(self())).toBe(false);
      delete process.env.KHY_UCB_ROUTING;
      expect(m._ucbRoutingEnabled.call(self())).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.KHY_UCB_ROUTING;
      else process.env.KHY_UCB_ROUTING = saved;
    }
  });

  test('_applyUcbRouting is a pass-through while disabled / for a short / non-array list', () => {
    const one = [{ adapter: 'api' }];
    expect(m._applyUcbRouting.call(self(), one)).toBe(one);
    const two = [{ adapter: 'api' }, { adapter: 'kiro' }];
    expect(m._applyUcbRouting.call(self(), two)).toBe(two);
    expect(m._applyUcbRouting.call(self(), 'nope')).toBe('nope');
  });

  test('_applyUcbRouting re-orders by the bandit and attaches the non-enumerable pick', () => {
    const ucb = require(SRC('services/gateway/ucbRouter'));
    ucb.rank.mockReturnValue([
      { adapter: 'kiro', pulls: 12, mean: 0.8 },
      { adapter: 'api', pulls: 4, mean: 0.5 },
    ]);
    const saved = process.env.KHY_UCB_ROUTING;
    try {
      process.env.KHY_UCB_ROUTING = 'true';
      const eligible = [{ adapter: 'api' }, { adapter: 'kiro' }];
      const s = self({ _getRecentFastFail: () => ({ remainingMs: 0, cooldownMs: 0 }) });
      const sorted = m._applyUcbRouting.call(s, eligible);
      expect(sorted).not.toBe(eligible);
      expect(sorted.map((x) => x.adapter)).toEqual(['kiro', 'api']);
      expect(ucb.rank).toHaveBeenCalledWith(['api', 'kiro'], { cooldownByKey: {} });
      // The bypass read-out lives on a non-enumerable property.
      expect(Object.keys(sorted)).not.toContain(leaf.UCB_PICK_KEY);
      expect(sorted[leaf.UCB_PICK_KEY]).toEqual({
        adapter: 'kiro',
        pulls: 12,
        mean: 0.8,
        scope: 'in-process',
      });
      // JSON round-trip stays clean (ranking flows into an external JSON view).
      expect(JSON.parse(JSON.stringify(sorted))).toEqual([
        { adapter: 'kiro' },
        { adapter: 'api' },
      ]);
    } finally {
      if (saved === undefined) delete process.env.KHY_UCB_ROUTING;
      else process.env.KHY_UCB_ROUTING = saved;
      ucb.rank.mockReturnValue([]);
    }
  });

  test('_applyUcbRouting folds a live cooldown into the bandit options', () => {
    const ucb = require(SRC('services/gateway/ucbRouter'));
    ucb.rank.mockReturnValue([{ adapter: 'kiro', pulls: 1, mean: 0.1 }]);
    const saved = process.env.KHY_UCB_ROUTING;
    try {
      process.env.KHY_UCB_ROUTING = 'true';
      const s = self({
        _getRecentFastFail: (key) =>
          key === 'kiro' ? { remainingMs: 2500, cooldownMs: 5000 } : null,
      });
      m._applyUcbRouting.call(s, [{ adapter: 'api' }, { adapter: 'kiro' }]);
      expect(ucb.rank).toHaveBeenCalledWith(['api', 'kiro'], {
        cooldownByKey: { kiro: { remainingMs: 2500, maxMs: 5000 } },
      });
    } finally {
      if (saved === undefined) delete process.env.KHY_UCB_ROUTING;
      else process.env.KHY_UCB_ROUTING = saved;
      ucb.rank.mockReturnValue([]);
    }
  });

  test('_applyUcbRouting falls back to penalty order when the bandit throws', () => {
    const ucb = require(SRC('services/gateway/ucbRouter'));
    ucb.rank.mockImplementation(() => {
      throw new Error('bandit exploded');
    });
    const saved = process.env.KHY_UCB_ROUTING;
    try {
      process.env.KHY_UCB_ROUTING = 'true';
      const eligible = [{ adapter: 'api' }, { adapter: 'kiro' }];
      const out = m._applyUcbRouting.call(self(), eligible);
      expect(out).toBe(eligible);
    } finally {
      if (saved === undefined) delete process.env.KHY_UCB_ROUTING;
      else process.env.KHY_UCB_ROUTING = saved;
      ucb.rank.mockReset();
      ucb.rank.mockReturnValue([]);
    }
  });

  test('_recordAdapterOutcome is a no-op while disabled and forwards while enabled', () => {
    const ucb = require(SRC('services/gateway/ucbRouter'));
    const saved = process.env.KHY_UCB_ROUTING;
    try {
      delete process.env.KHY_UCB_ROUTING;
      m._recordAdapterOutcome.call(self(), 'api', { success: true });
      expect(ucb.recordOutcome).not.toHaveBeenCalled();

      process.env.KHY_UCB_ROUTING = 'true';
      m._recordAdapterOutcome.call(self(), 'api', { success: true });
      expect(ucb.recordOutcome).toHaveBeenCalledWith('api', { success: true });
      // Missing outcome → an empty object, never undefined.
      m._recordAdapterOutcome.call(self(), 'kiro');
      expect(ucb.recordOutcome).toHaveBeenLastCalledWith('kiro', {});
    } finally {
      if (saved === undefined) delete process.env.KHY_UCB_ROUTING;
      else process.env.KHY_UCB_ROUTING = saved;
      ucb.recordOutcome.mockReset();
    }
  });

  test('_getFailoverOrderMap caches for 5s and _invalidateFailoverOrderCache clears it', () => {
    const store = require(SRC('services/gateway/failoverOrderStore'));
    store.getFailoverOrder.mockReturnValue({ enabled: true, order: ['kiro', 'api'], source: 'user' });
    try {
      const s = {};
      const first = m._getFailoverOrderMap.call(s);
      expect(first).toBeInstanceOf(Map);
      expect([...first.entries()]).toEqual([
        ['kiro', 0],
        ['api', 1],
      ]);
      // Second read is served from the cache (store not consulted again).
      store.getFailoverOrder.mockReturnValue({ enabled: true, order: ['api'], source: 'user' });
      expect(m._getFailoverOrderMap.call(s)).toBe(first);

      m._invalidateFailoverOrderCache.call(s);
      const second = m._getFailoverOrderMap.call(s);
      expect(second).not.toBe(first);
      expect([...second.entries()]).toEqual([['api', 0]]);
    } finally {
      store.getFailoverOrder.mockReturnValue({ enabled: false, order: [], source: 'default' });
    }
  });

  test('_getFailoverOrderMap returns null when the user order is disabled', () => {
    const s = {};
    expect(m._getFailoverOrderMap.call(s)).toBeNull();
    expect(s._failoverOrderCache).toEqual({ map: null, expiresAt: expect.any(Number) });
  });

  test('_orderAdaptersByDefaultRoutePreference puts the user order first, penalty order second', () => {
    const store = require(SRC('services/gateway/failoverOrderStore'));
    store.getFailoverOrder.mockReturnValue({ enabled: true, order: ['relay'], source: 'user' });
    try {
      const entries = [
        adapterEntry('api', { priority: 7 }),
        adapterEntry('codex', { priority: 8 }),
        adapterEntry('relay', { priority: 9 }),
      ];
      const out = m._orderAdaptersByDefaultRoutePreference.call(self(), entries, {});
      // relay is user-pinned first, then api (base 10) ahead of codex (base 50).
      expect(out.map((e) => e.key)).toEqual(['relay', 'api', 'codex']);
    } finally {
      store.getFailoverOrder.mockReturnValue({ enabled: false, order: [], source: 'default' });
    }
  });

  test('_orderAdaptersByDefaultRoutePreference is the identity for 0 or 1 entries', () => {
    expect(m._orderAdaptersByDefaultRoutePreference.call(self(), [], {})).toEqual([]);
    const one = [adapterEntry('api')];
    // `filter(Boolean)` copies, so the identity is by content, not reference.
    expect(m._orderAdaptersByDefaultRoutePreference.call(self(), one, {})).toEqual(one);
    expect(m._orderAdaptersByDefaultRoutePreference.call(self(), 'nope', {})).toEqual([]);
    expect(m._orderAdaptersByDefaultRoutePreference.call(self(), [null, undefined], {})).toEqual([]);
  });

  test('_orderAdaptersByDefaultRoutePreference falls back to priority when the scores tie', () => {
    const entries = [adapterEntry('zzz', { priority: 5 }), adapterEntry('aaa', { priority: 5 })];
    const out = m._orderAdaptersByDefaultRoutePreference.call(self(), entries, {});
    // Same score (999 each) and same base priority → localeCompare on the key.
    expect(out.map((e) => e.key)).toEqual(['aaa', 'zzz']);
  });
});

describe('aiGatewayRoutingMethods · free-catalog context-window feeding', () => {
  function makeGw() {
    const cache = new Map();
    return {
      _contextWindowCache: cache,
      _setContextWindowCache: jest.fn((id, cw) => {
        cache.set(id, cw);
      }),
    };
  }

  test('UCB_PICK_KEY is the documented non-enumerable bypass property name', () => {
    const leaf = freshLeaf();
    expect(leaf.UCB_PICK_KEY).toBe('__khyUcbPick');
  });

  test('feedContextWindowFromCatalogById returns 0 on every guard', async () => {
    const leaf = injectDefaults(freshLeaf());
    const gw = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(null, 'glm-6')).toBe(0);
    expect(await leaf.feedContextWindowFromCatalogById(gw, '')).toBe(0);
    expect(await leaf.feedContextWindowFromCatalogById(gw, null)).toBe(0);
    expect(await leaf.feedContextWindowFromCatalogById({}, 'glm-6')).toBe(0);
    // Cache present but no writer method.
    expect(
      await leaf.feedContextWindowFromCatalogById({ _contextWindowCache: new Map() }, 'glm-6')
    ).toBe(0);
    // Already has a real cached value → the catalog is not consulted.
    const primed = makeGw();
    primed._contextWindowCache.set('glm-6', 4096);
    expect(await leaf.feedContextWindowFromCatalogById(primed, 'glm-6')).toBe(0);
    expect(primed._setContextWindowCache).not.toHaveBeenCalled();
  });

  test('an empty / throwing catalog getter yields 0 and never writes the cache', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({ _freeCatalogGetter: () => [] });
    const gw = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(gw, 'glm-6')).toBe(0);
    expect(gw._setContextWindowCache).not.toHaveBeenCalled();

    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => {
        throw new Error('catalog exploded');
      },
    });
    expect(await leaf.feedContextWindowFromCatalogById(gw, 'glm-6')).toBe(0);
    expect(gw._setContextWindowCache).not.toHaveBeenCalled();
  });

  test('a catalog with no positive contextWindow entries yields 0', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [
        { id: 'glm-6', contextWindow: 0 },
        { id: 'other' },
        { contextWindow: 128000 },
      ],
    });
    const gw = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(gw, 'glm-6')).toBe(0);
    expect(gw._setContextWindowCache).not.toHaveBeenCalled();
  });

  test('a slash-bearing routing id resolves through the bare-id ladder and caches the alias too', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [
        { id: 'glm-6:free', contextWindow: 131072 },
        { id: 'glm-6', contextWindow: 202752 },
      ],
    });
    const gw = makeGw();
    const cw = await leaf.feedContextWindowFromCatalogById(gw, 'openrouter/z-ai/glm-6:free');
    // Candidate ladder: the full id, then the tail, then the tail without its :tag.
    expect(cw).toBe(131072);
    expect(gw._setContextWindowCache).toHaveBeenCalledTimes(2);
    // The exact id and the alias both land, both with the 4h TTL and source tag.
    expect(gw._setContextWindowCache).toHaveBeenNthCalledWith(
      1,
      'openrouter/z-ai/glm-6:free',
      131072,
      4 * 60 * 60 * 1000,
      'free-catalog'
    );
    expect(gw._setContextWindowCache).toHaveBeenNthCalledWith(
      2,
      'glm-6:free',
      131072,
      4 * 60 * 60 * 1000,
      'free-catalog'
    );
    expect(gw._contextWindowCache.get('openrouter/z-ai/glm-6:free')).toBe(131072);
    expect(gw._contextWindowCache.get('glm-6:free')).toBe(131072);
  });

  test('an exact-id hit does not write a second alias entry', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [{ id: 'agnes-2.0-flash', contextWindow: 524288 }],
    });
    const gw = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(gw, 'agnes-2.0-flash')).toBe(524288);
    expect(gw._setContextWindowCache).toHaveBeenCalledTimes(1);
    expect(gw._setContextWindowCache).toHaveBeenCalledWith(
      'agnes-2.0-flash',
      524288,
      4 * 60 * 60 * 1000,
      'free-catalog'
    );
  });

  test('a three-segment api: pool routing id strips both the api marker and the pool', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [{ id: 'glm-6:free', contextWindow: 131072 }],
    });
    const gw = makeGw();
    // 'api:zen:glm-6:free' → bare 'glm-6:free' → hit on the third candidate.
    expect(await leaf.feedContextWindowFromCatalogById(gw, 'api:zen:glm-6:free')).toBe(131072);
  });

  test('a catalog miss returns 0 without touching the cache', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [{ id: 'totally-different', contextWindow: 1000 }],
    });
    const gw = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(gw, 'glm-6')).toBe(0);
    expect(gw._setContextWindowCache).not.toHaveBeenCalled();
  });

  test('the catalog index is memoized by array reference', async () => {
    const leaf = injectDefaults(freshLeaf());
    const catalog = [{ id: 'glm-6', contextWindow: 131072 }];
    let builds = 0;
    const getter = () => {
      builds += 1;
      return catalog;
    };
    leaf.setAiGatewayRoutingMethodsDeps({ _freeCatalogGetter: getter });
    const gw = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(gw, 'glm-6')).toBe(131072);
    expect(builds).toBe(1);
    // A second gw with a cold cache reuses the memoized index (same array ref).
    const gw2 = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(gw2, 'glm-6')).toBe(131072);
    expect(builds).toBe(2);
    // A fresh array invalidates the memo.
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [{ id: 'glm-6', contextWindow: 131072 }],
    });
    const gw3 = makeGw();
    expect(await leaf.feedContextWindowFromCatalogById(gw3, 'glm-6')).toBe(131072);
  });

  test('_feedContextWindowCacheFromFreeCatalog feeds only the rows that are missing a window', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [
        { id: 'glm-6', contextWindow: 131072 },
        { id: 'deepseek-v3', contextWindow: 65536 },
      ],
    });
    const m = leaf.AIGatewayRoutingMethods;
    const gw = makeGw();
    const rows = [
      { id: 'glm-6' }, // fed
      { id: 'deepseek-v3', contextWindow: 4096 }, // adapter has a real value → untouched
      { id: 'unknown-model' }, // catalog miss → untouched
      null, // skipped
      { contextWindow: 100 }, // no id → skipped
    ];
    const fed = await m._feedContextWindowCacheFromFreeCatalog.call(gw, rows);
    expect(fed).toBe(1);
    expect(gw._contextWindowCache.get('glm-6')).toBe(131072);
    expect(gw._contextWindowCache.has('deepseek-v3')).toBe(false);
    expect(gw._contextWindowCache.has('unknown-model')).toBe(false);
  });

  test('_feedContextWindowCacheFromFreeCatalog is a no-op for empty rows or a missing cache', async () => {
    const leaf = injectDefaults(freshLeaf());
    const m = leaf.AIGatewayRoutingMethods;
    const gw = makeGw();
    expect(await m._feedContextWindowCacheFromFreeCatalog.call(gw, [])).toBe(0);
    expect(await m._feedContextWindowCacheFromFreeCatalog.call(gw, null)).toBe(0);
    expect(await m._feedContextWindowCacheFromFreeCatalog.call(gw, 'nope')).toBe(0);
    expect(await m._feedContextWindowCacheFromFreeCatalog.call({}, [{ id: 'glm-6' }])).toBe(0);
  });

  test('_feedContextWindowCacheFromFreeCatalog does not overwrite a value the cache already holds', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [{ id: 'glm-6', contextWindow: 131072 }],
    });
    const m = leaf.AIGatewayRoutingMethods;
    const gw = makeGw();
    gw._contextWindowCache.set('glm-6', { value: 999 });
    expect(await m._feedContextWindowCacheFromFreeCatalog.call(gw, [{ id: 'glm-6' }])).toBe(0);
    expect(gw._contextWindowCache.get('glm-6')).toEqual({ value: 999 });
  });

  test('_feedContextWindowCacheFromFreeCatalog caches the alias row as well', async () => {
    const leaf = injectDefaults(freshLeaf());
    leaf.setAiGatewayRoutingMethodsDeps({
      _freeCatalogGetter: () => [{ id: 'glm-6', contextWindow: 131072 }],
    });
    const m = leaf.AIGatewayRoutingMethods;
    const gw = makeGw();
    // 'opencode-zen:glm-6:free' → bare 'glm-6' → hit, and the alias is cached too.
    expect(
      await m._feedContextWindowCacheFromFreeCatalog.call(gw, [{ id: 'opencode-zen:glm-6:free' }])
    ).toBe(1);
    expect(gw._contextWindowCache.get('opencode-zen:glm-6:free')).toBe(131072);
    expect(gw._contextWindowCache.get('glm-6')).toBe(131072);
  });
});

describe('aiGatewayRoutingMethods · context-window cache + channel lifecycle', () => {
  let leaf;
  let m;
  const savedEnv = {};

  beforeAll(() => {
    leaf = injectDefaults(freshLeaf());
    m = leaf.AIGatewayRoutingMethods;
  });
  beforeEach(() => {
    for (const k of ['GATEWAY_PREFERRED_ADAPTER', 'KHY_CONTEXT_WINDOW', 'KHY_RUNTIME_MODE']) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ['GATEWAY_PREFERRED_ADAPTER', 'KHY_CONTEXT_WINDOW', 'KHY_RUNTIME_MODE']) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  function gwSelf() {
    const s = {
      _adapters: [],
      _contextWindowCache: new Map(),
      _modelOutputLimitCache: new Map(),
      _localAdapters: new Set(),
      _adapterFailures: {},
    };
    // The mixin is Object.assign-ed onto AIGateway.prototype, so sibling methods
    // are reachable through `this`; wire the ones under test to this very object.
    for (const name of [
      '_resolveActiveChannelKey',
      '_syncChannelLifecycle',
      '_warmupContextWindowCache',
      'getModelContextWindow',
      'getModelMaxOutputTokens',
      'setModelMaxOutputTokens',
      '_setContextWindowCache',
      '_resolveContextWindowAsync',
      '_probeContextWindowForModel',
    ]) {
      s[name] = (...args) => m[name].call(s, ...args);
    }
    return s;
  }

  test('_setContextWindowCache rejects a falsy / non-positive value and stamps the TTL', () => {
    const s = gwSelf();
    m._setContextWindowCache.call(s, 'glm-6', 0);
    m._setContextWindowCache.call(s, 'glm-6', -5);
    m._setContextWindowCache.call(s, '', 1000);
    expect(s._contextWindowCache.size).toBe(0);

    m._setContextWindowCache.call(s, 'glm-6', 131072, 1000, 'generate-response');
    const entry = s._contextWindowCache.get('glm-6');
    expect(entry.value).toBe(131072);
    expect(entry.source).toBe('generate-response');
    expect(entry.expiresAt).toBeGreaterThan(Date.now());
    // ttlMs <= 0 → no expiry recorded.
    m._setContextWindowCache.call(s, 'no-ttl', 10, 0, 'probe');
    expect(s._contextWindowCache.get('no-ttl').expiresAt).toBe(0);
    // The on-disk memory is written through the store leaf.
    const store = require(SRC('services/gateway/contextWindowStore'));
    expect(store.recordLearnedContextWindow).toHaveBeenCalledWith('glm-6', 131072, {
      source: 'generate-response',
    });
  });

  test('setModelContextWindow only writes a positive window', () => {
    const s = gwSelf();
    m.setModelContextWindow.call(s, 'glm-6', 0);
    expect(s._contextWindowCache.size).toBe(0);
    m.setModelContextWindow.call(s, 'glm-6', 131072);
    expect(s._contextWindowCache.get('glm-6').value).toBe(131072);
    expect(s._contextWindowCache.get('glm-6').source).toBe('generate-response');
  });

  test('setModelMaxOutputTokens lazy-inits the cache and rejects non-positive values', () => {
    const s = { _adapters: [], _contextWindowCache: new Map() };
    expect(s._modelOutputLimitCache).toBeUndefined();
    m.setModelMaxOutputTokens.call(s, 'glm-6', 0);
    expect(s._modelOutputLimitCache.size).toBe(0);
    m.setModelMaxOutputTokens.call(s, 'glm-6', 65536);
    expect(s._modelOutputLimitCache.get('glm-6')).toBe(65536);
    m.setModelMaxOutputTokens.call(s, '', 100);
    expect(s._modelOutputLimitCache.size).toBe(1);
  });

  test('getModelMaxOutputTokens: exact → partial (either direction) → 0', () => {
    const s = gwSelf();
    s._modelOutputLimitCache.set('glm-6', 65536);
    expect(m.getModelMaxOutputTokens.call(s, 'glm-6')).toBe(65536);
    // Suffix on the query side.
    expect(m.getModelMaxOutputTokens.call(s, 'openrouter/glm-6:free')).toBe(65536);
    // Longer cache key containing the query.
    s._modelOutputLimitCache.clear();
    s._modelOutputLimitCache.set('claude-sonnet-4-5-20260101', 64000);
    expect(m.getModelMaxOutputTokens.call(s, 'claude-sonnet-4')).toBe(64000);
    // No modelId / no cache → 0.
    expect(m.getModelMaxOutputTokens.call(s, '')).toBe(0);
    expect(m.getModelMaxOutputTokens.call({ _adapters: [] }, 'glm-6')).toBe(0);
  });

  test('getModelContextWindow: fresh cache, legacy numeric form, expired form, partial, env, unknown', () => {
    const s = gwSelf();
    expect(m.getModelContextWindow.call(s, '')).toBe(0);

    // Legacy numeric entry is returned as-is.
    s._contextWindowCache.set('legacy', 4096);
    expect(m.getModelContextWindow.call(s, 'legacy')).toBe(4096);

    // Fresh object entry.
    m._setContextWindowCache.call(s, 'glm-6', 131072, 60 * 60 * 1000, 'listModels');
    expect(m.getModelContextWindow.call(s, 'glm-6')).toBe(131072);

    // Expired entry → the stale value is still returned (non-blocking).
    s._contextWindowCache.set('stale', { value: 2048, expiresAt: Date.now() - 1, source: 'probe' });
    expect(m.getModelContextWindow.call(s, 'stale')).toBe(2048);

    // A zero-valued entry falls through to the partial scan / env / 0.
    s._contextWindowCache.set('zero', { value: 0, expiresAt: Date.now() + 1000, source: 'probe' });
    expect(m.getModelContextWindow.call(s, 'zero')).toBe(0);

    // Partial match against a sibling key.
    s._contextWindowCache.clear();
    s._contextWindowCache.set('glm-6', { value: 131072, expiresAt: Date.now() + 1000, source: 'x' });
    expect(m.getModelContextWindow.call(s, 'glm-6:free')).toBe(131072);

    // Env override.
    s._contextWindowCache.clear();
    process.env.KHY_CONTEXT_WINDOW = '262144';
    expect(m.getModelContextWindow.call(s, 'unknown-model')).toBe(262144);
    delete process.env.KHY_CONTEXT_WINDOW;

    // Nothing anywhere → 0 (and a background refresh is kicked off).
    const pending = [];
    s._resolveContextWindowAsync = (id) => pending.push(id);
    expect(m.getModelContextWindow.call(s, 'unknown-model')).toBe(0);
    expect(pending).toEqual(['unknown-model']);
  });

  test('getModelContextWindowAsync returns the cached value without probing', async () => {
    const s = gwSelf();
    m._setContextWindowCache.call(s, 'glm-6', 131072, 60 * 60 * 1000, 'listModels');
    await expect(m.getModelContextWindowAsync.call(s, 'glm-6', 1000)).resolves.toBe(131072);
  });

  test('_probeContextWindowForModel needs an api: pool routing id', async () => {
    const s = gwSelf();
    expect(await m._probeContextWindowForModel.call(s, 'glm-6')).toBe(0);
    expect(await m._probeContextWindowForModel.call(s, 'api:zen:glm-6')).toBe(0);
  });

  test('_probeContextWindowForModel extracts the window and the output limit from one probe', async () => {
    const pool = require(SRC('services/apiKeyPool'));
    const probe = require(SRC('services/gateway/upstreamModelProbe'));
    pool.pick.mockReturnValue({ endpoint: 'https://upstream', key: 'sk-test', proxy: null });
    probe.probeContextWindow.mockResolvedValue({ contextWindow: 131072.7, maxOutputTokens: 65536 });
    try {
      const s = gwSelf();
      const out = await m._probeContextWindowForModel.call(s, 'api:zen:glm-6');
      expect(out).toBe(131072);
      expect(probe.probeContextWindow).toHaveBeenCalledWith({
        endpoint: 'https://upstream',
        apiKey: 'sk-test',
        modelId: 'glm-6',
        proxyUrl: null,
        timeoutMs: 5000,
      });
      // The output limit from the same request is cached too.
      expect(s._modelOutputLimitCache.get('api:zen:glm-6')).toBe(65536);
      expect(s._probeFailureCount.get('api:zen:glm-6')).toBe(0);
    } finally {
      pool.pick.mockReturnValue(null);
      probe.probeContextWindow.mockResolvedValue({ contextWindow: 0, maxOutputTokens: 0 });
    }
  });

  test('_probeContextWindowForModel cools down after two consecutive failures', async () => {
    const pool = require(SRC('services/apiKeyPool'));
    pool.pick.mockReturnValue({ endpoint: 'https://upstream', key: 'sk-test', proxy: null });
    try {
      const s = gwSelf();
      const model = 'api:zen:cold-model';
      expect(await m._probeContextWindowForModel.call(s, model)).toBe(0);
      expect(s._probeCooldownUntil.get(model)).toBeUndefined();
      expect(await m._probeContextWindowForModel.call(s, model)).toBe(0);
      // Second consecutive failure arms the 10-minute cooldown and resets the counter.
      expect(s._probeCooldownUntil.get(model)).toBeGreaterThan(Date.now());
      expect(s._probeFailureCount.get(model)).toBe(0);
      // While cooling down the probe short-circuits without touching upstream.
      expect(await m._probeContextWindowForModel.call(s, model)).toBe(0);
    } finally {
      pool.pick.mockReturnValue(null);
    }
  });

  test('_probeContextWindowForModel treats a half-success (output limit only) as non-failure', async () => {
    const pool = require(SRC('services/apiKeyPool'));
    const probe = require(SRC('services/gateway/upstreamModelProbe'));
    pool.pick.mockReturnValue({ endpoint: 'https://upstream', key: 'sk-test', proxy: null });
    probe.probeContextWindow.mockResolvedValue({ contextWindow: 0, maxOutputTokens: 65536 });
    try {
      const s = gwSelf();
      const model = 'api:zen:half-model';
      expect(await m._probeContextWindowForModel.call(s, model)).toBe(0);
      expect(s._probeFailureCount.get(model)).toBe(0);
      expect(s._probeCooldownUntil.get(model)).toBeUndefined();
    } finally {
      pool.pick.mockReturnValue(null);
      probe.probeContextWindow.mockResolvedValue({ contextWindow: 0, maxOutputTokens: 0 });
    }
  });

  test('_probeContextWindowForModel swallows a throwing upstream probe', async () => {
    const pool = require(SRC('services/apiKeyPool'));
    const probe = require(SRC('services/gateway/upstreamModelProbe'));
    pool.pick.mockReturnValue({ endpoint: 'https://upstream', key: 'sk-test', proxy: null });
    probe.probeContextWindow.mockRejectedValue(new Error('boom'));
    try {
      const s = gwSelf();
      await expect(m._probeContextWindowForModel.call(s, 'api:zen:throwing')).resolves.toBe(0);
      expect(s._probeFailureCount.get('api:zen:throwing')).toBe(1);
    } finally {
      pool.pick.mockReturnValue(null);
      probe.probeContextWindow.mockResolvedValue({ contextWindow: 0, maxOutputTokens: 0 });
    }
  });

  test('_resolveActiveChannelKey maps env → adapter key, normalising localllm and auto', () => {
    const s = { _adapters: [{ key: 'kiro' }, { key: 'API' }] };
    process.env.GATEWAY_PREFERRED_ADAPTER = 'kiro';
    expect(m._resolveActiveChannelKey.call(s)).toBe('kiro');
    process.env.GATEWAY_PREFERRED_ADAPTER = ' API ';
    expect(m._resolveActiveChannelKey.call(s)).toBe('API');
    process.env.GATEWAY_PREFERRED_ADAPTER = 'localLLM';
    expect(m._resolveActiveChannelKey.call(s)).toBe('localLLM');
    process.env.GATEWAY_PREFERRED_ADAPTER = 'auto';
    expect(m._resolveActiveChannelKey.call(s)).toBeNull();
    process.env.GATEWAY_PREFERRED_ADAPTER = '   ';
    expect(m._resolveActiveChannelKey.call(s)).toBeNull();
    process.env.GATEWAY_PREFERRED_ADAPTER = 'nope';
    expect(m._resolveActiveChannelKey.call(s)).toBeNull();
    delete process.env.GATEWAY_PREFERRED_ADAPTER;
    expect(m._resolveActiveChannelKey.call(s)).toBeNull();
  });

  test('_syncChannelLifecycle pushes active state to opt-in adapters only', () => {
    const seen = [];
    const throwing = { setChannelActive: () => { throw new Error('boom'); } };
    const s = gwSelf();
    s._adapters = [
      { key: 'kiro', adapter: { setChannelActive: (v) => seen.push(['kiro', v]) } },
      { key: 'api', adapter: { setChannelActive: (v) => seen.push(['api', v]) } },
      { key: 'trae', adapter: {} }, // no hook → untouched
      { key: 'codex', adapter: throwing }, // a throwing hook must not break routing
    ];
    process.env.GATEWAY_PREFERRED_ADAPTER = 'kiro';
    expect(() => m._syncChannelLifecycle.call(s)).not.toThrow();
    expect(seen).toEqual([
      ['kiro', true],
      ['api', false],
    ]);

    // auto mode → every channel counts as active.
    seen.length = 0;
    process.env.GATEWAY_PREFERRED_ADAPTER = 'auto';
    m._syncChannelLifecycle.call(s);
    expect(seen).toEqual([
      ['kiro', true],
      ['api', true],
    ]);
  });

  test('setActiveChannel records the env and skips the warmup before init', () => {
    const s = gwSelf();
    const warmup = jest.fn();
    s._warmupContextWindowCache = warmup;
    m.setActiveChannel.call(s, '  kiro  ');
    expect(process.env.GATEWAY_PREFERRED_ADAPTER).toBe('kiro');
    expect(warmup).not.toHaveBeenCalled();

    s._initialized = true;
    m.setActiveChannel.call(s, 'api');
    expect(process.env.GATEWAY_PREFERRED_ADAPTER).toBe('api');
    expect(warmup).toHaveBeenCalledTimes(1);

    // A null / empty key leaves the recorded preference untouched.
    m.setActiveChannel.call(s, null);
    expect(process.env.GATEWAY_PREFERRED_ADAPTER).toBe('api');
    m.setActiveChannel.call(s, '   ');
    expect(process.env.GATEWAY_PREFERRED_ADAPTER).toBe('api');
  });

  test('_enforceRateLimit returns immediately for a local adapter', async () => {
    const s = { _localAdapters: new Set(['ollama']), _adapterFailures: {} };
    await expect(m._enforceRateLimit.call(s, 'ollama', {})).resolves.toBeUndefined();
  });

  test('_enforceRateLimit consumes a token and does not wait when the bucket allows', async () => {
    const consume = jest.fn(async () => ({ allowed: true }));
    const s = { _localAdapters: new Set(), _adapterFailures: {}, _distributedLimiter: { consume } };
    await m._enforceRateLimit.call(s, 'api', {});
    expect(consume).toHaveBeenCalledWith('api');
  });

  test('_enforceRateLimit honours the first-attempt backoff gate', async () => {
    const consume = jest.fn(async () => ({ allowed: true }));
    const s = { _localAdapters: new Set(), _adapterFailures: { api: 3 }, _distributedLimiter: { consume } };
    const onWait = jest.fn();
    // attemptIndex 0 with the gate closed → returns before any backoff sleep.
    await m._enforceRateLimit.call(s, 'api', { attemptIndex: 0, onWait });
    expect(onWait).not.toHaveBeenCalled();
  });

  test('getCacheEconomyReport delegates to the store and degrades to an empty map', () => {
    const store = require(SRC('services/gateway/cacheEconomyStore'));
    const report = { adapters: { kiro: { verdict: 'transparent_caching' } } };
    store.getReport.mockReturnValue(report);
    expect(m.getCacheEconomyReport.call({})).toBe(report);
    // A store without getReport (older shape) degrades instead of throwing.
    store.getReport.mockImplementation(() => {
      throw new Error('no report');
    });
    expect(m.getCacheEconomyReport.call({})).toEqual({ adapters: {} });
    store.getReport.mockReturnValue({ adapters: {} });
  });

  test('getDefaultRouteRecommendation returns null when nothing is eligible', () => {
    const s = {
      _adapters: [],
      _rankAdaptersForDefaultRoute: () => ({ ranking: [], assessments: [] }),
    };
    expect(m.getDefaultRouteRecommendation.call(s, {})).toBeNull();
  });

  test('getDefaultRouteRecommendation summarises the winner and the degraded runners-up', () => {
    const s = {
      _adapters: [],
      _rankAdaptersForDefaultRoute: () => ({
        ranking: [
          { adapter: 'api', type: 'api', name: 'API', score: 100, totalPenalty: 0, healthyDefault: true, reasons: [] },
          {
            adapter: 'codex',
            type: 'codex',
            name: 'Codex',
            score: 545,
            totalPenalty: 45,
            healthyDefault: false,
            reasons: [{ text: 'Codex CLI 默认降级为次级兜底，优先更稳定的 API/远端通道' }],
          },
        ],
        assessments: [],
      }),
    };
    const out = m.getDefaultRouteRecommendation.call(s, {});
    expect(out.adapter).toBe('api');
    expect(out.summary).toBe('API (api) 当前为默认稳定通道');
    expect(out.ranking).toHaveLength(2);
    expect(out.degradedAdapters).toHaveLength(0);
  });

  test('getDefaultRouteRecommendation lists a degraded runner-up when it crosses the floor', () => {
    const s = {
      _adapters: [],
      _rankAdaptersForDefaultRoute: () => ({
        ranking: [
          { adapter: 'api', type: 'api', name: 'API', score: 100, totalPenalty: 0, healthyDefault: true, reasons: [] },
          {
            adapter: 'codex',
            type: 'codex',
            name: 'Codex',
            score: 545,
            totalPenalty: 45,
            healthyDefault: false,
            reasons: [{ text: 'Codex CLI 默认降级为次级兜底' }],
          },
        ],
        assessments: [
          { adapter: 'codex', type: 'codex', name: 'Codex', score: 545, totalPenalty: 45, reasons: [{ text: 'Codex CLI 默认降级为次级兜底' }] },
        ],
      }),
    };
    const out = m.getDefaultRouteRecommendation.call(s, {});
    expect(out.degradedAdapters).toEqual([
      {
        adapter: 'codex',
        type: 'codex',
        name: 'Codex',
        score: 545,
        totalPenalty: 45,
        reasons: ['Codex CLI 默认降级为次级兜底'],
      },
    ]);
    expect(out.summary).toBe(
      'API (api) 当前更稳；Codex Codex CLI 默认降级为次级兜底，默认降级为次级兜底'
    );
  });

  test('_maybePromoteProcessFailoverAdapters is a pass-through on every early-out', async () => {
    // `_isProcessSensitiveAdapter` is an INJECTED module dep (not a `this` method),
    // so this suite needs its own leaf instance with it wired.
    const leaf2 = injectDefaults(freshLeaf());
    leaf2.setAiGatewayRoutingMethodsDeps({
      _isProcessSensitiveAdapter: () => true,
      _parseProcessFailoverCandidates: () => ['trae'],
    });
    const m2 = leaf2.AIGatewayRoutingMethods;
    const s = {
      _adapters: [],
      _adapterFailures: {},
      _getRecentFastFail: async () => null,
    };
    const list = [{ key: 'kiro' }];
    // Feature disabled.
    process.env.GATEWAY_PROCESS_FAILOVER_PARALLEL_ENABLED = 'false';
    expect(await m2._maybePromoteProcessFailoverAdapters.call(s, list, { preferredAdapter: 'codex' })).toBe(list);
    delete process.env.GATEWAY_PROCESS_FAILOVER_PARALLEL_ENABLED;
    // strictPreferredOnly.
    expect(
      await m2._maybePromoteProcessFailoverAdapters.call(s, list, {
        preferredAdapter: 'codex',
        strictPreferredOnly: true,
      })
    ).toBe(list);
    // No / auto preference.
    expect(await m2._maybePromoteProcessFailoverAdapters.call(s, list, {})).toBe(list);
    expect(
      await m2._maybePromoteProcessFailoverAdapters.call(s, list, { preferredAdapter: 'auto' })
    ).toBe(list);
    // Not process-sensitive.
    leaf2.setAiGatewayRoutingMethodsDeps({ _isProcessSensitiveAdapter: () => false });
    expect(
      await m2._maybePromoteProcessFailoverAdapters.call(s, list, { preferredAdapter: 'codex' })
    ).toBe(list);
    leaf2.setAiGatewayRoutingMethodsDeps({ _isProcessSensitiveAdapter: () => true });
    // No recent failure and no recorded failure count.
    expect(
      await m2._maybePromoteProcessFailoverAdapters.call(s, list, { preferredAdapter: 'codex' })
    ).toBe(list);
    // Non-array input.
    expect(await m2._maybePromoteProcessFailoverAdapters.call(s, 'nope', {})).toEqual([]);
  });
});
