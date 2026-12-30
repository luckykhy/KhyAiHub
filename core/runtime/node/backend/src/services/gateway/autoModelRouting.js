'use strict';

/**
 * autoModelRouting — IO 壳:(adapter, model) 粒度跨渠道候选池 + 健康账本持有者 + S1 分歧观察。
 *
 * 背景(为什么存在):见 [DESIGN-ARCH-162]。autoSelectModel 的选型与健康都停在 adapter 粒度,
 *   坏默认模型的渠道每轮被重选(E1-E6 证据链)。本壳补三件事:
 *     1. 候选池:init 后后台异步枚举各 available adapter 的 listModels(复用 gateway.listModels,
 *        已过 modelCuration/modelListTruth 真值过滤),TTL 惰性重刷(stale-while-revalidate,
 *        热路径绝不 await 网络);
 *     2. 账本:持有 modelHealthLedger 纯叶子的内存态,提供 recordOutcome 双写入口
 *        (挂在既有 success/`_recordAdapterFailure` 记账点,adapter 级冷却原样保留);
 *     3. 排序:pool − broken − tripped → autoModelSelect.rankAutoModels(现成纯函数)出全局 rank。
 *
 * 阶段(PROCESS-008):2026-12-07 起 S3 生效——消费方(auto 分支)按本壳 rank 的 winner
 *   改写 options.model（另一层闸 routingMode.isApplyEnabled）。本壳仍只做「算」，不改路由。
 *   账本双写真实生效；观察样本照旧落盘。
 *
 * 契约:
 *   - 门控 KHY_AUTO_MODEL_HEALTH_AWARE 默认开(判定收口在 modelHealthLedger.isEnabled,
 *     单一真源);关 → rank 返回 null、observe 不落盘、record 不改账本 → 逐字节回退现状。
 *   - 绝不抛:一切 IO(枚举/写盘/探活)fail-soft;排序异常返回 null。
 *   - 时钟不外露:内部用 Date.now();纯逻辑全在叶子。
 *   - 与神文件重构线(#7)解耦:只 require 纯叶子,不 require aiGateway
 *     (gateway 由调用方注入,防 require 环)。
 */

const fs = require('fs');
const path = require('path');

// 候选池快照的落地阶段真源（PROCESS-008 / FEATURE-OWNERSHIP 的 executorStage）。
const ROUTE_POOL_SYNC_STAGE = 'S1';

const ledger = require('./modelHealthLedger');
const autoModelSelect = require('./autoModelSelect');
const adapterInflight = require('./adapterInflight');
const routeTicket = require('./routeTicket');
const modelQuality = require('./modelQuality');

// ── env 配置(全部可覆盖;默认值只在这一个模块出现,RUNTIME-001)────────────────
function _parseMs(raw, dflt, min) {
  const n = Number.parseInt(String(raw === undefined || raw === null ? '' : raw), 10);
  if (!Number.isFinite(n) || n <= 0) {
    return dflt;
  }
  return Math.max(min, n);
}

function _poolTtlMs(env = process.env) {
  return _parseMs(env.KHY_AUTO_MODEL_POOL_TTL_MS, 600000, 30000); // 候选池 10 分钟重刷
}

let _qualityPolicyCache = null;
function _qualityPolicy() {
  if (_qualityPolicyCache !== null) {
    return _qualityPolicyCache;
  }
  try {
    _qualityPolicyCache = require('../../../config/models/model-quality.json');
  } catch {
    _qualityPolicyCache = modelQuality.DEFAULT_POLICY;
  }
  return _qualityPolicyCache;
}

/** 质量域 apply 闸：opt-in；关 → 只观察，不改 rank 输入。 */
function _qualityApplyEnabled(env = process.env) {
  try {
    return require('../flagRegistry').isFlagEnabled('KHY_ROUTE_QUALITY_DOMAIN', env || process.env);
  } catch {
    return false;
  }
}
function _listTimeoutMs(env = process.env) {
  return _parseMs(env.KHY_AUTO_MODEL_LIST_TIMEOUT_MS, 5000, 500); // 单 adapter 枚举上限
}

// ── 候选池快照（P1：消除「首问空池 → legacy，后续池热 → rank」的分裂）──────────
// 进程刚起时 rank 看到空池就返回 winner:null，调用方回退旧 autoSelectModel；同一进程
// 第二问起又走模型级 rank。CLI 短命进程永远停在第一态，桌面长驻进程很快进入第二态。
// 快照把上一次进程枚举到的模型列表同步读回，首问也有同一套候选，不再按进程寿命分叉。
// 门控 KHY_ROUTE_POOL_SYNC（default-on，仅 0/false/off/no 关）；关 → 逐字节回到冷池。
function _poolSyncEnabled(env = process.env) {
  try {
    return require('../flagRegistry').isFlagEnabled('KHY_ROUTE_POOL_SYNC', env || process.env);
  } catch {
    /* fall through */
  }
  const raw = (env || process.env).KHY_ROUTE_POOL_SYNC;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  return !new Set(['0', 'false', 'off', 'no']).has(String(raw).trim().toLowerCase());
}

function _poolSnapshotTtlMs(env = process.env) {
  return _parseMs(env.KHY_ROUTE_POOL_SNAPSHOT_TTL_MS, 24 * 60 * 60 * 1000, 60000);
}

function _poolSnapshotPath(env = process.env) {
  try {
    const override = env && env.KHY_ROUTE_POOL_SNAPSHOT_FILE;
    if (override && typeof override === 'string') {
      return path.resolve(override);
    }
    const { getDataDir } = require('../../utils/dataHome');
    return path.join(getDataDir('ruleguard'), 'route-pool.json');
  } catch {
    return path.resolve(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      '..',
      '..',
      'works',
      'data',
      'khy',
      'ruleguard',
      'route-pool.json'
    );
  }
}

/** 读快照并只保留当前仍 enabled/available 的 adapter。坏文件/过期 → null，绝不抛。 */
function _loadPoolSnapshot(gateway, env = process.env) {
  try {
    if (!_poolSyncEnabled(env)) {
      return null;
    }
    // 测试进程不读真实数据家：否则本机一次真实运行留下的快照会让「冷池」测试假红。
    // 快照读取测试自己删掉 NODE_TEST_CONTEXT 再读（见 autoModelRouting.poolSnapshot.test.js）。
    if (process.env.NODE_TEST_CONTEXT) {
      return null;
    }
    const file = _poolSnapshotPath(env);
    if (!file || !fs.existsSync(file)) {
      return null;
    }
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw || raw.length > 2 * 1024 * 1024) {
      return null;
    }
    const snap = JSON.parse(raw);
    if (!snap || snap.v !== 1 || !snap.adapters || typeof snap.adapters !== 'object') {
      return null;
    }
    const at = Number(snap.at);
    const now = Date.now();
    if (!Number.isFinite(at) || at <= 0 || now - at > _poolSnapshotTtlMs(env)) {
      return null;
    }
    const live = new Map(
      (Array.isArray(gateway && gateway._adapters) ? gateway._adapters : [])
        .filter((e) => e && e.key && e.enabled && e.available !== false)
        .map((e) => [String(e.key), e])
    );
    const adapters = {};
    for (const [key, bucket] of Object.entries(snap.adapters)) {
      if (!live.has(key)) {
        continue;
      }
      const rows = bucket && Array.isArray(bucket.models) ? bucket.models : [];
      const models = _normalizeRows(key, rows);
      if (models.length > 0) {
        adapters[key] = {
          models,
          at: Number(bucket.at) || at,
          status: 'ok',
        };
      }
    }
    return Object.keys(adapters).length > 0 ? { adapters, at } : null;
  } catch {
    return null;
  }
}

/** 刷新成功后写快照（原子替换）。测试进程跳过，避免污染真实数据家。 */
function _writePoolSnapshot(pool, env = process.env) {
  try {
    if (!_poolSyncEnabled(env)) {
      return false;
    }
    if (process.env.NODE_TEST_CONTEXT) {
      return false;
    }
    const file = _poolSnapshotPath(env);
    if (!file) {
      return false;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + String(process.pid || 'na');
    fs.writeFileSync(
      tmp,
      JSON.stringify({ v: 1, at: pool.lastWarmAt, adapters: pool.adapters }),
      'utf8'
    );
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}
function _ledgerCfg(env = process.env) {
  return {
    brokenTtlMs: _parseMs(env.KHY_AUTO_MODEL_BROKEN_TTL_MS, ledger.DEFAULT_CFG.brokenTtlMs, 60000),
    transientWindowMs: _parseMs(
      env.KHY_AUTO_MODEL_TRANSIENT_WINDOW_MS,
      ledger.DEFAULT_CFG.transientWindowMs,
      10000
    ),
    transientStrikes: _parseMs(
      env.KHY_AUTO_MODEL_TRANSIENT_STRIKES,
      ledger.DEFAULT_CFG.transientStrikes,
      2
    ),
    transientCooldownMs: _parseMs(
      env.KHY_AUTO_MODEL_TRANSIENT_COOLDOWN_MS,
      ledger.DEFAULT_CFG.transientCooldownMs,
      10000
    ),
    channelExhaustedRounds: ledger.DEFAULT_CFG.channelExhaustedRounds,
  };
}
function _observeEnabled(env = process.env) {
  try {
    return require('../flagRegistry').isFlagEnabled('KHY_AUTO_MODEL_OBSERVE', env || process.env);
  } catch {
    /* fall through */
  }
  const raw = (env || process.env).KHY_AUTO_MODEL_OBSERVE;
  return !String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase()
    .match(/^(0|false|off|no)$/);
}

// 落地阶段真源(PROCESS-008 / [DESIGN-ARCH-162] §6):字面常量,守卫可比对
// (executorStage 漂移检查;先例 step-anchor——env 覆盖只作临时回退演示用)。
// S1=观察者:账本双写+分歧样本落盘,消费方(auto 分支)只观测不改路由。
// S3=生效:2026-12-07 用户裁决升档。应用代码在 aiGatewayGenerateMethod 的 auto 分支
// （winner + routingMode.isApplyEnabled 两层都放行才改写 options.model）；本壳只负责
// 「算出谁该赢」，阶段常量用于登记表一致性校验（check-rollout-stage）。
// 守卫(check-rollout-stage)的 executorStage 比对用纯字面量(先例 step-anchor:
// 三同族只从 env 读常量因而都挂 authority-drift warning,step-anchor 刻意避开)。
const KHY_AUTO_MODEL_ROUTE_STAGE = 'S3';

/**
 * 生效阶段。默认取常量（当前 S3）；显式 S1/S2/S3 均可指定 —— S1 是**回退闸**，
 * 常量升到 S3 后仍要允许 `KHY_AUTO_MODEL_ROUTE_STAGE=S1`。
 * 显式给了无法识别的值 → 回最安全的 S1（阶段闸 fail-safe：配置写错时宁可只观察）；
 * 未设置/空 → 取常量。绝不 fail-open 到比常量更高的阶段。
 * @param {object} [env]
 * @returns {'S1'|'S2'|'S3'}
 */
function getStage(env = process.env) {
  const rawEnv = (env && env.KHY_AUTO_MODEL_ROUTE_STAGE);
  const raw = String(rawEnv == null ? '' : rawEnv)
    .trim()
    .toUpperCase();
  if (!raw) {
    return KHY_AUTO_MODEL_ROUTE_STAGE;
  }
  if (raw === 'S1' || raw === 'S2' || raw === 'S3') {
    return raw;
  }
  return 'S1';
}

// relay 系渠道沿旧 auto 语义恒为最后手段,不进全局池参与排序。
const _POOL_EXCLUDED_KEYS = new Set(['relay', 'webrelay', 'web-relay']);
// 观察样本落点:<dataHome>/T1-domains/telemetry/ruleguard/auto-route.jsonl
// (与 authzFailureLedger 同档惯例;env KHY_AUTO_MODEL_OBSERVE_FILE 可覆盖,测试注入用)。
// 曾经这里是 path.resolve(process.cwd(), 'works/data/khy/ruleguard/...') —— 一个相对
// cwd 的路径。任何把 cwd 设在 backend 目录的入口(旧版 bin/khy.cmd 的 pushd 就是)都会把
// 台账写进 core/runtime/node/backend/works/data/khy/,在磁盘上养出第二棵状态树。改走 dataHome
// 解析器后,落点只由 KHY_DATA_HOME 决定,与调用方从哪个目录敲命令无关。
const _OBSERVE_MAX_BYTES = 2 * 1024 * 1024; // 与 ruleguard 台账同档:超限裁留后半

function _observePath(env = process.env) {
  const override = env.KHY_AUTO_MODEL_OBSERVE_FILE;
  if (override && typeof override === 'string') {
    return override;
  }
  // Lazy require: dataHome resolves the portable root and the .location.json
  // pointer, which must not be pulled into the module top level.
  try {
    const { getDataDir } = require('../../utils/dataHome');
    // getDataDir 会 _ensureDir(返回值) —— 只传**目录**段,文件名自己 join。
    // 曾把文件名一起传进去:首次调用会在该路径建出一个名为 auto-route.jsonl 的目录,
    // 之后 appendFileSync 永远 EISDIR(被吞掉),样本从此静默丢失。
    return path.join(getDataDir('ruleguard'), 'auto-route.jsonl');
  } catch {
    // dataHome unavailable (e.g. a stripped test harness): fall back to the
    // portable root derived from this file rather than to cwd.
    return path.resolve(__dirname, '..', '..', '..', '..', 'works', 'data', 'khy', 'ruleguard', 'auto-route.jsonl');
  }
}

// ── 内存态(模块级单例;gateway 实例由调用方逐次注入)───────────────────────────
let _ledgerState = ledger.newLedger();
// adapters: { [key]: { models: [{model, adapter, source}], at, status } }
let _pool = { adapters: {}, lastWarmAt: 0, warming: false, fromSnapshot: false };
const _reviveInFlight = new Set(); // 探活复活去重:key

function isEnabled(env = process.env) {
  return ledger.isEnabled(env);
}

// ── 软排序 / 失败后重排的门控与权重(集中在这里,消费点只读结果)────────────────
function _flagOn(name, env) {
  try {
    return require('../flagRegistry').isFlagEnabled(name, env || process.env);
  } catch {
    /* fall through to local CANON */
  }
  const raw = (env || process.env)[name];
  return !String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase()
    .match(/^(0|false|off|no)$/);
}

/**
 * 失败后重排门控(默认开)。关 → 级联完全按既有 adapter 顺序推进(逐字节回退)。
 * 只在 auto 模式且 KHY_ROUTE_APPLY 生效时才有意义,消费点还会再判这两项。
 */
function isRerankEnabled(env = process.env) {
  return _flagOn('KHY_AUTO_MODEL_RERANK', env);
}

/**
 * 软排序权重。门关 → null(叶子走严格离散排序)。权重可经 env 调;非法值回默认。
 * @returns {{latency:number, load:number, health:number}|null}
 */
function _softScoreOpts(env) {
  try {
    if (!_flagOn('KHY_AUTO_MODEL_SOFT_SCORE', env)) {
      return null;
    }
    const e = env || process.env;
    const num = (raw, dflt) => {
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? Math.min(1, n) : dflt;
    };
    return {
      latency: num(e.KHY_AUTO_MODEL_SOFT_LATENCY_WEIGHT, 0.5),
      load: num(e.KHY_AUTO_MODEL_SOFT_LOAD_WEIGHT, 0.3),
      health: num(e.KHY_AUTO_MODEL_SOFT_HEALTH_WEIGHT, 0.2),
    };
  } catch {
    return null;
  }
}

// ── 候选池 ───────────────────────────────────────────────────────────────────

function _normalizeRows(adapterKey, rows) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(rows)) {
    return out;
  }
  const models = rows.map((row) => {
    let model = '';
    if (typeof row === 'string') {
      model = row;
    } else if (row && typeof row === 'object') {
      model = row.id || row.model || row.name || '';
    }
    return String(model || '')
      .trim()
      .replace(/^auto$/i, ''); // 哨兵字面不进池
  });
  // claude 适配器把同一模型列成 `::auto` / `::direct` / `::bridge` 三个连接模式入口。
  // `::auto` 自带「有 key 走 direct、否则 bridge」的裁决，另两个是它的固定子集；
  // 让它们同时进池会让 auto 选中一个「本机 bridge 不在跑」的入口。同基名有 `::auto` 时去掉另两个。
  const autoBases = new Set(
    models
      .filter((m) => /::auto$/i.test(m))
      .map((m) => m.slice(0, m.lastIndexOf('::')).toLowerCase())
  );
  for (const model of models) {
    const lower = model.toLowerCase();
    if (
      autoBases.size > 0 &&
      /::(direct|bridge)$/.test(lower) &&
      autoBases.has(lower.slice(0, lower.lastIndexOf('::')))
    ) {
      continue;
    }
    if (!model || seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    out.push({ model, adapter: adapterKey, source: 'remote' });
  }
  return out;
}

async function _listWithTimeout(gateway, adapterKey, timeoutMs) {
  return await Promise.race([
    Promise.resolve()
      .then(() => gateway.listModels(adapterKey))
      .then((rows) => ({ ok: true, rows })),
    new Promise((resolve) => {
      const t = setTimeout(() => resolve({ ok: false, error: 'listTimeout' }), timeoutMs);
      if (t && typeof t.unref === 'function') {
        t.unref();
      }
    }),
  ]);
}

/**
 * 后台刷新候选池(全渠道并行,fire-and-forget)。单渠道失败只丢该渠道候选
 * (status:'failed',下一 TTL 周期再试),不影响整池;绝不抛。
 */
async function refreshPool(gateway, env = process.env, opts = {}) {
  if (!isEnabled(env) || !gateway || _pool.warming) {
    return;
  }
  _pool.warming = true;
  try {
    const entries = Array.isArray(gateway._adapters) ? gateway._adapters : [];
    const targets = entries.filter(
      (e) =>
        e &&
        e.enabled &&
        e.available &&
        e.key &&
        !_POOL_EXCLUDED_KEYS.has(String(e.key).toLowerCase())
    );
    const timeoutMs = _listTimeoutMs(env);
    const results = await Promise.allSettled(
      targets.map(async (e) => {
        try {
          const r = await _listWithTimeout(gateway, e.key, timeoutMs);
          return { key: e.key, r };
        } catch (err) {
          // listModels 抛 → 与超时同路:标 failed 保旧数据,该渠道不整个消失。
          return { key: e.key, r: { ok: false, error: String((err && err.message) || err) } };
        }
      })
    );
    const next = { ..._pool.adapters };
    for (const res of results) {
      if (res.status !== 'fulfilled') {
        continue;
      }
      const { key, r } = res.value || {};
      if (!key) {
        continue;
      }
      if (r && r.ok) {
        const models = _normalizeRows(key, r.rows);
        next[key] = { models, at: Date.now(), status: models.length > 0 ? 'ok' : 'empty' };
      } else {
        // 超时/失败:保留旧列表(标 failed 时间戳照记),宁可拿旧数据排序也不清池。
        next[key] = next[key] || { models: [], at: 0, status: 'failed' };
        next[key].status = 'failed';
      }
    }
    _pool = { adapters: next, lastWarmAt: Date.now(), warming: false, fromSnapshot: false };
    if (opts.persist === true) {
      _writePoolSnapshot(_pool, env);
    }
    _scheduleReviveProbes(gateway, env);
  } catch {
    _pool.warming = false;
  }
}

/** stale-while-revalidate:池过期只**触发**后台刷新,当次返回仍用旧数据,热路径零等待。 */
function ensurePool(gateway, env = process.env) {
  try {
    if (!isEnabled(env) || !gateway) {
      return;
    }
    const now = Date.now();
    // 冷启动先同步读回上次快照：同一进程的首问与后续、CLI 短命进程与桌面长驻进程，
    // 从此看到同一套候选。快照只保留当前仍 enabled/available 的通道，过期即丢弃。
    if (_pool.lastWarmAt === 0) {
      const snap = _loadPoolSnapshot(gateway, env);
      if (snap) {
        _pool = {
          adapters: snap.adapters,
          lastWarmAt: snap.at,
          warming: false,
          fromSnapshot: true,
        };
      }
    }
    if (_pool.lastWarmAt === 0 || now - _pool.lastWarmAt > _poolTtlMs(env)) {
      Promise.resolve()
        .then(() => refreshPool(gateway, env, { persist: true }))
        .catch(() => {});
    }
  } catch {
    /* 绝不因池维护影响调用方 */
  }
}

/**
 * broken 到期(probe-due)的模型:后台 verifyModel 复活。成功清账,失败续期并累计轮次。
 * 复用 gateway.verifyModel 的严格探测路径(与 /model UI 同一真值),in-flight 去重防惊群。
 */
function _scheduleReviveProbes(gateway, env) {
  try {
    if (!isEnabled(env) || typeof gateway.verifyModel !== 'function') {
      return;
    }
    const now = Date.now();
    for (const bucket of Object.values(_pool.adapters)) {
      for (const c of bucket.models || []) {
        const st = ledger.statusOf(_ledgerState, c.adapter, c.model, now);
        if (st !== 'probe-due') {
          continue;
        }
        const key = ledger.keyOf(c.adapter, c.model);
        if (!key || _reviveInFlight.has(key)) {
          continue;
        }
        _reviveInFlight.add(key);
        Promise.resolve()
          .then(() => gateway.verifyModel(c.adapter, c.model))
          .then((res) => {
            _ledgerState = ledger.recordProbeResult(
              _ledgerState,
              c.adapter,
              c.model,
              !!(res && res.status === 'verified'),
              Date.now(),
              _ledgerCfg(env),
              env
            );
          })
          .catch(() => {})
          .finally(() => _reviveInFlight.delete(key));
      }
    }
  } catch {
    /* fail-soft */
  }
}

// ── 账本双写入口(挂在既有记账点)────────────────────────────────────────────

/**
 * 记一次生成结果。success=true 清账;failure 按叶子分类(permanent/transient/ignore)。
 * model 缺失(composite 剥离前的原串由调用方负责传**实际送出**的模型串)→ 不记。绝不抛。
 */
function recordOutcome(ev, env = process.env) {
  try {
    if (!isEnabled(env) || !ev) {
      return;
    }
    _ledgerState = ledger.recordOutcome(
      _ledgerState,
      { ...ev, at: Number.isFinite(Number(ev.at)) ? Number(ev.at) : Date.now() },
      _ledgerCfg(env),
      env
    );
  } catch {
    /* 记账失败绝不影响生成 */
  }
}

// ── 排序(消费入口)──────────────────────────────────────────────────────────

/**
 * 判断某个候选是不是「必须先有人点头才能用」的委派入口。
 *
 * 背景：claude 适配器把同一模型列成 `::auto`/`::direct`/`::bridge` 三个连接模式。
 * `::auto` 自带「有 Anthropic key 走 direct、否则 bridge」的裁决，本机没配 key 时
 * 它落 bridge —— bridge 是 spawn 本地 Claude Code CLI 的**外部智能体委派**，按
 * `delegationGate` 的设计必须先获用户批准，而 auto 档**不豁免**这道闸
 * （见 aiGatewayRoutingMethods.js「auto 档不豁免本闸」）。
 *
 * 于是自动选路选中它 = 必然被闸门拒（errorType=delegation_denied）。那个错误类型
 * 不在健康账本的 transient 白名单里，账本记 ignore、不熔断，冷却也不收
 * （gatewaySkipFastFail 让它「跳过」而非「冷却」）—— 于是每一轮都重蹈覆辙，
 * 每次白付一次委派拒绝的往返（本机实测约 4.7s）。
 *
 * 这里把这类入口从自动候选池里剔掉：自动选路的语义是「自己挑一个能用的」，
 * 不是「挑一个等人批准才行的」。用户显式钉选某模型时走的不是这条路径，
 * 那时委派闸照常弹窗 asking，用户点同意即可——所以这里只影响 auto，不砍功能。
 *
 * 口径与运行时一致：复用 delegationGate.resolveDelegationRequirement，
 * 不另造「哪些算委派通道」的判定（避免两处口径漂移）。只拦「明确自述需要委派」
 * 的入口；「没自述」时无从判断该适配器走 HTTP 还是本地进程，交给运行时闸门自己
 * fail-closed，候选池阶段不误拦。
 *
 * @param {object} gateway AIGateway 实例
 * @param {string} adapterKey
 * @param {string} model
 * @param {object} [options] 透传给 declaresDelegation 的请求选项
 * @returns {boolean} true = 需审批的委派入口，不该进自动候选池
 */function _needsDelegationApproval(gateway, adapterKey, model, options) {
  try {
    const gate = require('./delegationGate');
    if (!gate || typeof gate.resolveDelegationRequirement !== 'function') return false;
    // 非委派型适配器直接放行（gate 内部同口径判定）
    if (typeof gate.isExternalDelegationAdapter === 'function'
      && !gate.isExternalDelegationAdapter(adapterKey)) {
      return false;
    }
    // 与本文件其余部分同口径（refreshPool 读的是 _adapters）：私有字段优先，
    // 公开访问器兜底，两者同源。
    const entries = Array.isArray(gateway && gateway._adapters)
      ? gateway._adapters
      : (typeof (gateway && gateway.getAdapters) === 'function'
        ? gateway.getAdapters.call(gateway) || []
        : []);
    if (!entries.length) return false;
    const entry = entries.find((e) => e && String(e.key || '') === String(adapterKey || ''));
    if (!entry) return false;
    // 适配器实例在场时用与级联剔除同一判据（defaultsToDelegation）：没自述的外部
    // 通道也按 fail-closed 视为委派入口，自动候选池不得挑它去弹审批卡（2026-12-17）。
    try {
      if (
        entry.adapter &&
        typeof gate.defaultsToDelegation === 'function' &&
        gate.defaultsToDelegation(entry)
      ) {
        return true;
      }
    } catch {
      /* fall through to resolveDelegationRequirement */
    }
    const need = gate.resolveDelegationRequirement(entry, { ...(options || {}), model });
    // 只拦「明确自述需要委派」的入口（declared === true）。
    // 「没自述」（no-declaration）时运行时闸门自己会 fail-closed 拒绝，但候选池阶段
    // 不拦：那里我们无从判断该适配器到底走 HTTP 还是本地进程，误拦会把整条通道
    // 踢出池（测试替身没有 adapter 字段时正是如此）。
    return !!(need && need.gated && need.declared === true);
  } catch {
    // 判不了就放行：宁可多试一次候选，也不因为辅助判定失败而把整个池清空
    return false;
  }
}

// 凭据被上游拒绝的错误类型（401/403 语义）。这类失败不是「暂时抖一下」——
// 凭据不会在几十秒内自己恢复,而普通快失败冷却只有 30s,过期后该通道立刻
// 重新进池,于是自动选路每轮都先撞一次认证失败(本机实测 claude 通道每轮
// 白付一次往返才回退到可用通道)。
const _CREDENTIAL_ERROR_TYPES = new Set(['auth', 'permission', 'auth_permanent']);

/**
 * 凭据被拒的通道是否仍应排除在自动候选池之外。
 *
 * 与健康账本的分工:账本有意把 auth 归 ignore(保守——凭据可能正在轮换),
 * 所以它不会熔断这条通道;快失败冷却又只覆盖 30s。这里补的是**选路侧**的
 * 排除:窗口内(默认 10min)刚因凭据被拒过的通道,自动选路不再选它。
 *
 * 边界:
 *   - 只看**通道最近一次**失败(内存镜像 `_adapterLastError`),不猜更早的历史;
 *   - 通道级判定,不按模型连坐(同通道换模型仍可能有效);
 *   - 窗口可由 KHY_AUTO_CREDENTIAL_EXCLUDE_MS 配,配 0 即关闭本排除;
 *   - 用户显式钉选某模型时不走这条路径,那条路仍会真实尝试并如实报错。
 *
 * @param {object} gateway
 * @param {string} adapterKey
 * @param {object} [env]
 * @returns {boolean} true = 该通道刚被上游拒了凭据,不该进自动候选池
 */
function _isCredentialRejected(gateway, adapterKey, env = process.env) {
  try {
    const windowMs = Number(
      (env && env.KHY_AUTO_CREDENTIAL_EXCLUDE_MS !== undefined
        ? env.KHY_AUTO_CREDENTIAL_EXCLUDE_MS
        : '600000') || 0
    );
    if (!Number.isFinite(windowMs) || windowMs <= 0) return false;
    const last = gateway && gateway._adapterLastError
      ? gateway._adapterLastError[adapterKey]
      : null;
    if (!last) return false;
    const type = String(last.errorType || '').trim().toLowerCase();
    if (!_CREDENTIAL_ERROR_TYPES.has(type)) return false;
    const elapsed = Date.now() - Number(last.at || 0);
    if (!Number.isFinite(elapsed) || elapsed < 0) return false;
    return elapsed <= windowMs;
  } catch {
    return false;
  }
}

/**
 * 全局跨渠道排序。返回 null = 不可用(门关 / 池空),调用方逐字节走旧 autoSelectModel。
 *
 * 候选过滤顺序（全部 fail-soft）：本轮已失败组合（opts.exclude）→ 需用户批准的
 * 委派入口（auto 档不豁免委派闸，选中必被拒，见 _needsDelegationApproval）
 * → 凭据刚被拒的通道（auth 类失败不熔断，见 _isCredentialRejected）
 * → 模型健康账本 broken/probe-due/tripped → 通道级快失败冷却（`gateway._getRecentFastFail`，同步内存镜像）
 * → 档位带/能力/上下文够用（交 rankAutoModels）→ 软排序（延迟/并发/失败衰减，门控默认开）。
 * `opts.requiredContextTokens` 为有限正数时，窗口已知且装不下的候选出池（未知窗口保留）。
 *
 * @param {object} gateway  AIGateway 实例（注入，防 require 环）
 * @param {string} taskType
 * @param {{taskScale?:string, max?:number, mode?:object, budgetRatio?:number,
 *          capabilityRequired?:string, escalate?:object, conditional?:object,
 *          requiredContextTokens?:number, exclude?:Array<string|{adapter:string,model:string}>}} [opts]
 * @param {object} [env]
 * @returns {{winner:{model:string,adapter:string}|null, ranked:Array, skipped:Array,
 *            poolReady:boolean}|null}
 */
function rank(gateway, taskType, opts = {}, env = process.env) {
  try {
    if (!isEnabled(env)) {
      return null;
    }
    ensurePool(gateway, env);
    const now = Date.now();
    const c = _ledgerCfg(env);
    // 软排序权重(门关 → null → 叶子走离散排序,与今日一致)。
    const softOpts = _softScoreOpts(env);
    // 本请求已失败的 (adapter, model) 组合:重排时剔除,避免再选中刚失败的那个。
    // 接受 'a|m' 字符串或 {adapter, model};key 与账本同口径(小写 + 剥 ::mode)。
    const exclude = new Set();
    if (Array.isArray(opts && opts.exclude)) {
      for (const x of opts.exclude) {
        const k = typeof x === 'string' ? x : ledger.keyOf(x && x.adapter, x && x.model);
        if (k) {
          exclude.add(String(k).toLowerCase());
        }
      }
    }
    // 窗口静态真源只取一次（潜在 env 覆盖，绝不抛）。
    let resolveStaticWindow = null;
    try {
      resolveStaticWindow = require('../../constants/modelContextWindows').resolveModelContextWindow;
    } catch {
      resolveStaticWindow = null;
    }
    const candidates = [];
    const skipped = [];
    for (const bucket of Object.values(_pool.adapters)) {
      for (const m of bucket.models || []) {
        const _pairKey = ledger.keyOf(m.adapter, m.model);
        if (_pairKey && exclude.has(_pairKey)) {
          skipped.push({ adapter: m.adapter, model: m.model, reason: 'failed_this_turn' });
          continue;
        }
        // 需用户批准的委派入口不进自动候选池（见 _needsDelegationApproval 注释）：
        // auto 档不豁免委派闸，选中它必然被拒，且该失败不熔断 → 每轮白付一次往返。
        if (_needsDelegationApproval(gateway, m.adapter, m.model, opts)) {
          skipped.push({ adapter: m.adapter, model: m.model, reason: 'delegation_pending' });
          continue;
        }
        // 凭据刚被上游拒过的通道不进自动候选池（见 _isCredentialRejected 注释）：
        // 凭据不会自己恢复，而快失败冷却只有 30s，过期后该通道立刻重新进池。
        if (_isCredentialRejected(gateway, m.adapter, env)) {
          skipped.push({ adapter: m.adapter, model: m.model, reason: 'credential_rejected' });
          continue;
        }
        const st = ledger.statusOf(_ledgerState, m.adapter, m.model, now);
        if (st === 'broken' || st === 'probe-due') {
          skipped.push({
            adapter: m.adapter,
            model: m.model,
            reason: st === 'broken' ? 'model_not_found' : 'probe-due',
          });
          continue;
        }
        if (st === 'tripped') {
          // transient 熔断(窗口内 ≥3 次):短暂后置,不当永久坏——进 cooldown 让 rank 滤除。
          skipped.push({ adapter: m.adapter, model: m.model, reason: 'rate_flapped' });
          continue;
        }
        // 通道级冷却:快失败缓存里还在窗口内的通道本轮到不了（请求会在 inspectCachedFastFail
        // 处被虚跳过）。把它排进候选只会让「自动选型」选到一个即将被跳过的通道，
        // 因此这里直接出池；全池都被跳空时 winner=null → 调用方回落旧路径（旧路径有 half-open 探活）。
        let channelCached = null;
        try {
          channelCached =
            typeof gateway._getRecentFastFail === 'function'
              ? gateway._getRecentFastFail(m.adapter)
              : null;
        } catch {
          channelCached = null;
        }
        if (channelCached) {
          // 与级联里的冷却放行同口径:model_not_found 是**按模型**的错误、server_error
          // 是按池的错误 —— 当前候选与造成冷却的模型/池不同时,该冷却不应连坐。
          // 不这么做的话「同渠道换模型」在 rank 侧永远看不到该渠道(整条被 channel_cooldown
          // 跳过),请求内重排的同渠道分支就成了死代码。
          let _bypass = false;
          try {
            _bypass = require('./modelNotFoundCooldownScope').shouldBypassModelNotFoundCooldown({
              cached: channelCached,
              currentModel: m.model,
              env,
            });
          } catch {
            _bypass = false;
          }
          if (!_bypass) {
            try {
              _bypass = require('./serverErrorCooldownScope').shouldBypassServerErrorCooldown({
                cached: channelCached,
                currentModel: m.model,
                env,
              });
            } catch {
              _bypass = false;
            }
          }
          if (!_bypass) {
            skipped.push({ adapter: m.adapter, model: m.model, reason: 'channel_cooldown' });
            continue;
          }
        }
        // 窗口:适配器实测缓存优先；未命中回落静态表（保守值，绝不把未知当 0 排除）。
        // 查表用归一后的模型名:池里是 `claude-opus-5-5::auto`,窗口缓存/静态表按裸名键控。
        const _lookupModel = ledger.normalizeModelKey(m.model) || m.model;
        let contextWindow = 0;
        try {
          const gwWin =
            typeof gateway.getModelContextWindow === 'function'
              ? Number(gateway.getModelContextWindow(_lookupModel))
              : 0;
          if (Number.isFinite(gwWin) && gwWin > 0) {
            contextWindow = Math.floor(gwWin);
          } else if (resolveStaticWindow) {
            const staticWin = Number(resolveStaticWindow(_lookupModel, 0, env));
            if (Number.isFinite(staticWin) && staticWin > 0) {
              contextWindow = Math.floor(staticWin);
            }
          }
        } catch {
          contextWindow = 0;
        }
        // 软排序的旁账读数(全部 fail-soft,未知即中性):
        //   延迟 EWMA(只统计成功往返;陈旧样本 → 0 → 叶子按 0.5 中性处理)
        //   在途数(进程内并发,见 adapterInflight)
        //   健康惩罚(距上次失败按半衰期衰减,恢复平滑)
        let latencyEmaMs = 0;
        try {
          const _lat = ledger.latencyOf(_ledgerState, m.adapter, m.model, now, c);
          if (_lat && Number(_lat.emaMs) > 0) {
            latencyEmaMs = Number(_lat.emaMs);
          }
        } catch {
          latencyEmaMs = 0;
        }
        let inflight = 0;
        try {
          inflight = Number(adapterInflight.get(m.adapter)) || 0;
        } catch {
          inflight = 0;
        }
        let healthPenalty = 0;
        try {
          healthPenalty = ledger.healthPenalty(_ledgerState, m.adapter, m.model, now, c);
        } catch {
          healthPenalty = 0;
        }
        candidates.push({
          ...m,
          tier: undefined,
          status: 'active',
          contextWindow,
          latencyEmaMs,
          inflight,
          healthPenalty,
          // P1 质量域观察：模型名 → frontier/strong/economy/unknown；只进票据，不参与排序。
          qualityClass: modelQuality.classOf(m.model, _qualityPolicy()),
        });
      }
    }
    // P0 路由票据：把「池是否热」与「候选指纹」带出 rank，调用方只记录不改路。
    // cold/warming/ready 的判据与 ensurePool 的 lastWarmAt/warming 同源，不另造状态。
    const poolState = _pool.warming
      ? 'warming'
      : _pool.lastWarmAt === 0
        ? 'cold'
        : 'ready';
    const poolSource = _pool.lastWarmAt === 0 ? 'none' : _pool.fromSnapshot ? 'snapshot' : 'live';
    if (candidates.length === 0) {
      return {
        winner: null,
        ranked: [],
        skipped,
        poolReady: false,
        poolState,
        poolSource,
        candidateCount: 0,
        candidateCountAll: 0,
        qualityFilteredCount: 0,
        poolHash: '',
      };
    }
    // 质量域 apply（opt-in）：在进入 tier/软分排序之前，先把候选收窄到当前档位允许的
    // frontier/strong/economy/unknown。默认关 → rankCandidates === candidates，逐字节回退。
    let rankCandidates = candidates;
    let qualityFilteredCount = 0;
    if (_qualityApplyEnabled(env)) {
      const allowed = new Set(
        modelQuality.allowedClassesForMode(opts && opts.mode, opts && opts.demandTier)
      );
      const filtered = candidates.filter((c) =>
        allowed.has(String(c.qualityClass || 'unknown'))
      );
      if (filtered.length > 0) {
        rankCandidates = filtered;
        qualityFilteredCount = candidates.length - filtered.length;
      }
    }
    const candidateHash = routeTicket.stableHash(
      rankCandidates.map(
        (c) => `${String(c.adapter || '').toLowerCase()}|${String(c.model || '').toLowerCase()}`
      )
    );

    // [DESIGN-ARCH-185] §5.4 pass D：档位带约束 + 成本项。两者都是**可选**的 ——
    // 调用方没给 mode 时走下面这条旧路径，位次与今日逐字节一致。
    let band = null;
    let lambda = null;
    let priceOf = null;
    let priceStates = null;
    const mode = opts && opts.mode && typeof opts.mode === 'object' ? opts.mode : null;
    try {
      if (mode) {
        band = { floorIdx: mode.floorIdx, ceilingIdx: mode.ceilingIdx };
        const mp = require('../modelPricing');
        priceStates = mp.priceCoverage(rankCandidates.map((x) => x.model));
        // 只要池里有一个价格不可知，λ 就整项退出：否则那个「不知道多少钱」的
        // 候选会被系统性饿死（§5.4 的硬规则）。
        if (priceStates.allUsable) {
          const rm = require('./routingMode');
          lambda = rm.lambdaFor(mode, {
            coverage: priceStates,
            budgetRatio: Number.isFinite(opts.budgetRatio) ? opts.budgetRatio : undefined,
          });
          if (Number.isFinite(lambda)) {
            priceOf = (m) => {
              const p = mp.resolvePrice(m);
              if (!mp.isCostUsable(p.state) || !p.price) return null;
              // 每轮期望成本用同一权重近似（无法预知 token 时按 1:1 折中）
              return p.price.input + p.price.output;
            };
          }
        }
      }
    } catch {
      band = band && mode ? band : null;
      lambda = null;
      priceOf = null;
    }

    const ranked = autoModelSelect.rankAutoModels(taskType, rankCandidates, {
      taskScale: opts && opts.taskScale,
      max: opts && opts.max,
      // 上下文够用过滤（纯叶子 opt-in）：只在调用方给了有限正数时生效。
      requiredContextTokens: Number.isFinite(Number(opts && opts.requiredContextTokens))
        ? Number(opts.requiredContextTokens)
        : undefined,
      // 软排序(延迟/并发/失败衰减)只在门开时传给叶子;门关时该实参不存在。
      softScore: softOpts || undefined,
      band,
      lambda,
      priceOf,
    });
    const bandEmptied = mode && ranked.length === 0 && rankCandidates.length > 0;
    // margin = top1 与 top2 的分数差。只有走连续打分时才有；离散排序下返回 null，
    // 让调用方知道「低置信升档」这一判据当前不可用，而不是拿 0 假装算过。
    const margin =
      ranked.length >= 2 && Number.isFinite(ranked[0].score) && Number.isFinite(ranked[1].score)
        ? Number((ranked[0].score - ranked[1].score).toFixed(6))
        : null;
    // 整渠道连续 N 轮 broken→探活失败:该渠道头名若来自耗尽渠道,降入尾部(只动位次不动集合)。
    const exhausted = new Set();
    for (const r of ranked) {
      const rounds = ledger.brokenRounds(_ledgerState, r.adapter, r.model);
      if (rounds >= c.channelExhaustedRounds) {
        exhausted.add(r.adapter);
      }
    }
    let finalRanked =
      exhausted.size > 0
        ? [
            ...ranked.filter((r) => !exhausted.has(r.adapter)),
            ...ranked.filter((r) => exhausted.has(r.adapter)),
          ]
        : ranked;

    // [MGMT-PLAN-011] L6 条件路由（借鉴 Portkey conditionalRouter）——**可选**。
    // 必须放在**排序之后**：rankAutoModels 会按自己的分数重排，若在输入侧调序会被
    // 整个丢掉（第一版正是这么错的，测试当场抓到：prioritize 换了输入次序，
    // ranked[0] 却仍是分数最高的那个）。
    // 语义是「命中则把该 adapter 的候选提到前列」，不是硬过滤——硬过滤会在 target
    // 不可用时清空池子（Portkey 由 fallback 链兜底，本壳暂无该链）。
    // 调用方不给 opts.conditional 时 matchConditional 返回 null、prioritize 原样返回
    // 同一个数组引用 ⇒ 下游与今日逐字节一致。
    let conditionalInfo = null;
    const conditional = opts && opts.conditional && typeof opts.conditional === 'object'
      ? opts.conditional
      : null;
    if (conditional) {
      try {
        const cr = require('./conditionalRoute');
        const ctx = conditional.ctx && typeof conditional.ctx === 'object' ? conditional.ctx : {};
        const pri = cr.prioritize(finalRanked, cr.matchConditional(conditional, ctx));
        if (pri.ordered !== finalRanked) {
          // 只在真的发生了重排时替换，避免无命中也造出一个新数组
          finalRanked = pri.ordered;
        }
        conditionalInfo = {
          applied: pri.applied,
          target: pri.target,
          via: pri.via,
          matchedCount: pri.matchedCount,
        };
      } catch {
        // 叶子不可用 → 原样列表，逐字节回退（本壳「绝不抛」契约）
        conditionalInfo = null;
      }
    }

    // §5.5 升档：在**已排好序**的列表上收紧 floor（只保留 ≥ 升档结果的档位），
    // 不重排、不重新打分 —— 升档的语义是「排除太弱的选项」，不是「换个排序键」。
    // 放在 rank 内部而不是调用方，是因为只有这里拿得到候选池。
    let escalatedFrom = null;
    let escalateReason = null;
    let abstained = false;
    let outRanked = finalRanked;
    const escCtx = opts && opts.escalate && typeof opts.escalate === 'object' ? opts.escalate : null;
    if (escCtx && mode && finalRanked.length > 0) {
      try {
        const rm = require('./routingMode');
        // 调用方（generate）拿不到 margin —— 它就是本函数上面刚算出来的那个差值。
        // 此前 escCtx.margin 恒为 undefined，于是「卡里 auto.escalateOn 声明了 lowMargin」
        // 与「margin+demand 双低时弃权」这两条在生产路径上**永远不可能触发**：
        // 叶子测试全是手工构造 ctx 才过的，S1 样本里也永远不会出现 escalate=lowMargin。
        // 显式给了有限值的调用方仍然优先。
        const escIn = Object.assign({}, escCtx, {
          tier: finalRanked[0].tier,
          margin: Number.isFinite(escCtx.margin) ? escCtx.margin : margin,
        });
        const esc = rm.applyEscalation(mode, escIn);
        abstained = !!esc.abstained;
        if (esc.changed && esc.tier) {
          const floorIdx = rm.tierIdx(esc.tier);
          if (Number.isFinite(floorIdx)) {
            const tightened = finalRanked.filter(
              (r) => rm.tierIdx(r.tier) <= floorIdx && rm.tierIdx(r.tier) >= mode.ceilingIdx
            );
            if (tightened.length > 0) {
              escalatedFrom = finalRanked[0];
              escalateReason = esc.reason;
              outRanked = tightened;
            }
            // 收紧后为空 → **不**强行放宽（那等于让升档变成越界许可），保持原列表并记原因。
            else escalateReason = `${esc.reason}（收紧后无候选，保持原档）`;
          }
        }
      } catch {
        /* 升档失败不影响排序结果 */
      }
    }
    // §8-⑦ / §5.1：能力要求必须真的参与筛选。此前 `capabilityRequired` 被算出来、
    // 也被写进样本，却**没有任何消费方** —— 于是「无带该能力的候选时绝不降级硬答」
    // 只是一句写在文档里的话（185 §16.4w）。
    //
    // 三态而不是一刀切，这一点是整条判据的要害：
    //   合格      → 留
    //   已知不合格 → 淘汰（能力表里有这个渠道，但那一项为 0/缺）
    //   未知      → **留**并计数。能力表里没有的渠道（自建、私有适配器）很多，
    //     照 `meetsRequirements` 那种「未知即不满足」的语义去筛，会把好候选
    //     整池淘汰掉，表现为「没有可用模型」—— 那是把仪器的无知当成产品结论。
    let capabilityBlocked = null;
    let capabilityDropped = 0;
    let capabilityUnknown = 0;
    const capRequired = opts && typeof opts.capabilityRequired === 'string' ? opts.capabilityRequired.trim() : '';
    if (mode && capRequired && outRanked.length > 0) {
      try {
        const { getCapabilityRegistry } = require('./capabilityRegistry');
        const reg = getCapabilityRegistry(gateway);
        const minScore = Number((env || process.env).KHY_ROUTE_CAPABILITY_MIN_SCORE) || 1;
        const kept = [];
        for (const c of outRanked) {
          const caps = reg.getCapabilities(c.adapter);
          if (!caps) {
            capabilityUnknown += 1;
            kept.push(c);
            continue;
          }
          if ((Number(caps[capRequired]) || 0) >= minScore) kept.push(c);
          else capabilityDropped += 1;
        }
        // 只剩「未知」时不算被挡：那仍是仪器不知道，不是确实没有能力。
        if (kept.length === 0 && capabilityDropped > 0) {
          capabilityBlocked = capRequired;
          // 被挡就必须**没有赢家**。只挂一个 blocked 标记却照样给出不识图的头名，
          // 等于把「绝不降级硬答」这句承诺留给下游去自觉执行 ——
          // 第一版就是这么错的（测试直接抓到：blocked 已置位，winner 仍是无 vision 的渠道）。
          // 清空后 S3 的 apply 分支天然不进入（它要求 winner），旧路径原样接管。
          outRanked = [];
        } else if (kept.length !== outRanked.length) outRanked = kept;
      } catch {
        /* 能力表不可用 ⇒ 不筛选，也不谎报成筛过 */
      }
    }

    // P1 质量域观察：把候选的 qualityClass 挂到最终 ranked 上，并算出「质量优先会选谁」。
    // 只记录，不参与上面的排序/升档/能力筛选；P2 再讨论 apply。
    const qualityByKey = new Map(
      rankCandidates.map((c) => [routeTicket.pairKey(c), String(c.qualityClass || 'unknown')])
    );
    const outWithQuality = outRanked.map((r) => ({
      ...r,
      qualityClass: qualityByKey.get(routeTicket.pairKey(r)) || 'unknown',
    }));
    const qualityPick = modelQuality.choose(outWithQuality, {
      mode,
      demandTier: opts && opts.demandTier,
    });
    const winnerRow = outWithQuality.length > 0 ? outWithQuality[0] : null;
    const qualityDiffers =
      !!qualityPick &&
      !!winnerRow &&
      routeTicket.pairKey(qualityPick) !== routeTicket.pairKey(winnerRow);

    return {
      winner: winnerRow,
      ranked: outWithQuality,
      skipped,
      poolReady: true,
      // P0 票据读数：池状态 / 候选数 / 候选指纹。加法字段，不改排序与 apply 路径。
      poolState,
      poolSource,
      candidateCount: rankCandidates.length,
      candidateCountAll: candidates.length,
      qualityFilteredCount,
      poolHash: candidateHash,
      margin,
      // P1 质量域观察读数：质量优先会选谁、是否与当前 winner 不同。
      quality: {
        pick: qualityPick
          ? {
              adapter: qualityPick.adapter,
              model: qualityPick.model,
              qualityClass: qualityPick.qualityClass || 'unknown',
            }
          : null,
        differs: qualityDiffers,
        allowed: modelQuality.allowedClassesForMode(mode, opts && opts.demandTier),
      },
      escalatedFrom,
      escalateReason,
      abstained,
      // 能力筛选的全过程读数。`unknown` 单独列出来，理由同上：看不见「有多少是仪器不知道」，
      // 「淘汰了 3 个」就会被读成「只有 1 个可用」。
      capability: capRequired
        ? {
            required: capRequired,
            blocked: capabilityBlocked,
            dropped: capabilityDropped,
            unknown: capabilityUnknown,
            kept: outRanked.length,
          }
        : null,
      // 成本项到底有没有参与、为什么没参与 —— 状态行与 route-replay 都要能点名，
      // 不许出现「看起来按成本路由了，其实 λ 早退出了」这种不可见的降级。
      cost: {
        lambda,
        participated: Number.isFinite(lambda),
        coverage: priceStates,
        bandEmptied: !!bandEmptied,
      },
      // 软排序是否参与(延迟 EWMA / 在途数 / 失败衰减)。门关时 enabled:false ——
      // 让消费方区分「没开」与「开了但全体样本未知」(后者软分恒定、位次不变)。
      soft: softOpts ? { enabled: true, weights: { ...softOpts } } : { enabled: false },
      // 条件路由的读数。没配 conditional 时为 null（而不是一个空对象）——
      // 让消费方能区分「没开条件路由」与「开了但没命中」。
      conditional: conditionalInfo,
    };
  } catch {
    return null;
  }
}

// ── S1 观察:分歧样本落盘 ────────────────────────────────────────────────────

function _appendObservation(lineObj, env) {
  try {
    if (!_observeEnabled(env)) {
      return;
    }
    const file = _observePath(env || process.env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > _OBSERVE_MAX_BYTES) {
        const keep = fs
          .readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean);
        // 裁剪**不许销毁证据**：§15 R6 说这些样本是升档判据的唯一存量，
        // 而这里丢掉的正是**最早**那一批 —— 恰好是证明 S1→S2 达标的那一半。
        // 所以先把要移出热文件的半段追加进归档（append-only），再重写热文件。
        const dropped = keep.slice(0, Math.floor(keep.length / 2));
        try {
          fs.appendFileSync(file + '.archive.jsonl', dropped.join('\n') + '\n', 'utf8');
        } catch {
          /* 归档失败则**不裁剪**：宁可热文件超尺寸，也不静默丢样本 */
          throw new Error('archive-failed');
        }
        fs.writeFileSync(file, keep.slice(Math.floor(keep.length / 2)).join('\n') + '\n', 'utf8');
      }
    } catch {
      /* 裁剪失败照写不拦 */
    }
    fs.appendFileSync(file, JSON.stringify(lineObj) + '\n', 'utf8');
  } catch {
    /* 观察落盘绝不影响生成 */
  }
}

/**
 * ── turnId：把 select / failure / outcome 三类样本连成一轮 [DESIGN-ARCH-185] §3.5/§6.1 ──
 *
 * 修复前的事实：observeSelection 落 {ev:'select', at}，observeFailure 落 {ev:'failure', at}，
 * 两者只靠「时间邻接」离线 join —— 于是「选了它之后这一轮到底成没成、花了多少」连不起来。
 * 论文整个学习阶梯都建立在那条记录流上；不补 key，S1 的 200 条毕业判据永远不可判定。
 *
 * 计数器是**进程内状态**（与 ucbRouter 的臂统计同性质：不是 durable truth，重启就重新计数），
 * 所以 turnId 的唯一性范围是「本进程 × 本 session」。跨进程写同一个 jsonl 时可能撞号，
 * 这一点由 `pid` 字段兜住（重放工具按 pid+turnId 组合去重），不假装全局唯一。
 */
const _turnSeq = new Map(); // sessionId → 递增序号
const _openTurns = new Map(); // turnId → { at, sessionId }

function _pid() {
  return typeof process !== 'undefined' && process.pid ? String(process.pid) : 'na';
}

/**
 * 开一轮。返回 turnId，调用方必须把它塞进 options 并在记账点回传。
 * 绝不抛：任何异常都返回一个仍可用于 join 的降级 id。
 */
function beginTurn(ctx = {}) {
  try {
    const sid = String((ctx && ctx.sessionId) || 'anon');
    const seq = (_turnSeq.get(sid) || 0) + 1;
    _turnSeq.set(sid, seq);
    const turnId = `${_pid()}:${sid}:${seq}`;
    _openTurns.set(turnId, { at: Date.now(), sessionId: sid });
    // 防泄漏：只保留最近 500 个开着的轮次（成功/失败记账会主动删）
    if (_openTurns.size > 500) {
      for (const k of Array.from(_openTurns.keys()).slice(0, _openTurns.size - 500)) {
        _openTurns.delete(k);
      }
    }
    return turnId;
  } catch {
    return `${_pid()}:fallback:${Date.now()}`;
  }
}

/** 收尾一轮：ok / 成本 / token / 验证信号。turnId 缺失则不写（宁缺毋假）。 */
function observeOutcome(ev = {}, env = process.env) {
  try {
    if (!ev || !ev.turnId) return;
    _openTurns.delete(String(ev.turnId));
    _appendObservation(
      {
        ev: 'outcome',
        v: 1,
        turnId: String(ev.turnId),
        pid: _pid(),
        at: Number.isFinite(Number(ev.at)) ? Number(ev.at) : Date.now(),
        ok: !!ev.ok,
        errorType: ev.errorType ? String(ev.errorType) : null,
        mode: ev.mode ? String(ev.mode) : null,
        picked: ev.picked && typeof ev.picked === 'object' ? ev.picked : null,
        priceState: ev.priceState ? String(ev.priceState) : null,
        costUSD: Number.isFinite(Number(ev.costUSD)) ? Number(ev.costUSD) : null,
        tokens: ev.tokens && typeof ev.tokens === 'object' ? ev.tokens : null,
        // verify 位刻意留空也写 null：填不满是已知缺口（§2.3），不假装已有
        verify: ev.verify === undefined ? null : ev.verify,
        latencyMs: Number.isFinite(Number(ev.latencyMs)) ? Number(ev.latencyMs) : null,
      },
      env
    );
  } catch {
    /* fail-soft */
  }
}

/** 当前开着几轮（给 route-replay 与调试用）。 */
function openTurnCount() {
  return _openTurns.size;
}

/**
 * S1:选型时刻样本。「旧选了 X / 新会选 Y / 当时账本跳过了谁」——升档判据的分歧记录。
 * legacy 来自既有 autoSelectModel 的返回(此刻仍照旧生效)。绝不抛。
 */
function observeSelection(ctx, env = process.env) {
  try {
    if (!ctx || !ctx.legacy) {
      return;
    }
    const rec = ctx.ranked && ctx.ranked.length > 0 ? ctx.ranked[0] : null;
    const legacyModel = String((ctx.legacy && ctx.legacy.model) || '');
    const divergent = !!(
      rec &&
      (rec.adapter !== String(ctx.legacy.adapter || '') ||
        (rec.model && rec.model.toLowerCase() !== legacyModel.toLowerCase()))
    );
    _appendObservation(
      {
        ev: 'select',
        v: 1,
        // turnId 是本轮 join 的锚。缺失时不伪造 —— 宁可留下一条无法关联的样本，
        // 也不写一个「看起来能连上其实连不上」的 id（那会污染 §6.3 的全部统计）。
        turnId: ctx.turnId ? String(ctx.turnId) : null,
        pid: _pid(),
        at: Date.now(),
        mode: ctx.mode ? String(ctx.mode) : null,
        taskType: String(ctx.taskType || ''),
        legacy: { adapter: String(ctx.legacy.adapter || ''), model: legacyModel || null },
        rec: rec ? { adapter: rec.adapter, model: rec.model, tier: rec.tier } : null,
        divergent,
        skipped: Array.isArray(ctx.skipped) ? ctx.skipped.slice(0, 10) : [],
        // 四道 pass 的结果（S1 只记录不改道）。routeDemand 未接入时为 null。
        demand: ctx.demand && typeof ctx.demand === 'object'
          ? {
              tier: ctx.demand.tier || null,
              demand: Number.isFinite(ctx.demand.demand) ? ctx.demand.demand : null,
              flags: Array.isArray(ctx.demand.flags) ? ctx.demand.flags.slice(0, 8) : [],
              admitted: !!ctx.demand.admitted,
              reasons: Array.isArray(ctx.demand.reasons) ? ctx.demand.reasons.slice(0, 4) : [],
              capabilityRequired: ctx.demand.capabilityRequired || null,
              // §15-2 自查标记：这一轮的判断里有几条来自执行状态。
              // 不落这一行的话，`decide` 里算出来的 queryOnly 只活在内存里 ——
              // 「把事实写进样本」才是这条红线的可验收形态（同 margin 的处理方式）。
              stateInputs: ctx.demand.stateInputs && typeof ctx.demand.stateInputs === 'object'
                ? {
                    present: Array.isArray(ctx.demand.stateInputs.present) ? ctx.demand.stateInputs.present : [],
                    absent: Array.isArray(ctx.demand.stateInputs.absent) ? ctx.demand.stateInputs.absent : [],
                    // 判定用的独立信号。不列进白名单的话，样本里只剩 queryOnly 这个布尔，
                    // 谁都看不出「为什么算有/没有执行状态」—— M11 那次就是这么丢字段的。
                    independent: Array.isArray(ctx.demand.stateInputs.independent)
                      ? ctx.demand.stateInputs.independent
                      : [],
                    queryOnly: !!ctx.demand.stateInputs.queryOnly,
                  }
                : null,
            }
          : null,
        // margin 与成本参与情况：λ 标定与「低置信升档是否可达」的唯一证据来源
        margin: Number.isFinite(ctx.margin) ? ctx.margin : null,
        // 软排序参与情况:延迟/并发/失败衰减有没有进排序、权重是多少(门关时 enabled:false)。
        soft:
          ctx.soft && typeof ctx.soft === 'object'
            ? {
                enabled: !!ctx.soft.enabled,
                weights:
                  ctx.soft.weights && typeof ctx.soft.weights === 'object'
                    ? ctx.soft.weights
                    : null,
              }
            : null,
        // §5.4 标定输入的目标侧（档卡 strongShare）。不落白名单就只活在内存里 ——
        // 这条本方案已经栽过三次（M11 queryOnly、M15 independent、M26 capability/beta）。
        strongTarget: Number.isFinite(ctx.strongTarget) ? ctx.strongTarget : null,
        // §5.5 升档痕迹：route-replay 靠它统计升档率（豁免率 <20% 是 S3 的毕业判据之一）
        escalatedFrom:
          ctx.escalatedFrom && typeof ctx.escalatedFrom === 'object'
            ? { model: ctx.escalatedFrom.model || null, tier: ctx.escalatedFrom.tier || null }
            : null,
        escalateReason: ctx.escalateReason ? String(ctx.escalateReason) : null,
        abstained: !!ctx.abstained,
      // §8-⑦ 的读数也要落盘：筛选发生过几次、淘汰几个、有几个是「仪器不知道」，
      // 只留在内存里就等于没做（M11/M15 两次都是栽在样本投影的白名单上）。
      capability: ctx.capability && typeof ctx.capability === 'object'
        ? {
            required: typeof ctx.capability.required === 'string' ? ctx.capability.required : null,
            blocked: typeof ctx.capability.blocked === 'string' ? ctx.capability.blocked : null,
            dropped: Number.isFinite(ctx.capability.dropped) ? ctx.capability.dropped : 0,
            unknown: Number.isFinite(ctx.capability.unknown) ? ctx.capability.unknown : 0,
            kept: Number.isFinite(ctx.capability.kept) ? ctx.capability.kept : 0,
          }
        : null,
      // β 的载体读数同 §8-⑦ 的纪律：不在白名单里就等于没测（M11/M15 两次都栽在这道上）。
      beta: ctx.beta && typeof ctx.beta === 'object'
        ? {
            declared: String(ctx.beta.declared || 'auto'),
            carried: !!ctx.beta.carried,
          }
        : null,
        // §5.6 软失败原因。null = 本轮没发生。**这个字段必须真的会被写**：
        // route-replay 读它统计软失败数，若写入端恒缺，统计就是一条恒 0 的假绿。
        softFail: ctx.softFail ? String(ctx.softFail) : null,
        // [DESIGN-ARCH-218] 单模型直通的可解释字段。缺席时不写这个键，
        // 既有样本逐字节不变；route-replay 读到 path/reason 即可区分直通与打分。
        explain: ctx.explain && typeof ctx.explain === 'object'
          ? {
              candidateCount: Number.isFinite(ctx.explain.candidateCount) ? ctx.explain.candidateCount : null,
              path: ctx.explain.path ? String(ctx.explain.path) : null,
              reason: ctx.explain.reason ? String(ctx.explain.reason) : null,
              tier: ctx.explain.tier ? String(ctx.explain.tier) : null,
              filter: ctx.explain.filter ? String(ctx.explain.filter) : null,
              scores: ctx.explain.scores && typeof ctx.explain.scores === 'object' ? ctx.explain.scores : {},
              fallbackChain: Array.isArray(ctx.explain.fallbackChain) ? ctx.explain.fallbackChain : [],
              sessionLock: ctx.explain.sessionLock ? String(ctx.explain.sessionLock) : null,
              capabilityGap: ctx.explain.capabilityGap ? String(ctx.explain.capabilityGap) : null,
              probes: ctx.explain.probes && typeof ctx.explain.probes === 'object' ? ctx.explain.probes : null,
            }
          : null,
        cost: ctx.cost && typeof ctx.cost === 'object'
          ? {
              participated: !!ctx.cost.participated,
              lambda: Number.isFinite(ctx.cost.lambda) ? ctx.cost.lambda : null,
              bandEmptied: !!ctx.cost.bandEmptied,
              coverage: ctx.cost.coverage && typeof ctx.cost.coverage === 'object'
                ? { total: ctx.cost.coverage.total, usable: ctx.cost.coverage.usable }
                : null,
            }
          : null,
      },
      env
    );
  } catch {
    /* fail-soft */
  }
}

/** S1:结果时刻样本(失败原文与模型串归因),与 select 样本按时间邻接离线 join。绝不抛。 */
function observeFailure(ev, env = process.env) {
  try {
    if (!ev) {
      return;
    }
    _appendObservation(
      {
        ev: 'failure',
        v: 1,
        turnId: ev.turnId ? String(ev.turnId) : null,
        pid: _pid(),
        at: Number.isFinite(Number(ev.at)) ? Number(ev.at) : Date.now(),
        adapter: String(ev.adapter || ''),
        model: String(ev.model || '') || null,
        errorType: String(ev.errorType || '') || null,
      },
      env
    );
  } catch {
    /* fail-soft */
  }
}

/** 请求内失败后重排样本:剔除哪些失败组合、下一候选是谁、为什么(同渠道换模型 / 按 rank)。绝不抛。 */
function observeRerank(ev, env = process.env) {
  try {
    if (!ev) {
      return;
    }
    _appendObservation(
      {
        ev: 'rerank',
        v: 1,
        turnId: ev.turnId ? String(ev.turnId) : null,
        pid: _pid(),
        at: Number.isFinite(Number(ev.at)) ? Number(ev.at) : Date.now(),
        failed: Array.isArray(ev.failed) ? ev.failed.slice(0, 10) : [],
        next:
          ev.next && typeof ev.next === 'object'
            ? { adapter: ev.next.adapter || null, model: ev.next.model || null }
            : null,
        reason: ev.reason ? String(ev.reason) : null,
      },
      env
    );
  } catch {
    /* fail-soft */
  }
}

/** 只读快照(给 khy gateway status / 调试用)。绝不抛。 */
function getSnapshot(env = process.env) {
  try {
    const now = Date.now();
    const pool = {};
    for (const [k, b] of Object.entries(_pool.adapters)) {
      pool[k] = { models: (b.models || []).length, status: b.status, at: b.at };
    }
    const marked = {};
    for (const [key, e] of Object.entries(_ledgerState.entries)) {
      marked[key] = { kind: e.kind, errorType: e.errorType || null, until: e.until, rounds: e.rounds || 0 };
    }
    return {
      enabled: isEnabled(env),
      lastWarmAt: _pool.lastWarmAt,
      warming: _pool.warming === true,
      fromSnapshot: _pool.fromSnapshot === true,
      now,
      pool,
      ledger: marked,
    };
  } catch {
    return { enabled: false, error: 'snapshot-unavailable' };
  }
}

/** 自描述(给工具 / CLI / 文档 / 提示词用)。 */
function describeAutoModelRouting() {
  return {
    gate: 'KHY_AUTO_MODEL_HEALTH_AWARE',
    observeGate: 'KHY_AUTO_MODEL_OBSERVE',
    defaultOn: true,
    stage: getStage(),
    summary:
      '[DESIGN-ARCH-162] auto 跨渠道模型粒度路由的 IO 壳:候选池(listModels 后台枚举+TTL 惰性重刷,' +
      '热路径零等待)+ modelHealthLedger 双写 + rankAutoModels 全局排序 + broken 到期 verifyModel' +
      ' 复活。S3 生效：rank 头名经 auto 分支写入 options.model；候选在排序前跳过 broken/tripped' +
      ' 模型、通道级快失败冷却与本轮已失败的 (adapter, model)，并按 requiredContextTokens 剔除' +
      '装不下当前会话的窗口。软排序(延迟 EWMA/并发/失败衰减)与请求内失败重排各有一道默认开的门' +
      '(KHY_AUTO_MODEL_SOFT_SCORE / KHY_AUTO_MODEL_RERANK)。门关逐字节回退。',
  };
}

module.exports = {
  isEnabled,
  isRerankEnabled,
  _observePath,
  KHY_AUTO_MODEL_ROUTE_STAGE,
  ROUTE_POOL_SYNC_STAGE,
  getStage,
  refreshPool,
  ensurePool,
  recordOutcome,
  rank,
  observeSelection,
  observeFailure,
  observeRerank,
  observeOutcome,
  beginTurn,
  openTurnCount,
  getSnapshot,
  describeAutoModelRouting,
  // 测试缝：快照路径与池重置（生产路径不调用）。
  _poolSnapshotPath,
  _resetPool() {
    _pool = { adapters: {}, lastWarmAt: 0, warming: false, fromSnapshot: false };
  },
};
