'use strict';

/**
 * auxiliaryModelOptions.js — 纯叶子：辅助（非主对话）模型调用的推理降档 + 输出帽。
 *
 * 为什么存在（T-042，对标开源 zai-org/ZCode 的 auxiliary-model-options）：
 * 主智能体全速推理，跑腿的活省着花。ZCode 让所有辅助调用（记忆选择器等 helper 路径）
 * 一律取最低推理档 + 输出帽 5000 token。Khyaihub 主路已有 5 档 effort
 * （codexAdapter.js:2914 VALID_REASONING_EFFORTS）与 tier-aware thinking budget
 * （cli/ai.js EFFORT_PRESETS → aiMessageBuilder），但内部辅助调用没有任何显式降档：
 * 记忆做梦经 assistant 适配器甚至被钉在 effort:'high'（assistant/index.js:88）。
 *
 * 契约（与 zhipuRequestShape / agnesMaxTokens 同款）：
 *   - 纯函数：除 env 读取外零 IO、确定性、绝不抛；任何异常 → 最保守的「不降档」。
 *   - 门控 KHY_AUXILIARY_LOW_REASONING 默认开；0/false/off/no → 关，返回 {}，
 *     调用方逐字节回退今日行为。
 *   - 输出帽默认 5000（对齐 ZCode），可用 KHY_AUXILIARY_MAX_OUTPUT_TOKENS 调整。
 *
 * 降档判据只有两个来源，零编造：
 *   ① reasoningEffort：模型所属家族的档位词表取最低档。词表全部挂仓库真源
 *      （见 EFFORT_FAMILIES 各行注释）；表外模型（claude / gemini / qwen / ollama
 *      本地模型……）不降档——没有真源撑腰的值一个都不发。
 *   ② maxOutputTokens：min(输出帽, 模型上限, 调用方原值或输出帽)。「模型上限」只认
 *      仓库自己声明过的硬上限（当前仅 GLM 视觉模型的 1024，glmVisionMaxTokens）。
 *
 * 键名说明：reasoningEffort / maxOutputTokens 是本叶子的输出契约；网关 generate()
 * 的 options 消费 maxTokens（camelCase），适配器消费 reasoningEffort（snake 也收），
 * 两者映射由 withAuxiliaryOptions 完成，调用方不需要关心。
 */

const OFF_VALUES = ['0', 'false', 'off', 'no'];
const DEFAULT_MAX_OUTPUT_TOKENS = 5000;

// 家族推理档位词表。test 命中「剥掉 provider 前缀后的裸模型 id」（小写）。
// efforts 从低到高排列，[0] 即该家族的最低推理档。
const EFFORT_FAMILIES = Object.freeze([
  Object.freeze({
    id: 'glm',
    // 词表真源：services/zhipuRequestShape.js VALID_REASONING_EFFORT
    // （max|xhigh|high|medium|low|minimal|none）。'none' 是思考开关而非推理档
    // （同文件注释：none|minimal 关闭/最小思考），最低推理档取 'minimal'。
    test: /^glm-/,
    efforts: Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  }),
  Object.freeze({
    id: 'codex',
    // 词表真源：services/gateway/adapters/codexAdapter.js VALID_REASONING_EFFORTS
    // （minimal|low|medium|high|xhigh，:2914）；模型 id 真源 constants/models.js
    // CODEX_AGENT_MODELS=['gpt-5-codex'] 与 cli/ai.js MODEL_CAPABILITIES 的 gpt-5 条目。
    // 只认 gpt-5*/codex*：gpt-4o 等非推理模型、o3/o4 系列（仓内无声明词表）不降档。
    test: /^(gpt-5|codex)/,
    efforts: Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']),
  }),
  Object.freeze({
    id: 'deepseek',
    // 词表真源：services/autoReasoning.js effortToParams('deepseek') 只映射
    // low|high|max 三档（:109-110）。
    test: /^deepseek-/,
    efforts: Object.freeze(['low', 'high', 'max']),
  }),
]);

/** Coerce to positive finite integer, else 0（0 = 未知/缺省）。 */
function _pos(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * 剥掉 provider 前缀取裸模型 id（小写）：
 *   `api:glm:glm-4.6v-flash` → `glm-4.6v-flash`；`glm/glm-4v-flash` → `glm-4v-flash`。
 * 无效输入 → ''。
 */
function _bareModelId(model) {
  const m = String(model == null ? '' : model)
    .trim()
    .toLowerCase();
  if (!m) {
    return '';
  }
  return m.split(/[:/]/).pop() || '';
}

/**
 * 通用门控读取：flagRegistry 优先（登记为 default-on），不可用则回退本地 CANON 解析。
 * 异常回退关门（false）。与 zhipuRequestShape._flagEnabled 同款。
 */
function _flagEnabled(flagName, env) {
  try {
    const e = env || {};
    try {
      const reg = require('./flagRegistry');
      if (
        reg &&
        typeof reg.isRegistryEnabled === 'function' &&
        typeof reg.isFlagEnabled === 'function' &&
        reg.isRegistryEnabled(e)
      ) {
        return reg.isFlagEnabled(flagName, e);
      }
    } catch {
      /* fall through to local parse */
    }
    const v = String(e[flagName] == null ? '' : e[flagName])
      .trim()
      .toLowerCase();
    return !OFF_VALUES.includes(v);
  } catch {
    return false;
  }
}

/**
 * 门控 KHY_AUXILIARY_LOW_REASONING：默认开；0/false/off/no → 关。异常 → 关门。
 * @param {Record<string,string>} [env]
 * @returns {boolean}
 */
function auxiliaryLowReasoningEnabled(env = process.env) {
  return _flagEnabled('KHY_AUXILIARY_LOW_REASONING', env);
}

/**
 * 输出帽旋钮 KHY_AUXILIARY_MAX_OUTPUT_TOKENS：正整数生效，否则默认 5000。
 * @param {Record<string,string>} [env]
 * @returns {number}
 */
function resolveAuxiliaryMaxOutputTokens(env = process.env) {
  const n = _pos(env && env.KHY_AUXILIARY_MAX_OUTPUT_TOKENS);
  return n > 0 ? n : DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * 仓库声明过的模型输出硬上限；没有声明的模型返回 0（未知，参与 min 时忽略）。
 * 当前唯一条目：GLM 视觉模型的 1024（glmVisionMaxTokens，智谱端参数校验 [1,1024]，
 * 实测根因「识图 HTTP 400 code 1210」）。判定复用 glmVisionApiPin 的单一真源，
 * 不在这里复刻正则；叶子不可用 → 0（保守：不猜上限）。
 */
function _knownModelOutputLimit(bare) {
  if (!bare) {
    return 0;
  }
  try {
    const pin = require('./gateway/glmVisionApiPin');
    if (!pin || typeof pin.isGlmVisionModelName !== 'function' || !pin.isGlmVisionModelName(bare)) {
      return 0;
    }
    const clamp = require('./gateway/glmVisionMaxTokens');
    const limit = clamp && Number(clamp.GLM_VISION_MAX_TOKENS);
    return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  } catch {
    return 0;
  }
}

/**
 * 模型所属家族的最低推理档；表外/无效模型 → null（调用方不得降档）。
 * @param {string} model 模型串（可带 provider 前缀）
 * @returns {string|null}
 */
function lowestEffortForModel(model) {
  try {
    const bare = _bareModelId(model);
    if (!bare) {
      return null;
    }
    const family = EFFORT_FAMILIES.find((f) => f.test.test(bare));
    return family ? family.efforts[0] : null;
  } catch {
    return null;
  }
}

/**
 * 辅助调用的降档选项（纯决策）。
 *
 * @param {object} [input]
 * @param {string} [input.model]                 目标模型串（可带 provider 前缀；缺省 → 不降推理档）
 * @param {number} [input.callerMaxOutputTokens] 调用方原值（缺省 → 用输出帽）
 * @param {Record<string,string>} [input.env]    环境（默认 process.env）
 * @returns {{reasoningEffort?: string, maxOutputTokens: number}|{}}
 *   门关 → {}（调用方逐字节回退今日行为）；门开 → 至少带 maxOutputTokens，
 *   reasoningEffort 仅在该家族词表可推断时出现。
 */
function auxiliaryModelOptions(input = {}) {
  try {
    const env = input && input.env ? input.env : process.env;
    if (!auxiliaryLowReasoningEnabled(env)) {
      return {};
    }
    const bare = _bareModelId(input && input.model);
    const out = {};
    if (bare) {
      const family = EFFORT_FAMILIES.find((f) => f.test.test(bare));
      if (family) {
        out.reasoningEffort = family.efforts[0];
      }
      // 表外模型：不发 reasoningEffort（零编造），仍受输出帽约束。
    }
    const cap = resolveAuxiliaryMaxOutputTokens(env);
    const caller = _pos(input && input.callerMaxOutputTokens);
    const modelLimit = _knownModelOutputLimit(bare);
    let value = cap;
    if (caller > 0) {
      value = Math.min(value, caller);
    }
    if (modelLimit > 0) {
      value = Math.min(value, modelLimit);
    }
    out.maxOutputTokens = value;
    return out;
  } catch {
    return {};
  }
}

/**
 * 把降档选项合入调用方 options（接线 helper，让调用点 diff 最小：包一层即可）。
 *
 * 合并语义：
 *   - reasoningEffort：调用方已显式设了（reasoningEffort / reasoning_effort 任一拼写）
 *     就不动；否则补缺。
 *   - maxTokens：只降不升——叶子的帽小于调用方才写回；调用方没给则补帽值。
 *     snake 拼写（max_tokens）原样写回，不引入第二种键名。
 *
 * 绝不抛：任何异常 → 原样返回调用方 options 的浅拷贝。
 *
 * @param {object} [options] 调用方原 options
 * @param {object} [ctx]
 * @param {string} [ctx.model] 模型串（缺省时取 options.model）
 * @param {Record<string,string>} [ctx.env]
 * @returns {object} 合并后的新 options（不改入参）
 */
function withAuxiliaryOptions(options = {}, ctx = {}) {
  try {
    const opts = options || {};
    const model = ctx && ctx.model != null ? ctx.model : opts.model;
    const aux = auxiliaryModelOptions({
      model,
      callerMaxOutputTokens: opts.maxTokens != null ? opts.maxTokens : opts.max_tokens,
      env: ctx && ctx.env,
    });
    const out = { ...opts };
    if (
      aux.reasoningEffort != null &&
      out.reasoningEffort == null &&
      out.reasoning_effort == null
    ) {
      out.reasoningEffort = aux.reasoningEffort;
    }
    if (aux.maxOutputTokens != null) {
      const hasCamel = out.maxTokens != null;
      const hasSnake = out.max_tokens != null;
      if (!hasCamel && !hasSnake) {
        out.maxTokens = aux.maxOutputTokens;
      } else {
        const key = hasCamel ? 'maxTokens' : 'max_tokens';
        if (aux.maxOutputTokens < _pos(out[key])) {
          out[key] = aux.maxOutputTokens;
        }
      }
    }
    return out;
  } catch {
    return { ...(options || {}) };
  }
}

module.exports = {
  auxiliaryModelOptions,
  withAuxiliaryOptions,
  auxiliaryLowReasoningEnabled,
  resolveAuxiliaryMaxOutputTokens,
  lowestEffortForModel,
  EFFORT_FAMILIES,
  AUXILIARY_MAX_OUTPUT_TOKENS: DEFAULT_MAX_OUTPUT_TOKENS,
};
