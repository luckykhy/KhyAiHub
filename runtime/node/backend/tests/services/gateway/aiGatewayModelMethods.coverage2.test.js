'use strict';

/**
 * aiGatewayModelMethods.coverage2.test.js — second-round behavioural coverage for
 * src/services/gateway/aiGatewayModelMethods.js, aimed at the mixin surface the
 * first round did not drive:
 *
 *   - `generateWithSubModel`: the not-available envelope, the retry pass-through
 *     and the failure envelope (adapter status name in `provider`);
 *   - `getFirstAvailableAdapter`: env pin -> recommendation -> priority sweep -> null;
 *   - `getActiveAdapter`: every tier (env pin honoured, env pin skipped +
 *     pinnedSkipped annotation, recommendation, priority sweep) in both the
 *     un-initialised and the initialised branch, plus `modelSource` /
 *     `activeModel` resolution;
 *   - `getChannelHealthSnapshot`: circuit-state derivation (mirror open /
 *     half-open / store cooldown / closed) and failover position;
 *   - `setFailoverOrder` / `clearFailoverOrder`: the real store round-trip and
 *     the cache invalidation side effect;
 *   - `generateWithAdapter`: unknown-adapter throw, the maxTokens preflight
 *     (gate on and off) and the delegation into isolation;
 *   - `listModels`: unfiltered passthrough + the truth-layer filter;
 *   - `verifyModel` / `verifyVisionCapability` / `verifyToolCalling`: every
 *     verdict branch, including the A/B control group that separates
 *     "route rejects tools" from "model cannot call tools";
 *   - `_maybeBackgroundProbeToolCalling`: the early returns and the dedup;
 *   - `destroy`: idempotent teardown and the aggregated cleanup error;
 *   - `testAdapter`: the connectivity/models/generation steps for the generic,
 *     relay, codex, localLLM, cursor/trae and relay_api shapes.
 *
 * Nothing here touches the network: every adapter is a local stub and every
 * store write lands in the per-file temp data home pinned by the jest setup.
 */

const path = require('path');

const LEAF = path.resolve(__dirname, '../../../src/services/gateway/aiGatewayModelMethods');

function freshLeaf() {
  let leaf;
  jest.isolateModules(() => {
    leaf = require(LEAF);
  });
  return leaf;
}

/** Bind the fn-deps the covered methods call bare. */
function inject(leaf, extra = {}) {
  leaf.setAiGatewayModelMethodsDeps({
    _parseMs: (raw, fallback) => {
      const n = parseInt(String(raw), 10);
      return Number.isFinite(n) ? n : fallback;
    },
    _shouldUseFastFail: () => false,
    _getKhyProtocolPriorityRisk: () => ({ risky: false }),
    _extractResultErrorMessage: (r) => (r && r.error) || '',
    safeKillChildProc: () => {},
    ...extra,
  });
}

function adapterStub(key, over = {}) {
  return {
    detect: () => true,
    getStatus: () => ({ name: key, available: true, activeModel: `${key}-model`, detail: 'd' }),
    listModels: async () => [],
    generate: async () => ({ success: true, content: 'ok' }),
    ...over,
  };
}

function host(adapters, extra = {}) {
  const self = {
    _initialized: true,
    _adapters: adapters.map((a, i) => ({
      key: a.key,
      adapter: a.adapter,
      priority: a.priority == null ? i : a.priority,
      enabled: a.enabled !== false,
      available: a.available !== false,
    })),
    _localAdapters: new Set(),
    _adapterLastError: {},
    _adapterFailures: {},
    _requestLog: {},
    _healthStore: { getAllAdapterStates: async () => ({}), incrFailure: async () => 1 },
    _healthBroadcaster: { stop: () => {} },
    _dedup: null,
    _cooldownSelfHealInFlight: new Set(),
    _stopCooldownSelfHealTicker: () => {},
    _clearAllCooldownSelfHealMidpointTimers: () => {},
    init: async () => {},
    _generateWithAdapterIsolation: async (entry, prompt, opts) => entry.adapter.generate(prompt, opts),
    generate: async () => ({ success: true, content: 'generated' }),
    ...extra,
  };
  return self;
}

// ── generateWithSubModel ────────────────────────────────────────────────────

describe('aiGatewayModelMethods · generateWithSubModel', () => {
  test('an unknown adapter yields the deterministic failure envelope', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const m = leaf.AIGatewayModelMethods;
    const self = host([{ key: 'api', adapter: adapterStub('api') }], { _initialized: true });

    const missing = await m.generateWithSubModel.call(self, 'hi', 'nope');
    expect(missing).toEqual({
      success: false,
      content: 'Sub-model adapter "nope" is not available.',
      provider: 'none',
      adapter: 'nope',
      attempts: [{ provider: 'nope', success: false, error: 'not_available' }],
    });

    // forceAdapter bypasses the availability gate even when the entry exists.
    const forced = await m.generateWithSubModel.call(self, 'hi', 'api', { forceAdapter: true });
    expect(forced.success).toBe(true);
    expect(forced.content).toBe('ok');
  });

  test('a disabled entry is not available, and an uninitialised host initialises first', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const m = leaf.AIGatewayModelMethods;
    let inits = 0;
    const self = host([{ key: 'api', adapter: adapterStub('api'), enabled: false }], {
      _initialized: false,
      init: async () => {
        inits += 1;
      },
    });
    const out = await m.generateWithSubModel.call(self, 'hi', 'api');
    expect(out.success).toBe(false);
    expect(inits).toBe(1);
    expect(out.adapter).toBe('api');
  });

  test('a retryable error is retried by retryWithBackoff, then surfaced as a failure envelope', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const m = leaf.AIGatewayModelMethods;
    let attempts = 0;
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      _generateWithAdapterIsolation: async () => {
        attempts += 1;
        const err = new Error('429 too many requests');
        err.status = 429;
        throw err;
      },
    });
    const out = await m.generateWithSubModel.call(self, 'hi', 'api');
    expect(out.success).toBe(false);
    expect(out.content).toBe('429 too many requests');
    expect(out.provider).toBe('api');
    expect(attempts).toBe(2);
  });

  test('a non-retryable error fails on the first attempt with the adapter name as provider', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const m = leaf.AIGatewayModelMethods;
    let attempts = 0;
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      _generateWithAdapterIsolation: async () => {
        attempts += 1;
        throw new Error('bad request');
      },
    });
    const out = await m.generateWithSubModel.call(self, 'hi', 'api');
    expect(attempts).toBe(1);
    expect(out).toMatchObject({ success: false, content: 'bad request', provider: 'api', adapter: 'api' });
    expect(out.attempts[0]).toEqual({ provider: 'api', success: false, error: 'bad request' });
  });
});

// ── getFirstAvailableAdapter ────────────────────────────────────────────────

describe('aiGatewayModelMethods · getFirstAvailableAdapter', () => {
  const KEY = 'GATEWAY_PREFERRED_ADAPTER';
  let saved;
  beforeEach(() => {
    saved = process.env[KEY];
    delete process.env[KEY];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  });

  test('an explicit env pin that re-detects wins outright', () => {
    const leaf = freshLeaf();
    inject(leaf);
    process.env[KEY] = 'api';
    const self = host([{ key: 'api', adapter: adapterStub('api') }]);
    expect(leaf.AIGatewayModelMethods.getFirstAvailableAdapter.call(self)).toBe('api');
  });

  test('an env pin that does not detect falls through to the recommendation', () => {
    const leaf = freshLeaf();
    inject(leaf);
    process.env[KEY] = 'api';
    const self = host([{ key: 'api', adapter: adapterStub('api', { detect: () => false }) }], {
      getDefaultRouteRecommendation: () => ({ adapter: 'kiro' }),
    });
    expect(leaf.AIGatewayModelMethods.getFirstAvailableAdapter.call(self)).toBe('kiro');
  });

  test('without a recommendation the priority sweep picks the first detecting entry', () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([
      { key: 'api', adapter: adapterStub('api', { detect: () => false }) },
      { key: 'kiro', adapter: adapterStub('kiro') },
    ]);
    expect(leaf.AIGatewayModelMethods.getFirstAvailableAdapter.call(self)).toBe('kiro');
  });

  test('nothing detectable -> null, and a throwing detect is skipped', () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([
      {
        key: 'api',
        adapter: adapterStub('api', {
          detect: () => {
            throw new Error('boom');
          },
        }),
      },
      { key: 'kiro', adapter: adapterStub('kiro', { detect: () => false }) },
    ]);
    expect(leaf.AIGatewayModelMethods.getFirstAvailableAdapter.call(self)).toBeNull();
  });
});

// ── getActiveAdapter ────────────────────────────────────────────────────────

describe('aiGatewayModelMethods · getActiveAdapter', () => {
  const A = 'GATEWAY_PREFERRED_ADAPTER';
  const M = 'GATEWAY_PREFERRED_MODEL';
  const S = 'GATEWAY_PREFERRED_STRICT';
  let saved;
  beforeEach(() => {
    saved = { [A]: process.env[A], [M]: process.env[M], [S]: process.env[S] };
    delete process.env[A];
    delete process.env[M];
    delete process.env[S];
  });
  afterEach(() => {
    for (const k of [A, M, S]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('un-initialised host: the env pin is honoured and carries the env model', () => {
    const leaf = freshLeaf();
    let resolved = null;
    inject(leaf, {
      resolvePreferredModelForAdapter: (key, model) => {
        resolved = [key, model];
        return 'env-model';
      },
    });
    process.env[A] = 'api';
    process.env[M] = 'wanted';
    const self = host([{ key: 'api', adapter: adapterStub('api') }], { _initialized: false });
    const out = leaf.AIGatewayModelMethods.getActiveAdapter.call(self);
    expect(out.key).toBe('api');
    expect(out.activeModel).toBe('env-model');
    expect(out.modelSource).toBe('env');
    expect(resolved).toEqual(['api', 'wanted']);
    expect(out.pinnedSkipped).toBeUndefined();
  });

  test('un-initialised host: an undetectable pin falls back and is annotated', () => {
    const leaf = freshLeaf();
    inject(leaf, { resolvePreferredModelForAdapter: () => null });
    process.env[A] = 'api';
    const self = host(
      [
        { key: 'api', adapter: adapterStub('api', { detect: () => false }) },
        { key: 'kiro', adapter: adapterStub('kiro') },
      ],
      { _initialized: false }
    );
    const out = leaf.AIGatewayModelMethods.getActiveAdapter.call(self);
    expect(out.key).toBe('kiro');
    expect(out.modelSource).toBe('adapterDefault');
    expect(out.pinnedSkipped).toMatchObject({ active: true, adapter: 'api', adapterUnavailable: true });
    expect(out.pinnedSkipped.fallbackAdapter).toBe('kiro');
    expect(out.pinnedSkipped.strict).toBe(true);
  });

  test('un-initialised host: nothing detectable at all -> null', () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api', { detect: () => false }) }], {
      _initialized: false,
    });
    expect(leaf.AIGatewayModelMethods.getActiveAdapter.call(self)).toBeNull();
  });

  test('initialised host: the recommendation tier is used and annotated when the pin is down', () => {
    const leaf = freshLeaf();
    inject(leaf, { resolvePreferredModelForAdapter: () => null });
    process.env[A] = 'api';
    const self = host(
      [
        {
          key: 'api',
          adapter: adapterStub('api', { getStatus: () => ({ name: 'api', available: false }) }),
        },
        { key: 'kiro', adapter: adapterStub('kiro') },
      ],
      { getDefaultRouteRecommendation: () => ({ adapter: 'kiro' }) }
    );
    const out = leaf.AIGatewayModelMethods.getActiveAdapter.call(self);
    expect(out.key).toBe('kiro');
    expect(out.pinnedSkipped.adapter).toBe('api');
  });

  test('initialised host: the priority sweep is the last resort', () => {
    const leaf = freshLeaf();
    inject(leaf, { resolvePreferredModelForAdapter: () => null });
    const self = host([
      {
        key: 'api',
        adapter: adapterStub('api', { getStatus: () => ({ name: 'api', available: false }) }),
      },
      { key: 'kiro', adapter: adapterStub('kiro') },
    ]);
    const out = leaf.AIGatewayModelMethods.getActiveAdapter.call(self);
    expect(out.key).toBe('kiro');
    expect(out.pinnedSkipped).toBeUndefined();
  });

  test('initialised host: nothing available -> null', () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([
      {
        key: 'api',
        adapter: adapterStub('api', { getStatus: () => ({ name: 'api', available: false }) }),
      },
    ]);
    expect(leaf.AIGatewayModelMethods.getActiveAdapter.call(self)).toBeNull();
  });

  test('the pinned model dimension is adjudicated through envPinValidator when it is enabled', () => {
    const leaf = freshLeaf();
    inject(leaf, { resolvePreferredModelForAdapter: () => null });
    process.env[A] = 'api';
    process.env[M] = 'ghost-model';
    process.env.KHY_ENV_PIN_VALIDATE = '1';
    try {
      const self = host(
        [
          { key: 'api', adapter: adapterStub('api', { detect: () => false }) },
          { key: 'kiro', adapter: adapterStub('kiro') },
        ],
        { _initialized: false }
      );
      const out = leaf.AIGatewayModelMethods.getActiveAdapter.call(self);
      expect(out.pinnedSkipped.model).toBe('ghost-model');
      expect(typeof out.pinnedSkipped.modelUnroutable).toBe('boolean');
      expect(out.pinnedSkipped.fallbackModel).toBe('kiro-model');
    } finally {
      delete process.env.KHY_ENV_PIN_VALIDATE;
    }
  });

  test('_getLastVerifiedActiveAdapter returns null when no record is persisted', () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }]);
    expect(leaf.AIGatewayModelMethods._getLastVerifiedActiveAdapter.call(self)).toBeNull();
  });
});

// ── getChannelHealthSnapshot / failover order ───────────────────────────────

describe('aiGatewayModelMethods · getChannelHealthSnapshot', () => {
  test('circuit state derives from the local mirror, the half-open flag and the store cooldown', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host(['open', 'half', 'cool', 'closed'].map((k) => ({ key: k, adapter: adapterStub(k) })), {
      _adapterLastError: {
        open: {
          circuitOpen: true,
          circuitReason: 'too many failures',
          errorType: 'rate_limit',
          error: '429',
        },
        half: { halfOpen: true, errorType: 'timeout', error: 'slow' },
      },
      _healthStore: {
        getAllAdapterStates: async () => ({
          cool: {
            inCooldown: true,
            cooldownRemainingMs: 1200,
            failureCount: 3,
            consecutiveSuccesses: 1,
            windowTotal: 10,
            windowFailed: 4,
            errorRate: 0.4,
          },
        }),
      },
    });
    const rows = await leaf.AIGatewayModelMethods.getChannelHealthSnapshot.call(self);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(byKey.open.circuitState).toBe('open');
    expect(byKey.open.circuitReason).toBe('too many failures');
    expect(byKey.open.lastError).toEqual({ errorType: 'rate_limit', error: '429' });
    expect(byKey.half.circuitState).toBe('half_open');
    expect(byKey.cool.circuitState).toBe('open');
    expect(byKey.cool.cooldownRemainingMs).toBe(1200);
    expect(byKey.cool.errorRate).toBe(0.4);
    expect(byKey.closed.circuitState).toBe('closed');
    expect(rows.every((r) => r.failoverPosition === null)).toBe(true);
  });

  test('a throwing health store degrades to an empty state map', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      _healthStore: {
        getAllAdapterStates: async () => {
          throw new Error('store down');
        },
      },
    });
    const rows = await leaf.AIGatewayModelMethods.getChannelHealthSnapshot.call(self);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: 'api', circuitState: 'closed', failureCount: 0 });
  });

  test('a user failover order is reflected as a 1-based position and round-trips', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }]);
    leaf.AIGatewayModelMethods.setFailoverOrder.call(self, ['api', 'kiro']);
    const rows = await leaf.AIGatewayModelMethods.getChannelHealthSnapshot.call(self);
    expect(rows[0].failoverPosition).toBe(1);
    expect(leaf.AIGatewayModelMethods.getFailoverOrder.call(self)).toMatchObject({
      enabled: true,
      order: ['api', 'kiro'],
    });
    leaf.AIGatewayModelMethods.clearFailoverOrder.call(self);
    expect(leaf.AIGatewayModelMethods.getFailoverOrder.call(self)).toMatchObject({ enabled: false });
  });

  test('setFailoverOrder invalidates the routing cache so the next read re-reads the store', () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      _failoverOrderCache: { map: new Map([['api', 0]]), expiresAt: Date.now() + 60_000 },
      _invalidateFailoverOrderCache() {
        this._failoverOrderCache = null;
      },
    });
    leaf.AIGatewayModelMethods.setFailoverOrder.call(self, ['kiro', 'api']);
    expect(self._failoverOrderCache).toBeNull();
  });
});

// ── generateWithAdapter ─────────────────────────────────────────────────────

describe('aiGatewayModelMethods · generateWithAdapter', () => {
  test('an unknown adapter throws with the adapter name in the message', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }]);
    await expect(
      leaf.AIGatewayModelMethods.generateWithAdapter.call(self, 'ghost', 'hi')
    ).rejects.toThrow('Adapter "ghost" not found');
  });

  test('with the preflight gate off the caller options reach isolation untouched', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    process.env.KHY_MAX_TOKENS_AUTO_RESOLVE = '0';
    try {
      const seen = [];
      const self = host([{ key: 'api', adapter: adapterStub('api') }], {
        _generateWithAdapterIsolation: async (entry, prompt, opts) => {
          seen.push(opts);
          return { success: true, content: 'done' };
        },
      });
      const out = await leaf.AIGatewayModelMethods.generateWithAdapter.call(self, 'api', 'hi', {
        model: 'gpt-4o',
        maxTokens: 42,
      });
      expect(out).toEqual({ success: true, content: 'done' });
      expect(seen[0].maxTokens).toBe(42);
      expect(seen[0]._maxTokensPolicy).toBeUndefined();
    } finally {
      delete process.env.KHY_MAX_TOKENS_AUTO_RESOLVE;
    }
  });

  test('with the preflight gate on a caller-less maxTokens is resolved and recorded', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    process.env.KHY_MAX_TOKENS_AUTO_RESOLVE = '1';
    try {
      const seen = [];
      const self = host([{ key: 'api', adapter: adapterStub('api') }], {
        getModelContextWindow: () => 0,
        getModelMaxOutputTokens: () => 0,
        _generateWithAdapterIsolation: async (entry, prompt, opts) => {
          seen.push(opts);
          return { success: true, content: 'done' };
        },
      });
      await leaf.AIGatewayModelMethods.generateWithAdapter.call(self, 'api', 'hi', {
        model: 'gpt-4o',
        system: 'be terse',
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(typeof seen[0].maxTokens).toBe('number');
      expect(seen[0].maxTokens).toBeGreaterThan(0);
      expect(seen[0]._maxTokensPolicy).toMatchObject({ shrunk: false });
      expect(seen[0]._maxTokensPolicy.preflightMax).toBe(seen[0].maxTokens);
    } finally {
      delete process.env.KHY_MAX_TOKENS_AUTO_RESOLVE;
    }
  });

  test('a throwing preflight is swallowed and the caller options survive', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    process.env.KHY_MAX_TOKENS_AUTO_RESOLVE = '1';
    try {
      const seen = [];
      const self = host([{ key: 'api', adapter: adapterStub('api') }], {
        getModelContextWindow: () => {
          throw new Error('cw exploded');
        },
        _generateWithAdapterIsolation: async (e, p, opts) => {
          seen.push(opts);
          return { success: true };
        },
      });
      await leaf.AIGatewayModelMethods.generateWithAdapter.call(self, 'api', 'hi', { model: 'm' });
      expect(seen[0].maxTokens).toBeUndefined();
    } finally {
      delete process.env.KHY_MAX_TOKENS_AUTO_RESOLVE;
    }
  });
});

// ── listModels ──────────────────────────────────────────────────────────────

describe('aiGatewayModelMethods · listModels', () => {
  test('unfiltered returns the curated list straight from the adapter', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([
      { key: 'api', adapter: adapterStub('api', { listModels: async () => [{ id: 'a1' }, { id: 'a2' }] }) },
    ]);
    const out = await leaf.AIGatewayModelMethods.listModels.call(self, 'api', { unfiltered: true });
    expect(out.map((m) => m.id)).toEqual(['a1', 'a2']);
  });

  test('an adapter without listModels yields an empty curated list', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: { getStatus: () => ({ name: 'api' }) } }]);
    await expect(leaf.AIGatewayModelMethods.listModels.call(self, 'api')).resolves.toEqual([]);
  });

  test('a non-array adapter result is coerced to an empty list rather than throwing', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api', { listModels: async () => null }) }]);
    await expect(leaf.AIGatewayModelMethods.listModels.call(self, 'api')).resolves.toEqual([]);
  });

  test('the default path runs the truth layer over the curated rows', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([
      {
        key: 'api',
        adapter: adapterStub('api', { listModels: async () => [{ id: 'keep-me', name: 'Keep' }] }),
      },
    ]);
    const out = await leaf.AIGatewayModelMethods.listModels.call(self, 'api');
    expect(Array.isArray(out)).toBe(true);
    for (const row of out) {
      expect(typeof row).toBe('object');
    }
  });
});

// ── verifyModel ─────────────────────────────────────────────────────────────

describe('aiGatewayModelMethods · verifyModel', () => {
  test('an unknown adapter records and reports a failed probe', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }]);
    const out = await leaf.AIGatewayModelMethods.verifyModel.call(self, 'ghost', 'm');
    expect(out).toEqual({ status: 'failed', latencyMs: null, error: 'adapter not found' });
  });

  test('an adapter that cannot target a model id degrades to unknown', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: { getStatus: () => ({ name: 'api' }) } }]);
    const out = await leaf.AIGatewayModelMethods.verifyModel.call(self, 'api', 'm');
    expect(out).toEqual({
      status: 'unknown',
      latencyMs: null,
      error: 'adapter cannot probe a specific model',
    });
  });

  test('a successful strict probe is verified and forwards the probe options', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const seen = [];
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async (prompt, opts) => {
        seen.push({ prompt, opts });
        return { success: true, content: 'OK' };
      },
    });
    const out = await leaf.AIGatewayModelMethods.verifyModel.call(self, 'api', 'gpt-4o');
    expect(out.status).toBe('verified');
    expect(typeof out.latencyMs).toBe('number');
    expect(seen[0].opts).toMatchObject({
      preferredAdapter: 'api',
      preferredModel: 'gpt-4o',
      model: 'gpt-4o',
      preferredStrict: true,
      maxTotalAttempts: 1,
      disableProviderFallback: true,
      maxTokens: 16,
    });
    expect(seen[0].opts.timeoutMs).toBeGreaterThanOrEqual(4000);
  });

  test('a failed probe reports the extracted error message', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async () => ({ success: false, error: 'upstream 500' }),
    });
    const out = await leaf.AIGatewayModelMethods.verifyModel.call(self, 'api', 'm');
    expect(out).toMatchObject({ status: 'failed', error: 'upstream 500' });
  });

  test('a successful-but-empty probe is an empty generation', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async () => ({ success: true, content: '   ' }),
    });
    const out = await leaf.AIGatewayModelMethods.verifyModel.call(self, 'api', 'm');
    expect(out).toMatchObject({ status: 'failed', error: 'empty generation' });
  });

  test('a throwing probe is caught and reported as failed', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async () => {
        throw new Error('probe exploded');
      },
    });
    const out = await leaf.AIGatewayModelMethods.verifyModel.call(self, 'api', 'm');
    expect(out).toMatchObject({ status: 'failed', error: 'probe exploded' });
  });

  test('KHY_MODEL_VERIFY_PROBE_TIMEOUT_MS is honoured with a 4s floor', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    process.env.KHY_MODEL_VERIFY_PROBE_TIMEOUT_MS = '10';
    try {
      const seen = [];
      const self = host([{ key: 'api', adapter: adapterStub('api') }], {
        generate: async (p, o) => {
          seen.push(o);
          return { success: true, content: 'OK' };
        },
      });
      await leaf.AIGatewayModelMethods.verifyModel.call(self, 'api', 'm');
      expect(seen[0].timeoutMs).toBe(4000);
      expect(seen[0].firstResponseTimeoutMs).toBe(4000);
    } finally {
      delete process.env.KHY_MODEL_VERIFY_PROBE_TIMEOUT_MS;
    }
  });
});

// ── verifyVisionCapability ──────────────────────────────────────────────────

describe('aiGatewayModelMethods · verifyVisionCapability', () => {
  test('a route without a model or without a probed entry is unknown', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }]);
    expect(
      await leaf.AIGatewayModelMethods.verifyVisionCapability.call(self, { adapter: 'api' })
    ).toEqual({ verdict: 'unknown', latencyMs: null, error: 'route cannot probe' });
    expect(
      await leaf.AIGatewayModelMethods.verifyVisionCapability.call(self, { adapter: 'ghost', model: 'm' })
    ).toEqual({ verdict: 'unknown', latencyMs: null, error: 'route cannot probe' });
    const noGen = host([{ key: 'api', adapter: { getStatus: () => ({ name: 'api' }) } }]);
    expect(
      await leaf.AIGatewayModelMethods.verifyVisionCapability.call(noGen, { adapter: 'api', model: 'm' })
    ).toEqual({ verdict: 'unknown', latencyMs: null, error: 'route cannot probe' });
  });

  test('a positive probe is recorded and returned with a latency', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const seen = [];
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async (prompt, opts) => {
        seen.push({ prompt, opts });
        return { success: true, content: 'a red square' };
      },
    });
    const out = await leaf.AIGatewayModelMethods.verifyVisionCapability.call(self, {
      adapter: 'api',
      model: 'vision-model',
      pool: 'pool-1',
      endpoint: 'https://example.invalid',
      apiFormat: 'openai',
      apiKey: 'k',
    });
    expect(out.verdict).toBe('supports_vision');
    expect(typeof out.latencyMs).toBe('number');
    expect(seen[0].opts).toMatchObject({
      preferredAdapter: 'api',
      preferredModel: 'vision-model',
      apiPoolProvider: 'pool-1',
      apiEndpoint: 'https://example.invalid',
      _visionCapProbe: true,
      disableProviderFallback: true,
    });
    expect(Array.isArray(seen[0].opts.images)).toBe(true);
  });

  test('a cached verdict short-circuits without a second generate, force bypasses it', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    let calls = 0;
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async () => {
        calls += 1;
        return { success: true, content: 'red square' };
      },
    });
    const route = { adapter: 'api', model: 'vision-model-2' };
    const first = await leaf.AIGatewayModelMethods.verifyVisionCapability.call(self, route);
    const second = await leaf.AIGatewayModelMethods.verifyVisionCapability.call(self, route);
    expect(first.verdict).toBe('supports_vision');
    expect(second).toMatchObject({ verdict: 'supports_vision', cached: true, latencyMs: null });
    expect(calls).toBe(1);
    await leaf.AIGatewayModelMethods.verifyVisionCapability.call(self, route, { force: true });
    expect(calls).toBe(2);
  });

  test('a throwing probe is reported as an unknown probe_error', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async () => {
        throw new Error('vision down');
      },
    });
    const out = await leaf.AIGatewayModelMethods.verifyVisionCapability.call(self, {
      adapter: 'api',
      model: 'vision-model-3',
    });
    expect(out).toMatchObject({ verdict: 'unknown', reason: 'probe_error', error: 'vision down' });
  });
});

// ── verifyToolCalling ───────────────────────────────────────────────────────

describe('aiGatewayModelMethods · verifyToolCalling', () => {
  test('an unknown / unprobeable route is unknown without touching the network', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const self = host([{ key: 'api', adapter: adapterStub('api') }]);
    expect(await leaf.AIGatewayModelMethods.verifyToolCalling.call(self, 'ghost', 'm')).toEqual({
      verdict: 'unknown',
      latencyMs: null,
      error: 'adapter cannot probe a specific model',
    });
    const noGen = host([{ key: 'api', adapter: { getStatus: () => ({ name: 'api' }) } }]);
    expect(await leaf.AIGatewayModelMethods.verifyToolCalling.call(noGen, 'api', 'm')).toMatchObject({
      verdict: 'unknown',
    });
  });

  test('a native tool_calls observation is reported and no control group is spent', async () => {
    const leaf = freshLeaf();
    inject(leaf);
    const seen = [];
    const self = host([{ key: 'api', adapter: adapterStub('api') }], {
      generate: async (prompt, opts) => {
        seen.push(opts);
        return {
          success: true,
          content: '',
          toolUseBlocks: [{ id: 'tu_1', name: 'khy_probe_echo' }],
          finishReason: 'tool_calls',
        };
      },
    });
    const out = await leaf.AIGatewayModelMethods.verifyToolCalling.call(self, 'api', 'gpt-4o');
    expect(out).toMatchObject({ verdict: 'native', reason: 'native_tool_calls_observed' });
    expect(typeof out.latencyMs).toBe('number');
    expect(seen).toHaveLength(1);
    expect(seen[0]._toolCapProbe).toBe(true);
    expect(seen[0].tools[0].name).toBe('khy_probe_echo');
    expect(seen[0].maxTokens).toBe(256);
  });

// __PART3__




