'use strict';

/**
 * sameModelUpstreamPools — IO 壳:把「哪些启用卡片能提供同一个裸模型」枚举出来。
 *
 * 背景(2026-12-08):同一裸模型可以同时出现在多张 ccSwitch 卡片上(实测
 * deepseek/deepseek-v4.1-flash 在 Command Code 与 opencode-zen 都有)。择优排序
 * 在纯叶子 sameModelUpstreamCandidates 里做，本壳只负责「读配置、取 key」这段 IO。
 *
 * 契约:
 *   - 只读:不写任何文件、不改卡片、不动池游标(pool.listAvailableKeys 只列不取)；
 *   - 密钥不出进程:返回值里的 key 只供 relayApiAdapter 当请求头用，绝不进日志/状态行；
 *   - 绝不抛:任何异常都返回 []，调用方按「没有第二上游」回退单卡行为；
 *   - 依赖全部可注入(store / pool / resolvePoolKey / statusOf / latencyOf)，便于单测；
 *   - 门控 KHY_SAME_MODEL_MULTI_UPSTREAM 由调用方(sameModelUpstreamCandidates.isEnabled)统一判，
 *     本壳不重复判门(避免两处口径漂移)。
 */

const { PROTOCOLS } = require('../domain/config/ccSwitch/constants');

/** relayApiAdapter 认的 serviceType 词表(与 cardProtocolBridge.RELAY_SERVICE_TYPE 同语义)。 */
const SERVICE_TYPE = Object.freeze({
  [PROTOCOLS.OPENAI]: 'openai',
  [PROTOCOLS.ANTHROPIC]: 'anthropic',
  [PROTOCOLS.RESPONSES]: 'responses',
  [PROTOCOLS.GEMINI]: 'gemini',
});

function _normModel(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

let _store;
function _defaultStore() {
  if (_store === undefined) {
    try {
      _store = require('../domain/config/ccSwitch/store');
    } catch {
      _store = null;
    }
  }
  return _store;
}

let _pool;
function _defaultPool() {
  if (_pool === undefined) {
    try {
      _pool = require('../apiKeyPool');
    } catch {
      _pool = null;
    }
  }
  return _pool;
}

let _proxyAccess;
function _defaultResolvePoolKey() {
  if (_proxyAccess === undefined) {
    try {
      _proxyAccess = require('../domain/config/ccSwitch/proxyAccess');
    } catch {
      _proxyAccess = null;
    }
  }
  return _proxyAccess && typeof _proxyAccess.resolvePoolKeyFromCard === 'function'
    ? (card) => _proxyAccess.resolvePoolKeyFromCard(card)
    : () => '';
}

/**
 * 枚举能提供 `model` 的启用卡片上游。
 *
 * @param {string} model 裸模型名(不带 api:<pool>: 前缀)
 * @param {object} [deps]
 * @param {object}   [deps.store]           ccSwitch store
 * @param {object}   [deps.pool]            apiKeyPool
 * @param {Function} [deps.resolvePoolKey]  (card) => poolKey
 * @param {string}   [deps.preferPool]      请求原本指向的池(仅用于标记 preferred)
 * @returns {Array<{cardId:string, cardName:string, poolId:string, endpoint:string, key:string,
 *                  protocol:string, serviceType:string, model:string, preferred:boolean}>}
 */
function listUpstreamsForModel(model, deps = {}) {
  const bare = String(model || '').trim();
  if (!bare) {
    return [];
  }
  try {
    const store = deps.store || _defaultStore();
    const pool = deps.pool || _defaultPool();
    const resolvePoolKey = deps.resolvePoolKey || _defaultResolvePoolKey();
    if (!store || typeof store.listCards !== 'function' || !pool) {
      return [];
    }
    if (typeof pool.init === 'function') {
      pool.init();
    }
    const want = _normModel(bare);
    const preferPool = String(deps.preferPool || '').trim();
    const out = [];
    const seen = new Set();
    let cards = [];
    try {
      cards = store.listCards() || [];
    } catch {
      return [];
    }
    for (const card of cards) {
      if (!card || card.enabled === false) {
        continue;
      }
      const models = Array.isArray(card.models) ? card.models : [];
      const declares = models.some((id) => _normModel(id) === want);
      if (!declares) {
        continue;
      }
      let poolKey = '';
      try {
        poolKey = String(resolvePoolKey(card) || '').trim();
      } catch {
        poolKey = '';
      }
      if (!poolKey) {
        continue;
      }
      let entries = [];
      try {
        entries = typeof pool.listAvailableKeys === 'function'
          ? pool.listAvailableKeys(poolKey)
          : [];
      } catch {
        entries = [];
      }
      const entry = Array.isArray(entries) ? entries.find((e) => e && e.key && e.endpoint) : null;
      if (!entry) {
        continue;
      }
      const protocol = String(card.protocol || '').trim().toLowerCase();
      const dedupeKey = `${poolKey}::${_normModel(entry.endpoint)}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      out.push({
        cardId: String(card.id || ''),
        cardName: String(card.name || ''),
        poolId: poolKey,
        endpoint: String(entry.endpoint || '').trim(),
        key: String(entry.key || ''),
        protocol,
        serviceType: SERVICE_TYPE[protocol] || '',
        model: bare,
        preferred: preferPool ? poolKey === preferPool : false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

// ── 进程内上游健康备忘 ────────────────────────────────────────────────────
//
// 同模型多上游的成败必须按**上游**记(池 key 就是上游身份)，而 modelHealthLedger 的
// 键是 (adapter, model) —— 同模型多上游会互相覆盖，不能直接用。这里用一个进程内
// 小备忘：失败带 5 分钟衰减，成功记 EWMA 延迟。重启即清空可接受(重启也重建连接)。
const FAILURE_HALF_LIFE_MS = 5 * 60 * 1000;
const _memo = new Map(); // poolId -> { lastFailAt, errorType, emaMs, samples }

/** 记一次上游失败(按池)。never-throw。 */
function noteUpstreamFailure(poolId, errorType, now = Date.now()) {
  try {
    const key = String(poolId || '').trim();
    if (!key) {
      return;
    }
    const prev = _memo.get(key) || {};
    _memo.set(key, {
      ...prev,
      lastFailAt: now,
      errorType: String(errorType || '').trim().toLowerCase() || prev.errorType || 'unknown',
    });
  } catch {
    /* best effort */
  }
}

/** 记一次上游成功 + 往返延迟(EWMA α=0.3)。never-throw。 */
function noteUpstreamSuccess(poolId, latencyMs, now = Date.now()) {
  try {
    const key = String(poolId || '').trim();
    if (!key) {
      return;
    }
    const prev = _memo.get(key) || {};
    const ms = Number(latencyMs);
    const sample = Number.isFinite(ms) && ms > 0 ? ms : null;
    _memo.set(key, {
      lastFailAt: prev.lastFailAt || 0,
      errorType: prev.errorType || '',
      emaMs: sample === null
        ? prev.emaMs || null
        : prev.emaMs
          ? 0.3 * sample + 0.7 * prev.emaMs
          : sample,
      samples: (Number(prev.samples) || 0) + (sample === null ? 0 : 1),
      lastOkAt: now,
    });
  } catch {
    /* best effort */
  }
}

/**
 * 读某上游当前的健康视图(供排序派生)。
 * @returns {{status:'ok'|'tripped', penalty:number, emaMs:number|null}}
 */
function upstreamHealth(poolId, now = Date.now()) {
  try {
    const entry = _memo.get(String(poolId || '').trim());
    if (!entry) {
      return { status: 'ok', penalty: 0, emaMs: null };
    }
    const failAt = Number(entry.lastFailAt) || 0;
    const ageMs = failAt ? Math.max(0, now - failAt) : Infinity;
    const penalty = failAt
      ? Math.max(0, Math.min(1, Math.pow(0.5, ageMs / FAILURE_HALF_LIFE_MS)))
      : 0;
    return {
      status: penalty > 0.5 ? 'tripped' : 'ok',
      penalty,
      emaMs: Number(entry.emaMs) > 0 ? Number(entry.emaMs) : null,
    };
  } catch {
    return { status: 'ok', penalty: 0, emaMs: null };
  }
}

/** 测试钩子。 */
function _resetMemo() {
  _memo.clear();
}

module.exports = {
  listUpstreamsForModel,
  noteUpstreamFailure,
  noteUpstreamSuccess,
  upstreamHealth,
  SERVICE_TYPE,
  _resetMemo,
};
