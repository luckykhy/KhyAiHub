'use strict';

/**
 * aiGatewayGenerateMethod.coverage.test.js — behavioural coverage for the
 * deterministic surface of src/services/gateway/aiGatewayGenerateMethod.js:
 *
 *   - `setAiGatewayGenerateMethodDeps`: the group-flattening contract, the
 *     function-vs-value guards, the optional set-once lets, and the fail-fast
 *     message (measured on a FRESH module instance each time, so the assertions
 *     do not depend on test ordering the way an incremental-binding suite must);
 *   - `_noteEnvPinInvalid`: the once-per-key notice de-dup, the emitStatus
 *     payload, the lease counting / limit / env gate, the write-back on lease
 *     expiry and the fail-soft behaviour;
 *   - `generate()` driven end-to-end on a hand-built `this` (the same shape the
 *     production host has after Object.assign): happy path, request
 *     deduplication, image dedup bypass, abort-before-start and an
 *     all-adapters-fail cascade.
 *
 * Everything is hermetic: modelMesh is stubbed to "no remote node", the
 * latency / cache-economy ledgers are pinned, gatewayEnvFile is stubbed so no
 * real .env is written, and no adapter performs IO.
 */

const path = require('path');

jest.mock('../../../src/services/modelMesh', () => ({
  getModelMesh: () => ({ forward: async () => null }),
}));
jest.mock('../../../src/services/gateway/routeLatencyStore', () => ({
  getStats: () => ({ ewmaMs: null, samples: 0, ageMs: Number.POSITIVE_INFINITY }),
  record: () => {},
}));
jest.mock('../../../src/services/gateway/routeLatencyPenalty', () => ({
  isRouteLatencyAwareEnabled: () => false,
  buildLatencyReason: () => null,
  classifyLatency: () => 'insufficient_data',
}));
jest.mock('../../../src/services/gateway/cacheEconomyStore', () => ({
  getVerdict: () => 'insufficient_data',
  getReport: () => ({ adapters: {} }),
  record: () => {},
}));
jest.mock('../../../src/services/gatewayEnvFile', () => ({
  writeEnvPatch: jest.fn(),
}));
jest.mock('../../../src/services/usageHabitService', () => ({
  getPreferredModel: () => null,
  recordModelUsage: () => {},
  recordInteraction: () => {},
}));

const LEAF = path.resolve(__dirname, '../../../src/services/gateway/aiGatewayGenerateMethod');
const ENV_FILE = path.resolve(__dirname, '../../../src/services/gatewayEnvFile');

const REQUIRED = [
  '_extractResultErrorMessage',
  '_isDeadEndpointErrorType',
  '_isHttpRelayAdapter',
  '_isProcessSensitiveAdapter',
  '_isRetryableResultErrorType',
  '_isTransientGatewayTransportMessage',
  '_parseMs',
  '_parsePositiveInt',
  '_resolveResultErrorType',
  'classifyError',
  '_defaultModelForApiPoolProvider',
  '_mapApiPoolProviderToServiceProvider',
  '_normalizeApiPoolProvider',
  '_prependFailureReason',
  '_resolveApiPoolProviderForRequest',
  'buildPreferredAdapterRecoveryHint',
  'collectProviderSiblingModels',
  'createLinkedAbortController',
  'normalizeAbortReason',
  'normalizeModelForAdapter',
  'resolvePreferredModelForAdapter',
  'throwIfAborted',
  '_buildLanguageMismatchFailureMessage',
  '_createCodexChineseChunkGate',
  '_createKhyLanguageConsistencyTracker',
  '_injectKhyChineseRecoveryPrompt',
  '_injectKhyChineseRecoverySystem',
  '_normalizeLanguageAdapterKey',
  '_resolveCodexChineseRecoveryRetryBudget',
  '_shouldAutoRecoverCodexChineseMismatch',
  '_appendVisionKeyOffer',
  'extractImageOcrDetails',
  'extractImageOcrDetailsAsync',
  'tryRateLimitOcrRescue',
];

function freshLeaf() {
  let leaf;
  jest.isolateModules(() => {
    leaf = require(LEAF);
  });
  return leaf;
}

/** A production-shaped full injection. */
function fullDeps(overrides = {}) {
  const stubs = {
    _extractResultErrorMessage: (r) => (r && r.error) || '',
    _isDeadEndpointErrorType: () => false,
    _isHttpRelayAdapter: () => false,
    _isProcessSensitiveAdapter: () => false,
    _isRetryableResultErrorType: () => false,
    _isTransientGatewayTransportMessage: () => false,
    _parseMs: (raw, fallback) => {
      const n = parseInt(String(raw), 10);
      return Number.isFinite(n) ? n : fallback;
    },
    _parsePositiveInt: (raw, fallback) => {
      const n = parseInt(String(raw), 10);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    },
    _resolveResultErrorType: () => 'unknown',
    classifyError: () => 'unknown',
    _defaultModelForApiPoolProvider: () => null,
    _mapApiPoolProviderToServiceProvider: () => null,
    _normalizeApiPoolProvider: (p) => p,
    _prependFailureReason: (base, extra) => (extra ? `${base} | ${extra}` : base),
    _resolveApiPoolProviderForRequest: () => null,
    buildPreferredAdapterRecoveryHint: () => '',
    collectProviderSiblingModels: () => [],
    createLinkedAbortController: (signal) => {
      const ac = new AbortController();
      if (signal) {
        if (signal.aborted) ac.abort(signal.reason);
        else signal.addEventListener('abort', () => ac.abort(signal.reason), { once: true });
      }
      return { signal: ac.signal, abort: (r) => ac.abort(r), cleanup: () => {} };
    },
    normalizeAbortReason: (r) => String(r || 'aborted'),
    normalizeModelForAdapter: (m) => m,
    resolvePreferredModelForAdapter: () => null,
    throwIfAborted: (signal) => {
      if (signal && signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
    },
    _buildLanguageMismatchFailureMessage: () => '',
    _createCodexChineseChunkGate: () => null,
    _createKhyLanguageConsistencyTracker: () => null,
    _injectKhyChineseRecoveryPrompt: (m) => m,
    _injectKhyChineseRecoverySystem: (m) => m,
    _normalizeLanguageAdapterKey: (k) => k,
    _resolveCodexChineseRecoveryRetryBudget: () => 0,
    _shouldAutoRecoverCodexChineseMismatch: () => false,
    _appendVisionKeyOffer: (s) => s,
    extractImageOcrDetails: () => [],
    extractImageOcrDetailsAsync: async () => [],
    tryRateLimitOcrRescue: async () => null,
    _advDiag: null,
    _modelSwitch: null,
    _traceAudit: null,
  };
  return { ...stubs, ...overrides };
}

describe('aiGatewayGenerateMethod · setAiGatewayGenerateMethodDeps contract', () => {
  test('the fail-fast check is eager: an empty call on a fresh module throws', () => {
    const leaf = freshLeaf();
    // The merged module state is empty, so the very first call already reports it.
    expect(() => leaf.setAiGatewayGenerateMethodDeps()).toThrow(
      /34 项中已注入 0 项、缺失 34 项/
    );
    expect(() => leaf.setAiGatewayGenerateMethodDeps({})).toThrow(
      /34 项中已注入 0 项、缺失 34 项/
    );
  });

  test('a no-op injection on an UNINJECTED module throws and names every missing dep', () => {
    const leaf = freshLeaf();
    // Unknown keys are silently ignored, so the merged state is still empty.
    expect(() => leaf.setAiGatewayGenerateMethodDeps({ totallyUnknownKey: 1 })).toThrow(
      /34 项中已注入 0 项、缺失 34 项/
    );
    expect(() => leaf.setAiGatewayGenerateMethodDeps({ totallyUnknownKey: 1 })).toThrow(
      /validation\._extractResultErrorMessage/
    );
  });

  test('the error names the group-qualified missing items and the injected/total progress', () => {
    const leaf = freshLeaf();
    const partial = fullDeps();
    delete partial.classifyError;
    delete partial.tryRateLimitOcrRescue;
    let err = null;
    try {
      leaf.setAiGatewayGenerateMethodDeps(partial);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('34 项中已注入 32 项、缺失 2 项');
    expect(err.message).toContain('validation.classifyError');
    expect(err.message).toContain('ocrRescue.tryRateLimitOcrRescue');
    // The missing list follows the DEP_GROUPS declaration order.
    expect(err.message.indexOf('validation.classifyError')).toBeLessThan(
      err.message.indexOf('ocrRescue.tryRateLimitOcrRescue')
    );
  });

  test('the three diagnostics lets are optional: null binds, undefined is a no-op', () => {
    const leaf = freshLeaf();
    expect(() => leaf.setAiGatewayGenerateMethodDeps(fullDeps())).not.toThrow();
    expect(() =>
      leaf.setAiGatewayGenerateMethodDeps({
        _advDiag: undefined,
        _modelSwitch: undefined,
        _traceAudit: undefined,
      })
    ).not.toThrow();
    const sentinel = { record: () => {} };
    expect(() => leaf.setAiGatewayGenerateMethodDeps({ _advDiag: sentinel })).not.toThrow();
  });

  test('non-function values for fn-deps are ignored, so the merged state stays incomplete', () => {
    const leaf = freshLeaf();
    const deps = fullDeps();
    deps.classifyError = 'not a function';
    expect(() => leaf.setAiGatewayGenerateMethodDeps(deps)).toThrow(/validation\.classifyError/);
  });

  test('the grouped injection form is flattened exactly like the flat form', () => {
    const flatLeaf = freshLeaf();
    expect(() => flatLeaf.setAiGatewayGenerateMethodDeps(fullDeps())).not.toThrow();

    const deps = fullDeps();
    const grouped = {
      validation: {},
      failover: {},
      languageRecovery: {},
      ocrRescue: {},
      diagnostics: { _advDiag: null, _modelSwitch: null, _traceAudit: null },
    };
    for (const name of REQUIRED) {
      const group =
        name === 'classifyError' ||
        name.startsWith('_extract') ||
        name.startsWith('_is') ||
        name.startsWith('_parse') ||
        name.startsWith('_resolveResult')
          ? 'validation'
          : name.startsWith('_inject') ||
              name.startsWith('_create') ||
              name.startsWith('_buildLanguage') ||
              name.startsWith('_normalizeLanguage') ||
              name.startsWith('_shouldAutoRecover') ||
              name.startsWith('_resolveCodexChinese')
            ? 'languageRecovery'
            : name === '_appendVisionKeyOffer' ||
                name === 'extractImageOcrDetails' ||
                name === 'extractImageOcrDetailsAsync' ||
                name === 'tryRateLimitOcrRescue'
              ? 'ocrRescue'
              : 'failover';
      grouped[group][name] = deps[name];
    }
    const groupedLeaf = freshLeaf();
    expect(() => groupedLeaf.setAiGatewayGenerateMethodDeps(grouped)).not.toThrow();
  });

  test('a group key holding a non-object is treated as a flat key and ignored', () => {
    const leaf = freshLeaf();
    expect(() => leaf.setAiGatewayGenerateMethodDeps({ validation: 42 })).toThrow(/34 项中已注入 0 项/);
  });

  test('incremental injection accumulates: a partial call then the rest succeeds', () => {
    const leaf = freshLeaf();
    const deps = fullDeps();
    const first = {};
    const second = {};
    REQUIRED.forEach((n, i) => {
      if (i % 2 === 0) first[n] = deps[n];
      else second[n] = deps[n];
    });
    expect(() => leaf.setAiGatewayGenerateMethodDeps(first)).toThrow();
    expect(() => leaf.setAiGatewayGenerateMethodDeps(second)).not.toThrow();
  });

  test('the mixin object exposes the request-context helper + an async generate', () => {
    const leaf = freshLeaf();
    expect(Object.keys(leaf.AIGatewayGenerateMethod).sort()).toEqual([
      '_generateWithRequestContext',
      '_noteEnvPinInvalid',
      'generate',
    ]);
    expect(leaf.AIGatewayGenerateMethod.generate.constructor.name).toBe('AsyncFunction');
    expect(leaf.AIGatewayGenerateMethod._generateWithRequestContext.constructor.name).toBe('AsyncFunction');
    expect(typeof leaf.AIGatewayGenerateMethod._noteEnvPinInvalid).toBe('function');
    expect(typeof leaf.setAiGatewayGenerateMethodDeps).toBe('function');
  });
});

describe('aiGatewayGenerateMethod · _noteEnvPinInvalid', () => {
  const envKeys = ['KHY_ENV_PIN_LEASE', 'KHY_ENV_PIN_LEASE_LIMIT'];
  const saved = {};
  let leaf;

  beforeAll(() => {
    leaf = freshLeaf();
  });
  beforeEach(() => {
    for (const k of envKeys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const m = () => leaf.AIGatewayGenerateMethod;

  test('the first notice for a key fires once; a repeat for the same key is suppressed', () => {
    const emitStatus = jest.fn();
    const self = {};
    const args = {
      emitStatus,
      adapter: 'kiro',
      model: 'kiro-model',
      verdict: { reason: 'channel unavailable' },
      fallbackTarget: 'api',
    };
    m()._noteEnvPinInvalid.call(self, args);
    expect(emitStatus).toHaveBeenCalledTimes(1);
    // The notice names the reason and the fallback target it degraded to.
    expect(emitStatus.mock.calls[0][0]).toContain('env 钉选无效');
    expect(emitStatus.mock.calls[0][0]).toContain('channel unavailable');
    expect(emitStatus.mock.calls[0][0]).toContain('api');
    // Second call with the same (adapter|model) key → de-duplicated.
    m()._noteEnvPinInvalid.call(self, args);
    expect(emitStatus).toHaveBeenCalledTimes(1);
    // A different model is a different key.
    m()._noteEnvPinInvalid.call(self, { ...args, model: 'other-model' });
    expect(emitStatus).toHaveBeenCalledTimes(2);
    expect(self._envPinInvalidNotified).toBeInstanceOf(Set);
    expect(self._envPinInvalidNotified.has('kiro|kiro-model')).toBe(true);
  });

  test('without a fallbackTarget the notice says it fell back to the default cascade', () => {
    const emitStatus = jest.fn();
    m()._noteEnvPinInvalid.call(
      {},
      { emitStatus, adapter: 'kiro', model: 'm', verdict: { reason: 'model missing' } }
    );
    expect(emitStatus.mock.calls[0][0]).toContain('本次已回退到默认级联');
    expect(emitStatus.mock.calls[0][0]).not.toContain('上次可用');
  });

  test('a missing verdict reason falls back to the generic wording', () => {
    const emitStatus = jest.fn();
    m()._noteEnvPinInvalid.call({}, { emitStatus, adapter: 'kiro', model: 'm', verdict: {} });
    expect(emitStatus.mock.calls[0][0]).toContain('钉选无效');
  });

  test('a missing emitStatus never throws', () => {
    expect(() =>
      m()._noteEnvPinInvalid.call({}, { adapter: 'kiro', model: 'm', verdict: { reason: 'x' } })
    ).not.toThrow();
  });

  test('a model-dimension verdict (adapterOk not false) records no lease', () => {
    const emitStatus = jest.fn();
    const self = {};
    m()._noteEnvPinInvalid.call(self, {
      emitStatus,
      adapter: 'kiro',
      model: 'm',
      verdict: { reason: 'model missing', adapterOk: true },
    });
    expect(emitStatus).toHaveBeenCalledTimes(1);
    expect(self._envPinLeaseState).toBeUndefined();
  });

  test('the lease counts up and only writes .env once the limit is reached', () => {
    const writeEnvPatch = require(ENV_FILE).writeEnvPatch;
    writeEnvPatch.mockClear();
    const emitStatus = jest.fn();
    const self = {};
    const args = {
      emitStatus,
      adapter: 'kiro',
      model: 'm',
      verdict: { reason: 'channel unavailable', adapterOk: false },
    };
    m()._noteEnvPinInvalid.call(self, args);
    expect(self._envPinLeaseState).toEqual({ key: 'kiro', count: 1, at: expect.any(Number) });
    expect(writeEnvPatch).not.toHaveBeenCalled();

    m()._noteEnvPinInvalid.call(self, args);
    expect(writeEnvPatch).toHaveBeenCalledWith({
      GATEWAY_PREFERRED_ADAPTER: 'auto',
      GATEWAY_PREFERRED_STRICT: 'false',
    });
    // The ledger is reset after the write-back so the same round cannot re-write.
    expect(self._envPinLeaseState).toEqual({ key: '', count: 0, at: 0 });
    // The expiry notice is emitted in addition to the (de-duplicated) pin notice.
    expect(emitStatus).toHaveBeenCalledTimes(2);
    expect(emitStatus.mock.calls[1][0]).toContain('钉选租约到期');
    expect(emitStatus.mock.calls[1][0]).toContain('已自动解钉写回 .env');
  });

  test('KHY_ENV_PIN_LEASE=0 disables the lease entirely', () => {
    process.env.KHY_ENV_PIN_LEASE = '0';
    const writeEnvPatch = require(ENV_FILE).writeEnvPatch;
    writeEnvPatch.mockClear();
    const emitStatus = jest.fn();
    const self = {};
    const args = {
      emitStatus,
      adapter: 'kiro',
      model: 'm',
      verdict: { reason: 'x', adapterOk: false },
    };
    m()._noteEnvPinInvalid.call(self, args);
    m()._noteEnvPinInvalid.call(self, args);
    expect(self._envPinLeaseState).toBeUndefined();
    expect(writeEnvPatch).not.toHaveBeenCalled();
  });

  test('KHY_ENV_PIN_LEASE_LIMIT=1 expires on the first observation', () => {
    process.env.KHY_ENV_PIN_LEASE_LIMIT = '1';
    const writeEnvPatch = require(ENV_FILE).writeEnvPatch;
    writeEnvPatch.mockClear();
    const emitStatus = jest.fn();
    m()._noteEnvPinInvalid.call(
      {},
      { emitStatus, adapter: 'kiro', model: 'm', verdict: { reason: 'x', adapterOk: false } }
    );
    expect(writeEnvPatch).toHaveBeenCalledTimes(1);
    expect(emitStatus.mock.calls[1][0]).toContain('已连续 1 次不可用');
  });

  test('a different adapter key restarts the lease counter', () => {
    const writeEnvPatch = require(ENV_FILE).writeEnvPatch;
    writeEnvPatch.mockClear();
    const emitStatus = jest.fn();
    const self = {};
    m()._noteEnvPinInvalid.call(self, {
      emitStatus,
      adapter: 'kiro',
      model: 'm',
      verdict: { adapterOk: false },
    });
    m()._noteEnvPinInvalid.call(self, {
      emitStatus,
      adapter: 'trae',
      model: 'm',
      verdict: { adapterOk: false },
    });
    expect(writeEnvPatch).not.toHaveBeenCalled();
    expect(self._envPinLeaseState).toMatchObject({ key: 'trae', count: 1 });
  });

  test('a throwing emitStatus is swallowed (notice must never break the degrade)', () => {
    const emitStatus = () => {
      throw new Error('listener exploded');
    };
    expect(() =>
      m()._noteEnvPinInvalid.call(
        {},
        { emitStatus, adapter: 'kiro', model: 'm', verdict: { adapterOk: false } }
      )
    ).not.toThrow();
  });
});

describe('aiGatewayGenerateMethod · generate() on a hand-built host', () => {
  const envKeys = [
    'GATEWAY_PREFERRED_ADAPTER',
    'GATEWAY_PREFERRED_MODEL',
    'GATEWAY_PREFERRED_STRICT',
    'KHY_RUNTIME_MODE',
    'KHY_ROUTE_DEMAND',
    'KHY_AUTO_MODEL_OBSERVE',
    'KHY_TOOL_CAP_PROBE',
    'KHY_VISION_FALLBACK_CASCADE',
    'KHY_GLM_VISION_MODEL',
    'KHY_VISION_FALLBACK_MODEL',
    'KHY_IMAGE_CONTEXT_CARD',
    'KHY_FILE_CARDS',
    'GATEWAY_WALL_CLOCK_TIMEOUT_MS',
  ];
  const saved = {};
  let leaf;
  let generate;

  beforeAll(() => {
    leaf = freshLeaf();
    leaf.setAiGatewayGenerateMethodDeps(fullDeps());
    generate = leaf.AIGatewayGenerateMethod.generate;
  });
  beforeEach(() => {
    for (const k of envKeys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  /** The host shape after Object.assign(AIGateway.prototype, mixins). */
  function makeHost(adapters, extra = {}) {
    const calls = [];
    const host = {
      _initialized: true,
      _adapters: adapters.map((a, i) => ({
        key: a.key,
        adapter: a.adapter,
        priority: a.priority == null ? i : a.priority,
        enabled: true,
        available: true,
      })),
      _adapterFailures: {},
      _adapterLastError: {},
      _requestLog: {},
      _localAdapters: new Set(),
      _serializedAdapterKeys: new Set(),
      _contextWindowCache: new Map(),
      _resolveContextWindowAsync: () => {},
      getModelContextWindow: () => 0,
      setModelContextWindow: () => {},
      _setContextWindowCache: () => {},
      _probeContextWindowForModel: async () => 0,
      _getRecentFastFail: () => null,
      _enforceRateLimit: async () => {},
      _shouldSerializeAdapter: () => false,
      _orderAdaptersByDefaultRoutePreference: (list) => (Array.isArray(list) ? list.slice() : []),
      _reorderAdaptersByModelProtocolHint: (list) => (Array.isArray(list) ? list.slice() : list),
      _maybePromoteProcessFailoverAdapters: async (list) => list,
      _isManualFallbackOnlyKey: () => false,
      _resolveAdapterTimeoutMs: () => 60000,
      _recordAdapterFailure: async () => {},
      _clearAdapterFailure: async () => {},
      _recordAdapterOutcome: () => {},
      _healthStore: { incrFailure: async () => 1, getAllAdapterStates: async () => ({}) },
      refreshAdapters: async () => {},
      getActiveAdapter: () => null,
      getStatus: () => [],
      testAdapter: async () => ({ success: true }),
      _isHealthyProbeResult: () => true,
      _adapterQueue: (_k, fn) => fn(),
      _generateWithAdapterIsolation: async (entry, prompt, opts) => {
        calls.push({ key: entry.key, prompt, opts });
        return entry.adapter.generate(prompt, opts);
      },
      _dedup: {
        fingerprint: (o) => JSON.stringify(o),
        tryAcquire: async () => true,
        getCached: async () => null,
        storeResponse: async () => {},
        release: async () => {},
      },
      ...extra,
    };
    host.__calls = calls;
    host._generateWithRequestContext = leaf.AIGatewayGenerateMethod._generateWithRequestContext;
    return host;
  }

  function recordingAdapter(key, { content = 'generated reply', fail = false } = {}) {
    return {
      detect: () => true,
      getStatus: () => ({ name: key, available: true, activeModel: `${key}-model` }),
      listModels: async () => [],
      generate: async (prompt, opts) => {
        if (opts && opts.onChunk) opts.onChunk({ type: 'text', text: content });
        if (fail) {
          return { success: false, error: `${key} is down`, errorType: 'unknown' };
        }
        return { success: true, content, provider: key, adapter: key, model: `${key}-model` };
      },
    };
  }

  test('the happy path returns the adapter result and reaches exactly one adapter', async () => {
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api') }]);
    const out = await generate.call(host, 'hello there', { model: 'gpt-4o' });
    expect(out.success).toBe(true);
    expect(out.content).toBe('generated reply');
    expect(out.adapter).toBe('api');
    expect(host.__calls).toHaveLength(1);
    expect(host.__calls[0].prompt).toBe('hello there');
  });

  test('streaming chunks are forwarded to options.onChunk', async () => {
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api', { content: 'streamed' }) }]);
    const chunks = [];
    const out = await generate.call(host, 'stream please', {
      model: 'gpt-4o',
      onChunk: (c) => chunks.push(c),
    });
    expect(out.success).toBe(true);
    const texts = chunks.filter((c) => c && c.type === 'text').map((c) => c.text);
    expect(texts).toContain('streamed');
  });

  test('a duplicate in-flight request is served from the dedup cache', async () => {
    let acquired = 0;
    const cached = { success: true, content: 'cached reply', deduplicated: false };
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api') }], {
      _dedup: {
        fingerprint: () => 'fp-1',
        tryAcquire: async () => {
          acquired += 1;
          return acquired === 1;
        },
        getCached: async () => cached,
        storeResponse: async () => {},
        release: async () => {},
      },
    });
    const first = await generate.call(host, 'same prompt', { model: 'gpt-4o' });
    const second = await generate.call(host, 'same prompt', { model: 'gpt-4o' });
    expect(first.success).toBe(true);
    expect(second).toEqual({ ...cached, deduplicated: true });
    // Only one real adapter call happened.
    expect(host.__calls).toHaveLength(1);
  });

  test('streaming requests bypass dedup so each response emits chunks', async () => {
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api', { content: 'streamed' }) }]);
    const fp = jest.fn(() => 'fp-stream');
    host._dedup = {
      fingerprint: fp,
      tryAcquire: async () => true,
      getCached: async () => null,
      storeResponse: async () => {},
    };
    const chunks = [];
    for (let i = 0; i < 2; i++) {
      await generate.call(host, 'same prompt', {
        model: 'gpt-4o',
        onChunk: (c) => chunks.push(c),
      });
    }
    expect(fp).not.toHaveBeenCalled();
    expect(host.__calls).toHaveLength(2);
    expect(chunks.filter((c) => c.type === 'text')).toHaveLength(2);
  });

  test('an empty cached success is ignored instead of returned as a response', async () => {
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api') }], {
      _dedup: {
        fingerprint: () => 'fp-empty',
        tryAcquire: async () => false,
        getCached: async () => ({ success: true, content: '' }),
        storeResponse: async () => {},
      },
    });
    const out = await generate.call(host, 'same prompt', { model: 'gpt-4o' });
    expect(out.success).toBe(true);
    expect(out.content).toBe('generated reply');
    expect(host.__calls).toHaveLength(1);
  });

  test('an empty successful generation is not written to the dedup cache', async () => {
    const storeResponse = jest.fn(async () => {});
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api', { content: '' }) }], {
      _dedup: {
        fingerprint: () => 'fp-empty-store',
        tryAcquire: async () => true,
        getCached: async () => null,
        storeResponse,
      },
    });
    await generate.call(host, 'same prompt', { model: 'gpt-4o' });
    expect(storeResponse).not.toHaveBeenCalled();
  });

  test('an image request bypasses deduplication entirely', async () => {
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api') }]);
    const fp = jest.fn(() => 'fp-img');
    host._dedup = { fingerprint: fp, tryAcquire: async () => true, getCached: async () => null };
    await generate.call(host, 'describe this', {
      model: 'gpt-4o',
      images: [{ base64: 'ZmFrZQ==', mimeType: 'image/png' }],
    });
    expect(fp).not.toHaveBeenCalled();
  });

  test('an already-aborted signal fails before any adapter is tried', async () => {
    const host = makeHost([{ key: 'api', adapter: recordingAdapter('api') }]);
    const ac = new AbortController();
    ac.abort('user cancelled');
    const out = await generate.call(host, 'never runs', { model: 'gpt-4o', abortSignal: ac.signal });
    expect(out.success).toBe(false);
    expect(host.__calls).toHaveLength(0);
  });

  test('when every adapter fails the cascade reports the failure', async () => {
    const host = makeHost([
      { key: 'api', adapter: recordingAdapter('api', { fail: true }) },
      { key: 'kiro', adapter: recordingAdapter('kiro', { fail: true }) },
    ]);
    const out = await generate.call(host, 'please work', { model: 'gpt-4o' });
    expect(out.success).toBe(false);
    expect(host.__calls.length).toBeGreaterThanOrEqual(2);
  });

  test('a 429 failure result carrying Retry-After is honored by the gateway retry', async () => {
    // 判别性:修复前网关级重试只走本地退避(rate_limit 首轮 3s,在 15s 预算内照常重试);
    // 修复后 600s 的 Retry-After 直接撞穿重试等待预算 → retry_budget_exceeded,不再硬撞。
    leaf.setAiGatewayGenerateMethodDeps({ _isRetryableResultErrorType: () => true });
    try {
      let n = 0;
      const flaky = {
        detect: () => true,
        getStatus: () => ({ name: 'api', available: true, activeModel: 'api-model' }),
        listModels: async () => [],
        generate: async () => {
          n += 1;
          return {
            success: false,
            error: 'rate limited by upstream',
            errorType: 'rate_limit',
            statusCode: 429,
            responseHeaders: { 'retry-after': '600' },
          };
        },
      };
      const host = makeHost([{ key: 'api', adapter: flaky }]);
      const out = await generate.call(host, 'retry me', { model: 'gpt-4o' });
      expect(out.success).toBe(false);
      expect(out.errorType).toBe('retry_budget_exceeded');
      // Retry-After 被尊重:没有立即发起第二次真实尝试。
      expect(host.__calls).toHaveLength(1);
    } finally {
      leaf.setAiGatewayGenerateMethodDeps({ _isRetryableResultErrorType: () => false });
    }
  }, 10000);

  test('cancelling during the retry backoff returns promptly instead of sleeping it out', async () => {
    // 判别性:修复前退避等待是裸 setTimeout,取消后仍要睡满 Retry-After(10s → jest 超时);
    // 修复后等待期 abort 立即返回取消结果,且不再发起第二次真实尝试。
    leaf.setAiGatewayGenerateMethodDeps({ _isRetryableResultErrorType: () => true });
    try {
      const ac = new AbortController();
      const stubborn = {
        detect: () => true,
        getStatus: () => ({ name: 'api', available: true, activeModel: 'api-model' }),
        listModels: async () => [],
        generate: async () => {
          setTimeout(() => ac.abort('user cancelled'), 100);
          return {
            success: false,
            error: 'rate limited by upstream',
            errorType: 'rate_limit',
            statusCode: 429,
            responseHeaders: { 'retry-after': '10' },
          };
        },
      };
      const host = makeHost([{ key: 'api', adapter: stubborn }]);
      const out = await generate.call(host, 'cancel me', {
        model: 'gpt-4o',
        abortSignal: ac.signal,
      });
      expect(out.success).toBe(false);
      expect(out.cancelled).toBe(true);
      expect(out.errorType).toBe('cancelled');
      expect(host.__calls).toHaveLength(1);
    } finally {
      leaf.setAiGatewayGenerateMethodDeps({ _isRetryableResultErrorType: () => false });
    }
  }, 10000);
});
