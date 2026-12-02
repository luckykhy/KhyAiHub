'use strict';

/**
 * envPinValidator.js — env/调用方钉选有效性校验的纯叶子(T-044)。
 *
 * 背景(用户实测 2026-11-22):.env 死钉选(GATEWAY_PREFERRED_ADAPTER=codex 本机未安装
 * + GATEWAY_PREFERRED_MODEL=gpt-5.3-codex-review 路由表 196 条查无此项)让请求路 Tier1
 * 每轮把死通道排 orderedAdapters 第一位 → 撞死 → 级联 → 免费池额度错误 → 全灭;
 * 页脚却显示 last_verified 的 step-5-preview,页脚与请求配置不一致(T-002 现场版)。
 * lastVerifiedModelStore 头注防过这个坑("codex config.toml review model on an
 * installed-but-logged-out CLI"),但 env 钉选这条路此前不走校验。
 *
 * 职责边界:本叶子只做**判定**。两条分流动作都留在调用方——
 *   - env 继承钉选(机器写的默认值):无效 → 调用方解钉降级到 Tier2 last_verified;
 *   - 调用方显式钉选(userPinned/strictPreferred 契约):无效 → 调用方快速失败+精确诊断,
 *     绝不擅自级联到用户未选渠道(仓库既有 userPinned 语义)。
 *
 * 「无效」判定 = 通道不可用(未注册/未启用/detect false)或 模型不可解析
 * (不在路由表、不在钉选通道/池的模型清单、不在 CLI 适配器 KNOWN_MODELS——三者任一
 * 认识该模型即算可解析,由调用方经 resolveModel 注入;三源都查无才算无效)。
 * 防假阳性两条保守律:
 *   1. resolveModel 给 'unknown'(动态清单类通道如 ollama/本地模型查不了)时 modelOk=true
 *      —— 不可证伪的怀疑不拦请求;
 *   2. 通道已死 + 路由表未命中 → 模型维度也报未注册(死通道服务不了任何模型,如实并报,
 *      台账原文即"codex 通道未安装,且模型 gpt-5.3-codex-review 未在路由表注册")。
 *
 * 契约(与全仓纯叶子一致):
 *   - 零 IO(门控读 process.env;路由表解析经 require 既有 modelRouter,模块已缓存)。
 *   - 确定性:同输入恒同输出。
 *   - 绝不抛:任何异常路径返回 { valid: true } = 逐字节回退今日行为。
 *   - env 门控 KHY_ENV_PIN_VALIDATION 默认开;关 → validateEnvPin 恒 { valid: true }。
 *
 * @module services/gateway/envPinValidator
 */

const _FALSY = new Set(['0', 'false', 'off', 'no']);

/**
 * 门控 KHY_ENV_PIN_VALIDATION 是否启用。flagRegistry 优先(集中真源;未登记旗标默认开),
 * 失败/不可用再退本地 CANON 解析。绝不抛。
 * @param {object} [env]
 * @returns {boolean}
 */
function isEnabled(env = process.env) {
  try {
    return require('../flagRegistry').isFlagEnabled('KHY_ENV_PIN_VALIDATION', env || process.env);
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env).KHY_ENV_PIN_VALIDATION;
    const v = String(raw === undefined || raw === null ? 'true' : raw)
      .trim()
      .toLowerCase();
    return !_FALSY.has(v);
  } catch {
    return true;
  }
}

/**
 * 归一 resolveModel 注入项的返回值为三态裁决。
 * 接受:'ok' | 'unknown' | 'unroutable' | boolean | 非空字符串(视为已解析 id)。
 * @param {*} verdict
 * @returns {'ok'|'unknown'|'unroutable'}
 */
function _normalizeModelVerdict(verdict) {
  if (verdict === null || verdict === undefined) {
    return 'unknown';
  }
  if (typeof verdict === 'boolean') {
    return verdict ? 'ok' : 'unroutable';
  }
  const s = String(verdict).trim().toLowerCase();
  if (!s) {
    return 'unknown';
  }
  if (s === 'ok' || s === 'unknown' || s === 'unroutable') {
    return s;
  }
  return 'ok'; // 非 rest 字符串 = 调用方解析出的具体模型 id
}

/**
 * 校验一枚钉选(adapter+model)是否仍然有效。
 *
 * @param {object} input
 * @param {string} input.adapter              已归一的钉选通道 key(''/auto = 未钉选)
 * @param {string} [input.model]              钉选模型名(可空 = 通道自有默认)
 * @param {string} [input.pinSource]          'env' | 'caller'(本叶子只透传,分流在调用方)
 * @param {boolean|Function} [input.isAdapterAvailable]
 *     通道可用性(未注册/未启用/detect false 为 false)。布尔或 () => boolean。
 *     缺省按 true 处理(不可证伪时不拦)。失败冷却(fast-fail)不算死——那是租约的领域。
 * @param {Function} [input.resolveModel]     (adapterKey, model) => 'ok'|'unknown'|'unroutable'|bool|id
 *     缺省按 'unknown' 处理(模型维度不可证伪时不拦)。
 * @returns {{valid: boolean, adapterOk: boolean, modelOk: boolean,
 *          adapterIssue: ''|'unavailable', modelIssue: ''|'unregistered'|'not_in_catalog',
 *          reason: string}}
 *     valid=false 时 reason 为中文一句话(通道/模型两维度分开说)。
 *     门控关/输入异常 → { valid: true }(逐字节回退今日行为)。
 */
function validateEnvPin(input = {}) {
  try {
    if (!isEnabled(process.env)) {
      return { valid: true };
    }
    const adapter = String(input.adapter || '').trim();
    const model = String(input.model || '').trim();
    if (!adapter || adapter.toLowerCase() === 'auto') {
      // 未钉选/自动档:没有可校验的对象。
      return { valid: true, adapterOk: true, modelOk: true, adapterIssue: '', modelIssue: '', reason: '' };
    }

    let adapterOk = true;
    try {
      const probe = input.isAdapterAvailable;
      adapterOk = typeof probe === 'function' ? !!probe() : probe === undefined ? true : !!probe;
    } catch {
      adapterOk = true; // 可用性读不到 → 不可证伪,不拦
    }

    let modelVerdict = 'unknown';
    if (model) {
      try {
        modelVerdict =
          typeof input.resolveModel === 'function'
            ? _normalizeModelVerdict(input.resolveModel(adapter, model))
            : 'unknown';
      } catch {
        modelVerdict = 'unknown';
      }
    } else {
      modelVerdict = 'ok'; // 无模型名 = 通道自有默认,无「未注册」可言
    }

    let modelOk = modelVerdict !== 'unroutable';
    let modelIssue = modelOk ? '' : modelVerdict === 'unroutable' ? 'not_in_catalog' : '';
    // 死通道 + 路由表未命中(unknown = 目录不可证伪)→ 模型维度并报未注册。
    if (!adapterOk && model && modelVerdict === 'unknown') {
      modelOk = false;
      modelIssue = 'unregistered';
    }

    const adapterIssue = adapterOk ? '' : 'unavailable';
    const parts = [];
    if (!adapterOk) {
      parts.push(`${adapter} 通道不可用`);
    }
    if (model && !modelOk) {
      parts.push(
        modelIssue === 'unregistered'
          ? `模型 ${model} 未在路由表注册`
          : `模型 ${model} 不在 ${adapter} 通道的模型清单`
      );
    }
    return {
      valid: adapterOk && modelOk,
      adapterOk,
      modelOk,
      adapterIssue,
      modelIssue,
      reason: parts.join('，且'),
    };
  } catch {
    return { valid: true };
  }
}

/**
 * 默认通道模型目录注入项:「钉选通道/池的模型清单」的静态可枚举部分。
 * 只有 api 通道(一切池经它服务)有可枚举清单 = 内置 provider 目录 ∪ 自定义 provider
 * 注册表;其余通道(ollama/本地模型/CLI 直通)清单是动态的 → null = 解析器按
 * 'unknown' 处理,绝不假阳性。fail-soft:任一来源读不到就跳过该来源。
 * @param {string} adapterKey
 * @returns {Set<string>|null} null = 无静态目录(动态清单通道)
 */
function defaultAdapterCatalog(adapterKey) {
  const key = String(adapterKey || '').trim().toLowerCase();
  if (key !== 'api') {
    return null;
  }
  try {
    const ids = new Set();
    try {
      const { listBuiltinProviders } = require('./builtinProviderConfig');
      for (const p of listBuiltinProviders() || []) {
        for (const m of p && p.models ? p.models : []) {
          const id = typeof m === 'string' ? m : m && m.id;
          if (id) {
            ids.add(String(id).trim());
          }
        }
        if (p && p.defaultModel) {
          ids.add(String(p.defaultModel).trim());
        }
      }
    } catch {
      /* 内置目录不可用 → 仍有自定义注册表 */
    }
    try {
      const { listProviders } = require('../customProviderRegistry');
      for (const p of listProviders() || []) {
        for (const m of p && p.models ? p.models : []) {
          const id = typeof m === 'string' ? m : m && m.id;
          if (id) {
            ids.add(String(id).trim());
          }
        }
        if (p && p.defaultModel) {
          ids.add(String(p.defaultModel).trim());
        }
      }
    } catch {
      /* 注册表不可用 → 只剩内置目录 */
    }
    return ids.size ? ids : null;
  } catch {
    return null;
  }
}

/**
 * 构建请求路/展示路共用的默认模型解析器(resolveModel 注入项)。
 *
 * 裁决顺序:
 *   1. 路由表命中(GATEWAY_MODEL_ROUTE_MAP / PROXY_MODEL_ROUTE_MAP / 内置 routing.json,
 *      含显式 adapter/model 串写法)→ 'ok';
 *   2. 通道模型目录(注入项,缺省用 defaultAdapterCatalog)→ 含 → 'ok',
 *      目录明确且不含 → 'unroutable';
 *   3. 其余(动态清单通道如 ollama/本地/CLI 直通)→ 'unknown',绝不声称无效。
 *
 * @param {{getAdapterCatalog?: Function}} [opts] getAdapterCatalog(adapterKey) => Set|Array|null
 * @returns {(adapterKey: string, model: string) => 'ok'|'unknown'|'unroutable'}
 */
function buildDefaultModelResolver(opts = {}) {
  const getCatalog =
    typeof opts.getAdapterCatalog === 'function' ? opts.getAdapterCatalog : defaultAdapterCatalog;
  return (adapterKey, model) => {
    const m = String(model || '').trim();
    if (!m) {
      return 'ok';
    }
    try {
      const route = require('./modelRouter').resolveModelRoute({ model: m });
      const meta = route && route.metadata;
      const source = meta && meta.source;
      if (
        source === 'route-map' ||
        source === 'builtin-family' ||
        (meta && meta.explicitAdapter)
      ) {
        return 'ok';
      }
    } catch {
      /* 路由器不可用 → 落到目录/unknown */
    }
    try {
      const cat = getCatalog(adapterKey);
      if (cat) {
        const has =
          typeof cat.has === 'function'
            ? cat.has(m)
            : (Array.isArray(cat) ? cat : []).some(
                (x) => String(typeof x === 'string' ? x : x && x.id || '').trim() === m
              );
        return has ? 'ok' : 'unroutable';
      }
    } catch {
      /* 目录读不到 → unknown */
    }
    return 'unknown';
  };
}

/** 自描述(给工具 / CLI / 文档 / 提示词用)。 */
function describeEnvPinValidator() {
  return {
    gate: 'KHY_ENV_PIN_VALIDATION',
    defaultOn: true,
    summary:
      'env/调用方钉选在进 Tier1 前做有效性校验:通道不可用或模型不可解析时,env 继承钉选' +
      '解钉降级到 Tier2 last_verified 并一次性播报;调用方显式钉选快速失败并给出精确诊断,' +
      '绝不擅自级联到用户未选渠道。',
    off: 'validateEnvPin 恒 {valid:true},逐字节回退今日行为',
  };
}

module.exports = {
  isEnabled,
  validateEnvPin,
  buildDefaultModelResolver,
  defaultAdapterCatalog,
  describeEnvPinValidator,
};
