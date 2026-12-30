'use strict';

/**
 * modelQuality.js — 模型质量域（纯叶子）。
 *
 * 为什么存在：tier 是名字启发式（modelTier.js 的 FRONTIER_RE 只认 opus-4，不认 opus-5，
 * 未识别的模型默认 T2），于是 claude-opus-5-5、step-5-preview、subq-savant-1.4-free
 * 全落在 T2；软分再按延迟破平局，免费快模型就可能在同一档里击败前沿模型。
 *
 * 本叶子把「质量域」从 tier 里拆出来：frontier > strong > economy > unknown。
 * 质量域只做**优先顺序**，不替代 tier/能力/上下文过滤；P1 先观察（记录 qualityWouldChoose），
 * 不直接改 options.model。配置由调用方注入（config/models/model-quality.json），叶子零 IO。
 *
 * 契约：确定性、零 IO、绝不抛；模型名匹配不到 → unknown（不把无知当结论）。
 *
 * @module services/gateway/modelQuality
 */

const QUALITY_ORDER = Object.freeze(['frontier', 'strong', 'economy', 'unknown']);
// 质量域的落地阶段真源（PROCESS-008 / FEATURE-OWNERSHIP 的 executorStage）。
const MODEL_QUALITY_STAGE = 'S1';

// 配置缺失时的最小兜底：只认最明确的弱信号与前沿家族，其余 unknown。
// 真正的映射在 config/models/model-quality.json；这里只防「配置文件坏了 → 全部升前沿」。
const DEFAULT_POLICY = Object.freeze({
  classes: {
    economy: ['-free', 'flash', 'lite', 'mini', 'haiku', 'small', 'nano', 'tiny', '7b', '8b', '3b', '1.5b'],
    frontier: ['claude-opus-4', 'claude-opus-5', 'gpt-5', 'grok-4', 'o3-pro'],
    strong: ['claude-sonnet', 'gpt-4o', 'step-5', 'glm-5', 'qwen-max', 'gemini-pro', 'deepseek'],
  },
  models: {},
});

function _str(v) {
  return v == null ? '' : String(v).trim();
}

function _lower(v) {
  return _str(v).toLowerCase();
}

/** 复合 id 的裸模型名：`api:pool:model` → `model`；`claude-x::auto` 保留 `claude-x` 段。 */
function bareModelOf(model) {
  try {
    const s = _lower(model);
    if (!s) {
      return '';
    }
    const stripped = s.replace(/^api[:/][a-z0-9_-]+[:/]/, '');
    return stripped.replace(/::(auto|direct|bridge)$/i, '').trim();
  } catch {
    return '';
  }
}

/** 显式模型覆盖优先（大小写不敏感，兼容复合 id 与裸名）。 */
function explicitClassOf(model, policy) {
  try {
    const p = policy && typeof policy === 'object' ? policy : DEFAULT_POLICY;
    const models = p.models && typeof p.models === 'object' ? p.models : {};
    const raw = _lower(model);
    const bare = bareModelOf(model);
    const hit = models[raw] || models[bare] || '';
    return QUALITY_ORDER.includes(_lower(hit)) ? _lower(hit) : '';
  } catch {
    return '';
  }
}

/**
 * 模型 → 质量域。顺序：显式覆盖 → economy 弱信号 → frontier → strong → unknown。
 * 先判 economy 是为了让 `gpt-4o-mini` 落到 economy 而不是 strong（weak 信号更具体）。
 */
function classOf(model, policy) {
  try {
    const explicit = explicitClassOf(model, policy);
    if (explicit) {
      return explicit;
    }
    const p = policy && typeof policy === 'object' ? policy : DEFAULT_POLICY;
    const classes = p.classes && typeof p.classes === 'object' ? p.classes : DEFAULT_POLICY.classes;
    const id = bareModelOf(model);
    if (!id) {
      return 'unknown';
    }
    for (const name of ['economy', 'frontier', 'strong']) {
      const patterns = Array.isArray(classes[name]) ? classes[name] : [];
      for (const pattern of patterns) {
        const token = _lower(pattern);
        if (token && id.includes(token)) {
          return name;
        }
      }
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 档位/需求 → 允许的质量域（顺序即优先级）。auto 档按 demand tier 决定：
 * T0/T1 先前沿后强；T2 先强后经济；T3 先经济后强。unknown 永远最后兜底。
 */
function allowedClassesForMode(mode, demandTier) {
  try {
    const used = _lower(mode && mode.used);
    if (used === 'extreme') {
      return ['frontier', 'unknown'];
    }
    if (used === 'perf') {
      return ['frontier', 'strong', 'unknown'];
    }
    if (used === 'economy') {
      return ['strong', 'economy', 'unknown'];
    }
    const tier = _str(demandTier).toUpperCase();
    if (tier === 'T0' || tier === 'T1') {
      return ['frontier', 'strong', 'unknown'];
    }
    if (tier === 'T2') {
      return ['strong', 'economy', 'unknown'];
    }
    return ['economy', 'strong', 'unknown'];
  } catch {
    return ['unknown'];
  }
}

function qualityIndex(name) {
  const i = QUALITY_ORDER.indexOf(_lower(name));
  return i >= 0 ? i : QUALITY_ORDER.length - 1;
}

/**
 * 在已排好序的 ranked 上，按质量域选一个「质量优先」的赢家（观察用）。
 * 只过滤不重排：同一质量域内保持原 rank 顺序。全部不允许 → 退回 ranked[0]。
 *
 * @param {Array<{adapter:string,model:string,qualityClass?:string}>} ranked
 * @param {{mode?:object,demandTier?:string}} [opts]
 * @returns {object|null}
 */
function choose(ranked, opts = {}) {
  try {
    const list = Array.isArray(ranked) ? ranked : [];
    if (list.length === 0) {
      return null;
    }
    const allowed = allowedClassesForMode(opts && opts.mode, opts && opts.demandTier);
    const allowedSet = new Set(allowed);
    const candidates = list.filter((row) => allowedSet.has(_lower(row && row.qualityClass) || 'unknown'));
    if (candidates.length === 0) {
      return list[0];
    }
    const best = Math.min(...candidates.map((row) => qualityIndex(row && row.qualityClass)));
    return (
      candidates.find((row) => qualityIndex(row && row.qualityClass) === best) ||
      candidates[0]
    );
  } catch {
    return Array.isArray(ranked) ? ranked[0] || null : null;
  }
}

/** 自描述。 */
function describeModelQuality() {
  return {
    order: [...QUALITY_ORDER],
    policy: 'config/models/model-quality.json',
    stage: 'S1 observe',
    summary: '质量域只做优先顺序；P1 记录 qualityWouldChoose，不改 options.model。',
  };
}

module.exports = {
  QUALITY_ORDER,
  MODEL_QUALITY_STAGE,
  DEFAULT_POLICY,
  bareModelOf,
  classOf,
  allowedClassesForMode,
  qualityIndex,
  choose,
  describeModelQuality,
};
