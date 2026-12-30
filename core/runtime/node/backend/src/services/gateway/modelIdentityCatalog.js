'use strict';

/**
 * modelIdentityCatalog.js — 模型身份目录（alias → resolvedModel 的 HTTP 数据源）。
 *
 * GET /models 与 GET /models/:alias/resolve 读这里：从网关各适配器的模型清单构造
 * ModelIdentity 列表（与桌面选择器同源的清单，采集叶 modelEntryCollection 已把
 * identity 挂到每个模型行，这里提供不依赖 Electron host 的 HTTP 侧视图）。
 *
 * 缓存：清单会触发上游 /v1/models 探测，按 KHY_MODEL_IDENTITY_CACHE_MS 默认 15s
 * 复用；并发请求合并成一次在途调用。解析失败返回 available:false，不 fallback。
 *
 * @module services/gateway/modelIdentityCatalog
 */

const modelIdentity = require('./modelIdentity');
const modelRouter = require('./modelRouter');

function _ttlMs() {
  const n = Number(process.env.KHY_MODEL_IDENTITY_CACHE_MS);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 120000) : 15000;
}

let _cache = null; // { at, value:{ data, mapping, updatedAt } }
let _inflight = null;

function resetIdentityCatalogCache() {
  _cache = null;
  _inflight = null;
}

function _pushIdentity(seen, data, mapping, identity) {
  if (!identity || !identity.alias) return;
  if (seen.has(identity.alias)) return;
  seen.add(identity.alias);
  data.push(identity);
  mapping[identity.alias] = identity.resolvedModel;
}

async function _fromGateway(gateway) {
  const now = Date.now();
  const data = [];
  const mapping = {};
  const seen = new Set();
  let composeModelDisplay = null;
  try {
    composeModelDisplay = require('./modelOperationality').composeModelDisplay;
  } catch {
    composeModelDisplay = null;
  }
  if (!gateway || typeof gateway.listModels !== 'function') {
    return { data, mapping, updatedAt: now };
  }
  const adapterKeys = Object.keys(modelRouter.DEFAULT_ADAPTER_TO_PREFIX || {});
  for (const key of adapterKeys) {
    let models = [];
    try {
      models = (await gateway.listModels(key)) || [];
    } catch {
      models = [];
    }
    const prefix = modelRouter.DEFAULT_ADAPTER_TO_PREFIX[key] || key;
    for (const m of Array.isArray(models) ? models : []) {
      if (!m || m.disabled === true) continue;
      const mid = String(m.id || '').trim();
      if (!mid) continue;
      const parsed = modelIdentity.parseRoute(mid, key);
      const resolvedModel = parsed.resolvedModel || mid;
      let displayName = '';
      if (composeModelDisplay) {
        try {
          displayName = composeModelDisplay({ model: m, adapterName: key, adapterType: key }).primary;
        } catch {
          displayName = '';
        }
      }
      const base = modelIdentity.buildIdentity({
        alias: mid,
        displayName: displayName || resolvedModel,
        resolvedModel,
        provider: parsed.provider || key,
        contextWindow: m.contextWindow || m.context_length || m.maxInputTokens || 0,
        updatedAt: now,
      });
      if (!base) continue;
      _pushIdentity(seen, data, mapping, base);
      // 桌面/HTTP 选项 id 形如 `<adapter>/<model-id>`（/v1/models 同款）：
      // 两种写法都能在目录里查到同一个身份。
      const optionAlias = `${prefix}/${mid}`;
      if (optionAlias !== base.alias) {
        _pushIdentity(seen, data, mapping, { ...base, alias: optionAlias });
      }
    }
  }
  return { data, mapping, updatedAt: now };
}

/**
 * 全量身份目录（alias → resolvedModel 映射 + 每条的 ModelIdentity）。
 * @param {{gateway?:object, force?:boolean}} [opts]
 */
async function listIdentities(opts = {}) {
  const ttl = _ttlMs();
  if (!opts.force && _cache && Date.now() - _cache.at < ttl) {
    return _cache.value;
  }
  if (!opts.force && _inflight) {
    return _inflight;
  }
  const run = (async () => {
    const value = await _fromGateway(opts.gateway);
    _cache = { at: Date.now(), value };
    return value;
  })();
  _inflight = run;
  try {
    return await run;
  } finally {
    if (_inflight === run) _inflight = null;
  }
}

/**
 * 解析一个别名到当前实际路由目标。解析失败返回 { available:false }，
 * 调用方（选择器）据此置灰显示「不可用」，禁止回退默认模型。
 *
 * @param {{gateway?:object, alias?:string, force?:boolean}} [opts]
 */
async function resolveAlias(opts = {}) {
  const alias = String(opts.alias || '').trim();
  if (!alias) {
    return { available: false, alias: '', reason: 'empty_alias' };
  }
  const catalog = await listIdentities({
    gateway: opts.gateway,
    force: opts.force === true,
  });
  const identity = modelIdentity.resolveIdentity(alias, catalog.data);
  if (!identity) {
    return { available: false, alias, reason: 'alias_not_found' };
  }
  let route = null;
  try {
    const r = modelRouter.resolveModelRoute({ model: identity.alias });
    route = {
      adapterKey: r.adapterKey || null,
      modelId: r.modelId || null,
      preferredAdapter: r.preferredAdapter || null,
      source: (r.metadata && r.metadata.source) || 'direct',
    };
  } catch {
    route = null;
  }
  return {
    available: true,
    alias,
    identity,
    route,
    resolvedAt: Date.now(),
  };
}

/** 供路由层从 URL 提取 `/models/<alias>/resolve` 中的 alias（含编码斜杠）。 */
function extractAliasFromPath(pathname) {
  const m = /^\/models\/(.+)\/resolve$/.exec(String(pathname || ''));
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

module.exports = {
  listIdentities,
  resolveAlias,
  extractAliasFromPath,
  resetIdentityCatalogCache,
};
