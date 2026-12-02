'use strict';

/**
 * t056ModelStringLeak.test.js — [T-056] 模型串漏上游：复现案 + 全链堵漏验收（node:test 主方言）。
 *
 * 病灶（2026-11-23 用户实测 + 我方当日直探定论）：
 *   .env 钉 `GATEWAY_PREFERRED_MODEL=api:stepfun-step-plan:step-5-preview`，TUI 显示
 *   `step-5-preview [上游:阶跃星辰 Step Plan] ✓ 当前 [可用]`，请求却失败：
 *   「目标模型 api:stepfun-step-plan:step-5-preview 在该通道不存在或未启用
 *   （上游返回 404 / model_not_found）」。
 *   直探基线：对 `https://api.stepfun.com/step_plan/v1/chat/completions` 用该池 key 发
 *   最小请求 —— 模型名 `step-5-preview`（裸）→ 200 OK；模型名
 *   `api:stepfun-step-plan:step-5-preview`（三段式 composite）→ 404 model_invalid。
 *   **模型完全可用，是网关把三段式串漏给了上游。**
 *
 * 已坐实漏点（T-049 池级级联换池处）：`aiGatewayGenerateMethod.js` 换池时
 * `fbDefaultModel = _defaultModelForApiPoolProvider(poolProvider)` 取不到（cc-switch 等池
 * gateway status 显示「—」）→ 模型串不重切，旧 composite 复用到新池端点 → 404。
 *
 * 本套件锁死第三十一批的四项期望：
 *   ① 复现案先行：env fallback 池无默认模型时，旧 composite 不得复用给新池（先红后绿）；
 *   ② 硬标准：任何情况下到达上游 HTTP body 的 model 字段必须是裸模型名 —— composite
 *      只允许存在于网关内部路由解析层（级联换池 / 主池首试 / env fallback /
 *      multiFreeService 直连，四路各钉）；
 *   ③ 换池模型重切：fbDefaultModel 取不到时，从该池登记数据里选一个它真实拥有的模型
 *      （同一模型已登记 → 沿用；否则登记清单首个；都没有 → 跳过该池并如实播报），
 *      绝不把不是这个池的模型发给这个池；
 *   ④ 诊断说人话：model_not_found 必须点名具体池/端点 + 模型串，并列「可换」候选
 *      （数据从池登记来，零编造）。
 *
 * 手法：require.cache 注入桩（替代 jest.mock）驱动**真实** generate()——桩只覆盖外围 IO，
 * 被测的池候选构造、换池重切、播报全是生产代码路径（与 apiPoolCascade.test.js 同手法）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BE = path.resolve(__dirname, '..', '..');
const SRC = (rel) => path.join(BE, 'src', rel);

// ── [T-059] 测试卫生隔离：本套件驱动真实 generate()，其租约自愈写回路径
// （aiGatewayGenerateMethod.js → gatewayEnvFile.writeEnvPatch）在 KHY_ENV_FILE
// 未钉时会落到用户真实 .env（批31 铁证：跑本套件把 GATEWAY_PREFERRED_ADAPTER
// 从 api 改成 auto）。手法同 t057EnvPinWriteGuard.test.js：KHY_ENV_FILE 钉临时
// 文件 + KHY_ENV_SYNC_ROOT=false 断 repo 镜像。resolveEnvPaths 是**写时解析**，
// 故模块加载后再钉也有效；withEnv 每轮重新钉死，finally 还原现场。
const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 't056-env-'));
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env');
fs.writeFileSync(
  TMP_ENV_FILE,
  '# t056 fixture — 临时 .env（T-059 隔离，绝不触碰用户真实 .env）\n' +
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
const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 't056-data-'));
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

// 真实感提示词：>220 字符 → 常规任务档（attempt 预算 6），让多池级联不被
// small-task 预算（3）提前掐断——测的正是换池顺序本身，不是预算截断。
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
  generateTraceId: () => 'trace-t056',
});
stubModule('services/usageTracker', { usageTracker: { record() {} } });
stubModule('services/contextWindowGuard', {
  evaluateGuard: () => ({ passed: true }),
  formatWarning: () => '',
});
stubModule('services/aiMonitor', {
  startTrace: () => 'trace-t056-1',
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
stubModule('services/gateway/modelCuration', { getAdapterOverride: () => null });
stubModule('services/gateway/cacheEconomyStore', {
  getVerdict: () => 'insufficient_data',
  record() {},
});
stubModule('services/gateway/routeLatencyStore', { record() {} });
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

// [T-056] custom_providers.json 登记表桩：t056-reg 有模型清单但无默认模型
// （复现「无默认模型但有登记模型」的换池分支）。listProviders 供枚举/名称映射。
const REGISTRY_STUB = {
  listProviders: () => [
    { poolKey: 't056-reg', name: 'T056 Reg Pool', models: ['reg-model-a', 'reg-model-b'] },
  ],
  getProvider: (poolKey) =>
    REGISTRY_STUB.listProviders().find((p) => p.poolKey === poolKey) || null,
};
stubModule('services/customProviderRegistry', REGISTRY_STUB);

// ── 可编程假 apiKeyPool ───────────────────────────────────────────────────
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
  const activeEntries = (name) => (state.get(name) || []).filter((e) => e.status === 'active');
  return {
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
      for (const entries of state.values()) {
        const e = entries.find((x) => x.keyId === keyId);
        if (e) {
          e.status = 'active';
          e.lastError = null;
        }
      }
    },
    markFailure(keyId, statusCode, errorMsg) {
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

// ── 测试夹具 ──────────────────────────────────────────────────────────────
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
  // 池内换 key 重试次数钉 1:测的是换池顺序,不是同池 key 轮换(404 不冷却 key,
  // 默认 5 次会把同池重试灌进 calls 序列)。
  'GATEWAY_POOL_MAX_RETRIES',
  // [T-059] 随 ENV_KEYS 保存/还原,但每轮由 withEnv 重新钉回临时值(见下)——
  // 绝不能在本函数里被 delete 掉,否则写回路径会解析到用户真实 .env。
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
  // [T-059 批43] 数据家两键同纪律：delete 后不钉回,getDataDir 链就解析到
  // 真实数据家（route_latency.json / events / 指针）。
  'KHY_DATA_HOME',
  'KHY_PROJECT_DATA_HOME',
];

// 注意：必须 await fn() 后再还原——generate() 是异步的。
async function withEnv(overrides, fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  // [T-059] 每轮重新钉死临时 .env:租约写回 / picker 持久化等路径只许碰它。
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

function installPool(spec) {
  FIXTURE.fakePool = makeFakePool(spec);
  stubModule('services/apiKeyPool', FIXTURE.fakePool);
  return FIXTURE.fakePool;
}

let _driveSeq = 0;
async function driveGenerate({ model, adapterImpl, generateOptions }) {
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
        apiEndpoint: options.apiEndpoint,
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
  gw._maybeBackgroundProbeToolCalling = () => {};
  gw.refreshAdapters = async () => {};
  return gateway.generate.call(gw, PROMPT, {
    model,
    sessionId: `t056-drive-${_driveSeq}`,
    userId: `t056-drive-${_driveSeq}`,
    onChunk: (chunk) => {
      if (chunk && chunk.type === 'status') FIXTURE.statuses.push(String(chunk.text || ''));
    },
    onFallback: (info) => FIXTURE.fallbacks.push(info),
    ...(generateOptions || {}),
  });
}

// 主池模型不存在应答（404 model_not_found，复现案的触发器）。
function notFoundFailure(model) {
  return {
    success: false,
    statusCode: 404,
    error: `The model "${model}" does not exist or you do not have access to it`,
    errorType: 'model_not_found',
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

// 池地貌：主池（有默认模型）+ env fallback 无默认模型池 + env fallback 有登记模型池。
// t056-nomodel：既无默认模型也无登记清单 → 修复后应被跳过（复现案）。
// t056-reg：无默认模型但登记表有 ['reg-model-a','reg-model-b'] → 修复后应重切。
function poolSpec() {
  return {
    't056-main': {
      keys: [{ keyId: 'm-1', key: 'sk-main', endpoint: 'https://main.example/v1', label: 'main' }],
    },
    't056-nomodel': {
      keys: [{ keyId: 'nm-1', key: 'sk-nm', endpoint: 'https://nomodel.example/v1', label: 'nm' }],
    },
    't056-reg': {
      keys: [{ keyId: 'rg-1', key: 'sk-rg', endpoint: 'https://reg.example/v1', label: 'rg' }],
    },
  };
}
const ENV_DEFAULT_MODEL_MAP = {
  GATEWAY_API_POOL_DEFAULT_MODEL_MAP: JSON.stringify({ 't056-main': 'main-model' }),
};

// ══════════════════════════════════════════════════════════════════════════
// ① 复现案：env fallback 池无默认模型 → 旧 composite 不得复用给新池
// ══════════════════════════════════════════════════════════════════════════

test('[复现案] 无默认模型的 env fallback 池：旧 composite 不得复用（修复前红/修复后绿）', async () => {
  installPool(poolSpec());
  const result = await withEnv(
    { ...ENV_DEFAULT_MODEL_MAP, GATEWAY_POOL_MAX_RETRIES: '1', GATEWAY_API_POOL_FALLBACK: 't056-main:t056-nomodel' },
    () =>
      driveGenerate({
        model: 'api:t056-main:main-model',
        adapterImpl: (o) =>
          o.apiPoolProvider === 't056-main' ? notFoundFailure('main-model') : okFrom(o.apiPoolProvider),
      })
  );
  assert.strictEqual(result.success, false);
  const tried = FIXTURE.calls.map((c) => c.apiPoolProvider);
  // 硬标准：绝不把不是这个池的模型发给这个池。t056-nomodel 既无默认模型也无登记
  // 清单 → 一个合法模型都构造不出 → 必须整池跳过，而不是静默复用主池 composite。
  assert.ok(
    !tried.includes('t056-nomodel'),
    `无已知模型的池不应被尝试，实际: ${JSON.stringify(FIXTURE.calls)}`
  );
  assert.deepStrictEqual(tried, ['t056-main']);
  // 跳过要如实播报（TUI 状态行看得见），不静默。
  assert.ok(
    FIXTURE.statuses.some((s) => s.includes('跳过密钥池 t056-nomodel')),
    `跳过必须播报，实际: ${JSON.stringify(FIXTURE.statuses)}`
  );
  // 复现案的另一半：诊断必须点名具体池/端点 + 实际模型串，不许说「该通道」。
  const content = String(result.content || '');
  assert.match(content, /诊断（确定性）/);
  assert.match(content, /t056-main/);
  assert.doesNotMatch(content, /在该通道不存在/);
});

// ══════════════════════════════════════════════════════════════════════════
// ② 换池重切：从该池登记数据里选一个它真实拥有的模型
// ══════════════════════════════════════════════════════════════════════════

test('换池重切：当前模型已登记在新池 → 沿用同一模型（重切池段）', async () => {
  installPool(poolSpec());
  const result = await withEnv(
    { ...ENV_DEFAULT_MODEL_MAP, GATEWAY_POOL_MAX_RETRIES: '1', GATEWAY_API_POOL_FALLBACK: 't056-main:t056-reg' },
    () =>
      driveGenerate({
        model: 'api:t056-main:reg-model-b', // 主池请求的裸模型恰好在 t056-reg 登记表里
        adapterImpl: (o) =>
          o.apiPoolProvider === 't056-main' ? notFoundFailure('reg-model-b') : okFrom(o.apiPoolProvider),
      })
  );
  assert.strictEqual(result.success, true, '级联应救回请求');
  assert.match(String(result.content), /ok from t056-reg/);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]),
    [
      ['t056-main', 'api:t056-main:reg-model-b'],
      ['t056-reg', 'api:t056-reg:reg-model-b'],
    ],
    '第二跳必须重切到新池 + 该池真实拥有的模型（同一模型已登记 → 沿用）'
  );
  assert.strictEqual(FIXTURE.calls[1].apiKey, 'sk-rg', '第二跳用备池自己的 key');
  assert.strictEqual(FIXTURE.calls[1].apiEndpoint, 'https://reg.example/v1', '第二跳用备池自己的端点');
});

test('换池重切：当前模型不在新池登记表 → 取登记清单首个（确定性）', async () => {
  installPool(poolSpec());
  const result = await withEnv(
    { ...ENV_DEFAULT_MODEL_MAP, GATEWAY_POOL_MAX_RETRIES: '1', GATEWAY_API_POOL_FALLBACK: 't056-main:t056-reg' },
    () =>
      driveGenerate({
        model: 'api:t056-main:main-model',
        adapterImpl: (o) =>
          o.apiPoolProvider === 't056-main' ? notFoundFailure('main-model') : okFrom(o.apiPoolProvider),
      })
  );
  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]),
    [
      ['t056-main', 'api:t056-main:main-model'],
      ['t056-reg', 'api:t056-reg:reg-model-a'],
    ],
    '第二跳必须用新池登记清单里的模型，绝不是主池的 main-model'
  );
  // env fallback 属 legacy 区间:切换保持静默(T-049 既有行为,本批不动)。
  assert.ok(
    !FIXTURE.statuses.some((s) => s.includes('切换密钥池')),
    `env fallback 切换应保持静默，实际: ${JSON.stringify(FIXTURE.statuses)}`
  );
});

test('金帧：级联枚举出的池(有默认模型)走既有文案（（默认模型 X）逐字节不变）', async () => {
  installPool({
    ...poolSpec(),
    't056-withdefault': {
      keys: [{ keyId: 'wd-1', key: 'sk-wd', endpoint: 'https://wd.example/v1', label: 'wd' }],
    },
  });
  const result = await withEnv(
    {
      ...ENV_DEFAULT_MODEL_MAP,
      GATEWAY_API_POOL_DEFAULT_MODEL_MAP: JSON.stringify({
        't056-main': 'main-model',
        't056-withdefault': 'wd-model',
      }),
      GATEWAY_POOL_MAX_RETRIES: '1',
      // 不配 env fallback:t056-withdefault 只能从级联枚举进候选(有默认模型才入列)。
    },
    () =>
      driveGenerate({
        model: 'api:t056-main:main-model',
        adapterImpl: (o) =>
          o.apiPoolProvider === 't056-main' ? notFoundFailure('main-model') : okFrom(o.apiPoolProvider),
      })
  );
  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(
    FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]),
    [
      ['t056-main', 'api:t056-main:main-model'],
      ['t056-withdefault', 'api:t056-withdefault:wd-model'],
    ],
    '有默认模型 → 既有重切行为逐字节不变'
  );
  assert.ok(
    FIXTURE.statuses.some((s) =>
      s.includes('切换密钥池: t056-main → t056-withdefault（默认模型 wd-model）')
    ),
    `默认模型文案必须逐字节保留，实际: ${JSON.stringify(FIXTURE.statuses)}`
  );
});

// ══════════════════════════════════════════════════════════════════════════
// ③ 硬标准：到达上游（service 层）的 model 字段必须是裸模型名
// ══════════════════════════════════════════════════════════════════════════

test('apiAdapter：composite + 池提示 → 到达 multiFreeService 的 model 是裸名', async () => {
  const MultiFreeService = require(SRC('services/multiFreeService'));
  const apiAdapter = require(SRC('services/gateway/adapters/apiAdapter'));
  const original = MultiFreeService.prototype.generateResponse;
  let captured = null;
  MultiFreeService.prototype.generateResponse = async function capture(prompt, opts) {
    captured = { provider: opts.provider, model: opts.model };
    return { success: true, content: 'stubbed', provider: opts.provider, attempts: [] };
  };
  const savedZhipu = process.env.ZHIPU_API_KEY;
  process.env.ZHIPU_API_KEY = 'zk-test-foreign';
  try {
    // 主池首试路径：composite 交给 apiAdapter，池提示同池。
    await apiAdapter.generate('hello', {
      apiPoolProvider: 't056-main',
      apiKey: 'sk-pool-key',
      apiEndpoint: 'https://pool.example/v1',
      model: 'api:t056-main:main-model',
    });
    assert.ok(captured, 'generateResponse 应被调用');
    assert.strictEqual(captured.model, 'main-model', '主池首试：composite 必须剥成裸名');

    // 级联改道路径：composite 属于主池，池提示却是另一个池（修复前会复用）。
    captured = null;
    await apiAdapter.generate('hello', {
      apiPoolProvider: 't056-reg',
      apiKey: 'sk-pool-key',
      apiEndpoint: 'https://pool.example/v1',
      model: 'api:t056-main:main-model',
    });
    assert.ok(captured, 'generateResponse 应被调用');
    assert.strictEqual(captured.model, 'main-model', '级联改道：送达 service 层的仍是裸名');
    assert.ok(
      !String(captured.model).includes(':'),
      'service 层绝不允许收到带池段的三段式串'
    );
  } finally {
    MultiFreeService.prototype.generateResponse = original;
    if (savedZhipu === undefined) delete process.env.ZHIPU_API_KEY;
    else process.env.ZHIPU_API_KEY = savedZhipu;
  }
});

test('multiFreeService 直连：composite 进入 → HTTP body 的 model 是裸名（纵深防御）', async () => {
  const MultiFreeService = require(SRC('services/multiFreeService'));
  const originalPost = MultiFreeService.httpClient.post;
  let capturedBody = null;
  MultiFreeService.httpClient.post = async (url, body) => {
    capturedBody = body;
    return {
      data: {
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    };
  };
  const svc = new MultiFreeService();
  svc.providers = {
    openai: {
      name: 'openai',
      apiKey: 'sk-pool',
      enabled: true,
      model: 'provider-default',
      priority: 5,
      supportsVision: true,
    },
  };
  try {
    const res = await svc.generateResponse('hello', {
      provider: 'openai',
      model: 'api:t056-main:main-model',
    });
    assert.strictEqual(res.success, true, '请求应成功（剥壳不该弄坏请求）');
    assert.ok(capturedBody, 'HTTP body 应被构造');
    assert.strictEqual(
      capturedBody.model,
      'main-model',
      '到达上游 HTTP body 的 model 必须是裸名（T-056 硬标准）'
    );
  } finally {
    MultiFreeService.httpClient.post = originalPost;
  }
});

// ══════════════════════════════════════════════════════════════════════════
// ④ 信封与确定性诊断：点名池/端点/模型串 + 可换候选（零编造）
// ══════════════════════════════════════════════════════════════════════════

test('信封 model_not_found：点名池/端点/模型串，并给可换候选', () => {
  const { buildCliFailureEnvelope } = require(SRC('services/gateway/cliFailureEnvelope'));
  const result = {
    success: false,
    errorType: 'model_not_found',
    attempts: [
      {
        adapterKey: 'api',
        provider: 'API 云端服务',
        success: false,
        statusCode: 404,
        errorType: 'model_not_found',
        error: 'The model "main-model" does not exist or you do not have access to it',
        // [T-056] 归因三件套（网关 attempt 透传）
        model: 'main-model',
        poolProvider: 't056-reg',
        endpoint: 'https://reg.example/v1',
      },
    ],
  };
  const e = buildCliFailureEnvelope({
    result,
    env: {},
    defaultModelFor: (pool) =>
      ({ 't056-main': 'main-model', 't056-withdefault': 'wd-model' })[pool] || null,
    pool: makeFakePool({
      't056-main': { keys: [{ keyId: 'm-1', key: 'sk', endpoint: 'e', label: 'm' }] },
      't056-withdefault': { keys: [{ keyId: 'w-1', key: 'sk', endpoint: 'e', label: 'w' }] },
      't056-reg': { keys: [{ keyId: 'r-1', key: 'sk', endpoint: 'e', label: 'r' }] },
    }),
  });
  assert.strictEqual(e.code, 'MODEL_NOT_FOUND');
  const joined = e.hint.join('\n');
  assert.match(joined, /main-model/);
  assert.match(joined, /t056-reg/);
  assert.match(joined, /https:\/\/reg\.example\/v1/);
  assert.match(joined, /可换/);
  assert.match(joined, /api:t056-main:main-model/);
  // 刚失败的池不得出现在「可换」里（零假阳性）。
  assert.doesNotMatch(joined, /api:t056-reg:/);
  // cause 带归因三件套，供机器消费者精确分流。
  assert.strictEqual(e.cause.model, 'main-model');
  assert.strictEqual(e.cause.poolProvider, 't056-reg');
  assert.strictEqual(e.cause.endpoint, 'https://reg.example/v1');
});

test('信封 model_not_found：attempt 不带归因三件套 → 逐字节回退今日通用 hint', () => {
  const { buildCliFailureEnvelope } = require(SRC('services/gateway/cliFailureEnvelope'));
  const result = {
    success: false,
    errorType: 'model_not_found',
    attempts: [
      {
        adapterKey: 'api',
        success: false,
        statusCode: 404,
        errorType: 'model_not_found',
        error: 'model not found',
      },
    ],
  };
  const e = buildCliFailureEnvelope({ result, env: {} });
  assert.strictEqual(e.code, 'MODEL_NOT_FOUND');
  assert.deepStrictEqual(e.hint, [
    '运行 `/model` 查看可用模型并切换',
    '或在厂商控制台领取/开通该模型',
  ]);
});

test('deterministic 诊断：带池/端点/可换 → 点名具体池与端点，不再说「该通道」', () => {
  const fe = require(SRC('services/gateway/failureExplainer'));
  const d = fe.diagnoseFailure({
    model: 'main-model',
    attempts: [
      {
        success: false,
        adapterKey: 'api',
        statusCode: 404,
        errorType: 'model_not_found',
        error: '404 model_not_found',
      },
    ],
    env: {},
    pool: 't056-reg',
    endpoint: 'https://reg.example/v1',
    alternatives: ['api:t056-main:main-model'],
  });
  assert.strictEqual(d.matched, true);
  assert.strictEqual(d.kind, 'model-not-found');
  assert.match(d.reason, /main-model/);
  assert.match(d.reason, /t056-reg/);
  assert.match(d.reason, /https:\/\/reg\.example\/v1/);
  assert.doesNotMatch(d.reason, /在该通道/);
  const s = fe.buildFailureExplanation({
    model: 'main-model',
    attempts: [
      {
        success: false,
        adapterKey: 'api',
        statusCode: 404,
        errorType: 'model_not_found',
        error: '404 model_not_found',
      },
    ],
    env: {},
    pool: 't056-reg',
    endpoint: 'https://reg.example/v1',
    alternatives: ['api:t056-main:main-model'],
  });
  assert.match(s, /诊断（确定性）/);
  assert.match(s, /可换: api:t056-main:main-model/);
});

test('deterministic 诊断：无池信息 → 逐字节保留今日文案（兼容老调用方）', () => {
  const fe = require(SRC('services/gateway/failureExplainer'));
  const d = fe.diagnoseFailure({
    model: 'foo-bar-9000',
    attempts: [{ success: false, adapterKey: 'api', statusCode: 404, errorType: 'model_not_found' }],
    env: {},
  });
  assert.match(d.reason, /目标模型 foo-bar-9000 在该通道不存在或未启用（上游返回 404 \/ model_not_found）/);
});

// ══════════════════════════════════════════════════════════════════════════
// ⑤ 适配器发线前的复合 id 剥离（normalizeModelForAdapter，硬标准的网关侧闸门）
// ══════════════════════════════════════════════════════════════════════════

test('normalizeModelForAdapter: 除 api 外全部剥复合 id（上线只认裸模型名）', () => {
  const gateway = require(SRC('services/gateway/aiGateway'));
  const { normalizeModelForAdapter } = gateway.__test__;
  const composite = 'api:stepfun-step-plan:step-5-preview';
  // api 必须保留复合 id:parseProviderModel 是池解析的唯一真源,绝不能在此剥。
  assert.strictEqual(normalizeModelForAdapter('api', composite), composite);
  // 其余适配器发线前一律剥成裸名(此前只剥 relay_api,codex/cli/cursor2api 会原样转给上游)。
  for (const key of ['relay_api', 'codex', 'cli', 'cursor2api', 'kiro', 'cursor', 'trae']) {
    const out = normalizeModelForAdapter(key, composite);
    if (out === null) continue; // claude 对外来模型走「丢弃」防护,同样不让复合串上线
    assert.strictEqual(out, 'step-5-preview', `${key} 应剥成裸名，实际 ${out}`);
  }
  // 门控关 → 逐字节回退今日「只剥 relay_api」的形态。
  const saved = process.env.KHY_RELAY_COMPOSITE_MODEL_STRIP;
  process.env.KHY_RELAY_COMPOSITE_MODEL_STRIP = '0';
  try {
    assert.strictEqual(normalizeModelForAdapter('codex', composite), composite, '门关:codex 原样透传');
    assert.strictEqual(normalizeModelForAdapter('api', composite), composite, '门关:api 仍保留复合 id');
  } finally {
    if (saved === undefined) delete process.env.KHY_RELAY_COMPOSITE_MODEL_STRIP;
    else process.env.KHY_RELAY_COMPOSITE_MODEL_STRIP = saved;
  }
});
