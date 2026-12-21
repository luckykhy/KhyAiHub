'use strict';

/**
 * poolModelCatalog — 请求发送前的「池 ↔ 模型」归属预校验（P0）。
 *
 * 背景（2026-12-15 实测）：`cc_switch_c_222383dba8:tierflow` 被发给 Vectide
 * （该池声明模型是 glm-5.3 / mimo-v2.6-flash / deepseek-v4.1-flash-1017），
 * 上游返回 400 `Model is unavailable`。诊断只能看到「模型不可用」，看不到
 * 「这个模型根本不属于这个池」，而且还会继续级联到别的 Provider，把配置
 * 错误掩盖成「所有通道都挂了」。
 *
 * 本叶子只做**判定**，不发请求、不写盘、不碰密钥：
 *   - 目录来源（并集）：custom_providers.json（customProviderRegistry）、
 *     cc_switch.json 卡片（rate 卡片的 models）、<dataHome>/cc_endpoint_models.json
 *     的远端缓存（按池的 endpoint 取）。
 *   - 只有**目录非空且来源可靠**时才强制；目录为空/读不到 → 放行（fail-open，
 *     宁可漏拦也不误杀）。
 *   - opencode-zen 等动态免费池不强制（目录随上游变化，误杀代价高）。
 *   - 模型不在目录 → model_not_found；模型协议与池声明协议冲突 → protocol_mismatch。
 *     两者都带 `noCascade: true`，由调用方阻止「换 Provider 掩盖配置错误」。
 *
 * @module services/gateway/poolModelCatalog
 */

const fs = require('fs');
const path = require('path');

const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const _CACHE_FILE = 'cc_endpoint_models.json';

function _normModel(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function _ids(models) {
  if (!Array.isArray(models)) {
    return [];
  }
  const out = [];
  for (const m of models) {
    const id = typeof m === 'string' ? m : m && typeof m.id === 'string' ? m.id : '';
    if (id && id.trim()) {
      out.push(id.trim());
    }
  }
  return out;
}

function _merge(target, values) {
  const seen = new Set(target.map(_normModel));
  for (const v of values) {
    const n = _normModel(v);
    if (n && !seen.has(n)) {
      seen.add(n);
      target.push(v);
    }
  }
}

function _isDynamicFreePool(poolKey) {
  const k = _normModel(poolKey);
  return k === 'opencode-zen' || k.startsWith('opencode-zen-') || k.includes('zen');
}

function _dataHome() {
  try {
    const { getDataHome } = require('../../utils/dataHome');
    return String(getDataHome() || '');
  } catch {
    return '';
  }
}

function _readEndpointCache() {
  const home = _dataHome();
  if (!home) {
    return {};
  }
  try {
    const raw = fs.readFileSync(path.join(home, _CACHE_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function _cacheModelsForEndpoint(cache, endpoint) {
  const ep = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!ep) {
    return [];
  }
  const rows = Object.values(cache || {});
  for (const row of rows) {
    if (!row || typeof row !== 'object') {
      continue;
    }
    const rowEp = String(row.endpoint || '').trim().replace(/\/+$/, '');
    if (rowEp !== ep) {
      continue;
    }
    const ts = Number(row.ts) || 0;
    if (ts > 0 && Date.now() - ts > CACHE_MAX_AGE_MS) {
      return [];
    }
    return _ids(row.models);
  }
  return [];
}

function _poolEndpoint(poolKey) {
  try {
    const pool = require('../apiKeyPool');
    pool.init();
    const keys =
      typeof pool.listAvailableKeys === 'function'
        ? pool.listAvailableKeys(poolKey)
        : [];
    const first = Array.isArray(keys) && keys.length > 0 ? keys[0] : null;
    if (first && first.endpoint) {
      return String(first.endpoint);
    }
  } catch {
    /* ignore */
  }
  try {
    const cp = require('../customProviderRegistry').getProvider(poolKey);
    if (cp && cp.endpoint) {
      return String(cp.endpoint);
    }
  } catch {
    /* ignore */
  }
  return '';
}

/**
 * 取一个池的模型目录。返回 null 表示没有可强制目录。
 * @param {string} poolKey
 * @returns {{models:string[], protocol:string|null, endpoint:string, sources:string[], enforced:boolean}|null}
 */
function getPoolCatalog(poolKey) {
  const key = String(poolKey || '').trim();
  if (!key) {
    return null;
  }
  const models = [];
  const sources = [];
  let protocol = null;

  // 1) custom_providers.json（用户显式登记的池）
  try {
    const cp = require('../customProviderRegistry').getProvider(key);
    if (cp) {
      _merge(models, _ids(cp.models));
      if (cp.serviceType) {
        protocol = String(cp.serviceType).toLowerCase();
      }
      if (_ids(cp.models).length > 0) {
        sources.push('custom_providers');
      }
    }
  } catch {
    /* registry unavailable */
  }

  // 2) cc_switch.json 卡片（cc_switch_<id> / cc-switch:<id> 两代键）
  let cardFound = false;
  try {
    const store = require('../domain/config/ccSwitch/store');
    const { cardPoolProvider, legacyCardPoolProvider } = require('../domain/config/ccSwitch/constants');
    for (const card of store.listCards() || []) {
      if (!card || !card.id) {
        continue;
      }
      const keys = [cardPoolProvider(card.id), legacyCardPoolProvider(card.id)];
      if (!keys.map(_normModel).includes(_normModel(key))) {
        continue;
      }
      cardFound = true;
      const ids = _ids(card.models);
      if (ids.length > 0) {
        _merge(models, ids);
        sources.push('cc_switch_card');
      }
      if (!protocol && card.protocol) {
        protocol = String(card.protocol).toLowerCase();
      }
    }
  } catch {
    /* card store unavailable */
  }

  // 3) 数据家里的远端模型缓存（按池 endpoint 精确匹配）
  const endpoint = _poolEndpoint(key);
  const cacheModels = _cacheModelsForEndpoint(_readEndpointCache(), endpoint);
  if (cacheModels.length > 0) {
    _merge(models, cacheModels);
    sources.push('endpoint_cache');
  }

  if (models.length === 0) {
    return null;
  }

  // 动态免费池不强制：目录随上游变化，静态/缓存都可能滞后。
  const enforced = !_isDynamicFreePool(key) && (cardFound || sources.includes('custom_providers'));
  return { models, protocol: protocol || null, endpoint, sources, enforced };
}

function _protocolMismatchMessage(model, poolKey, poolProtocol, modelProtocol) {
  return (
    `模型 ${model} 需要 ${modelProtocol} 协议，而池 ${poolKey} 声明的是 ${poolProtocol} 协议；` +
    `该模型也不在池的模型清单中。请用 /model 重选匹配的模型，或更新该池的模型清单。`
  );
}

function _notFoundMessage(model, poolKey, models) {
  const sample = models.slice(0, 6).join(', ');
  const more = models.length > 6 ? ` 等 ${models.length} 个` : '';
  return (
    `模型 ${model} 不在池 ${poolKey} 的模型清单中（该池登记：${sample}${more}）。` +
    `请用 /model 重选，或更新该池的模型清单；不要把它发给这个池。`
  );
}

/**
 * 全局模型索引：模型 → 明确登记过它的池集合。
 *
 * 只收「用户/卡片显式登记」的目录（custom_providers.json + cc_switch.json），
 * **不**收 endpoint 缓存与任何网络探测结果：
 *   - custom 列表是精选子集（Command Code 实际 136 个，只登记 3 个），不能当
 *     「不在列表 = 不存在」的判据；
 *   - 但一个模型若**在别的池被明确登记**、却不在目标池登记，就足以证明它是
 *     「跨池错配」（如 tierflow 属于 tierflow 池，不属于 Vectide）。
 * 全局未知的模型一律放行，交给上游/现有错误链判定，绝不误杀新模型。
 *
 * @returns {Map<string, Set<string>>}
 */
function getGlobalModelIndex() {
  const index = new Map();
  const add = (model, poolKey) => {
    const n = _normModel(model);
    const p = String(poolKey || '').trim().toLowerCase();
    if (!n || !p) {
      return;
    }
    if (!index.has(n)) {
      index.set(n, new Set());
    }
    index.get(n).add(p);
  };
  try {
    for (const cp of require('../customProviderRegistry').listProviders() || []) {
      for (const m of _ids(cp && cp.models)) {
        add(m, cp.poolKey);
      }
    }
  } catch {
    /* registry unavailable */
  }
  try {
    const store = require('../domain/config/ccSwitch/store');
    const { cardPoolProvider, legacyCardPoolProvider } = require('../domain/config/ccSwitch/constants');
    for (const card of store.listCards() || []) {
      if (!card || !card.id) {
        continue;
      }
      const pools = [cardPoolProvider(card.id), legacyCardPoolProvider(card.id)];
      for (const m of _ids(card.models)) {
        for (const p of pools) {
          add(m, p);
        }
      }
    }
  } catch {
    /* card store unavailable */
  }
  return index;
}

/**
 * 纯决策：给定目标池目录、全局模型索引与请求模型，判定是否放行。
 * 不读盘、不 require 任何 store，便于单测。
 *
 * @param {{models:string[], protocol:string|null, enforced:boolean, sources:string[]}|null} catalog
 * @param {Map<string, Set<string>>} globalIndex
 * @param {string} model
 * @returns {{checked:boolean, enforced:boolean, ok:boolean, issue?:string, errorType?:string,
 *   message?:string, models?:string[], protocol?:string|null, sources?:string[], knownPools?:string[]}}
 */
function decidePoolModel(catalog, globalIndex, model) {
  const target = String(model || '').trim();
  if (!target) {
    return { checked: false, enforced: false, ok: true };
  }
  if (!catalog) {
    return { checked: false, enforced: false, ok: true };
  }
  const normTarget = _normModel(target);
  const hit = catalog.models.some((m) => _normModel(m) === normTarget);
  if (hit) {
    return {
      checked: true,
      enforced: catalog.enforced,
      ok: true,
      models: catalog.models,
      protocol: catalog.protocol,
      sources: catalog.sources,
    };
  }
  if (!catalog.enforced) {
    return {
      checked: true,
      enforced: false,
      ok: true,
      models: catalog.models,
      protocol: catalog.protocol,
      sources: catalog.sources,
    };
  }
  let knownPools = [];
  try {
    const set = globalIndex && typeof globalIndex.get === 'function' ? globalIndex.get(normTarget) : null;
    knownPools = set ? Array.from(set) : [];
  } catch {
    knownPools = [];
  }
  if (knownPools.length === 0) {
    return {
      checked: true,
      enforced: false,
      ok: true,
      models: catalog.models,
      protocol: catalog.protocol,
      sources: catalog.sources,
      knownPools: [],
    };
  }
  let modelProtocol = null;
  try {
    const { inferProtocolFromModel } = require('./adapters/_protocolRegistry');
    modelProtocol = inferProtocolFromModel(target) || null;
  } catch {
    modelProtocol = null;
  }
  const mismatch =
    !!catalog.protocol && !!modelProtocol && _normModel(catalog.protocol) !== _normModel(modelProtocol);
  const issue = mismatch ? 'protocol_mismatch' : 'not_in_catalog';
  return {
    checked: true,
    enforced: true,
    ok: false,
    issue,
    errorType: 'model_not_found',
    message: mismatch
      ? _protocolMismatchMessage(target, '', catalog.protocol, modelProtocol)
      : _notFoundMessage(target, '', catalog.models),
    models: catalog.models,
    protocol: catalog.protocol,
    sources: catalog.sources,
    knownPools,
  };
}

/**
 * 校验一枚 (poolKey, model) 是否属于该池。
 * @param {string} poolKey
 * @param {string} model
 * @returns {{checked:boolean, enforced:boolean, ok:boolean, issue?:string, errorType?:string,
 *   message?:string, models?:string[], protocol?:string|null, sources?:string[], knownPools?:string[]}}
 */
function validatePoolModel(poolKey, model) {
  const target = String(model || '').trim();
  if (!target) {
    return { checked: false, enforced: false, ok: true };
  }
  let catalog = null;
  try {
    catalog = getPoolCatalog(poolKey);
  } catch {
    catalog = null;
  }
  if (!catalog) {
    return { checked: false, enforced: false, ok: true };
  }
  let globalIndex = null;
  try {
    globalIndex = getGlobalModelIndex();
  } catch {
    globalIndex = new Map();
  }
  const verdict = decidePoolModel(catalog, globalIndex, target);
  if (!verdict.ok && verdict.enforced) {
    // 用真实 poolKey 重写消息（纯决策函数不依赖池名，便于单测）。
    const mismatch = verdict.issue === 'protocol_mismatch';
    let modelProtocol = null;
    try {
      const { inferProtocolFromModel } = require('./adapters/_protocolRegistry');
      modelProtocol = inferProtocolFromModel(target) || null;
    } catch {
      modelProtocol = null;
    }
    verdict.message = mismatch
      ? _protocolMismatchMessage(target, poolKey, catalog.protocol, modelProtocol)
      : _notFoundMessage(target, poolKey, catalog.models);
  }
  return verdict;
}

module.exports = {
  getPoolCatalog,
  getGlobalModelIndex,
  decidePoolModel,
  validatePoolModel,
  _normModel,
  _ids,
  CACHE_MAX_AGE_MS,
};
