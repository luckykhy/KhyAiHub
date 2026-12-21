'use strict';

/**
 * transientCooldownScope.js — transient 冷却按模型收窄（纯叶子）。
 *
 * 根因：fast-fail 缓存按 adapter 键控；一次 rate_limit/timeout/overloaded 会把整条通道
 * 在 8–20 秒内从所有后续请求里拿掉，哪怕下一个请求用的是同通道的另一个模型。用户的
 * 下一问因此换到另一个模型家族，看起来像「靠运气」。
 *
 * 已有 scoped 叶子只覆盖 model_not_found / server_error / unavailable / pinned-model；
 * 本叶子补 transient 一类。默认**真正放行**（apply；2026-12-15 用户授权,起因见 evaluate
 * 内注释）。KHY_FASTFAIL_SCOPE=0 关回 observe-only。
 *   KHY_FASTFAIL_SCOPE          默认 on → 真正放行（apply）
 *   KHY_FASTFAIL_SCOPE_OBSERVE  默认 on → apply 关闭时记录「本可放行」观察事件
 *
 * 安全边界：circuitOpen 不放行；无 cached.model / 无 currentModel 不放行；同模型不放行。
 * 契约：零 IO（只读 env）、确定性、绝不抛。
 *
 * @module services/gateway/transientCooldownScope
 */

const _TRANSIENT_TYPES = new Set(['rate_limit', 'overloaded', 'timeout', 'network']);
// 冷却作用域的落地阶段真源（PROCESS-008 / FEATURE-OWNERSHIP 的 executorStage）。
const TRANSIENT_SCOPE_STAGE = 'S1';

const _FALSY = new Set(['0', 'false', 'off', 'no']);

function _flagOn(name, env, dflt) {
  try {
    return require('../flagRegistry').isFlagEnabled(name, env || process.env);
  } catch {
    /* fall through */
  }
  const raw = (env || process.env)[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return dflt;
  }
  return !_FALSY.has(String(raw).trim().toLowerCase());
}

function _str(v) {
  return v == null ? '' : String(v).trim();
}

function _normModel(v) {
  return _str(v)
    .toLowerCase()
    .replace(/::(auto|direct|bridge)$/i, '')
    .trim();
}

/** 该 errorType 是否属 transient 家族（与 fast-fail 表同口径）。 */
function isTransientType(errorType) {
  return _TRANSIENT_TYPES.has(_str(errorType).toLowerCase());
}

function _normScope(v, stripSlash) {
  const s = _str(v).toLowerCase();
  return stripSlash ? s.replace(/\/+$/, '') : s;
}

/**
 * 评估一次「当前请求的 scope vs 造成冷却的 scope」是否可放行。
 * 四层 key：adapter|model|keyId|endpoint；缺哪层就跳过哪层，绝不把「不知道」当成「不同」。
 *
 * @param {object} args
 * @param {object} args.cached        _getRecentFastFail 返回项（errorType/model/keyId/endpoint/circuitOpen）
 * @param {string} args.currentModel
 * @param {string} [args.currentKeyId]
 * @param {string} [args.currentEndpoint]
 * @param {object} [args.env]
 * @returns {{action:'respect'|'observe'|'bypass', reason:string, scopeField:string,
 *            cachedModel:string,currentModel:string,cachedKeyId:string,currentKeyId:string,
 *            cachedEndpoint:string,currentEndpoint:string}}
 */
function evaluate(args = {}) {
  try {
    const cached = args && args.cached;
    const currentModel = _str(args && args.currentModel);
    const currentKeyId = _str(args && args.currentKeyId);
    const currentEndpoint = _str(args && args.currentEndpoint);
    const cachedModel = _str(cached && cached.model);
    const cachedKeyId = _str(cached && cached.keyId);
    const cachedEndpoint = _str(cached && cached.endpoint);
    const base = {
      action: 'respect',
      reason: '',
      scopeField: '',
      cachedModel,
      currentModel,
      cachedKeyId,
      currentKeyId,
      cachedEndpoint,
      currentEndpoint,
    };
    if (!cached || typeof cached !== 'object') {
      return { ...base, reason: 'no_cached_failure' };
    }
    if (cached.circuitOpen === true) {
      return { ...base, reason: 'circuit_open' };
    }
    if (!isTransientType(cached.errorType)) {
      return { ...base, reason: 'not_transient' };
    }
    let scopeField = '';
    if (cachedModel && currentModel && _normModel(cachedModel) !== _normModel(currentModel)) {
      scopeField = 'model';
    } else if (
      cachedKeyId &&
      currentKeyId &&
      _normScope(cachedKeyId) !== _normScope(currentKeyId)
    ) {
      scopeField = 'key';
    } else if (
      cachedEndpoint &&
      currentEndpoint &&
      _normScope(cachedEndpoint, true) !== _normScope(currentEndpoint, true)
    ) {
      scopeField = 'endpoint';
    }
    if (!scopeField) {
      const anyComparable =
        (cachedModel && currentModel) ||
        (cachedKeyId && currentKeyId) ||
        (cachedEndpoint && currentEndpoint);
      return { ...base, reason: anyComparable ? 'same_scope' : 'missing_scope' };
    }
    const reason = `${scopeField}_differs`;
    // 2026-12-15 用户授权默认 apply:zen 免费池单模型 429(按出口 IP 计额)曾把整条
    // api 通道冻结(auto-route 实测 10 条候选 skipped:channel_cooldown),同一池里健康的
    // commandcode-free 模型全被跳过,只剩失效的 claude 通道 →「所有 AI 通道均不可用」。
    // observe-only(P1/S1 阶段)到此结束。显式 KHY_FASTFAIL_SCOPE=0 可关回通道级连坐。
    const applyOn = _flagOn('KHY_FASTFAIL_SCOPE', args.env, true);
    const observeOn = _flagOn('KHY_FASTFAIL_SCOPE_OBSERVE', args.env, true);
    if (applyOn) {
      return { ...base, action: 'bypass', reason, scopeField };
    }
    if (observeOn) {
      return { ...base, action: 'observe', reason, scopeField };
    }
    return { ...base, reason: 'scope_off', scopeField };
  } catch {
    return {
      action: 'respect',
      reason: 'error',
      scopeField: '',
      cachedModel: '',
      currentModel: '',
      cachedKeyId: '',
      currentKeyId: '',
      cachedEndpoint: '',
      currentEndpoint: '',
    };
  }
}

/** 自描述。 */
function describeTransientCooldownScope() {
  return {
    observeGate: 'KHY_FASTFAIL_SCOPE_OBSERVE',
    applyGate: 'KHY_FASTFAIL_SCOPE',
    types: [..._TRANSIENT_TYPES],
    scopeKey: 'adapter|model|keyId|endpoint',
    rule: 'bypass ⟺ transient ∧ circuitOpen=false ∧ 任一层 scope 不同 ∧ applyGate',
    stage: 'S1 observe (apply gate off by default)',
  };
}

module.exports = {
  TRANSIENT_SCOPE_STAGE,
  isTransientType,
  evaluate,
  describeTransientCooldownScope,
  _normModel,
};
