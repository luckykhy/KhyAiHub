'use strict';

/**
 * visionCapability.js — 模型"是否支持视觉输入(图像)"判定的单一真源。
 *
 * 背景：网关里既有的能力数据要么是适配器级(capabilityRegistry 的 vision 0-5 分)、
 * 要么是 multiFreeService 内置 provider 的 supportsVision 布尔——都不是"按请求里
 * 指定的具体 model id"判定。于是"带图 + 纯文本模型"无法被识别，也就无法做
 * "自动改选视觉模型 / 退回 OCR"的路由决策。
 *
 * 本模块把"某个 model 是否能接受图像输入"收口为单一真源，判定优先级：
 *   1. 强制纯文本集(env KHY_TEXT_ONLY_MODELS) —— 命中即 false，优先级最高(用于
 *      纠正启发式误判，例如某个名字带 image 但其实纯文本的模型)。
 *   2. 显式视觉集(env KHY_VISION_MODELS + 内置 BUILTIN_VISION_MODELS) —— 命中即 true。
 *   3. 路由级实测(opts.measured) —— supported→true / unsupported→false。
 *   4. 内置精确表(BUILTIN_VISION_MODELS / CLAUDE_TIER_ALIASES) —— 命中即 true。
 *   5. 自定义 provider 显式声明(customProviderVision) —— 命中即 true。
 *   6. GLM / 当代多模态两个**收窄的 curated 修正**(glmVisionModel / modernVisionHints)
 *      —— 各自带门控，是为已知家族补的窄口，不是通用兜底。
 *   7. 内置纯文本集 / 媒体生成命名规律 —— 命中即 false。
 *   8. 【灰度】通用名字启发式(VISION_NAME_HINTS) —— 见下方 KHY_VISION_EXPLICIT_ONLY。
 *   9. 默认 false(纯文本)。
 *
 * **灰度开关 KHY_VISION_EXPLICIT_ONLY（默认 off）**：
 *   off（默认）→ 第 8 层照旧命中即 true，`isVisionCapableModel` 与历史**逐字节相同**。
 *   on        → 走到第 8 层时**不按名字猜**：返回 false，并把原因写进
 *               `explainVisionCapability` 的 `reason` 里（哪个 model、查了哪些层、
 *               为什么拒绝）。这是"去掉模型名启发式兜底"的落地形态 —— 灰度期内
 *               只有真的没有任何显式声明的型号会被拒，已声明的（env / 实测 / 内置表 /
 *               custom provider / curated 修正）一律不受影响。
 *
 * 纯叶子：零外部依赖、无副作用、env 经 opts 注入可测(DESIGN-ARCH 风格)。
 */

// 名字含这些片段的模型默认视为支持视觉。关键词刻意保守、精确，避免误伤——
// 例如不能用裸 '-v'(会把 deepseek-v4 误判)，也不用裸 '4o' 之类过宽片段。
const VISION_NAME_HINTS = Object.freeze([
  'vision',
  'multimodal',
  'omni',
  '-vl',
  'vl-',
  'qwen-vl',
  'qwen2-vl',
  'qwen2.5-vl',
  'internvl',
  'cogvlm',
  'glm-4v',
  'minicpm-v',
  'llava',
  'pixtral',
  'step-1v',
  'step-3.',
  'yi-vision',
  'gpt-4o',
  'gemini',
  'claude-3',
  'claude-opus',
  'claude-sonnet',
  'claude-haiku',
  // 名字明确带 image 的型号通常是视觉/图像模型；若某型号名带 image 却**不收图像输入**
  // (如图像生成专用模型)，用 BUILTIN_TEXT_ONLY_MODELS(代码内)或 KHY_TEXT_ONLY_MODELS
  // (env)把它纠正回纯文本。
  'image',
]);

// 内置视觉模型集(精确小写匹配)。除完整 Claude model id 外，保留 Claude Code
// 使用的 tier aliases；这些别名最终由 claudeAdapter 解析为 Claude 视觉模型。
const CLAUDE_TIER_ALIASES = Object.freeze(['opus', 'sonnet', 'haiku']);

// 内置视觉模型集(精确小写匹配)。这里登记的是已确认的具体 model id，避免把
// provider 级 supportsVision 或模型名猜测混作同一层能力。step-3.7-flash 虽然
// 名称含 flash，但其原生接口支持图片输入，因此必须由显式能力表命中。
const BUILTIN_VISION_MODELS = Object.freeze([
  'step-3.7-flash',
  'stepfun/step-3.7-flash',
  'api:stepfun:step-3.7-flash',
  'api/stepfun/step-3.7-flash',
]);

// 内置纯文本集(精确小写匹配)。这些型号名字带 image / 看似视觉,但实际**只生成图、不收
// 图像输入**,会被 VISION_NAME_HINTS 的 'image' 片段误判为视觉,故在代码里显式纠正回纯文本
// (优先级低于 env KHY_VISION_MODELS,用户仍可经 env 强制覆盖)：
//   - sensenova-6.7-flash-image —— 图像生成型号,不接受图像输入(自动改选到它做识图必然 404)。
//   - sensenova-u1-fast        —— 「信息图生成」,走独立的 /v1/images/generations 端点、不收图。
const BUILTIN_TEXT_ONLY_MODELS = Object.freeze([
  'sensenova-6.7-flash-image',
  'sensenova-u1-fast',
]);

// 收敛到 utils/trimLowerNullish 单一真源(逐字节委托,调用点不变)
const parseModelListEnv = require('../../utils/parseListToSet');
const _normModel = require('../../utils/trimLowerNullish');

/**
 * 解析逗号/空白分隔的 env 列表为一组小写模型名。
 * @param {string} raw
 * @returns {Set<string>}
 */

function _matchesNameHint(modelLower) {
  for (const hint of VISION_NAME_HINTS) {
    if (modelLower.includes(hint)) {
      return hint;
    }
  }
  return null;
}

/**
 * 同一个模型在路由里出现的几种写法，声明表只写其中一种（裸型号）。
 *
 * 前缀与档位后缀都是**传输装饰**，不是模型身份：`api:<pool>:` 是 apiAdapter 的三段式
 * id，`:free` 这类尾巴是免费档变体标记。声明表（env / 内置表 / custom provider 的
 * visionModels）里写的是 `subquadratic/subq-savant-1.4`，而请求里来的是
 * `api:commandcode:subquadratic/subq-savant-1.4:free` —— 只按整串精确比对，声明会静默
 * 失效，网关于是把它当纯文本、改送另一个视觉模型当眼睛（2026-12-11 实测）。
 *
 * 不做池切分的那一种：含 `/` 的裸型号（`subquadratic/subq-savant-1.4`）本身就是
 * `<组织>/<型号>`，切了就只剩型号，声明照样对不上。
 *
 * @param {string} modelLower 已 normalize 的小写 id
 * @returns {string[]} 首个永远是传入值本身
 */
function _identityKeys(modelLower) {
  const out = [];
  const push = (v) => {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (s && !out.includes(s)) {
      out.push(s);
    }
  };
  push(modelLower);
  const apiForm = modelLower.match(/^api[:/]([a-z0-9_.-]+)[:/](.+)$/);
  if (apiForm) {
    push(apiForm[2]);
  } else if (!modelLower.includes('/')) {
    const parts = modelLower.split(':');
    if (parts.length >= 2) {
      push(parts.slice(1).join(':'));
    }
  }
  for (const base of out.slice()) {
    const i = base.lastIndexOf(':');
    if (i > 0) {
      push(base.slice(0, i));
    }
  }
  return out;
}

/** 灰度总闸：默认 off（= 名字启发式照旧生效，与历史逐字节一致）。 */
function isExplicitOnlyEnabled(env) {
  const e = env || {};
  const raw = String(e.KHY_VISION_EXPLICIT_ONLY == null ? '' : e.KHY_VISION_EXPLICIT_ONLY)
    .trim()
    .toLowerCase();
  return !['', '0', 'false', 'off', 'no'].includes(raw);
}

/**
 * 完整判定链，返回**结论 + 出处 + 可读原因**。
 *
 * 这一份是唯一真源；`isVisionCapableModel` 与 `explainVisionCapability` 都走它，
 * 避免"判定逻辑两份、各自漂移"。门控关时 `isVisionCapableModel` 的返回值与
 * 重构前逐字节相同（链的顺序与条件一字未改，只多了记账）。
 *
 * @param {string} modelLower - 已 normalize 的小写 model id
 * @param {object} env
 * @param {object} opts - { measured }
 * @returns {{supported:boolean, source:string, reason:string}}
 */
function _resolveVision(modelLower, env, opts) {
  const refuse = (source, reason) => ({ supported: false, source, reason });

  // 同一个模型的多种写法都要认（见 _identityKeys）：声明表写裸型号，请求里常带
  // `api:<pool>:` 前缀和 `:free` 档位尾巴。单写法命中顺序不变，别名只是补查。
  const keys = _identityKeys(modelLower);

  // 1) 管理员强制纯文本
  const textOnly = parseModelListEnv(env.KHY_TEXT_ONLY_MODELS);
  for (const k of keys) {
    if (textOnly.has(k)) {
      return refuse('env_text_only', `模型 ${k} 被 KHY_TEXT_ONLY_MODELS 强制为纯文本`);
    }
  }

  // 2) 管理员显式视觉集
  const visionEnv = parseModelListEnv(env.KHY_VISION_MODELS);
  for (const k of keys) {
    if (visionEnv.has(k)) {
      return {
        supported: true,
        source: 'env_vision',
        reason: `模型 ${k} 在 KHY_VISION_MODELS 显式视觉集里`,
      };
    }
  }

  // 3) 路由级实测 verdict（强于模型/provider 元数据，弱于管理员显式覆盖）
  // 实测是按「请求里那个 id」记的，不做别名外推。
  if (opts.measured === 'supported') {
    return { supported: true, source: 'measured', reason: `模型 ${modelLower} 实测支持图像输入` };
  }
  if (opts.measured === 'unsupported') {
    return {
      supported: false,
      source: 'measured',
      reason: `模型 ${modelLower} 实测不支持图像输入`,
    };
  }

  // 4) 内置精确表
  for (const k of keys) {
    if (BUILTIN_VISION_MODELS.includes(k) || CLAUDE_TIER_ALIASES.includes(k)) {
      return {
        supported: true,
        source: 'builtin_vision',
        reason: `模型 ${k} 在内置视觉精确表里`,
      };
    }
  }

  // 5) 自定义 provider 显式声明
  try {
    const cpv = require('./customProviderVision');
    for (const k of keys) {
      if (cpv.isDeclaredVisionModel(k)) {
        return {
          supported: true,
          source: 'custom_provider',
          reason: `模型 ${k} 由自定义 provider 显式声明支持视觉`,
        };
      }
    }
  } catch {
    /* fail-soft: leaf unavailable keeps existing behavior */
  }

  // 6) GLM 视觉模型门控内子串判定
  try {
    const glmv = require('./glmVisionModel');
    for (const k of keys) {
      if (glmv.isGlmVisionModel(k, env)) {
        return {
          supported: true,
          source: 'glm_curated',
          reason: `模型 ${k} 命中 GLM 视觉 curated 修正`,
        };
      }
    }
  } catch {
    /* fail-soft: 叶子不可用不影响既有判定 */
  }

  // 7) 当代原生多模态 curated 修正
  try {
    const mvh = require('./modernVisionHints');
    for (const k of keys) {
      if (mvh.isModernVisionModel(k, env)) {
        return {
          supported: true,
          source: 'modern_curated',
          reason: `模型 ${k} 命中当代多模态 curated 修正`,
        };
      }
    }
  } catch {
    /* fail-soft: 叶子不可用不影响既有判定 */
  }

  // 8) 内置纯文本集（在名字启发式之前纠正）
  for (const k of keys) {
    if (BUILTIN_TEXT_ONLY_MODELS.includes(k)) {
      return refuse(
        'builtin_text_only',
        `模型 ${k} 名字似视觉但只生成图、不收图像输入（内置纯文本集）`
      );
    }
  }

  // 9) 媒体生成命名规律
  try {
    const gx = require('./visionGenerationExclusion');
    for (const k of keys) {
      if (gx.isGenerationOnlyModel(k, env)) {
        return refuse('generation_exclusion', `模型 ${k} 命中媒体生成命名规律，强制纯文本`);
      }
    }
  } catch {
    /* fail-soft: 叶子不可用 → 逐字节回退 */
  }

  // 10) 【灰度】通用名字启发式兜底
  const hint = _matchesNameHint(modelLower);
  if (isExplicitOnlyEnabled(env)) {
    return refuse(
      'explicit_only_refusal',
      hint
        ? `模型 ${modelLower} 的名字命中启发式片段 "${hint}"，但 KHY_VISION_EXPLICIT_ONLY 已开启且` +
            '没有任何显式声明（env / 实测 / 内置表 / custom provider / curated 修正）——' +
            '不按名字猜，拒绝放行。请把它加进 KHY_VISION_MODELS 或 provider 的 visionModels。'
        : `模型 ${modelLower} 查不到任何显式视觉声明，KHY_VISION_EXPLICIT_ONLY 已开启——拒绝放行。`
    );
  }
  if (hint) {
    return {
      supported: true,
      source: 'name_hint',
      reason: `模型 ${modelLower} 的名字命中启发式片段 "${hint}"（KHY_VISION_EXPLICIT_ONLY 关闭，沿用历史行为）`,
    };
  }

  return refuse('default_false', `模型 ${modelLower} 未命中任何视觉判据，按纯文本处理`);
}

/**
 * 判定一个 model 是否支持视觉(图像)输入。
 *
 * 灰度关（默认）时与历史逐字节相同；灰度开时走到通用名字启发式那一层会返回 false
 * （原因见 explainVisionCapability）。
 *
 * @param {string} model
 * @param {{env?: object, measured?: 'supported'|'unsupported'|'unknown'}} [opts]
 * @returns {boolean}
 */
function isVisionCapableModel(model, opts = {}) {
  const modelLower = _normModel(model);
  if (!modelLower) {
    return false;
  }
  return _resolveVision(modelLower, opts.env || process.env, opts).supported;
}

/**
 * 带出处的视觉判定 —— 给路由决策、审计与"为什么这个模型不能带图"的可读解释用。
 *
 * @param {string} model
 * @param {{env?: object, measured?: 'supported'|'unsupported'|'unknown'}} [opts]
 * @returns {{supported:boolean, source:string, reason:string, model:string}}
 */
function explainVisionCapability(model, opts = {}) {
  const modelLower = _normModel(model);
  if (!modelLower) {
    return { supported: false, source: 'empty_model', reason: 'model id 为空，按纯文本处理', model: '' };
  }
  const r = _resolveVision(modelLower, opts.env || process.env, opts);
  return { ...r, model: modelLower };
}

/**
 * 从候选模型清单中，判断是否存在支持视觉的候选。
 * @param {Array<string|{id?:string, model?:string, name?:string}>} candidates
 * @param {{env?: object}} [opts]
 * @returns {boolean}
 */
function hasVisionCapableCandidate(candidates, opts = {}) {
  return !!pickVisionCandidate(candidates, opts);
}

function _candidateModelId(item) {
  if (!item) {
    return '';
  }
  if (typeof item === 'string') {
    return item;
  }
  if (typeof item === 'object') {
    return item.id || item.model || item.name || '';
  }
  return '';
}

/**
 * 从候选模型清单中挑选第一个支持视觉的候选(保持传入顺序=优先级)。
 * @param {Array<string|{id?:string, model?:string, name?:string}>} candidates
 * @param {{env?: object}} [opts]
 * @returns {string|object|null} 命中的原始候选项(便于调用方拿回 adapter 等附带字段)，无则 null
 */
function pickVisionCandidate(candidates, opts = {}) {
  if (!Array.isArray(candidates)) {
    return null;
  }
  const measuredCandidates = opts.measuredCandidates || {};
  for (const item of candidates) {
    const id = _candidateModelId(item);
    const key = _normModel(id);
    const measured = measuredCandidates[key];
    if (id && isVisionCapableModel(id, { ...opts, measured })) {
      return item;
    }
  }
  return null;
}

module.exports = {
  VISION_NAME_HINTS,
  BUILTIN_VISION_MODELS,
  BUILTIN_TEXT_ONLY_MODELS,
  parseModelListEnv,
  isVisionCapableModel,
  explainVisionCapability,
  isExplicitOnlyEnabled,
  hasVisionCapableCandidate,
  pickVisionCandidate,
  _candidateModelId,
  _identityKeys,
};
