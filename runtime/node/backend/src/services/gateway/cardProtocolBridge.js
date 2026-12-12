'use strict';

/**
 * cardProtocolBridge — rewrite an api-pool route to relay_api when the pool
 * belongs to a ccSwitch endpoint card whose wire is NOT plain OpenAI chat.
 *
 * Why this module exists: the generic `api` adapter always feeds the pool's
 * wire through multiFreeService. That is the tested path for OpenAI-family
 * upstreams, but for a native Anthropic / Gemini / Responses card it either
 * loses streaming & tools (callAnthropic's relay branch) or builds the wrong
 * URL. `relay_api` carries the full protocol pipeline (tools, images, SSE) and
 * accepts an endpoint+key override, so non-OpenAI cards belong there.
 *
 * Pure-ish: only reads the ccSwitch store / apiKeyPool through injectable
 * deps. Never throws — an unexpected shape returns the original route so a
 * card misconfiguration cannot block the request.
 */

// Wire protocols that must leave the `api` adapter for relay_api.
// `openai` is included only when a slot-level target override asks for it:
// the default OpenAI-card path stays on the tested `api` adapter.
const RELAY_PROTOCOLS = new Set(['anthropic', 'gemini', 'openai_responses']);
const SLOT_PROTOCOLS = new Set(['anthropic', 'openai', 'responses', 'gemini']);

// card protocol → relayApiAdapter serviceType ('' = let the URL decide).
const RELAY_SERVICE_TYPE = Object.freeze({
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'gemini',
  openai_responses: 'responses',
  responses: 'responses',
});

let _slotProtocols;
function slotProtocolFor(requestedModel) {
  try {
    if (_slotProtocols === undefined) {
      _slotProtocols = require('./slotProtocols');
    }
    return _slotProtocols.getSlotProtocol(requestedModel);
  } catch {
    return '';
  }
}

let _store;
function defaultStore() {
  if (_store === undefined) {
    try {
      _store = require('../domain/config/ccSwitch/store');
    } catch {
      _store = null;
    }
  }
  return _store;
}

let _proxyAccess;
function defaultResolvePoolKey(card) {
  try {
    if (_proxyAccess === undefined) {
      _proxyAccess = require('../domain/config/ccSwitch/proxyAccess');
    }
    return _proxyAccess.resolvePoolKeyFromCard(card);
  } catch {
    return '';
  }
}

let _pool;
function defaultPool() {
  try {
    if (_pool === undefined) _pool = require('../apiKeyPool');
    return _pool;
  } catch {
    return null;
  }
}

let _sameModelPools;
function sameModelPools() {
  if (_sameModelPools === undefined) {
    try {
      _sameModelPools = require('./sameModelUpstreamPools');
    } catch {
      _sameModelPools = null;
    }
  }
  return _sameModelPools;
}

let _sameModelCandidates;
function sameModelCandidates() {
  if (_sameModelCandidates === undefined) {
    try {
      _sameModelCandidates = require('./sameModelUpstreamCandidates');
    } catch {
      _sameModelCandidates = null;
    }
  }
  return _sameModelCandidates;
}

/**
 * 同模型多上游候选（门 KHY_SAME_MODEL_MULTI_UPSTREAM 默认开）。
 *
 * 当前卡恒排第一（它是用户此刻选中的路），其余按健康/延迟排序。返回 [] 表示
 * 「没有第二上游」——调用方据此保持单卡钉死，路由对象逐字节不变。
 */
function buildUpstreamCandidates({ model, poolProvider, cardId, env, deps }) {
  const pools = sameModelPools();
  const ranker = sameModelCandidates();
  if (!pools || !ranker || !model) return [];
  try {
    if (!ranker.isEnabled(env || process.env)) return [];
    const all = pools.listUpstreamsForModel(model, {
      preferPool: poolProvider,
      store: deps && deps.store,
      pool: deps && deps.pool,
      resolvePoolKey: deps && deps.resolvePoolKey,
    });
    if (all.length === 0) return [];
    const ranked = ranker.rankCandidates(all, {
      statusOf: (c) => pools.upstreamHealth(c.poolId).status,
      latencyOf: (c) => ({ emaMs: pools.upstreamHealth(c.poolId).emaMs }),
      healthPenaltyOf: (c) => pools.upstreamHealth(c.poolId).penalty,
      preferPool: poolProvider,
    });
    const currentIdx = ranked.findIndex((c) => c.cardId && c.cardId === cardId);
    if (currentIdx > 0) {
      const [current] = ranked.splice(currentIdx, 1);
      ranked.unshift(current);
    }
    return ranked.map((c) => ({
      cardId: c.cardId,
      cardName: c.cardName,
      poolId: c.poolId,
      endpoint: c.endpoint,
      key: c.key,
      protocol: c.protocol,
      serviceType: c.serviceType,
      model: c.model,
    }));
  } catch {
    return [];
  }
}

/** `cc_switch_<cardId>` → cardId (fast path; legacy `cc-switch:` too). */
function cardIdFromPool(poolProvider) {
  const text = String(poolProvider || '').trim();
  const modern = /^cc_switch_(.+)$/i.exec(text);
  if (modern) return modern[1];
  const legacy = /^cc-switch:(.+)$/i.exec(text);
  if (legacy) return legacy[1];
  return '';
}

/**
 * Explicit routable model `api:<pool>:<model>` carries the pool in the model
 * string; modelRouter does not backfill route.apiPoolProvider for it (only
 * resolveCardRoute does). Pull it out so explicit slot routes get the same
 * protocol bridge as active-card routes.
 */
function poolFromModel(model) {
  const text = String(model || '').trim();
  const api = /^api[:/]([a-z0-9_-]+)[:/].+$/i.exec(text);
  if (api) return api[1];
  // modelRouter strips the leading `api:`; for a routed name the remainder is
  // `<pool>:<model>`. Only card pools are considered here (a plain model id
  // such as `deepseek:chat` must not be mistaken for a pool).
  const card = /^(cc_switch_[a-z0-9_-]+|cc-switch:[a-z0-9_-]+):.+$/i.exec(text);
  if (card) return card[1];
  return '';
}

function findCard(poolProvider, deps) {
  const store = deps.store || defaultStore();
  if (!store || !poolProvider) return null;
  const directId = cardIdFromPool(poolProvider);
  if (directId && typeof store.getCard === 'function') {
    try {
      const card = store.getCard(directId);
      if (card) return card;
    } catch {
      /* fall through to the scan */
    }
  }
  if (typeof store.listCards !== 'function') return null;
  const resolve = deps.resolvePoolKey || defaultResolvePoolKey;
  let cards = [];
  try {
    cards = store.listCards() || [];
  } catch {
    return null;
  }
  for (const card of cards) {
    try {
      if (resolve(card) === poolProvider) return card;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Strip `api:` and the pool segment from a routed model name. */
function bareModel(route, poolProvider) {
  let model = String(route.modelId || route.preferredModel || '').trim();
  model = model.replace(/^api[:/]+/i, '');
  const pool = String(poolProvider || '');
  if (pool && model.toLowerCase().startsWith(`${pool.toLowerCase()}:`)) {
    model = model.slice(pool.length + 1);
  }
  return model.trim();
}

/**
 * @param {object} route modelRouter/resolveCardRoute result
 * @param {{store?:object, pool?:object, resolvePoolKey?:Function}} [deps] test seams
 * @returns {object} original route, or a relay_api route with _relayBridge
 */
function applyCardProtocolBridge(route, deps = {}) {
  if (!route) return route;
  const poolProvider = route.apiPoolProvider || poolFromModel(route.modelId || route.preferredModel);
  if (!poolProvider) return route;
  try {
    const card = findCard(poolProvider, deps);
    const cardProto = String(
      route.metadata?.ccSwitchCardProtocol || (card && card.protocol) || ''
    ).toLowerCase();
    const requestedModel = String(
      route.metadata?.requestedModel || ''
    ).trim();
    // Slot-level target protocol wins over the card's own wire (the user may
    // explicitly ask an Anthropic endpoint to be driven with OpenAI wire, etc.).
    const slotProto = requestedModel ? slotProtocolFor(requestedModel) : '';
    const proto = slotProto || cardProto;
    const forcedBySlot = SLOT_PROTOCOLS.has(slotProto);
    if (!forcedBySlot && !RELAY_PROTOCOLS.has(proto)) return route;

    const pool = deps.pool || defaultPool();
    if (!pool || typeof pool.pick !== 'function') return route;
    if (typeof pool.init === 'function') pool.init();
    const entry = pool.pick(poolProvider);
    if (!entry || !entry.key || !entry.endpoint) return route;

    const model = bareModel(route, poolProvider);
    // 同模型多上游候选：仅当确实存在第二张能提供该模型的启用卡片才有值。
    // key 只随路由进内存供 relayApiAdapter 当请求头用，绝不进日志/状态行。
    const upstreamCandidates = buildUpstreamCandidates({
      model,
      poolProvider,
      cardId: (card && card.id) || route.metadata?.ccSwitchCardId,
      env: process.env,
      deps,
    });
    return {
      ...route,
      adapterKey: 'relay_api',
      preferredAdapter: 'relay_api',
      strictPreferred: true,
      userPinned: true,
      // Deliberately clear the pool hint: relay_api consumes the endpoint+key
      // below directly; leaving the hint set would send the request through
      // the api-pool selection branch (which overwrites model/key/endpoint
      // with the env relay pool's OpenAI defaults).
      apiPoolProvider: undefined,
      ...(model ? { modelId: model, preferredModel: model } : {}),
      _relayBridge: {
        endpoint: entry.endpoint,
        key: entry.key,
        serviceType: RELAY_SERVICE_TYPE[proto] || '',
        // Upstream model id; relayModelGuard may null out options.model for
        // unfamiliar card ids, so carry the authoritative bare id separately.
        model,
        // 'slot' = 用户在槽位页显式指定；'card' = 跟随卡片声明。
        // endpointWireStore 学到的值只允许覆盖 'card'（用户显式钉的不动）。
        protocolSource: forcedBySlot ? 'slot' : 'card',
        ...(upstreamCandidates.length > 1 ? { candidates: upstreamCandidates } : {}),
      },
      metadata: {
        ...(route.metadata || {}),
        ccSwitchCardId: (card && card.id) || route.metadata?.ccSwitchCardId,
        ccSwitchCardProtocol: cardProto,
        slotProtocol: slotProto || null,
        protocolBridge: proto,
        sameModelUpstreams: upstreamCandidates.length,
      },
    };
  } catch {
    return route;
  }
}

module.exports = {
  applyCardProtocolBridge,
  RELAY_PROTOCOLS,
  __test__: { bareModel, cardIdFromPool, findCard, buildUpstreamCandidates },
};
