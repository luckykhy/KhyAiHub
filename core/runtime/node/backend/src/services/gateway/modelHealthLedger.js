'use strict';

/**
 * modelHealthLedger — 纯叶子:(adapter, model) 粒度的健康账本记分逻辑,零 IO、确定性、绝不抛。
 *
 * 背景(为什么存在):见 [DESIGN-ARCH-162] §2 根因链。既有 fast-fail 冷却按 adapter 键控,
 *   而 model_not_found 是**模型级**错误 → 一个坏默认模型毒化整渠道(E5)、auto 每轮撞同一个
 *   坏模型(E1+E2+E6)。本叶子把「哪个模型真的坏了、哪个只是暂时抖动」记成独立于渠道冷却的
 *   第二本账,供 autoModelRouting(IO 壳)消费。设计红线:transient 一次绝不拉黑(误报即灼伤),
 *   permanent 只标不删、到期走探活复活,不自动解禁。
 *
 * 契约(与全仓纯叶子一致):
 *   - 零 IO:不碰 fs/网络/子进程;时钟由调用方经 `at` 传入(保持确定性可测)。
 *     仅经 flagRegistry/env 参数读门控 KHY_AUTO_MODEL_HEALTH_AWARE。
 *   - 确定性:同输入恒同输出;record 返回**新**账本(浅拷贝 touched key),不改入参。
 *   - 绝不抛:任何异常路径返回安全值(''/null/'ignore'/原样账本)。
 *   - 门关(isEnabled=false)时 IO 壳整体短路,本叶子不被调用也无副作用。
 */

const modelNotFoundRecovery = require('./modelNotFoundRecovery');

const _FALSY = new Set(['0', 'false', 'off', 'no']); // CANON off-words

function isEnabled(env = process.env) {
  // flagRegistry 优先(集中真源),失败/不可用再退本地 CANON 解析。绝不抛。
  try {
    return require('../flagRegistry').isFlagEnabled(
      'KHY_AUTO_MODEL_HEALTH_AWARE',
      env || process.env
    );
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env).KHY_AUTO_MODEL_HEALTH_AWARE;
    const v = String(raw === undefined || raw === null ? 'true' : raw)
      .trim()
      .toLowerCase();
    return !_FALSY.has(v);
  } catch {
    return true;
  }
}

// ── 默认配置(毫秒/次数;均可被 IO 壳经 cfg 覆盖,env 解析在壳侧做)─────────────
const DEFAULT_CFG = Object.freeze({
  brokenTtlMs: 30 * 60 * 1000, // permanent 拉黑时长,到期转 probe-due(不自动解禁)
  transientWindowMs: 60 * 1000, // transient 计 strikes 的滑动窗口
  transientStrikes: 3, // 窗口内第 3 次 transient 失败才短暂 trip(一次 429 绝不影响可选)
  transientCooldownMs: 60 * 1000, // trip 后的短冷却(到期自动回 ok,无需探活)
  channelExhaustedRounds: 3, // 同一模型连续 N 轮 broken→探活失败,IO 壳据此降权整渠道
  // ── 软排序旁账(不改上面的硬健康语义)──────────────────────────────────────
  latencyAlpha: 0.3, // 成功往返延迟 EWMA 的新样本权重(0.3 → 约 3~4 个近期样本主导)
  latencyMaxAgeMs: 30 * 60 * 1000, // 超过该年龄的延迟样本视为陈旧 → 软排序按「中性」处理
  healthHalfLifeMs: 5 * 60 * 1000, // 失败惩罚的半衰期:距上次失败每过 5 分钟惩罚减半(衰减而非 TTL 硬跳)
});

// transient 类 errorType 白名单(与 gatewayErrorClassifier 的产出词对齐);命中才记分。
const _TRANSIENT_TYPES = new Set([
  'rate_limit',
  'timeout',
  'network',
  'server_error',
  'unavailable',
  'overloaded',
]);

/**
 * 把一次失败分类为 permanent / transient / ignore。
 * permanent:model_not_found(含消息文本回退判定,复用 modelNotFoundRecovery 单一真源)。
 * transient:errorType 命中白名单。
 * ignore:其余一切(auth/bad_request/cancelled/unknown…)——**保守不记**,
 *   S1 观察期宁可少记也不制造假拉黑。
 * @returns {'permanent'|'transient'|'ignore'} 绝不抛。
 */
function classifyFailure(errorType, message) {
  try {
    if (modelNotFoundRecovery.isModelNotFound(errorType, message)) {
      return 'permanent';
    }
    const t = String(errorType || '')
      .trim()
      .toLowerCase();
    if (_TRANSIENT_TYPES.has(t)) {
      return 'transient';
    }
    return 'ignore';
  } catch {
    return 'ignore';
  }
}

/**
 * 模型串归一:小写 trim,并剥掉 claude 适配器的连接模式后缀 `::auto/::direct/::bridge`。
 *
 * 为什么必须剥:候选池里的模型名是 `claude-opus-5-5::auto`(适配器 listModels 的形态),
 * 而真正送上游的是 parseModelId 剥掉后缀后的 `claude-opus-5-5` —— 账本按「实际送出的模型」
 * 记账。不归一则两边 key 永远对不上:健康账本对 `::auto` 候选恒查不到,选型也永远看不到
 * 被拉黑的模型(静默失效,且没有任何报错)。绝不抛。
 * @param {*} model
 * @returns {string}
 */
function normalizeModelKey(model) {
  try {
    return String(model == null ? '' : model)
      .trim()
      .toLowerCase()
      .replace(/::(auto|direct|bridge)$/i, '')
      .trim();
  } catch {
    return '';
  }
}

/** 账本 key:`<adapter>|<model>`(小写 trim,模型剥连接模式后缀);任一缺失 → ''。绝不抛。 */
function keyOf(adapter, model) {
  try {
    const a = String(adapter || '')
      .trim()
      .toLowerCase();
    const m = normalizeModelKey(model);
    if (!a || !m) {
      return '';
    }
    return `${a}|${m}`;
  } catch {
    return '';
  }
}

/** 空账本。entries: 硬健康;latency: 成功延迟 EWMA;history: 失败时刻(软惩罚按时间衰减)。 */
function newLedger() {
  return { entries: {}, latency: {}, history: {} };
}

function _cfg(overrides) {
  const src = overrides && typeof overrides === 'object' ? overrides : {};
  const out = {};
  for (const k of Object.keys(DEFAULT_CFG)) {
    const v = Number(src[k]);
    out[k] = Number.isFinite(v) && v >= 0 ? v : DEFAULT_CFG[k];
  }
  return out;
}

/**
 * 记一次结果,返回新账本(不改入参)。
 * ev = { adapter, model, outcome: 'success'|'failure', errorType?, message?, at, latencyMs? }
 * 语义:
 *   success            → 清该 key 的硬健康记录(含 broken——上游突然又通了要能立刻恢复信任);
 *                        带 latencyMs 时限进延迟 EWMA(只统计成功往返,失败耗时不计)。
 *   failure/permanent  → kind='broken', until=at+brokenTtlMs, rounds 进位(探活失败轮次)。
 *   failure/transient  → 滑动窗口计 strikes;达 transientStrikes → kind='tripped'
 *                        (短冷却);未达 → 只留 hits 不改 kind。
 *   failure/ignore     → 原样返回。
 *   任何 failure        → 另记 history[key].at(软排序按「距上次失败的时间」衰减惩罚,
 *                        恢复曲线平滑,不再在 TTL 处从最差一步跳回最好)。
 * 绝不抛:任何异常返回原账本。
 */
function recordOutcome(ledger, ev, cfg, env = process.env) {
  try {
    if (!isEnabled(env)) {
      return ledger;
    }
    if (!ledger || typeof ledger !== 'object' || !ev || typeof ev !== 'object') {
      return ledger || newLedger();
    }
    const key = keyOf(ev.adapter, ev.model);
    if (!key) {
      return ledger;
    }
    const at = Number(ev.at);
    if (!Number.isFinite(at)) {
      return ledger;
    }
    const c = _cfg(cfg);
    const prev = ledger.entries ? ledger.entries[key] : null;
    const entries = { ...(ledger.entries || {}) };
    // 旁账与硬健康账并列,互不改写:success 清 entries 但保留/更新 latency;
    // failure 不动 latency(失败耗时不是「这个模型多快」的样本)。
    const latency = { ...(ledger.latency || {}) };
    const history = { ...(ledger.history || {}) };

    if (ev.outcome === 'success') {
      if (prev) {
        delete entries[key];
      }
      const ms = Number(ev.latencyMs);
      if (Number.isFinite(ms) && ms > 0) {
        const lp = latency[key];
        const alpha = Math.max(0, Math.min(1, Number(c.latencyAlpha)));
        latency[key] = {
          emaMs:
            lp && Number(lp.emaMs) > 0
              ? alpha * ms + (1 - alpha) * Number(lp.emaMs)
              : ms,
          samples: (lp ? Number(lp.samples) || 0 : 0) + 1,
          at,
        };
      }
      return { entries, latency, history };
    }
    if (ev.outcome !== 'failure') {
      return ledger;
    }

    const klass = classifyFailure(ev.errorType, ev.message);
    if (klass === 'ignore') {
      return ledger;
    }
    history[key] = {
      at,
      kind: klass,
      errorType: String(ev.errorType || '')
        .trim()
        .toLowerCase(),
    };
    if (klass === 'permanent') {
      const carryRounds =
        prev && prev.kind === 'broken' && Number.isFinite(prev.until) && at < prev.until
          ? Number(prev.rounds || 1)
          : Number.isFinite(prev && prev.until) && at >= prev.until
            ? Number(prev.rounds || 0) + 1
            : 0;
      entries[key] = {
        kind: 'broken',
        errorType: String(ev.errorType || 'model_not_found')
          .trim()
          .toLowerCase(),
        at,
        until: at + c.brokenTtlMs,
        rounds: carryRounds || 1,
      };
      return { entries, latency, history };
    }
    // transient:滑动窗口
    const hits = Array.isArray(prev && prev.hits)
      ? prev.hits.filter((h) => Number.isFinite(h) && at - h <= c.transientWindowMs)
      : [];
    hits.push(at);
    const tripped = hits.length >= c.transientStrikes;
    entries[key] = {
      kind: tripped ? 'tripped' : String((prev && prev.kind) || 'ok'),
      errorType: String(ev.errorType || '')
        .trim()
        .toLowerCase(),
      at,
      until: tripped ? at + c.transientCooldownMs : Number(prev && prev.until) || at,
      rounds: Number(prev && prev.rounds) || 0,
      hits,
    };
    return { entries, latency, history };
  } catch {
    return ledger;
  }
}

/**
 * 查一个 (adapter, model) 当前状态。过期自动降级语义:
 *   broken 未到期 → 'broken'(不可选);broken 已到期 → 'probe-due'(等探活,壳决定怎么用)。
 *   tripped 未到期 → 'tripped'(短冷却);到期 → 'ok'。
 * @returns {'ok'|'broken'|'tripped'|'probe-due'|'unknown-key'} 绝不抛。
 */
function statusOf(ledger, adapter, model, at) {
  try {
    const key = keyOf(adapter, model);
    if (!key) {
      return 'unknown-key';
    }
    const e = ledger && ledger.entries ? ledger.entries[key] : null;
    if (!e) {
      return 'ok';
    }
    const now = Number(at);
    if (!Number.isFinite(now)) {
      return e.kind === 'broken' ? 'probe-due' : 'ok';
    }
    if (e.kind === 'broken') {
      return now < Number(e.until || 0) ? 'broken' : 'probe-due';
    }
    if (e.kind === 'tripped') {
      return now < Number(e.until || 0) ? 'tripped' : 'ok';
    }
    return 'ok';
  } catch {
    return 'ok';
  }
}

/**
 * 探活结果回填:成功 → 清 key;失败 → 续一个 brokenTtlMs 并 rounds+1
 * (壳据 rounds ≥ channelExhaustedRounds 做整渠道降权,本叶子只如实记分)。绝不抛。
 */
function recordProbeResult(ledger, adapter, model, success, at, cfg, env = process.env) {
  try {
    if (!isEnabled(env)) {
      return ledger;
    }
    const key = keyOf(adapter, model);
    if (!ledger || !key || !Number.isFinite(Number(at))) {
      return ledger;
    }
    const entries = { ...ledger.entries };
    const prev = entries[key];
    if (!prev || prev.kind !== 'broken') {
      return ledger;
    }
    if (success) {
      delete entries[key];
    } else {
      const c = _cfg(cfg);
      entries[key] = { ...prev, at: Number(at), until: Number(at) + c.brokenTtlMs, rounds: Number(prev.rounds || 0) + 1 };
    }
    // 探活只动硬健康账;latency/history 必须原样带回,否则一次探活会把全模型的
    // 延迟 EWMA 与失败衰减史整本清空(软排序维度静默失效)。
    return { entries, latency: { ...(ledger.latency || {}) }, history: { ...(ledger.history || {}) } };
  } catch {
    return ledger;
  }
}

/** 连续 broken→探活失败轮次;无记录 → 0。绝不抛。 */
function brokenRounds(ledger, adapter, model) {
  try {
    const key = keyOf(adapter, model);
    const e = key && ledger && ledger.entries ? ledger.entries[key] : null;
    return e && e.kind === 'broken' ? Number(e.rounds || 0) : 0;
  } catch {
    return 0;
  }
}

/**
 * 读某 (adapter, model) 的成功往返延迟 EWMA。陈旧样本(age > latencyMaxAgeMs)返回 null
 * —— 软排序按「中性」处理,不拿一个月前的快当今天的快。绝不抛。
 * @returns {{emaMs:number|null, samples:number, ageMs:number}}
 */
function latencyOf(ledger, adapter, model, at, cfg) {
  try {
    const key = keyOf(adapter, model);
    const e = key && ledger && ledger.latency ? ledger.latency[key] : null;
    if (!e || !(Number(e.emaMs) > 0)) {
      return { emaMs: null, samples: 0, ageMs: Infinity };
    }
    const now = Number(at);
    const ageMs =
      Number.isFinite(now) && Number.isFinite(Number(e.at))
        ? Math.max(0, now - Number(e.at))
        : Infinity;
    const maxAge = Number(_cfg(cfg).latencyMaxAgeMs);
    return {
      emaMs: ageMs <= maxAge ? Number(e.emaMs) : null,
      samples: Number(e.samples) || 0,
      ageMs,
    };
  } catch {
    return { emaMs: null, samples: 0, ageMs: Infinity };
  }
}

/**
 * 软健康惩罚 0..1:距上次失败越近越接近 1,按半衰期指数衰减(默认 5 分钟减半)。
 *
 * 这是「衰减而非 TTL 硬跳」的落点:硬账本负责**能不能选**(broken/tripped 直接出池),
 * 本函数负责**恢复期排多后** —— 一个刚被探活救回的模型不会立刻和从未失败的模型同分,
 * 而是随时间平滑回到 0。无失败史 → 0(中性,不奖励也不惩罚)。绝不抛。
 * @returns {number} 0..1
 */
function healthPenalty(ledger, adapter, model, at, cfg) {
  try {
    const key = keyOf(adapter, model);
    const h = key && ledger && ledger.history ? ledger.history[key] : null;
    if (!h || !Number.isFinite(Number(h.at))) {
      return 0;
    }
    const now = Number(at);
    if (!Number.isFinite(now)) {
      return 0;
    }
    const ageMs = Math.max(0, now - Number(h.at));
    const halfLifeMs = Math.max(1000, Number(_cfg(cfg).healthHalfLifeMs));
    return Math.max(0, Math.min(1, Math.pow(0.5, ageMs / halfLifeMs)));
  } catch {
    return 0;
  }
}

/** 自描述(给工具 / CLI / 文档 / 提示词用)。 */
function describeModelHealthLedger() {
  return {
    gate: 'KHY_AUTO_MODEL_HEALTH_AWARE',
    defaultOn: true,
    defaults: DEFAULT_CFG,
    summary:
      '(adapter, model) 粒度健康账本纯逻辑:permanent(model_not_found)→broken TTL 拉黑、到期转' +
      ' probe-due 等探活复活(连续 N 轮探活失败供壳做整渠道降权);transient(429/timeout/5xx…)' +
      '滑动窗口计 strikes、第 3 次才短冷却,一次绝不拉黑;success 清账;其余 errorType 保守不记。' +
      '旁账两本:成功往返延迟 EWMA(陈旧样本按中性处理)与失败时刻(软排序按半衰期衰减惩罚,' +
      '恢复平滑而非 TTL 硬跳);模型 key 归一剥掉 ::auto/::direct/::bridge 连接模式后缀。' +
      '零 IO、时钟由调用方传入、返回新账本不改入参、绝不抛。',
  };
}

module.exports = {
  isEnabled,
  DEFAULT_CFG,
  classifyFailure,
  keyOf,
  normalizeModelKey,
  newLedger,
  recordOutcome,
  statusOf,
  recordProbeResult,
  brokenRounds,
  latencyOf,
  healthPenalty,
  describeModelHealthLedger,
};
