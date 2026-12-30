'use strict';
/**
 * unavailableCooldownWiring.test.js — 当前 aiGatewayGenerateMethod 接线的集成回归。
 *
 * 场景(2026-12-05 事故):另一条请求在池 stepfun-step-plan 撞 404
 * request_scheme_not_found,被状态码兜底归成 unavailable。冷却记录落在整条
 * `api` 通道键上、带旧池模型串。随后钉选 api:stepfun-step-plan-2:step-3.7-flash
 * 进入真实 generate() 的 api 池循环:
 *   - 门开:inspectCachedFastFail 必须识别“冷却来自别的池”,回 null 并播报,
 *     真实适配器必须被调用一次;
 *   - 门关:必须保持旧行为(虚拟跳过,适配器零调用);
 *   - 同池:必须尊重冷却(虚拟跳过,适配器零调用)。
 *
 * 手法与 apiPoolCascade.test.js 同族:require.cache 桩外围 IO,驱动真实
 * gateway.generate(),只替换 api 适配器、apiKeyPool 与冷却存储面。
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BE = path.resolve(__dirname, '..', '..');
const SRC = (rel) => path.join(BE, 'src', rel);

const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'unavailable-env-'));
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env');
fs.writeFileSync(TMP_ENV_FILE, '# fixture\nGATEWAY_PREFERRED_ADAPTER=api\nGATEWAY_PREFERRED_STRICT=false\n', 'utf8');
const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'unavailable-data-'));
process.env.KHY_ENV_FILE = TMP_ENV_FILE;
process.env.KHY_ENV_SYNC_ROOT = 'false';
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

function stubModule(rel, exportsObj) {
  const abs = require.resolve(SRC(rel));
  require.cache[abs] = { id: abs, filename: abs, loaded: true, children: [], paths: [], exports: exportsObj };
  return abs;
}

stubModule('services/diagnosticEvents', {
  diagnostics: { emitModelRequest() {}, emitModelResponse() {} },
  generateTraceId: () => 'trace-unavailable-wiring',
});
stubModule('services/usageTracker', { usageTracker: { record() {} } });
stubModule('services/contextWindowGuard', { evaluateGuard: () => ({ passed: true }), formatWarning: () => '' });
stubModule('services/aiMonitor', { startTrace: () => 'trace-1', endTrace() {}, addCascadeAttempt() {} });
stubModule('services/liveModelSwitch', {
  getInstance: () => ({ getActiveModel: () => null, generationStarted() {}, generationCompleted() {} }),
});
stubModule('services/advancedDiagnostics', { getInstance: () => ({ recordLatency() {}, recordError() {} }) });
stubModule('services/usageHabitService', { getPreferredModel: () => null, recordModelUsage() {}, recordInteraction() {} });
stubModule('services/gateway/pluginChain', {
  executeBeforeRequest: async (ctx) => ctx,
  executeAfterResponse: async (ctx) => ctx,
});
stubModule('services/gateway/modelCuration', { getAdapterOverride: () => null });
stubModule('services/gateway/cacheEconomyStore', { getVerdict: () => 'insufficient_data', record() {} });
stubModule('services/gateway/routeLatencyStore', { record() {} });
const actualDynamicFreeModelService = require(SRC('services/dynamicFreeModelService'));
stubModule('services/dynamicFreeModelService', { ...actualDynamicFreeModelService, listCatalogModels: async () => [] });
stubModule('services/concurrencySlots', { acquire: () => () => {} });
stubModule('services/gateway/keySelector', { resolveStrategy: () => 'least-used', selectCandidate: (c) => c[0] || null });

const PROMPT =
  '请帮我把下面这段发布说明润色成面向工程师的版本，保留全部版本号与日期事实，' +
  '不要添加任何未经确认的功能描述，输出为三个小节：破坏性变更、新增能力、修复清单。' +
  '如果原文信息不足，请明确指出缺口而不要编造。谢谢！另外请顺手检查标题命名是否一致。';

const FAILURE =
  '请求方案不存在或不可访问，请检查方案名称。 (request_scheme_not_found) ' +
  '(request id: 20261205015918727533638d02b6317J6lSHi5C)';

function makeFakePool() {
  const entries = [
    { keyId: 'old-1', key: 'sk-old', endpoint: 'https://old.example/v1', label: 'old', status: 'active', totalRequests: 0, totalFailures: 1, lastError: FAILURE },
    { keyId: 'new-1', key: 'sk-new', endpoint: 'https://new.example/v1', label: 'new', status: 'active', totalRequests: 5, totalFailures: 1, lastError: null },
  ];
  return {
    init() {},
    getProviders: () => ['stepfun-step-plan', 'stepfun-step-plan-2'],
    hasAvailableKeys: () => true,
    getPoolStatus: (name) => entries.filter((e) => (name === 'stepfun-step-plan' ? e.keyId === 'old-1' : e.keyId === 'new-1')).map((e) => ({ ...e, keyPreview: e.key, priority: 0, cooldownRemaining: 0 })),
    listAvailableKeys: (name) => entries.filter((e) => (name === 'stepfun-step-plan' ? e.keyId === 'old-1' : e.keyId === 'new-1')).map((e) => ({ ...e })),
    pickById: (name, keyId) => {
      const e = entries.find((x) => x.keyId === keyId);
      return e ? { ...e } : null;
    },
    pick: (name) => entries.find((e) => (name === 'stepfun-step-plan' ? e.keyId === 'old-1' : e.keyId === 'new-1')) || null,
    markSuccess() {},
    markFailure() {},
  };
}

let gatewaySingleton = null;
function makeGateway({ cached, onAdapterGenerate }) {
  if (!gatewaySingleton) gatewaySingleton = require(SRC('services/gateway/aiGateway'));
  const calls = [];
  const statuses = [];
  const mockAdapter = {
    detect: () => true,
    getStatus: () => ({ name: 'API 云端服务', type: 'api', available: true }),
    generate: async (prompt, options = {}) => {
      calls.push({ apiPoolProvider: options.apiPoolProvider, model: options.model, apiKey: options.apiKey });
      return onAdapterGenerate(options);
    },
    listModels: async () => [],
    destroy() {},
  };
  const gw = Object.create(gatewaySingleton);
  gw._initialized = true;
  gw._adapters = [{ key: 'api', adapter: mockAdapter, priority: 0, enabled: true, available: true }];
  gw._adapterFailures = {};
  gw._adapterLastError = { api: cached };
  gw._requestLog = {};
  gw._localAdapters = new Set();
  gw._serializedAdapterKeys = new Set();
  gw._adapterQueue = (key, fn) => fn();
  gw._keyedLimiter = { consume: () => ({ allowed: true }) };
  gw._lastRefreshTime = Date.now();
  gw._enforceRateLimit = async () => {};
  gw._generateWithAdapterIsolation = gatewaySingleton._generateWithAdapterIsolation.bind(gw);
  gw._getRecentFastFail = (key) => (key === 'api' ? cached : null);
  gw._clearAdapterFailure = async () => {};
  gw._recordAdapterFailure = async () => {};
  gw._shouldBypassCooldownForVisionDescribe = () => false;
  gw._maybeScheduleCooldownSelfHealProbe = () => {};
  gw._shouldSerializeAdapter = () => false;
  gw._maybeBackgroundProbeToolCalling = () => {};
  gw.refreshAdapters = async () => {};
  return { gw, calls, statuses };
}

async function drive({ cached, model, env, generateOptions, onAdapterGenerate }) {
  stubModule('services/apiKeyPool', makeFakePool());
  const saved = {};
  const keys = ['KHY_UNAVAILABLE_COOLDOWN_PER_POOL', 'KHY_GATEWAY_HARD_TIMEOUT', 'GATEWAY_PREFERRED_ADAPTER', 'GATEWAY_PREFERRED_STRICT', 'GATEWAY_API_POOL_DEFAULT_MODEL_MAP'];
  for (const k of keys) saved[k] = process.env[k];
  for (const k of keys) delete process.env[k];
  process.env.KHY_ENV_FILE = TMP_ENV_FILE;
  process.env.KHY_ENV_SYNC_ROOT = 'false';
  process.env.KHY_DATA_HOME = TMP_DATA_DIR;
  process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');
  if (env) Object.assign(process.env, env);
  try {
    const { gw, calls, statuses } = makeGateway({ cached, onAdapterGenerate });
    const seq = `${Date.now()}-${Math.random()}`;
    const result = await gatewaySingleton.generate.call(gw, PROMPT, {
      model,
      preferredAdapter: 'api',
      preferredStrict: true,
      userPinnedAdapter: true,
      _pinSource: 'caller',
      sessionId: `unavailable-wiring-${seq}`,
      userId: `unavailable-wiring-${seq}`,
      onChunk: (chunk) => {
        if (chunk && chunk.type === 'status') statuses.push(String(chunk.text || ''));
      },
      ...(generateOptions || {}),
    });
    return { result, calls, statuses };
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const cachedUnavailable = (model) => ({
  at: Date.now(),
  errorType: 'unavailable',
  error: FAILURE,
  cooldownMs: 30000,
  remainingMs: 28000,
  circuitOpen: false,
  model,
});

describe('aiGatewayGenerateMethod — unavailable cooldown pool wiring', () => {
  test('another pool\'s unavailable cooldown does not block the pinned healthy pool', async () => {
    const { result, calls, statuses } = await drive({
      cached: cachedUnavailable('api:stepfun-step-plan:step-5-preview'),
      model: 'api:stepfun-step-plan-2:step-3.7-flash',
      onAdapterGenerate: async () => ({ success: true, content: '真实尝试成功', provider: 'api', model: 'step-3.7-flash' }),
    });
    assert.equal(result.success, true);
    assert.equal(result.content, '真实尝试成功');
    assert.equal(calls.length, 1, 'the healthy pool must receive one real adapter attempt');
    assert.equal(calls[0].apiPoolProvider, 'stepfun-step-plan-2');
    assert.ok(statuses.some((s) => /放行真实尝试/.test(s) && /stepfun-step-plan-2/.test(s)), `expected bypass status, got ${JSON.stringify(statuses)}`);
    assert.equal(statuses.some((s) => /跳过不稳定通道/.test(s)), false);
  });

  test('same-pool unavailable cooldown is still honored', async () => {
    const { result, calls, statuses } = await drive({
      cached: cachedUnavailable('api:stepfun-step-plan:step-5-preview'),
      model: 'api:stepfun-step-plan:step-5-preview',
      onAdapterGenerate: async () => ({ success: true, content: 'should not run', provider: 'api', model: 'step-5-preview' }),
    });
    assert.equal(calls.length, 0, 'same pool must not hammer the provider that just failed');
    assert.ok(statuses.some((s) => /跳过不稳定通道/.test(s)), `expected the cached-skip status, got ${JSON.stringify(statuses)}`);
    assert.equal(result.success, false);
    assert.ok((result.attempts || []).some((a) => a.virtualSkip === true && a.errorType === 'unavailable'));
  });

  test('gate off restores channel-wide unavailable cooldown', async () => {
    const { result, calls, statuses } = await drive({
      cached: cachedUnavailable('api:stepfun-step-plan:step-5-preview'),
      model: 'api:stepfun-step-plan-2:step-3.7-flash',
      env: { KHY_UNAVAILABLE_COOLDOWN_PER_POOL: 'off' },
      onAdapterGenerate: async () => ({ success: true, content: 'should not run', provider: 'api', model: 'step-3.7-flash' }),
    });
    assert.equal(calls.length, 0, 'gate off must keep today\'s adapter-wide skip');
    assert.ok(statuses.some((s) => /跳过不稳定通道/.test(s)), `expected the cached-skip status, got ${JSON.stringify(statuses)}`);
    assert.equal(result.success, false);
  });
});
