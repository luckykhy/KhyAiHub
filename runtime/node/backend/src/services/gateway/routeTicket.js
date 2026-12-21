'use strict';

/**
 * routeTicket.js — 请求级路由票据（纯叶子）。
 *
 * 为什么存在（根因链见 2026-12-14 诊断）：
 *   同一次请求的「模型身份」此前被四套策略在不同时间点各改一次：入口 options.model、
 *   autoSelectModel 选通道、autoModelRouting.rank 选模型、级联失败后的 _applyAutoRerank。
 *   再加上候选池异步预热（首问空池回退 legacy、后续请求走 rank）、跨请求共享冷却、
 *   展示路 getActiveAdapter 与请求路不同源 —— 用户看到的是「同题不同答」。
 *
 *   本叶子只做一件事：把「这一轮到底决定了谁、依据是什么、展示的是谁」固化成一张
 *   确定性票据。P0 阶段只观察不生效：调用方拿它落盘 route-decision.jsonl，用来量化
 *   首问/后续、展示/实际、冷却跳过四类分歧；不改 options.model、不改级联顺序。
 *
 * 契约（与全仓纯叶子一致）：
 *   - 零 IO：不碰 fs/网络/子进程/时钟/随机；时间由调用方经 `now` 传入。
 *   - 确定性：同输入恒同输出；排序/哈希均稳定（canonical JSON + sha256）。
 *   - 绝不抛：任何异常路径返回安全值（空票 / null / 原值）。
 *   - 不读 env：门控由调用方（routeDecisionStore）负责；票据只记录事实。
 *
 * 阶段（PROCESS-008）：P0 观察器。后续粘滞/滞回/质量域都在这张票上做，不另造状态面。
 *
 * @module services/gateway/routeTicket
 */

const crypto = require('crypto');

const ROUTE_TICKET_VERSION = 1;

// 票据里最多保留前 N 个候选：324 个模型的完整 ranked 会让每条样本膨胀到几十 KB。
const MAX_RANKED = 10;
// 冷却快照最多保留 N 个通道：只解释「为什么没选前排」，不复制整张表。
const MAX_COOLDOWN = 8;

function _str(v) {
  return v == null ? '' : String(v).trim();
}

function _lower(v) {
  return _str(v).toLowerCase();
}

function _num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 稳定 JSON：对象键按字典序递归排序，数组保持原序。
 * 只用于哈希，不用于展示；遇到循环引用/函数/undefined 一律降级为安全值。
 */
function canonicalize(value, seen) {
  try {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    const stack = seen || new Set();
    if (stack.has(value)) {
      return '[circular]';
    }
    stack.add(value);
    if (Array.isArray(value)) {
      const arr = value.map((item) => canonicalize(item, stack));
      stack.delete(value);
      return arr;
    }
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (typeof item === 'function' || item === undefined) {
        continue;
      }
      out[key] = canonicalize(item, stack);
    }
    stack.delete(value);
    return out;
  } catch {
    return '[unhashable]';
  }
}

/** sha256(canonical JSON) 前 12 位；空值也返回稳定串，绝不抛。 */
function stableHash(value) {
  try {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify(canonicalize(value)))
      .digest('hex')
      .slice(0, 12);
  } catch {
    return '';
  }
}

/**
 * 候选池状态：cold = 本进程还没热身过；warming = 正在后台枚举；ready = 有快照。
 * `lastWarmAt=0` 是 autoModelRouting 现有的「从未热身」标记，直接复用，不新造字段。
 */
function poolStateOf(pool, now) {
  try {
    const p = pool && typeof pool === 'object' ? pool : {};
    if (p.warming === true) {
      return 'warming';
    }
    const lastWarmAt = Number(p.lastWarmAt);
    if (!Number.isFinite(lastWarmAt) || lastWarmAt <= 0) {
      return 'cold';
    }
    return 'ready';
  } catch {
    return 'unknown';
  }
}

/** 候选归一：adapter/model 都转字符串；空 pair 返回 null。 */
function normalizePair(pair) {
  try {
    if (!pair || typeof pair !== 'object') {
      return null;
    }
    const adapter = _str(pair.adapter || pair.key || pair.provider);
    const model = _str(pair.model || pair.id || pair.name);
    if (!adapter && !model) {
      return null;
    }
    return {
      adapter,
      model,
      tier: _str(pair.tier).toUpperCase() || null,
    };
  } catch {
    return null;
  }
}

/** 唯一键：adapter 小写 + 模型原样（模型名大小写在下游有语义，键只用于比较时统一小写）。 */
function pairKey(pair) {
  const p = normalizePair(pair);
  if (!p) {
    return '';
  }
  return `${_lower(p.adapter)}|${_lower(p.model)}`;
}

function samePair(a, b) {
  return !!pairKey(a) && pairKey(a) === pairKey(b);
}

/**
 * 展示路 vs 决策路对比。展示路当前由 getActiveAdapter() 独立推导（env 钉选 > lastVerified
 * > default recommendation），与请求路的 rank winner 不是同一套输入。P0 只记录分歧。
 */
function compareDisplay(decision, display) {
  try {
    const d = normalizePair(decision);
    const s = normalizePair(display);
    if (!s) {
      return { available: false, match: null, reason: 'display_unavailable' };
    }
    if (!d) {
      return { available: true, match: false, reason: 'decision_empty' };
    }
    const adapterMatch = _lower(d.adapter) === _lower(s.adapter);
    const modelMatch = !d.model || !s.model ? null : _lower(d.model) === _lower(s.model);
    const match = adapterMatch && modelMatch !== false;
    return {
      available: true,
      match,
      adapterMatch,
      modelMatch,
      reason: match ? 'same' : adapterMatch ? 'model_differs' : 'adapter_differs',
    };
  } catch {
    return { available: false, match: null, reason: 'compare_failed' };
  }
}

/** legacy（autoSelectModel 旧策略）vs rank winner 对比。P0 量化「池热/未热走两套」。 */
function compareLegacy(decision, legacy) {
  try {
    const d = normalizePair(decision);
    const l = normalizePair(legacy);
    if (!l) {
      return { available: false, match: null };
    }
    if (!d) {
      return { available: true, match: false, reason: 'decision_empty' };
    }
    const adapterMatch = _lower(d.adapter) === _lower(l.adapter);
    const modelMatch = !d.model || !l.model ? null : _lower(d.model) === _lower(l.model);
    return {
      available: true,
      match: adapterMatch && modelMatch !== false,
      adapterMatch,
      modelMatch,
      reason: adapterMatch && modelMatch !== false ? 'same' : 'differs',
    };
  } catch {
    return { available: false, match: null };
  }
}

function _rankedPairs(ranked) {
  try {
    if (!Array.isArray(ranked)) {
      return [];
    }
    return ranked
      .map((entry) => {
        const p = normalizePair(entry);
        if (!p) {
          return null;
        }
        const row = {
          adapter: p.adapter,
          model: p.model,
        };
        if (p.tier) {
          row.tier = p.tier;
        }
        const soft = _num(entry && entry.soft);
        if (soft !== null) {
          row.soft = Number(soft.toFixed(4));
        }
        const score = _num(entry && entry.score);
        if (score !== null) {
          row.score = Number(score.toFixed(6));
        }
        const qualityClass = _str(entry && entry.qualityClass);
        if (qualityClass) {
          row.qualityClass = qualityClass;
        }
        return row;
      })
      .filter(Boolean)
      .slice(0, MAX_RANKED);
  } catch {
    return [];
  }
}

function _cooldownRows(rows) {
  try {
    if (!Array.isArray(rows)) {
      return [];
    }
    return rows
      .map((row) => {
        const adapter = _str(row && (row.adapter || row.key));
        if (!adapter) {
          return null;
        }
        const out = { adapter };
        const errorType = _str(row && row.errorType);
        if (errorType) {
          out.errorType = errorType;
        }
        const remainingMs = _num(row && (row.remainingMs || row.cooldownMs));
        if (remainingMs !== null && remainingMs > 0) {
          out.remainingMs = Math.round(remainingMs);
        }
        if (row && row.model) {
          out.model = _str(row.model);
        }
        return out;
      })
      .filter(Boolean)
      .slice(0, MAX_COOLDOWN);
  } catch {
    return [];
  }
}

function _modeOf(mode) {
  try {
    if (!mode || typeof mode !== 'object') {
      return null;
    }
    return {
      used: _str(mode.used) || null,
      label: _str(mode.label) || null,
      floor: _str(mode.capabilityFloor) || null,
      ceiling: _str(mode.capabilityCeiling) || null,
      thinking: _str(mode.thinking) || null,
    };
  } catch {
    return null;
  }
}

function _demandOf(demand) {
  try {
    if (!demand || typeof demand !== 'object') {
      return null;
    }
    return {
      tier: _str(demand.tier) || null,
      demand: _num(demand.demand),
      admitted: demand.admitted === true,
      flags: Array.isArray(demand.flags) ? demand.flags.map(_str).filter(Boolean).slice(0, 8) : [],
      capabilityRequired: _str(demand.capabilityRequired) || null,
    };
  } catch {
    return null;
  }
}

function _stickyOf(sticky) {
  try {
    if (!sticky || typeof sticky !== 'object') {
      return null;
    }
    return {
      scope: _str(sticky.scope) || 'session+task+mode',
      incumbent: normalizePair(sticky.incumbent),
      wouldChoose: normalizePair(sticky.wouldChoose),
      switched: sticky.switched === true,
      reason: _str(sticky.reason) || null,
      margin: _num(sticky.margin),
      turns: _num(sticky.turns),
      maxTurns: _num(sticky.maxTurns),
      expired: sticky.expired === true,
    };
  } catch {
    return null;
  }
}

function _qualityOf(quality) {
  try {
    if (!quality || typeof quality !== 'object') {
      return null;
    }
    const pick = quality.pick || quality.wouldChoose;
    const pair = normalizePair(pick);
    if (pair && pick && typeof pick === 'object' && _str(pick.qualityClass)) {
      pair.qualityClass = _str(pick.qualityClass);
    }
    return {
      wouldChoose: pair,
      differs: quality.differs === true,
      allowed: Array.isArray(quality.allowed)
        ? quality.allowed.map(_str).filter(Boolean).slice(0, 4)
        : [],
    };
  } catch {
    return null;
  }
}

/**
 * 构造一张路由票据。所有入参都可缺失；缺失字段降级为 null/空数组，绝不抛。
 *
 * @param {object} input
 * @param {string} [input.turnId]
 * @param {string} [input.sessionId]
 * @param {string} [input.taskType]
 * @param {string} [input.taskScale]
 * @param {object} [input.mode]
 * @param {object} [input.demand]
 * @param {object} [input.sticky]     粘滞/滞回观察结果（incumbent/wouldChoose/reason）
 * @param {object} [input.decision]   rank winner
 * @param {object} [input.legacy]     autoSelectModel 结果
 * @param {object} [input.display]    getActiveAdapter() 快照
 * @param {Array}  [input.ranked]     rank 的完整候选（内部截断）
 * @param {Array}  [input.cooldown]   冷却快照
 * @param {object} [input.soft]       软分权重/是否启用
 * @param {object} [input.pool]       { ready, state, candidateCount, hash }
 * @param {number} [input.margin]
 * @param {boolean}[input.applied]
 * @param {object} [input.env]        仅记录，不读取（由调用方传快照）
 * @param {number} [now]
 * @returns {object}
 */
function buildRouteTicket(input = {}, now = 0) {
  try {
    const at = Number.isFinite(Number(now)) ? Number(now) : 0;
    const ranked = _rankedPairs(input.ranked);
    const decision = normalizePair(input.decision) || (ranked[0] ? ranked[0] : null);
    const runnerUp = ranked[1] || null;
    const candidateHash = stableHash(ranked);
    const ticketId = `rt_${stableHash({
      turnId: _str(input.turnId),
      sessionId: _str(input.sessionId),
      candidateHash,
      at,
    }).slice(0, 10)}`;
    const pool = input.pool && typeof input.pool === 'object' ? input.pool : {};
    const poolState = _str(pool.state) || poolStateOf(pool, at);
    const candidateCount = _num(pool.candidateCount);
    const margin = _num(input.margin);
    const display = normalizePair(input.display);
    const legacy = normalizePair(input.legacy);
    return {
      ev: 'decision',
      v: ROUTE_TICKET_VERSION,
      ticketId,
      turnId: _str(input.turnId) || null,
      sessionId: _str(input.sessionId) || null,
      at,
      taskType: _str(input.taskType) || null,
      taskScale: _str(input.taskScale) || null,
      mode: _modeOf(input.mode),
      demand: _demandOf(input.demand),
      sticky: _stickyOf(input.sticky),
      quality: _qualityOf(input.quality),
      pool: {
        ready: pool.ready === true,
        state: poolState,
        source: _str(pool.source) || null,
        candidateCount,
        hash: _str(pool.hash) || candidateHash,
        rankedCount: Array.isArray(input.ranked) ? input.ranked.length : 0,
      },
      decision: decision
        ? { adapter: decision.adapter, model: decision.model, tier: decision.tier || null }
        : null,
      runnerUp: runnerUp
        ? { adapter: runnerUp.adapter, model: runnerUp.model, tier: runnerUp.tier || null }
        : null,
      ranked,
      legacy: legacy
        ? { adapter: legacy.adapter, model: legacy.model, reason: _str(input.legacy && input.legacy.reason) || null }
        : null,
      display: display
        ? { adapter: display.adapter, model: display.model }
        : null,
      compare: {
        display: compareDisplay(decision, display),
        legacy: compareLegacy(decision, legacy),
      },
      applied: input.applied === true,
      margin,
      soft:
        input.soft && typeof input.soft === 'object'
          ? {
              enabled: input.soft.enabled === true,
              weights:
                input.soft.weights && typeof input.soft.weights === 'object'
                  ? {
                      latency: _num(input.soft.weights.latency),
                      load: _num(input.soft.weights.load),
                      health: _num(input.soft.weights.health),
                    }
                  : null,
            }
          : null,
      cooldown: _cooldownRows(input.cooldown),
      candidateHash,
    };
  } catch {
    return {
      ev: 'decision',
      v: ROUTE_TICKET_VERSION,
      ticketId: '',
      at: Number(now) || 0,
      decision: null,
      ranked: [],
      compare: { display: { available: false, match: null }, legacy: { available: false, match: null } },
      cooldown: [],
      candidateHash: '',
    };
  }
}

/**
 * 票据压缩版：只留展示/解释需要的字段，不复制完整 ranked（避免 result/trace 膨胀）。
 * 返回的对象可直接挂到 result.routeTicket / routeFact.routeTicket。
 */
function compactRouteTicket(ticket) {
  try {
    const t = ticket && typeof ticket === 'object' ? ticket : {};
    return {
      ticketId: _str(t.ticketId) || '',
      turnId: _str(t.turnId) || null,
      sessionId: _str(t.sessionId) || null,
      at: _num(t.at),
      taskType: _str(t.taskType) || null,
      mode: t.mode || null,
      pool: t.pool || null,
      decision: t.decision || null,
      runnerUp: t.runnerUp || null,
      legacy: t.legacy || null,
      display: t.display || null,
      compare: t.compare || null,
      sticky: t.sticky || null,
      quality: t.quality || null,
      applied: t.applied === true,
      margin: _num(t.margin),
      cooldown: Array.isArray(t.cooldown) ? t.cooldown.slice(0, 8) : [],
    };
  } catch {
    return null;
  }
}

/**
 * 两张票的决策差异。用于 P2 RouteChange 事件，P0 可留作测试。
 * @returns {null|{from:object|null,to:object|null,reason:string}}
 */
function diffDecision(prev, next) {
  try {
    const a = prev && typeof prev === 'object' ? prev.decision || prev : prev;
    const b = next && typeof next === 'object' ? next.decision || next : next;
    if (!a && !b) {
      return null;
    }
    if (!a && b) {
      return { from: null, to: normalizePair(b), reason: 'decision_added' };
    }
    if (a && !b) {
      return { from: normalizePair(a), to: null, reason: 'decision_removed' };
    }
    if (samePair(a, b)) {
      return null;
    }
    return {
      from: normalizePair(a),
      to: normalizePair(b),
      reason: _lower(_str(a.adapter)) !== _lower(_str(b.adapter)) ? 'adapter_changed' : 'model_changed',
    };
  } catch {
    return null;
  }
}

/**
 * 粘滞/滞回选择（P1 用；P0 只导出以便测试与后续接线）。
 *
 * 语义：incumbent 仍是候选且未被挑战者超过 `margin` 时保持 incumbent； challenger
 * 必须真的更好才换。`scoreOf` 缺省读 `soft`（0..1），没有分数时按 0 处理。
 * 这不是「按上一轮路由结果粘滞」——incumbent 由调用方以**外部事实**（会话锁定/用户改选）
 * 注入，符合 routing-modes.json 对 stickyTier 的约束。
 */
function chooseWithHysteresis(incumbent, ranked, opts = {}) {
  try {
    const list = Array.isArray(ranked) ? ranked : [];
    if (list.length === 0) {
      return { winner: incumbent || null, reason: 'empty', switched: false };
    }
    if (!incumbent) {
      return { winner: list[0], reason: 'no_incumbent', switched: true };
    }
    const inc = list.find((entry) => samePair(entry, incumbent));
    if (!inc) {
      return { winner: list[0], reason: 'incumbent_not_candidate', switched: true };
    }
    const top = list[0];
    if (samePair(top, incumbent)) {
      return { winner: top, reason: 'incumbent_top', switched: false };
    }
    const margin = Math.max(0, _num(opts.margin) || 0);
    const scoreOf =
      typeof opts.scoreOf === 'function'
        ? opts.scoreOf
        : (entry) => (_num(entry && entry.soft) === null ? 0 : Number(entry.soft));
    let topScore = 0;
    let incScore = 0;
    try {
      topScore = Number(scoreOf(top)) || 0;
      incScore = Number(scoreOf(inc)) || 0;
    } catch {
      topScore = 0;
      incScore = 0;
    }
    if (topScore - incScore < margin) {
      return { winner: inc, reason: 'hysteresis_hold', switched: false };
    }
    return { winner: top, reason: 'challenger_wins', switched: true };
  } catch {
    return { winner: incumbent || null, reason: 'error', switched: false };
  }
}

/** 自描述（给工具/CLI/文档用）。 */
function describeRouteTicket() {
  return {
    gate: 'KHY_ROUTE_DECISION_OBSERVE',
    version: ROUTE_TICKET_VERSION,
    stage: 'S1',
    summary:
      '请求级路由票据：固化 decision/legacy/display/pool/cooldown/soft 输入，' +
      'P0 只观察不改路；P1 起粘滞/滞回/质量域都在这张票上做。',
    fields: ['ticketId', 'turnId', 'pool.state', 'decision', 'compare.display', 'compare.legacy', 'cooldown'],
  };
}

module.exports = {
  ROUTE_TICKET_VERSION,
  MAX_RANKED,
  MAX_COOLDOWN,
  canonicalize,
  stableHash,
  poolStateOf,
  normalizePair,
  pairKey,
  samePair,
  compareDisplay,
  compareLegacy,
  buildRouteTicket,
  compactRouteTicket,
  diffDecision,
  chooseWithHysteresis,
  describeRouteTicket,
};
