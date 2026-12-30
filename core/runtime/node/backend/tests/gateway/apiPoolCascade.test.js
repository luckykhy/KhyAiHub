'use strict';

/**
 * apiPoolCascade.test.js — [T-049] api 池级级联验收（node:test 主方言）。
 *
 * 病灶（2026-11-23 用户实测 + 只读测绘坐实）：TUI auto 模式下 opencode-zen 免费池额度
 * （按出口 IP 计）耗尽后请求直接失败——auto 候选是**适配器维度**的 19 项硬编码表，
 * 而 cc-switch / OpenCode-Zen 都是 api 适配器**内部的 key 池**（apiKeyPool 命名空间），
 * 级联物理上到不了；api 内部池候选又只有「单主池 + 未配的 GATEWAY_API_POOL_FALLBACK」。
 * 同时错误信封（T-027）读池级双真列「你已配置且当前可用的通道」——提示说可用、级联说
 * 没这门，两面声明。
 *
 * 本套件锁死第二十五批的四项期望：
 *   ① 池候选按健康枚举（判据单一真源 cliFailureEnvelope.enumerateUsableApiPools），
 *      主池全额度假死 → 请求内落下一可用池并用该池默认模型；
 *   ② strict/userPinned 不让步（T-005 fail-fast 语义不动），只换失败信息；
 *   ③ 换池播报带池名（emitStatus + onFallback，TUI 可见）；
 *   ④ 门控 KHY_API_POOL_CASCADE 默认开；显式 0/false/off/no 关 → 逐字节回退今日
 *      单池行为（候选清单、播报文本、onFallback 载荷键集三项金帧对比）。
 * 另锁「信封清单与路由候选同源」：同输入同输出，治两面声明。
 *
 * 手法：require.cache 注入桩（替代 jest.mock）驱动**真实** generate()——桩只覆盖
 * 外围 IO（诊断/监控/插件链/并发槽/选键器），被测的池候选构造、级联循环、播报全是
 * 生产代码路径。apiKeyPool 用可编程假池（冷却/额度 lastError/proven 统计全真）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BE = path.resolve(__dirname, '..', '..');
const SRC = (rel) => path.join(BE, 'src', rel);

// ── [T-059] 测试卫生隔离：本套件驱动真实 generate()，租约自愈写回路径
// （aiGatewayGenerateMethod.js → gatewayEnvFile.writeEnvPatch）在 KHY_ENV_FILE
// 未钉时会落到用户真实 .env（与 t056ModelStringLeak.test.js 同族同病）。
// 手法同 t057EnvPinWriteGuard.test.js：KHY_ENV_FILE 钉临时文件 +
// KHY_ENV_SYNC_ROOT=false 断 repo 镜像；resolveEnvPaths 写时解析，加载后钉也有效。
const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 't049-env-'));
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env');
fs.writeFileSync(
  TMP_ENV_FILE,
  '# t049 fixture — 临时 .env（T-059 隔离，绝不触碰用户真实 .env）\n' +
    'GATEWAY_PREFERRED_ADAPTER=api\nGATEWAY_PREFERRED_STRICT=false\n',
  'utf8'
);
process.env.KHY_ENV_FILE = TMP_ENV_FILE;
process.env.KHY_ENV_SYNC_ROOT = 'false';

// [T-059 批43] 数据家钉选（补 .env 隔离的同款缺口）：本套件驱动真实 generate()，
// 其链上 routeLatencyStore / eventLog / autoModelRouting 账本经 getDataDir() 落
// getDataHome()——本套件虽桩掉了 routeLatencyStore，模块加载期的单例（taskStore
// 一类）仍会解析数据家；单文件裸跑（无 --require 预置）时即写进真实数据家
// （本机便携部署下 = 仓内 works/data/khy）。手法同 t057EnvPinWriteGuard.test.js
// :39-43：KHY_DATA_HOME 钉临时目录 + KHY_PROJECT_DATA_HOME 贴其下 project/；
// resolveEnvPaths/getDataHome 均写时解析，模块加载后再钉也有效；withEnv 每轮
// 重新钉死，finally 还原现场。
const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 't049-data-'));
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

// 真实感提示词：>220 字符 → 常规任务档（attempt 预算 6），让多池级联不被
// small-task 预算（3）提前掐断——测的正是级联顺序本身，不是预算截断。
// （>220 是硬线：≤220 会落进 small-task 档，预算 3，第四池起全被砍。）
const PROMPT =
  '请帮我把下面这段发布说明润色成面向工程师的版本，保留全部版本号与日期事实，' +
  '不要添加任何未经确认的功能描述，输出为三个小节：破坏性变更、新增能力、修复清单。' +
  '如果原文信息不足，请明确指出缺口而不要编造。谢谢！' +
  '另外请顺手检查小节标题的命名是否与上一版保持一致，不一致的地方列出来但不要直接改。' +
  '本段说明用于连续两个发布周期的合并评审，因此请确保时间线描述没有跳跃或重复，' +
  '并且把所有涉及迁移动作的条目单独标出来，方便发布经理在评审会上逐条确认负责人与时间点。';

// ── 模块桩基建（require.cache 注入）───────────────────────────────────────
function stubModule(rel, exportsObj) {
  const abs = require.resolve(SRC(rel));
  require.cache[abs] = {
    id: abs,
    filename: abs,
    loaded: true,
    children: [],
    paths: [],
    exports: exportsObj,
  };
  return abs;
}

stubModule('services/diagnosticEvents', {
  diagnostics: { emitModelRequest() {}, emitModelResponse() {} },
  generateTraceId: () => 'trace-t049',
});
stubModule('services/usageTracker', { usageTracker: { record() {} } });
stubModule('services/contextWindowGuard', {
  evaluateGuard: () => ({ passed: true }),
  formatWarning: () => '',
});
stubModule('services/aiMonitor', {
  startTrace: () => 'trace-t049-1',
  endTrace() {},
  addCascadeAttempt() {},
});
stubModule('services/liveModelSwitch', {
  getInstance: () => ({
    getActiveModel: () => null,
    generationStarted() {},
    generationCompleted() {},
  }),
});
stubModule('services/advancedDiagnostics', {
  getInstance: () => ({ recordLatency() {}, recordError() {} }),
});
stubModule('services/usageHabitService', {
  getPreferredModel: () => null,
  recordModelUsage() {},
  recordInteraction() {},
});
stubModule('services/gateway/pluginChain', {
  executeBeforeRequest: async (ctx) => ctx,
  executeAfterResponse: async (ctx) => ctx,
});
// 请求期默认模型回落会读用户真实 model_overrides.json；桩掉保持测试封闭
// （被测场景全部显式带 model，此路径本不该介入）。
stubModule('services/gateway/modelCuration', { getAdapterOverride: () => null });
// 路由排序读真实裁决存储会写用户 cache_economy.json；桩掉。
stubModule('services/gateway/cacheEconomyStore', {
  getVerdict: () => 'insufficient_data',
  record() {},
});
// 成功路径的延迟遥测会写真实 store；桩掉。
stubModule('services/gateway/routeLatencyStore', { record() {} });
// 网关单例初始化会拉在线模型目录（网络 + teardown 噪音）；只桩目录列表。
const _actualDynamicFreeModelService = require(SRC('services/dynamicFreeModelService'));
stubModule('services/dynamicFreeModelService', {
  ..._actualDynamicFreeModelService,
  listCatalogModels: async () => [],
});
stubModule('services/concurrencySlots', { acquire: () => () => {} });
stubModule('services/gateway/keySelector', {
  resolveStrategy: () => 'least-used',
  selectCandidate: (cands) => cands[0] || null,
});

// ── 可编程假 apiKeyPool（冷却/额度 lastError/proven 统计全真实现）──────────
// spec: { poolName: { keys:[{keyId,key,endpoint,label}], lastError?, proven? } }
function makeFakePool(spec) {
  const state = new Map();
  for (const [name, cfg] of Object.entries(spec || {})) {
    state.set(
      name,
      (cfg.keys || []).map((k) => ({
        ...k,
        status: 'active',
        backoffLevel: 0,
        cooldownUntil: 0,
        totalRequests: cfg.proven ? 5 : 0,
        totalFailures: cfg.proven ? 1 : 0,
        lastError: cfg.lastError || null,
      }))
    );
  }
  const activeEntries = (name) =>
    (state.get(name) || []).filter((e) => e.status === 'active');
  const marks = [];
  return {
    marks,
    init() {},
    getProviders: () => [...state.keys()],
    hasAvailableKeys: (name) => activeEntries(name).length > 0,
    getPoolStatus: (name) =>
      (state.get(name) || []).map((e) => ({
        keyId: e.keyId,
        keyPreview: e.key,
        label: e.label,
        priority: 0,
        status: e.status,
        cooldownRemaining: 0,
        totalRequests: e.totalRequests,
        totalFailures: e.totalFailures,
        lastError: e.lastError,
      })),
    listAvailableKeys: (name) => activeEntries(name).map((e) => ({ ...e })),
    pickById: (name, keyId) => {
      const e = activeEntries(name).find((x) => x.keyId === keyId);
      return e ? { ...e } : null;
    },
    pick: (name) => {
      const e = activeEntries(name)[0];
      return e ? { ...e } : null;
    },
    markSuccess(keyId) {
      marks.push({ keyId, action: 'markSuccess' });
      for (const entries of state.values()) {
        const e = entries.find((x) => x.keyId === keyId);
        if (e) {
          e.status = 'active';
          e.lastError = null;
        }
      }
    },
    // 与真池同判据：429/403/401 或额度词族 → 指数冷却（本假池封顶 300s）。
    markFailure(keyId, statusCode, errorMsg) {
      marks.push({ keyId, action: 'markFailure', statusCode, errorMsg });
      for (const entries of state.values()) {
        const e = entries.find((x) => x.keyId === keyId);
        if (!e) continue;
        e.totalFailures += 1;
        e.lastError = errorMsg || `HTTP ${statusCode}`;
        const cooldownWorthy =
          [429, 403, 401].includes(statusCode) ||
          /rate.?limit|quota|exceeded|too.?many|overloaded/i.test(errorMsg || '');
        if (cooldownWorthy) {
          e.status = 'cooldown';
          e.cooldownUntil = Date.now() + 300000;
        }
      }
    },
  };
}

// ── 测试夹具：假池 + 网关单例 + 观测面 ────────────────────────────────────
const FIXTURE = {
  fakePool: null,
  calls: [],
  statuses: [],
  fallbacks: [],
  gateway: null,
};

const ENV_KEYS = [
  'GATEWAY_API_POOL_DEFAULT_MODEL_MAP',
  'KHY_API_POOL_CASCADE',
  'GATEWAY_API_POOL_FALLBACK',
  'GATEWAY_PREFERRED_ADAPTER',
  'GATEWAY_PREFERRED_STRICT',
  'GATEWAY_PREFERRED_MODEL',
  'GATEWAY_API_POOL_PROVIDER',
  // [T-059] 随 ENV_KEYS 保存/还原,但每轮由 withEnv 重新钉回临时值(见下)——
  // 绝不能在本函数里被 delete 掉,否则写回路径会解析到用户真实 .env。
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
  // [T-059 批43] 数据家两键同纪律：delete 后不钉回,getDataDir 链就解析到
  // 真实数据家（route_latency.json / events / 指针）。
  'KHY_DATA_HOME',
  'KHY_PROJECT_DATA_HOME',
];

// 注意：必须 await fn() 后再还原——generate() 是异步的,若同步 return promise,
// finally 会在请求在飞时就删掉 env,被测代码读到的已是下一个用例的环境(或空)。
async function withEnv(overrides, fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  // [T-059] 每轮重新钉死临时 .env:租约写回等路径只许碰它。
  process.env.KHY_ENV_FILE = TMP_ENV_FILE;
  process.env.KHY_ENV_SYNC_ROOT = 'false';
  // [T-059 批43] 数据家每轮重新钉死:getDataDir 链只许落临时数据家。
  process.env.KHY_DATA_HOME = TMP_DATA_DIR;
  process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// 每个用例一套全新假池（冷却/lastError/proven 全部重置）。
function installPool(spec) {
  FIXTURE.fakePool = makeFakePool(spec);
  stubModule('services/apiKeyPool', FIXTURE.fakePool);
  return FIXTURE.fakePool;
}

// 驱动一次真实 generate()。opts.adapterImpl 决定每个池的应答（按 apiPoolProvider 分流）。
// 每次调用带唯一 sessionId：网关的请求去重按 (userId, model, prompt, sessionId) 指纹，
// 同一文件内多次驱动同一 prompt 会被去重缓存命中（返回上一条成功应答、根本不碰适配器），
// 那会让「级联顺序」类断言全数落空。唯一 sessionId = 每跳都是新请求。
let _driveSeq = 0;
async function driveGenerate({ model, adapterImpl, generateOptions, gatewaySetup }) {
  _driveSeq += 1;
  const gateway = FIXTURE.gateway || (FIXTURE.gateway = require(SRC('services/gateway/aiGateway')));
  FIXTURE.calls = [];
  FIXTURE.statuses = [];
  FIXTURE.fallbacks = [];
  const mockAdapter = {
    detect: () => true,
    getStatus: () => ({ name: 'API 云端服务', type: 'api', available: true }),
    generate: async (prompt, options) => {
      FIXTURE.calls.push({
        apiPoolProvider: options.apiPoolProvider,
        model: options.model,
        apiKey: options.apiKey,
      });
      return adapterImpl(options);
    },
    listModels: async () => [],
    destroy() {},
  };
  const gw = Object.create(gateway);
  gw._initialized = true;
  gw._adapters = [{ key: 'api', adapter: mockAdapter, priority: 0, enabled: true, available: true }];
  gw._adapterFailures = {};
  gw._adapterLastError = {};
  gw._requestLog = {};
  gw._localAdapters = new Set();
  gw._serializedAdapterKeys = new Set();
  gw._adapterQueue = (key, fn) => fn();
  gw._keyedLimiter = { consume: () => ({ allowed: true }) };
  gw._lastRefreshTime = Date.now();
  gw._enforceRateLimit = async () => {};
  gw._generateWithAdapterIsolation = gateway._generateWithAdapterIsolation.bind(gw);
  gw._getRecentFastFail = () => null;
  gw._clearAdapterFailure = () => {};
  gw._recordAdapterFailure = () => {};
  gw._shouldSerializeAdapter = () => false;
  // 首次用到「未实测」通道时网关会 fire-and-forget 起工具调用能力探测（嵌套 generate），
  // 会让 adapter 调用次数变得不确定；本套件断言的是池级联顺序，桩掉保持确定性。
  gw._maybeBackgroundProbeToolCalling = () => {};
  gw.refreshAdapters = async () => {};
  if (typeof gatewaySetup === 'function') gatewaySetup(gw);
  return gateway.generate.call(gw, PROMPT, {
    model,
    sessionId: `t049-drive-${_driveSeq}`,
    userId: `t049-drive-${_driveSeq}`,
    onChunk: (chunk) => {
      if (chunk && chunk.type === 'status') FIXTURE.statuses.push(String(chunk.text || ''));
    },
    onFallback: (info) => FIXTURE.fallbacks.push(info),
    ...(generateOptions || {}),
  });
}

// 标准池地貌：主池 zen + 两个健康备池（stepfun / zen-chat）+ 一个无默认模型的备池。
const POOL_SPEC_STANDARD = () => ({
  'opencode-zen': {
    keys: [{ keyId: 'zen-1', key: 'public', endpoint: 'https://zen.example/v1', label: 'zen' }],
  },
  'stepfun-step-plan': {
    keys: [{ keyId: 'sf-1', key: 'sk-sf', endpoint: 'https://sf.example/v1', label: 'sf' }],
  },
  'opencode-zen-chat': {
    keys: [{ keyId: 'zc-1', key: 'public', endpoint: 'https://zen.example/v1', label: 'zc' }],
  },
  't049-no-model': {
    keys: [{ keyId: 'nm-1', key: 'sk-nm', endpoint: 'https://nm.example/v1', label: 'nm' }],
  },
});
// 默认模型真源：env GATEWAY_API_POOL_DEFAULT_MODEL_MAP（最高优先级，测试封闭）。
const ENV_DEFAULT_MODEL_MAP = {
  GATEWAY_API_POOL_DEFAULT_MODEL_MAP: JSON.stringify({
    'opencode-zen': 'mimo-v2.6-flash-free',
    'stepfun-step-plan': 'step-5-preview',
    'opencode-zen-chat': 'kimi-k3',
    't049-envfb': 'envfb-model',
    't049-proven': 'proven-model',
    't049-plain': 'plain-model',
  }),
};

// 额度耗尽应答（429 + 额度词族 → 真池同判据会打冷却）。
function quotaFailure() {
  return {
    success: false,
    statusCode: 429,
    error: 'FreeUsageLimitError: 上游免费额度用尽 (quota exceeded)',
    errorType: 'network',
    provider: 'api',
    adapter: 'api',
    attempts: [],
  };
}
function okFrom(pool) {
  return {
    success: true,
    content: `ok from ${pool}`,
    provider: pool,
    adapter: 'api',
    model: null,
    attempts: [],
  };
}

// ══════════════════════════════════════════════════════════════════════════
// ① 池级候选枚举判据（单一真源函数，假池直测）
// ══════════════════════════════════════════════════════════════════════════

test('enumerateUsableApiPools: 死池剔除 / 无 key 跳过 / proven 排前', () => {
  const envelope = require(SRC('services/gateway/cliFailureEnvelope'));
  const pool = makeFakePool({
    // 全 key lastError 落额度词族 → 整池剔除（冷却过期也不推荐）。
    't049-dead': { keys: [{ keyId: 'd1', key: 'k', endpoint: 'e', label: 'd' }], lastError: 'FreeUsageLimitError: quota exceeded' },
    't049-plain': { keys: [{ keyId: 'p1', key: 'k', endpoint: 'e', label: 'p' }] },
    't049-proven': { keys: [{ keyId: 'v1', key: 'k', endpoint: 'e', label: 'v' }], proven: true },
    't049-nokeys': { keys: [] },
  });
  const out = envelope.enumerateUsableApiPools({ pool });
  const keys = out.map((c) => c.key);
  assert.deepStrictEqual(keys, ['t049-proven', 't049-plain'], '死池剔除 + 无 key 跳过 + proven 排前');
  assert.strictEqual(out[0].proven, true);
  assert.strictEqual(out[1].proven, false);
  assert.strictEqual(out[0].kind, 'pool');
});

test('enumerateUsableApiPools: proven 组内稳定（保持 getProviders 原次序）', () => {
  const envelope = require(SRC('services/gateway/cliFailureEnvelope'));
  const pool = makeFakePool({
    't049-a': { keys: [{ keyId: 'a', key: 'k', endpoint: 'e', label: 'a' }], proven: true },
    't049-b': { keys: [{ keyId: 'b', key: 'k', endpoint: 'e', label: 'b' }] },
    't049-c': { keys: [{ keyId: 'c', key: 'k', endpoint: 'e', label: 'c' }], proven: true },
  });
  assert.deepStrictEqual(
    envelope.enumerateUsableApiPools({ pool }).map((c) => c.key),
    ['t049-a', 't049-c', 't049-b']
  );
});

test('enumerateUsableApiPools: 池模块缺函数/抛错 → 空数组（绝不抛）', () => {
  const envelope = require(SRC('services/gateway/cliFailureEnvelope'));
  assert.deepStrictEqual(envelope.enumerateUsableApiPools({ pool: {} }), []);
  assert.deepStrictEqual(envelope.enumerateUsableApiPools({ pool: null }), []);
  const thrower = {
    getProviders: () => {
      throw new Error('boom');
    },
    hasAvailableKeys: () => true,
  };
  assert.deepStrictEqual(enumerateSafe(envelope, thrower), []);
});

function enumerateSafe(envelope, pool) {
  try {
    return envelope.enumerateUsableApiPools({ pool });
  } catch (e) {
    return [`THREW:${e.message}`];
  }
}

// ══════════════════════════════════════════════════════════════════════════
// ② 主池全额度假死 → 落下一可用池 + 该池默认模型（真实 generate 驱动）
// ══════════════════════════════════════════════════════════════════════════

test('首包超时 → 切换下一池供应商，而不是退出整个 api 池', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      generateOptions: { apiPoolProvider: 'opencode-zen' },
      adapterImpl: (o) => {
        if (o.apiPoolProvider === 'opencode-zen') {
          const err = new Error('adapter api first-byte timeout (30000ms)');
          err.errorType = 'first_byte_timeout';
          err.firstByteTimeoutMs = 30000;
          throw err;
        }
        return okFrom(o.apiPoolProvider);
      },
    })
  );
  assert.strictEqual(result.success, true, `首包超时后应继续级联到健康池: ${JSON.stringify(result)}`);
  assert.match(String(result.content), /ok from stepfun-step-plan/);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => c.apiPoolProvider),
    ['opencode-zen', 'stepfun-step-plan']
  );
  assert.strictEqual(result.attempts[0].errorType, 'first_byte_timeout');
});

test('模型级错误（noCascade 预校验）→ 只调一次 api，不换池、不级联', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:not-in-this-pool',
      generateOptions: { apiPoolProvider: 'opencode-zen' },
      adapterImpl: (o) => ({
        success: false,
        content: '模型 not-in-this-pool 不在池 opencode-zen 的模型清单中',
        provider: 'none',
        adapter: 'api',
        model: o.model,
        error: 'not in pool',
        errorType: 'model_not_found',
        statusCode: 400,
        noCascade: true,
        attempts: [
          {
            provider: 'API 云端服务',
            success: false,
            error: 'not in pool',
            errorType: 'model_not_found',
          },
        ],
      }),
    })
  );
  assert.equal(result.success, false);
  assert.equal(result.errorType, 'model_not_found');
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => c.apiPoolProvider),
    ['opencode-zen'],
    '预校验失败不得换池/换 Provider'
  );
});

test('模型级错误（无 noCascade）→ 池循环也不复用同一把 key/不换池', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      generateOptions: { apiPoolProvider: 'opencode-zen' },
      adapterImpl: (o) => ({
        success: false,
        content: 'model not found',
        provider: 'none',
        adapter: 'api',
        model: o.model,
        error: 'model not found',
        errorType: 'model_not_found',
        statusCode: 404,
        attempts: [
          {
            provider: 'API 云端服务',
            success: false,
            error: 'model not found',
            errorType: 'model_not_found',
          },
        ],
      }),
    })
  );
  assert.equal(result.success, false);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => c.apiPoolProvider),
    ['opencode-zen'],
    '确定性模型错误不得换池重试'
  );
});

test('small 任务启动刷新不阻塞首个 adapter attempt', async () => {
  installPool(POOL_SPEC_STANDARD());
  let refreshStarted = false;
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      generateOptions: { taskScale: 'small' },
      gatewaySetup: (gw) => {
        gw._lastRefreshTime = 0;
        gw.refreshAdapters = async () => {
          refreshStarted = true;
          await new Promise(() => {});
        };
      },
      adapterImpl: (o) => okFrom(o.apiPoolProvider),
    })
  );
  assert.strictEqual(refreshStarted, true, '后台刷新必须已启动');
  assert.strictEqual(result.success, true, '请求不得等待全量通道刷新');
});

test('主池额度耗尽 → 请求内落下一可用池并用该池默认模型', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      adapterImpl: (o) => (o.apiPoolProvider === 'opencode-zen' ? quotaFailure() : okFrom(o.apiPoolProvider)),
    })
  );
  assert.strictEqual(result.success, true, '级联应救回请求');
  assert.match(String(result.content), /ok from stepfun-step-plan/);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]),
    [
      ['opencode-zen', 'api:opencode-zen:mimo-v2.6-flash-free'],
      ['stepfun-step-plan', 'api:stepfun-step-plan:step-5-preview'],
    ],
    '第二跳必须用下一可用池 + 该池默认模型'
  );
  assert.strictEqual(FIXTURE.calls[1].apiKey, 'sk-sf', '第二跳用备池自己的 key');
});

test('换池播报：emitStatus 带池名与默认模型，onFallback 带 fromPool/nextPool', async () => {
  installPool(POOL_SPEC_STANDARD());
  await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      adapterImpl: (o) => (o.apiPoolProvider === 'opencode-zen' ? quotaFailure() : okFrom(o.apiPoolProvider)),
    })
  );
  assert.ok(
    FIXTURE.statuses.some((s) =>
      s.includes('切换密钥池: opencode-zen → stepfun-step-plan（默认模型 step-5-preview）')
    ),
    `TUI 状态行必须看得见在换池，实际: ${JSON.stringify(FIXTURE.statuses)}`
  );
  assert.strictEqual(FIXTURE.fallbacks.length, 1, '换池应触发一次 onFallback');
  const fb = FIXTURE.fallbacks[0];
  assert.strictEqual(fb.fromPool, 'opencode-zen');
  assert.strictEqual(fb.nextPool, 'stepfun-step-plan');
  assert.match(fb.nextAdapter, /stepfun-step-plan/);
  assert.strictEqual(fb.failedErrorType, 'pool_exhausted');
});

test('无默认模型的池跳过（构造不出合法 api:<pool>:<model> 串）', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      // 除主池外全部失败 → 每个有默认模型的备池各撞一次；无默认模型的池不应被尝试。
      adapterImpl: (o) => (o.apiPoolProvider === 'opencode-zen' ? quotaFailure() : quotaFailure()),
    })
  );
  assert.strictEqual(result.success, false);
  const tried = FIXTURE.calls.map((c) => c.apiPoolProvider);
  assert.deepStrictEqual(tried, ['opencode-zen', 'stepfun-step-plan', 'opencode-zen-chat']);
  assert.ok(!tried.includes('t049-no-model'), '无默认模型的池不应进候选');
});

test('信封清单与路由候选同源：同输入同输出（治两面声明）', async () => {
  const envelope = require(SRC('services/gateway/cliFailureEnvelope'));
  // 池名全部用 t049- 前缀：真实 custom_providers.json 里没有这些 key，
  // 信封显示名回落 poolKey，断言不依赖本机登记表内容（CI 封闭）。
  installPool({
    't049-primary': { keys: [{ keyId: 'p-1', key: 'public', endpoint: 'https://zen.example/v1', label: 'p' }] },
    't049-next': { keys: [{ keyId: 'n-1', key: 'sk-n', endpoint: 'https://n.example/v1', label: 'n' }] },
    't049-next2': { keys: [{ keyId: 'n2-1', key: 'sk-n2', endpoint: 'https://n2.example/v1', label: 'n2' }] },
    't049-nomodel': { keys: [{ keyId: 'nm-1', key: 'sk-nm', endpoint: 'https://nm.example/v1', label: 'nm' }] },
  });
  const envMap = {
    GATEWAY_API_POOL_DEFAULT_MODEL_MAP: JSON.stringify({
      't049-primary': 'primary-model',
      't049-next': 'next-model',
      't049-next2': 'next2-model',
    }),
  };
  // 驱动前取信封枚举快照（假池全新态）——请求内 markFailure 会把主池 key 打冷却，
  // 事后再枚举就看不到主池了；同源比较必须同一状态截面。
  const listedBefore = envelope.enumerateUsableApiPools({ pool: FIXTURE.fakePool }).map((c) => c.key);
  assert.deepStrictEqual(listedBefore, ['t049-primary', 't049-next', 't049-next2', 't049-nomodel']);
  await withEnv(envMap, () =>
    driveGenerate({
      model: 'api:t049-primary:primary-model',
      adapterImpl: () => quotaFailure(),
    })
  );
  // 路由侧真实尝试序列。
  const routingTried = FIXTURE.calls.map((c) => c.apiPoolProvider);
  assert.deepStrictEqual(routingTried, ['t049-primary', 't049-next', 't049-next2']);
  // 同源断言：信封枚举（含主池）⊇ 路由尝试；路由候选 = 信封枚举按「有默认模型」过滤
  // 且去掉主池的投影——同一个函数、同一输入，路由与信封不可能再说两样话。
  for (const p of routingTried) assert.ok(listedBefore.includes(p), `信封列出但路由没试: ${p}`);
  assert.deepStrictEqual(
    listedBefore.filter((k) => k !== 't049-primary' && k !== 't049-nomodel'),
    routingTried.slice(1),
    '路由候选必须是信封清单的投影（同源）'
  );
  // 信封的「可用通道」行只从同一枚举取数：注入的就是枚举快照，输出必须是它的
  // 有序前 3（_paidChannelNames 既有截断），顺序一致即同源。
  const names = envelope._paidChannelNames({
    injected: {
      poolProviders: listedBefore.map((k) => ({ key: k, name: k, hasKeys: true, provenOk: false })),
      adapters: [],
    },
    quotaAdapter: 't049-primary',
    quotaText: 'FreeUsageLimitError: quota exceeded',
  });
  assert.deepStrictEqual(names, listedBefore.slice(0, 3));
});

// ══════════════════════════════════════════════════════════════════════════
// ③ strict / userPinned 不让步（T-005 fail-fast 语义不动）
// ══════════════════════════════════════════════════════════════════════════

test('strict 钉选请求不换池：只试主池，失败信息仍写清', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      adapterImpl: () => quotaFailure(),
      generateOptions: { preferredAdapter: 'api', preferredStrict: true },
    })
  );
  assert.strictEqual(result.success, false);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => c.apiPoolProvider),
    ['opencode-zen'],
    'strict 请求绝不擅自换池（T-005）'
  );
  assert.ok(
    !FIXTURE.statuses.some((s) => s.includes('切换密钥池')),
    'strict 请求不应出现换池播报'
  );
  assert.strictEqual(FIXTURE.fallbacks.length, 0, 'strict 请求不走级联播报');
  // 失败信息写清：内容含真实失败原因（信封侧另有「可用通道 + /model」建议，T-027）。
  assert.match(String(result.content), /失败|额度|429/);
});

test('userPinned 请求不换池：只试主池', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      adapterImpl: () => quotaFailure(),
      generateOptions: { preferredAdapter: 'api', userPinnedAdapter: true },
    })
  );
  assert.strictEqual(result.success, false);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => c.apiPoolProvider),
    ['opencode-zen'],
    '用户显式钉选的渠道内重试，不擅自换池'
  );
  assert.ok(!FIXTURE.statuses.some((s) => s.includes('切换密钥池')));
});

test('env 钉选 + GATEWAY_PREFERRED_STRICT=true 同样不换池', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(
    { ...ENV_DEFAULT_MODEL_MAP, GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_STRICT: 'true' },
    () =>
      driveGenerate({
        model: 'api:opencode-zen:mimo-v2.6-flash-free',
        adapterImpl: () => quotaFailure(),
      })
  );
  assert.strictEqual(result.success, false);
  assert.deepStrictEqual(FIXTURE.calls.map((c) => c.apiPoolProvider), ['opencode-zen']);
});

// ══════════════════════════════════════════════════════════════════════════
// ④ 门控 KHY_API_POOL_CASCADE：默认开；显式 0/false/off/no → 逐字节回退
// ══════════════════════════════════════════════════════════════════════════

// 门控关时的金帧：候选清单、播报文本、onFallback 载荷键集全部回到今日形态。
async function driveWithGate(gateValue) {
  installPool(POOL_SPEC_STANDARD());
  return withEnv({ ...ENV_DEFAULT_MODEL_MAP, KHY_API_POOL_CASCADE: gateValue }, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      adapterImpl: (o) => (o.apiPoolProvider === 'opencode-zen' ? quotaFailure() : okFrom(o.apiPoolProvider)),
    })
  );
}

for (const off of ['0', 'false', 'off', 'no']) {
  test(`门控 KHY_API_POOL_CASCADE=${off} → 逐字节回退今日单池行为（金帧）`, async () => {
    const result = await driveWithGate(off);
    // 金帧 1：候选清单 = 单主池（适配器只被呼叫一次，请求失败）。
    assert.strictEqual(result.success, false);
    assert.deepStrictEqual(FIXTURE.calls.map((c) => c.apiPoolProvider), ['opencode-zen']);
    // 金帧 2：无换池播报；耗尽播报文本与今日逐字节一致（唯一适配器 → 无「→ 下一通道」）。
    assert.ok(!FIXTURE.statuses.some((s) => s.includes('切换密钥池')));
    assert.ok(
      FIXTURE.statuses.some((s) => s === '密钥池耗尽，切换通道: API 云端服务'),
      `耗尽播报应逐字节回退，实际: ${JSON.stringify(FIXTURE.statuses)}`
    );
    // 金帧 3：onFallback 载荷键集与今日一致（无 failedPools / 无池名）。
    assert.strictEqual(FIXTURE.fallbacks.length, 1);
    assert.deepStrictEqual(FIXTURE.fallbacks[0], {
      failedAdapter: 'API 云端服务',
      failedError: 'all pool keys exhausted',
      failedErrorType: 'pool_exhausted',
      nextAdapter: null,
    });
  });
}

test('门控缺省（undefined）→ 默认开：级联生效', async () => {
  const result = await driveWithGate(undefined);
  assert.strictEqual(result.success, true);
  assert.match(String(result.content), /ok from stepfun-step-plan/);
});

test('门控显式开（1/true）→ 级联生效', async () => {
  for (const on of ['1', 'true']) {
    const result = await driveWithGate(on);
    assert.strictEqual(result.success, true, `KHY_API_POOL_CASCADE=${on} 应开`);
    assert.match(String(result.content), /ok from stepfun-step-plan/);
  }
});

test('门控开时 env fallback 仍在级联池之前，且其切换保持静默（legacy 区间）', async () => {
  installPool({
    ...POOL_SPEC_STANDARD(),
    't049-envfb': {
      keys: [{ keyId: 'fb-1', key: 'sk-fb', endpoint: 'https://fb.example/v1', label: 'fb' }],
    },
  });
  const result = await withEnv(
    {
      ...ENV_DEFAULT_MODEL_MAP,
      GATEWAY_API_POOL_FALLBACK: 'opencode-zen:t049-envfb',
    },
    () =>
      driveGenerate({
        model: 'api:opencode-zen:mimo-v2.6-flash-free',
        adapterImpl: () => quotaFailure(),
      })
  );
  assert.strictEqual(result.success, false);
  // 顺序：主池 → env fallback（legacy 区间， silent）→ 级联池（播报）。
  assert.deepStrictEqual(FIXTURE.calls.map((c) => c.apiPoolProvider), [
    'opencode-zen',
    't049-envfb',
    'stepfun-step-plan',
    'opencode-zen-chat',
  ]);
  assert.strictEqual(FIXTURE.calls[1].model, 'api:t049-envfb:envfb-model', 'env fallback 仍用其默认模型');
  const switchLines = FIXTURE.statuses.filter((s) => s.includes('切换密钥池'));
  assert.strictEqual(switchLines.length, 2, '两次级联池切换各播一次；env fallback 切换保持静默');
  assert.ok(switchLines[0].includes('t049-envfb → stepfun-step-plan'), switchLines[0]);
  assert.ok(switchLines[1].includes('stepfun-step-plan → opencode-zen-chat'), switchLines[1]);
});

// ══════════════════════════════════════════════════════════════════════════
// ⑤ proven 排序在路由侧生效（有成功史的池排前）
// ══════════════════════════════════════════════════════════════════════════

test('级联候选 proven 排前（有成功史的池先试）', async () => {
  installPool({
    'opencode-zen': {
      keys: [{ keyId: 'zen-1', key: 'public', endpoint: 'https://zen.example/v1', label: 'zen' }],
    },
    // getProviders 次序里 plain 在前、proven 在后；枚举必须把 proven 提前。
    't049-plain': { keys: [{ keyId: 'pl-1', key: 'k', endpoint: 'e', label: 'pl' }] },
    't049-proven': { keys: [{ keyId: 'pv-1', key: 'k', endpoint: 'e', label: 'pv' }], proven: true },
  });
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      adapterImpl: (o) => (o.apiPoolProvider === 'opencode-zen' ? quotaFailure() : okFrom(o.apiPoolProvider)),
    })
  );
  assert.strictEqual(result.success, true);
  assert.strictEqual(FIXTURE.calls[1].apiPoolProvider, 't049-proven', 'proven 池应排前');
  assert.match(String(result.content), /ok from t049-proven/);
});

// ══════════════════════════════════════════════════════════════════════════
// ⑥ apiAdapter 单 provider 隔离门控（buildOverriddenService:463-471）
// ══════════════════════════════════════════════════════════════════════════

// 捕获 buildOverriddenService 构造出的 service 实例（桩掉 generateResponse，
// 只观测 providers 地貌与 provider 入参），用后即还。
async function captureOverriddenService(envOverrides, responseOverride) {
  const MultiFreeService = require(SRC('services/multiFreeService'));
  const apiAdapter = require(SRC('services/gateway/adapters/apiAdapter'));
  const original = MultiFreeService.prototype.generateResponse;
  let captured = null;
  MultiFreeService.prototype.generateResponse = async function capture(prompt, opts) {
    captured = { providers: this.providers, provider: opts.provider, model: opts.model };
    return responseOverride || { success: true, content: 'stubbed', provider: opts.provider, attempts: [] };
  };
  const savedZhipu = process.env.ZHIPU_API_KEY;
  process.env.ZHIPU_API_KEY = 'zk-test-foreign'; // 让 zhipu 模板带 key 启用（“外国 provider”）
  try {
    const res = await apiAdapter.generate('hello', {
      apiPoolProvider: 't049-pool',
      apiKey: 'sk-pool-key',
      apiEndpoint: 'https://pool.example/v1',
      model: 'api:t049-pool:pool-model',
      ...(envOverrides || {}),
    });
    return { res, captured };
  } finally {
    MultiFreeService.prototype.generateResponse = original;
    if (savedZhipu === undefined) delete process.env.ZHIPU_API_KEY;
    else process.env.ZHIPU_API_KEY = savedZhipu;
  }
}

test('apiAdapter 门控关 → 其余 provider 一律 enabled:false（逐字节回退今日隔离）', async () => {
  const { captured } = await withEnv({ KHY_API_POOL_CASCADE: '0' }, () => captureOverriddenService());
  assert.ok(captured, 'generateResponse 应被调用');
  assert.strictEqual(captured.provider, 'openai', '池走 openai 兼容线');
  assert.strictEqual(captured.providers.openai.enabled, true);
  assert.strictEqual(captured.providers.openai.apiKey, 'sk-pool-key', '池 key 注入到目标 provider');
  assert.strictEqual(captured.providers.zhipu.enabled, false, '门关：外国 provider 被无差别关停');
});

test('apiAdapter 门控开 → 不再无差别关停其余 provider（请求内兜底有池可落）', async () => {
  const { captured } = await withEnv({}, () => captureOverriddenService());
  assert.ok(captured, 'generateResponse 应被调用');
  assert.strictEqual(captured.providers.openai.enabled, true);
  assert.strictEqual(captured.providers.openai.apiKey, 'sk-pool-key', '池 key 仍只注入目标 provider');
  assert.strictEqual(captured.providers.zhipu.enabled, true, '门开：外国 provider 保留本来面目');
})

test('apiAdapter 硬钉选 → 即使全局门开也关闭其余 provider', async () => {
  for (const pins of [
    { userPinnedAdapter: true },
    { preferredAdapter: 'api', strictPreferred: true },
  ]) {
    const { captured } = await withEnv({}, () => captureOverriddenService(pins));
    assert.ok(captured, 'generateResponse 应被调用');
    assert.strictEqual(captured.providers.openai.enabled, true);
    assert.strictEqual(captured.providers.zhipu.enabled, false, '用户钉选的渠道不许内部换 provider');
  }
})

test('apiAdapter 同 provider 成功 → 目标池记成功（显示名不误判）', async () => {
  const pool = installPool({
    't049-pool': { keys: [{ keyId: 'pool-1', key: 'sk-pool', endpoint: 'https://pool.example/v1' }] },
  });
  await withEnv({}, () => captureOverriddenService({ apiKey: undefined, apiEndpoint: undefined }, {
    success: true,
    content: 'ok',
    provider: 'OpenAI',
    attempts: [],
  }));
  assert.deepEqual(pool.marks, [{ keyId: 'pool-1', action: 'markSuccess' }]);
})

test('apiAdapter 跨 provider 成功 → 不许把目标池误记为健康', async () => {
  const pool = installPool({
    't049-pool': { keys: [{ keyId: 'pool-1', key: 'sk-pool', endpoint: 'https://pool.example/v1' }] },
  });
  const { res } = await withEnv({}, () => captureOverriddenService({}, {
    success: true,
    content: 'ok from foreign',
    provider: '智谱AI',
    attempts: [],
  }));
  assert.strictEqual(res.success, true);
  assert.deepEqual(pool.marks, [], '别的 provider 答成不能证明原池 key 可用');
});

// ══════════════════════════════════════════════════════════════════════════
// ⑦ multiFreeService 请求内跨 provider 兜底（:989-1031）
// ══════════════════════════════════════════════════════════════════════════

function makeServiceWithTwoProviders() {
  const MultiFreeService = require(SRC('services/multiFreeService'));
  const svc = new MultiFreeService();
  svc.providers = {
    openai: {
      name: 'openai',
      apiKey: 'sk-pool',
      enabled: true,
      model: 'pool-model',
      priority: 5,
      supportsVision: true,
    },
    zhipu: {
      name: 'zhipu',
      apiKey: 'zk-foreign',
      enabled: true,
      model: 'foreign-model',
      priority: 1,
      supportsVision: false,
    },
  };
  return svc;
}

test('multiFreeService 门控开 → 主 provider 失败后按 priority 落下一启用 provider', async () => {
  const svc = makeServiceWithTwoProviders();
  const called = [];
  svc.callProvider = async (provider) => {
    called.push(provider.key);
    if (provider.key === 'openai') {
      throw new Error('pool key dead: quota exceeded');
    }
    return { content: `ok-${provider.key}` };
  };
  const result = await withEnv({}, () =>
    svc.generateResponse('hello', { provider: 'openai', model: 'pool-model' })
  );
  assert.deepStrictEqual(called, ['openai', 'zhipu'], '主 provider 先试，失败后落下一启用 provider');
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.content, 'ok-zhipu');
  assert.strictEqual(result.provider, 'zhipu', '如实记录实际应答者（诚实边界）');
});

test('multiFreeService 门控开 + requestedModel → 主 provider 仍钉在首位', async () => {
  const svc = makeServiceWithTwoProviders();
  // 让外国 provider 的模型匹配分更高（3 > 主 provider 的 0），检验钉位不被匹配分挤掉。
  svc.providers.zhipu.model = 'pool-model';
  const called = [];
  svc.callProvider = async (provider) => {
    called.push(provider.key);
    throw new Error('dead');
  };
  await withEnv({}, () =>
    svc.generateResponse('hello', { provider: 'openai', model: 'pool-model' })
  );
  assert.deepStrictEqual(called, ['openai', 'zhipu'], '主 provider 必须第一个被尝试');
});

test('multiFreeService 门控关 → 只留主 provider，失败即整体失败（逐字节回退）', async () => {
  const svc = makeServiceWithTwoProviders();
  const called = [];
  svc.callProvider = async (provider) => {
    called.push(provider.key);
    throw new Error('pool key dead: quota exceeded');
  };
  const result = await withEnv({ KHY_API_POOL_CASCADE: '0' }, () =>
    svc.generateResponse('hello', { provider: 'openai', model: 'pool-model' })
  );
  assert.deepStrictEqual(called, ['openai'], '门关：外国 provider 不进候选');
  assert.strictEqual(result.success, false);
});

test('aiMessageBuilder 把桌面硬钉选契约完整送到 gateway.generate', async () => {
  const builder = require(SRC('cli/aiMessageBuilder'));
  let forwarded = null;
  builder.setAiMessageBuilderDeps({
    getGateway: () => ({
      isInitialized: () => true,
      generate: async (_prompt, options) => {
        forwarded = options;
        return { success: true, content: 'ok' };
      },
    }),
    _resolveLocalPreferredMaxTokens: (maxTokens) => ({ maxTokens, capped: false }),
    _isLocalThinkingModel: () => false,
    _registerActiveGatewayRequest: () => 'pin-forwarding',
    _unregisterActiveGatewayRequest: () => {},
  });
  const pins = {
    preferredAdapter: 'api',
    preferredModel: 'api:agnes:agnes-2.0-flash',
    strictPreferred: true,
    userPinnedAdapter: true,
    _pinSource: 'caller',
  };
  const result = await builder._gatewayGenerate('hello', 'system', [], 'hello', pins, {
    maxTokens: 128,
    thinking: false,
  });
  assert.strictEqual(result.success, true);
  for (const [field, value] of Object.entries(pins)) {
    assert.strictEqual(forwarded[field], value, `gateway 未收到 ${field}`);
  }
});

// ══════════════════════════════════════════════════════════════════════════
// ⑧ 桌面/Env 钉模型不得被 auto 静默替换（2026-12-15）
// 病灶：preferredAdapter=auto + 裸 preferredModel 时，_autoSelectModelCore 走
// priority_order 返回 model:null，用户选的模型被换成渠道默认模型；界面上下文
// 仍显示所选模型，实际应答来自另一个模型（实测 muse-ember-1.1-free →
// commandcode:deepseek/deepseek-v4.1-flash）。
// ══════════════════════════════════════════════════════════════════════════

test('auto + 裸 preferredModel → 原样交给 api，不落 priority_order 默认模型', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: undefined,
      generateOptions: {
        preferredAdapter: 'auto',
        preferredModel: 'muse-ember-1.1-free',
        strictPreferred: true,
        userPinnedAdapter: true,
        _pinSource: 'caller',
      },
      adapterImpl: (o) => okFrom(o.apiPoolProvider || 'api'),
    })
  );
  assert.strictEqual(result.success, true, JSON.stringify(result));
  assert.ok(FIXTURE.calls.length > 0, '应至少调用一次 api 适配器');
  assert.strictEqual(
    FIXTURE.calls[0].model,
    'muse-ember-1.1-free',
    '钉选模型必须原样发给 api，不能被渠道默认模型替换'
  );
});

test('preferredAdapter 是池名（opencode-zen）→ 映射为 api + apiPoolProvider，模型不丢', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: undefined,
      generateOptions: {
        preferredAdapter: 'opencode-zen',
        preferredModel: 'muse-ember-1.1-free',
        strictPreferred: true,
        userPinnedAdapter: true,
        _pinSource: 'caller',
      },
      adapterImpl: (o) => okFrom(o.apiPoolProvider || 'api'),
    })
  );
  assert.strictEqual(result.success, true, JSON.stringify(result));
  assert.strictEqual(FIXTURE.calls[0].apiPoolProvider, 'opencode-zen', '池名应映射为 apiPoolProvider');
  assert.strictEqual(FIXTURE.calls[0].model, 'muse-ember-1.1-free', '模型名不得被替换');
});

test('auto + 带池前缀的 preferredModel → 池前缀保留', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: undefined,
      generateOptions: {
        preferredAdapter: 'auto',
        preferredModel: 'api:opencode-zen:muse-ember-1.1-free',
        strictPreferred: true,
        userPinnedAdapter: true,
        _pinSource: 'caller',
      },
      adapterImpl: (o) => okFrom(o.apiPoolProvider || 'api'),
    })
  );
  assert.strictEqual(result.success, true, JSON.stringify(result));
  assert.match(String(FIXTURE.calls[0].model), /opencode-zen:muse-ember-1\.1-free/);
});

// ══════════════════════════════════════════════════════════════════════════
// ⑨ 非 auto 钉选具体模型：实际应答模型必须与所选一致（2026-12-16）
// 病灶：钉选模型失败后，池回退/env fallback 把模型换成后备池默认模型 → 前端显示
// 所选模型、实际由另一模型应答。仅 Auto 允许自动换模型。
// ══════════════════════════════════════════════════════════════════════════

test('钉选具体模型 + env 池后备：不跨池换模型，失败即报错', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(
    { ...ENV_DEFAULT_MODEL_MAP, GATEWAY_API_POOL_FALLBACK: 'opencode-zen:stepfun-step-plan' },
    () =>
      driveGenerate({
        model: 'api:opencode-zen:mimo-v2.6-flash-free',
        adapterImpl: () => quotaFailure(),
        generateOptions: {
          preferredAdapter: 'api',
          preferredModel: 'api:opencode-zen:mimo-v2.6-flash-free',
          strictPreferred: true,
          userPinnedAdapter: true,
          _pinSource: 'caller',
        },
      })
  );
  assert.strictEqual(result.success, false, '钉选模型不得静默改由后备池默认模型应答');
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]),
    [['opencode-zen', 'api:opencode-zen:mimo-v2.6-flash-free']],
    '只留在所选池与所选模型'
  );
});

test('Auto 选择仍允许池级联换模型', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv({ ...ENV_DEFAULT_MODEL_MAP, GATEWAY_PREFERRED_ADAPTER: 'auto' }, () =>
    driveGenerate({
      model: 'api:opencode-zen:mimo-v2.6-flash-free',
      adapterImpl: (o) => (o.apiPoolProvider === 'opencode-zen' ? quotaFailure() : okFrom(o.apiPoolProvider)),
      generateOptions: { preferredAdapter: 'auto', preferredModel: undefined },
    })
  );
  assert.strictEqual(result.success, true, 'Auto 应允许自动切换');
  assert.ok(FIXTURE.calls.length >= 2, 'Auto 应级联到下一池');
});

test('env 钉选具体模型 + STRICT=false：不跨池换模型，失败即报错', async () => {
  installPool(POOL_SPEC_STANDARD());
  const result = await withEnv(
    {
      ...ENV_DEFAULT_MODEL_MAP,
      GATEWAY_PREFERRED_MODEL: 'api:opencode-zen:mimo-v2.6-flash-free',
    },
    () =>
      driveGenerate({
        model: undefined,
        adapterImpl: () => quotaFailure(),
        generateOptions: {
          preferredAdapter: 'api',
          preferredModel: 'api:opencode-zen:mimo-v2.6-flash-free',
          preferredStrict: false,
          _pinSource: 'env',
        },
      })
  );
  assert.strictEqual(result.success, false, '非 auto 钉选失败必须诚实报错');
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]),
    [['opencode-zen', 'api:opencode-zen:mimo-v2.6-flash-free']],
    '不得换池到后备 provider 的默认模型'
  );
});

test('apiAdapter 具体 preferredModel 钉选 + STRICT=false → 关闭其余 provider', async () => {
  const { captured } = await withEnv({}, () =>
    captureOverriddenService({
      preferredAdapter: 'api',
      preferredModel: 'api:t049-pool:pool-model',
      preferredStrict: false,
    })
  );
  assert.ok(captured, 'generateResponse 应被调用');
  assert.strictEqual(captured.providers.openai.enabled, true);
  assert.strictEqual(captured.providers.zhipu.enabled, false, '具体模型钉选不许内部换 provider');
});
