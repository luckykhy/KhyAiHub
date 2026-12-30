'use strict';

/**
 * routeDecisionReport.js — route-decision.jsonl 的纯汇总器（零 IO）。
 *
 * 输入是 routeDecisionStore 落盘的行（ev: decision/outcome/rerank），输出是 P0 的四个
 * 基线指标：
 *   1) firstVsLater：同一 (pid, sessionId) 的首个 decision 与后续 decision 的 winner 变化率
 *      —— 量化「首问空池走 legacy、后续走 rank」；
 *   2) display：decision.compare.display 中展示路与决策路不一致的比例；
 *   3) legacy：decision.compare.legacy 中 rank 与 legacy 选择不一致的比例；
 *   4) cooldown/rerank：有多少轮受冷却影响、有多少轮发生请求内重排。
 *
 * 契约：零 IO、确定性、绝不抛；坏行直接跳过，不让一条脏样本拖垮整张报表。
 *
 * @module services/gateway/routeDecisionReport
 */

function _num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function _str(v) {
  return v == null ? '' : String(v).trim();
}

function _pairOf(decision) {
  try {
    if (!decision || typeof decision !== 'object') {
      return '';
    }
    return `${_str(decision.adapter).toLowerCase()}|${_str(decision.model).toLowerCase()}`;
  } catch {
    return '';
  }
}

function _sessionKey(row) {
  return `${_str(row && row.pid)}|${_str(row && row.sessionId)}`;
}

function _countBy(rows, fn) {
  const out = {};
  for (const row of rows) {
    let key = '';
    try {
      key = _str(fn(row));
    } catch {
      key = '';
    }
    if (!key) {
      key = '(unknown)';
    }
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

function _rate(n, d) {
  return d > 0 ? Number((n / d).toFixed(4)) : null;
}

function _firstVsLater(decisions) {
  const bySession = new Map();
  for (const row of decisions) {
    const key = _sessionKey(row);
    if (!bySession.has(key)) {
      bySession.set(key, []);
    }
    bySession.get(key).push(row);
  }
  let sessions = 0;
  let compared = 0;
  let changes = 0;
  for (const [, list] of bySession) {
    if (list.length < 2) {
      continue;
    }
    sessions += 1;
    list.sort((a, b) => _num(a && a.at) - _num(b && b.at));
    const first = _pairOf(list[0] && list[0].decision);
    for (let i = 1; i < list.length; i++) {
      compared += 1;
      if (_pairOf(list[i] && list[i].decision) !== first) {
        changes += 1;
      }
    }
  }
  return {
    sessions,
    compared,
    changes,
    changeRate: _rate(changes, compared),
  };
}

function _compareMetric(decisions, path) {
  let available = 0;
  let mismatches = 0;
  for (const row of decisions) {
    const c = row && row.compare && row.compare[path];
    if (!c || typeof c !== 'object' || c.available !== true) {
      continue;
    }
    available += 1;
    if (c.match === false) {
      mismatches += 1;
    }
  }
  return {
    available,
    mismatches,
    mismatchRate: _rate(mismatches, available),
  };
}

function _cooldownMetric(decisions) {
  let withCooldown = 0;
  const channels = {};
  for (const row of decisions) {
    const list = Array.isArray(row && row.cooldown) ? row.cooldown : [];
    if (list.length === 0) {
      continue;
    }
    withCooldown += 1;
    for (const item of list) {
      const adapter = _str(item && item.adapter).toLowerCase();
      if (adapter) {
        channels[adapter] = (channels[adapter] || 0) + 1;
      }
    }
  }
  return {
    decisionsWithCooldown: withCooldown,
    decisions: decisions.length,
    rate: _rate(withCooldown, decisions.length),
    channels,
  };
}

function _appliedMetric(decisions) {
  let applied = 0;
  for (const row of decisions) {
    if (row && row.applied === true) {
      applied += 1;
    }
  }
  return { applied, total: decisions.length, rate: _rate(applied, decisions.length) };
}

function _poolMetric(decisions) {
  const state = _countBy(decisions, (row) => row && row.pool && row.pool.state);
  const source = _countBy(decisions, (row) => row && row.pool && row.pool.source);
  // 固定键：samples.source 要能读到 0，而不是「键不存在 → 无法复算」。
  return {
    state: { cold: 0, warming: 0, ready: 0, unknown: 0, ...state },
    source: { none: 0, live: 0, snapshot: 0, ...source },
  };
}

function _rerankMetric(decisions, reranks) {
  const ticketIds = new Set();
  for (const row of reranks) {
    const id = _str(row && row.ticketId);
    if (id) {
      ticketIds.add(id);
    }
  }
  let affected = 0;
  for (const row of decisions) {
    if (ticketIds.has(_str(row && row.ticketId))) {
      affected += 1;
    }
  }
  return {
    events: reranks.length,
    decisionsAffected: affected,
    decisions: decisions.length,
    rate: _rate(affected, decisions.length),
  };
}

function _qualityMetric(decisions) {
  let available = 0;
  let differs = 0;
  const allowed = {};
  for (const row of decisions) {
    const q = row && row.quality;
    if (!q || typeof q !== 'object') {
      continue;
    }
    available += 1;
    if (q.differs === true) {
      differs += 1;
    }
    for (const name of Array.isArray(q.allowed) ? q.allowed : []) {
      const key = _str(name);
      if (key) {
        allowed[key] = (allowed[key] || 0) + 1;
      }
    }
  }
  return {
    available,
    differs,
    decisions: decisions.length,
    differRate: _rate(differs, available),
    allowed,
  };
}

function _stickyMetric(decisions) {
  let available = 0;
  let holds = 0;
  let switches = 0;
  let wouldDiffer = 0;
  for (const row of decisions) {
    const s = row && row.sticky;
    if (!s || typeof s !== 'object') {
      continue;
    }
    available += 1;
    if (s.switched === true) {
      switches += 1;
    } else {
      holds += 1;
    }
    const decided = _pairOf(row && row.decision);
    const would = _pairOf(s && s.wouldChoose);
    if (decided && would && decided !== would) {
      wouldDiffer += 1;
    }
  }
  return {
    available,
    holds,
    switches,
    wouldDiffer,
    decisions: decisions.length,
    switchRate: _rate(switches, available),
  };
}

function _cooldownScopeMetric(events) {
  let observe = 0;
  let bypass = 0;
  const adapters = {};
  const models = {};
  for (const row of Array.isArray(events) ? events : []) {
    if (!row || row.ev !== 'cooldown_scope') {
      continue;
    }
    if (row.action === 'observe') {
      observe += 1;
    } else if (row.action === 'bypass') {
      bypass += 1;
    }
    const adapter = _str(row.adapter).toLowerCase();
    if (adapter) {
      adapters[adapter] = (adapters[adapter] || 0) + 1;
    }
    const pair = `${_str(row.cachedModel)}|${_str(row.currentModel)}`;
    if (pair !== '|') {
      models[pair] = (models[pair] || 0) + 1;
    }
  }
  return {
    events: Array.isArray(events) ? events.length : 0,
    observe,
    bypass,
    adapters,
    models,
  };
}

function _audit(decisions, outcomes, reranks, cooldownScopes) {
  const tickets = new Map();
  let duplicates = 0;
  for (const row of decisions) {
    const id = _str(row && row.ticketId);
    if (!id) {
      continue;
    }
    if (tickets.has(id)) {
      duplicates += 1;
    } else {
      tickets.set(id, row);
    }
  }
  const outcomeTickets = new Set();
  for (const row of outcomes) {
    const id = _str(row && row.ticketId);
    if (id) {
      outcomeTickets.add(id);
    }
  }
  let missingOutcome = 0;
  for (const id of tickets.keys()) {
    if (!outcomeTickets.has(id)) {
      missingOutcome += 1;
    }
  }
  const hashGroups = new Map();
  for (const row of decisions) {
    const hash = _str(row && row.candidateHash);
    if (!hash) {
      continue;
    }
    if (!hashGroups.has(hash)) {
      hashGroups.set(hash, new Set());
    }
    hashGroups.get(hash).add(_pairOf(row && row.decision));
  }
  let unstableHashes = 0;
  for (const [, pairs] of hashGroups) {
    if (pairs.size > 1) {
      unstableHashes += 1;
    }
  }
  const rerankTickets = new Set(
    reranks.map((row) => _str(row && row.ticketId)).filter(Boolean)
  );
  const cooldownTickets = new Set(
    cooldownScopes.map((row) => _str(row && row.ticketId)).filter(Boolean)
  );
  return {
    tickets: tickets.size,
    duplicates,
    missingOutcome,
    coverageRate: _rate(tickets.size - missingOutcome, tickets.size),
    unstableHashes,
    candidateHashes: hashGroups.size,
    rerankTickets: rerankTickets.size,
    cooldownScopeTickets: cooldownTickets.size,
  };
}

function _outcomeMetric(decisions, outcomes) {
  const byTicket = new Map();
  for (const row of outcomes) {
    const id = _str(row && row.ticketId);
    if (id) {
      byTicket.set(id, row);
    }
  }
  let joined = 0;
  let actualMismatch = 0;
  let ok = 0;
  for (const decision of decisions) {
    const id = _str(decision && decision.ticketId);
    const outcome = id ? byTicket.get(id) : null;
    if (!outcome) {
      continue;
    }
    joined += 1;
    if (outcome.success === true) {
      ok += 1;
    }
    const decided = _pairOf(decision && decision.decision);
    const actual = `${_str(outcome.actualAdapter).toLowerCase()}|${_str(outcome.actualModel).toLowerCase()}`;
    if (decided && actual && decided !== actual) {
      actualMismatch += 1;
    }
  }
  return {
    decisions: decisions.length,
    outcomes: outcomes.length,
    joined,
    ok,
    failed: joined - ok,
    actualMismatch,
    actualMismatchRate: _rate(actualMismatch, joined),
  };
}

/**
 * 汇总一份 route-decision 行集。
 * @param {Array<object>} rows
 * @returns {object}
 */
function summarize(rows = []) {
  try {
    const safe = Array.isArray(rows)
      ? rows.filter((row) => row && typeof row === 'object' && _str(row.ev))
      : [];
    const decisions = safe.filter((row) => row.ev === 'decision');
    const outcomes = safe.filter((row) => row.ev === 'outcome');
    const reranks = safe.filter((row) => row.ev === 'rerank');
    const cooldownScopes = safe.filter((row) => row.ev === 'cooldown_scope');
    return {
      counts: {
        total: safe.length,
        decisions: decisions.length,
        outcomes: outcomes.length,
        reranks: reranks.length,
        cooldownScopes: cooldownScopes.length,
      },
      pool: _poolMetric(decisions),
      firstVsLater: _firstVsLater(decisions),
      display: _compareMetric(decisions, 'display'),
      legacy: _compareMetric(decisions, 'legacy'),
      cooldown: _cooldownMetric(decisions),
      cooldownScope: _cooldownScopeMetric(cooldownScopes),
      applied: _appliedMetric(decisions),
      rerank: _rerankMetric(decisions, reranks),
      sticky: _stickyMetric(decisions),
      quality: _qualityMetric(decisions),
      audit: _audit(decisions, outcomes, reranks, cooldownScopes),
      outcome: _outcomeMetric(decisions, outcomes),
    };
  } catch {
    return { error: 'summarize_failed', counts: { total: 0 } };
  }
}

/** 自描述。 */
function describeRouteDecisionReport() {
  return {
    input: 'route-decision.jsonl rows',
    metrics: ['pool', 'firstVsLater', 'display', 'legacy', 'cooldown', 'cooldownScope', 'applied', 'rerank', 'sticky', 'quality', 'audit', 'outcome'],
  };
}

module.exports = {
  summarize,
  describeRouteDecisionReport,
};
