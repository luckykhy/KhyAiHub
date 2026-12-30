'use strict';

/**
 * t058PoolSkipTrace.test.js — T-058：池「无可用 key」静默跳过的留痕与播报。
 *
 * 病灶（2026-11-23 批34 破案附带发现）：generateMethod 池级循环里
 * `!pool.hasAvailableKeys(poolProvider) → continue` 是**零尝试零留痕零播报**的
 * 静默跳过——relay_api 等池无 key 时，信封与 attempts 里该池「从来没出现过」，
 * 故障诊断呈现「通道从来没被试过」的谜网（今日「钉选 0 尝试」11 例假红的放大器）。
 * 本套件锁死四件事：
 *   ① 留痕：attempts 记一条 virtualSkip（adapterKey/poolProvider/errorType
 *      'no_available_key'/statusCode 0），「被跳过」与「试过失败」同信封可区分；
 *   ② 播报：该池被跳过时状态行出「跳过密钥池 X: 无可用 key」（TUI 看得见）；
 *   ③ 决策零变化：门控开/关两种状态下，适配器调用序列（试了哪些池、什么模型）
 *      逐字节相同——只增可观测，不改跳过；
 *   ④ 门控 KHY_POOL_SKIP_TRACE 默认开；显式 0/false/off/no 关 → 逐字节回退
 *      今日静默（无留痕、无播报）。
 * 另锁：留痕不毒化诊断（failureReasonRanking 把 virtualSkip 排真实失败之后）。
 *
 * 手法与 apiPoolCascade.test.js 同宗：require.cache 注入桩驱动**真实**
 * generate()——被测的池候选构造、级联循环、跳过闸、留痕全是生产代码路径；
 * apiKeyPool 用可编程假池（无 key 池 / 有 key 池 / 进池后键才空的竞态池）。
 *
 * node:test 方言（jest.config.js 自动跳过；`node --test tests/gateway/` 跑）。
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
const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 't058-env-'));
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env');
fs.writeFileSync(
  TMP_ENV_FILE,
  '# t058 fixture — 临时 .env（T-059 隔离，绝不触碰用户真实 .env）\n' +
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
const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 't058-data-'));
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

// 真实感提示词：>220 字符 → 常规任务档（attempt 预算 6），让多池级联不被
// small-task 预算（3）提前掐断——测的正是跳过留痕本身，不是预算截断。
const PROMPT =
  '请帮我把下面这段发布说明润色成面向工程师的版本，保留全部版本号与日期事实，' +
  '不要添加任何未经确认的功能描述，输出为三个小节：破坏性变更、新增能力、修复清单。' +
  '如果原文信息不足，请明确指出缺口而不要编造。谢谢！' +
  '另外请顺手检查小节标题的命名是否与上一版保持一致，不一致的地方列出来但不要直接改。' +
  '本段说明用于连续两个发布周期的合并评审，因此请确保时间线描述没有跳跃或重复，' +
  '并且把所有涉及迁移动作的条目单独标出来，方便发布经理在评审会上逐条确认负责人与时间点。';

// ── 模块桩基建（require.cache 注入，照 apiPoolCascade.test.js）───────────────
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
  generateTraceId: () => 'trace-t058',
});
stubModule('services/usageTracker', { usageTracker: { record() {} } });
stubModule('services/contextWindowGuard', {
  evaluateGuard: () => ({ passed: true }),
  formatWarning: () => '',
});
stubModule('services/aiMonitor', {
  startTrace: () => 'trace-t058-1',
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

// ── 可编程假 apiKeyPool ─────────────────────────────────────────────────────
// spec: { poolName: { keys:[{keyId,key,endpoint,label}], hideFromList?:boolean } }
// hideFromList=true → hasAvailableKeys 说「有 key」但 listAvailableKeys 返空
// （进池后键被冷却/并发槽占满的竞态态，走键循环内的同类无 key 路径）。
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
        totalRequests: 0,
        totalFailures: 0,
        lastError: null,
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
    listAvailableKeys: (name) => {
      const cfg = (spec || {})[name];
      if (cfg && cfg.hideFromList) return [];
      return activeEntries(name).map((e) => ({ ...e }));
    },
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

// ── 测试夹具：假池 + 网关单例 + 观测面 ───────────────────────────────────────
const FIXTURE = {
  calls: [],
  statuses: [],
  gateway: null,
};

const ENV_KEYS = [
  'KHY_POOL_SKIP_TRACE',
  'KHY_API_POOL_CASCADE',
  'GATEWAY_API_POOL_FALLBACK',
  'GATEWAY_PREFERRED_ADAPTER',
  'GATEWAY_PREFERRED_STRICT',
  'GATEWAY_PREFERRED_MODEL',
  'GATEWAY_API_POOL_PROVIDER',
  'GATEWAY_API_POOL_DEFAULT_MODEL_MAP',
  'KHY_FAILURE_REASON_RANKING',
  // [T-059] 随 ENV_KEYS 保存/还原,但每轮由 withEnv 重新钉回临时值(见下)——
  // 绝不能在本函数里被 delete 掉,否则写回路径会解析到用户真实 .env。
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
  // [T-059 批43] 数据家两键同纪律：delete 后不钉回,getDataDir 链就解析到
  // 真实数据家（route_latency.json / events / 指针）。
  'KHY_DATA_HOME',
  'KHY_PROJECT_DATA_HOME',
];

// 必须 await fn() 后再还原——generate() 是异步的，同步 return promise 会让
// finally 在请求在飞时就删掉 env，被测代码读到的已是下一个用例的环境。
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

function installPool(spec) {
  stubModule('services/apiKeyPool', makeFakePool(spec));
}

let _driveSeq = 0;
async function driveGenerate({ model, adapterImpl }) {
  _driveSeq += 1;
  const gateway = FIXTURE.gateway || (FIXTURE.gateway = require(SRC('services/gateway/aiGateway')));
  FIXTURE.calls = [];
  FIXTURE.statuses = [];
  const mockAdapter = {
    detect: () => true,
    getStatus: () => ({ name: 'API 云端服务', type: 'api', available: true }),
    generate: async (prompt, options) => {
      FIXTURE.calls.push({
        apiPoolProvider: options.apiPoolProvider,
        model: options.model,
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
    sessionId: `t058-drive-${_driveSeq}`,
    userId: `t058-drive-${_driveSeq}`,
    onChunk: (chunk) => {
      if (chunk && chunk.type === 'status') FIXTURE.statuses.push(String(chunk.text || ''));
    },
  });
}

// 主池无 key + 一个健康备池（全部 429 额度耗尽，让级联真的走完）。
const POOL_SPEC = () => ({
  't058-nokeys': { keys: [] },
  't058-ok': {
    keys: [{ keyId: 'ok-1', key: 'sk-ok', endpoint: 'https://ok.example/v1', label: 'ok' }],
  },
});
const ENV_DEFAULT_MODEL_MAP = {
  GATEWAY_API_POOL_DEFAULT_MODEL_MAP: JSON.stringify({
    't058-nokeys': 'nk-model',
    't058-ok': 'ok-model',
    't058-race': 'race-model',
  }),
};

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

const skipAttempts = (attempts) =>
  (attempts || []).filter((a) => a && a.errorType === 'no_available_key');
const skipAttemptsFor = (attempts, pool) =>
  skipAttempts(attempts).filter((a) => a.poolProvider === pool);

// ══════════════════════════════════════════════════════════════════════════
// ① 留痕 + 播报：无 key 池从「静默 continue」升级为「attempts 看得见 + 状态行播报」
// ══════════════════════════════════════════════════════════════════════════

test('无可用 key 的池：attempts 记 no_available_key virtualSkip + 状态行播池名', async () => {
  installPool(POOL_SPEC());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:t058-nokeys:nk-model',
      adapterImpl: (o) => (o.apiPoolProvider === 't058-nokeys' ? quotaFailure() : quotaFailure()),
    })
  );
  assert.strictEqual(result.success, false);
  const skips = skipAttemptsFor(result.attempts, 't058-nokeys');
  assert.strictEqual(skips.length, 1, '无 key 主池必须留一条痕（入口闸）');
  const skip = skips[0];
  assert.strictEqual(skip.adapterKey, 'api');
  assert.strictEqual(skip.poolProvider, 't058-nokeys');
  assert.strictEqual(skip.errorType, 'no_available_key');
  assert.strictEqual(skip.virtualSkip, true, 'virtualSkip 标记：非真实尝试');
  assert.strictEqual(skip.success, false);
  assert.strictEqual(skip.statusCode, 0, '无 key 跳过没有 HTTP 状态码');
  assert.ok(
    FIXTURE.statuses.some((s) => s.includes('跳过密钥池 t058-nokeys: 无可用 key')),
    `TUI 状态行必须看得见跳过，实际: ${JSON.stringify(FIXTURE.statuses)}`
  );
  // 无 key 的池从未被真正调用（跳过决策不变：不发起任何请求）。
  assert.ok(
    !FIXTURE.calls.some((c) => c.apiPoolProvider === 't058-nokeys'),
    '无 key 池不得进入真实调用'
  );
  // 备池唯一 key 被 429 打冷却后，键循环内的同类无 key 路径也留痕（同池第二条），
  // 播报文案同一口径——这正是「被跳过」在信封里可数的第二类生产路径。
  assert.strictEqual(
    skipAttemptsFor(result.attempts, 't058-ok').length,
    1,
    '备池键冷却后的同类无 key 路径应留痕'
  );
  assert.match(
    String(skipAttemptsFor(result.attempts, 't058-ok')[0].error || ''),
    /冷却中/,
    'key 仍在（只是冷却）时不能只报「无可用 key」——要点明冷却中'
  );
});

test('同一信封里「被跳过」与「试过失败」可区分（virtualSkip/statusCode 双判据）', async () => {
  installPool(POOL_SPEC());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:t058-nokeys:nk-model',
      adapterImpl: () => quotaFailure(),
    })
  );
  const attempts = result.attempts || [];
  const skipped = attempts.filter((a) => a && a.virtualSkip === true);
  const real = attempts.filter((a) => a && a.virtualSkip !== true);
  assert.ok(skipped.length >= 1, '至少要有一条被跳过留痕');
  assert.ok(real.length >= 1, '级联备池必须真实试过并失败');
  for (const s of skipped) {
    assert.strictEqual(s.errorType, 'no_available_key');
    assert.strictEqual(s.statusCode, 0);
  }
  for (const r of real) {
    assert.strictEqual(r.statusCode, 429, '真实失败带真实 HTTP 状态码');
    assert.notStrictEqual(r.errorType, 'no_available_key');
  }
  // 留痕不毒化诊断：failureReasonRanking 把 virtualSkip 排真实失败之后。
  const ranking = require(SRC('services/gateway/failureReasonRanking'));
  const ranked = ranking.rankFailedAttempts(attempts);
  assert.strictEqual(ranked[0].statusCode, 429, '首因必须是真实失败，不是无 key 跳过');
  assert.strictEqual(ranked[ranked.length - 1].virtualSkip, true, '跳过必须排在真实失败之后');
});

test('同类路径：进池后键才空（listAvailableKeys 为空）也留痕，且该池零调用', async () => {
  installPool({
    't058-primary': {
      keys: [{ keyId: 'p-1', key: 'sk-p', endpoint: 'https://p.example/v1', label: 'p' }],
    },
    't058-race': {
      keys: [{ keyId: 'r-1', key: 'sk-r', endpoint: 'https://r.example/v1', label: 'r' }],
      hideFromList: true,
    },
  });
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:t058-primary:primary-model',
      adapterImpl: () => quotaFailure(),
    })
  );
  const skips = skipAttempts(result.attempts).filter((a) => a.poolProvider === 't058-race');
  assert.strictEqual(skips.length, 1, '键循环内的同类无 key 路径必须留痕');
  assert.strictEqual(skips[0].virtualSkip, true);
  assert.ok(
    !FIXTURE.calls.some((c) => c.apiPoolProvider === 't058-race'),
    '竞态池不得进入真实调用'
  );
});

// ══════════════════════════════════════════════════════════════════════════
// ② 决策零变化：门控开/关两种状态，试了哪些池、用什么模型——逐字节相同
// ══════════════════════════════════════════════════════════════════════════

test('门控开 vs 关：调用序列逐字节相同（只增可观测，跳过决策零变化）', async () => {
  installPool(POOL_SPEC());
  const on = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:t058-nokeys:nk-model',
      adapterImpl: () => quotaFailure(),
    })
  );
  const callsOn = FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]);
  const statusesOn = FIXTURE.statuses.slice();
  const attemptsOn = (on.attempts || []).map((a) => [a.adapterKey, a.poolProvider, a.errorType, a.statusCode, !!a.virtualSkip]);

  installPool(POOL_SPEC());
  const off = await withEnv(Object.assign({ KHY_POOL_SKIP_TRACE: '0' }, ENV_DEFAULT_MODEL_MAP), () =>
    driveGenerate({
      model: 'api:t058-nokeys:nk-model',
      adapterImpl: () => quotaFailure(),
    })
  );
  const callsOff = FIXTURE.calls.map((c) => [c.apiPoolProvider, c.model]);
  const statusesOff = FIXTURE.statuses.slice();
  const attemptsOff = (off.attempts || []).map((a) => [a.adapterKey, a.poolProvider, a.errorType, a.statusCode, !!a.virtualSkip]);

  assert.deepStrictEqual(callsOff, callsOn, '试了哪些池/什么模型必须逐字节相同');
  assert.strictEqual(skipAttempts(off.attempts).length, 0, '门控关：无 key 跳过不留痕（回退今日）');
  assert.ok(
    !statusesOff.some((s) => s.includes('无可用 key')),
    `门控关：不播跳过，实际: ${JSON.stringify(statusesOff)}`
  );
  assert.ok(statusesOn.some((s) => s.includes('无可用 key')), '门控开：播跳过');
  // 门控关时 attempts 里不得出现 no_available_key（留痕本身回退）。
  assert.ok(
    !attemptsOff.some((a) => a[2] === 'no_available_key'),
    '门控关 attempts 不得有无 key 留痕'
  );
  assert.ok(
    attemptsOn.some((a) => a[2] === 'no_available_key'),
    '门控开 attempts 必须有无 key 留痕'
  );
});

// ══════════════════════════════════════════════════════════════════════════
// ③ 门控方言：默认开；显式 0/false/off/no 关 → 逐字节回退今日静默
// ══════════════════════════════════════════════════════════════════════════

for (const off of ['0', 'false', 'off', 'no']) {
  test(`门控 KHY_POOL_SKIP_TRACE=${off} → 无留痕无播报（逐字节回退今日静默）`, async () => {
    installPool(POOL_SPEC());
    const result = await withEnv(Object.assign({ KHY_POOL_SKIP_TRACE: off }, ENV_DEFAULT_MODEL_MAP), () =>
      driveGenerate({
        model: 'api:t058-nokeys:nk-model',
        adapterImpl: () => quotaFailure(),
      })
    );
    assert.strictEqual(skipAttempts(result.attempts).length, 0);
    assert.ok(!FIXTURE.statuses.some((s) => s.includes('无可用 key')));
    // 回退不等于不跳过：无 key 池依旧零调用（决策不变的另一面）。
    assert.ok(!FIXTURE.calls.some((c) => c.apiPoolProvider === 't058-nokeys'));
  });
}

test('门控缺省（undefined）→ 默认开：无 key 池留痕', async () => {
  installPool(POOL_SPEC());
  const result = await withEnv(ENV_DEFAULT_MODEL_MAP, () =>
    driveGenerate({
      model: 'api:t058-nokeys:nk-model',
      adapterImpl: () => quotaFailure(),
    })
  );
  assert.strictEqual(skipAttemptsFor(result.attempts, 't058-nokeys').length, 1, '缺省必须默认开（不靠显式开才生效）');
});

test('门控显式开（1/true）→ 留痕', async () => {
  for (const on of ['1', 'true']) {
    installPool(POOL_SPEC());
    const result = await withEnv(Object.assign({ KHY_POOL_SKIP_TRACE: on }, ENV_DEFAULT_MODEL_MAP), () =>
      driveGenerate({
        model: 'api:t058-nokeys:nk-model',
        adapterImpl: () => quotaFailure(),
      })
    );
    assert.strictEqual(skipAttemptsFor(result.attempts, 't058-nokeys').length, 1, `KHY_POOL_SKIP_TRACE=${on} 应留痕`);
  }
});
