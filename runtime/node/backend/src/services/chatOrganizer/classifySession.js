'use strict';

/**
 * classifySession.js — 本地规则分类器（纯函数，零 AI、零 Token）。
 *
 * 任务书 §三.3 / §四：
 *   · 加权评分 + 可配置阈值；
 *   · **重要保护条件优先于评分**（收藏 / 置顶 / 标记重要 / 附件 / 代码 / 多轮讨论）；
 *   · 每条结果给出：分类、分数、置信度、识别原因、推荐操作；
 *   · 不确定任务永远只推荐人工确认，绝不进入自动操作队列。
 *
 * 这不是「关键词删除器」：单词命中只是 +35，代码/附件各 -40，多轮讨论 -30。
 * 一条真实工作（「你好，帮我改登录页」+ 代码 + 多轮）分数会被压到普通/重要，
 * 只有「典型测试用语 + 短交互 + 重复/爆发」叠加才会进入高置信度测试。
 */

const { flattenContent, isSyntheticUserText } = require('./contentFingerprint');
const { detectInUserTexts } = require('./testPhrases');

// 合成消息前缀的单一真源在 contentFingerprint（指纹与分类共用同一口径）。

const DEFAULT_WEIGHTS = Object.freeze({
  /** 整句命中典型测试用语 */
  testPhrase: 35,
  /** 短句弱命中（包含测试词但整句不是测试） */
  weakPhrase: 12,
  /** 与历史测试内容高度重复（非保留主条） */
  duplicate: 30,
  /** 重复组里信息最完整、建议保留的那一条（只给少量分，仍可被识别为测试） */
  duplicatePrimary: 10,
  /** 只有一轮简单交互且文本很短 */
  singleTurn: 15,
  /** 同一时间段连续创建相似测试任务 */
  burst: 20,
  /** 有代码（负权重保护） */
  hasCode: -40,
  /** 有附件（负权重保护） */
  hasAttachment: -40,
  /** 多轮有效讨论（负权重保护） */
  multiTurn: -30,
});

const DEFAULT_THRESHOLDS = Object.freeze({
  /** ≥ 此分 → 高置信度测试任务 */
  highTest: 60,
  /** ≥ 此分 → 疑似重复 / 临时调试 */
  debugMin: 30,
  /** ≥ 此分 → 不确定（待人工确认）；低于此分 → 正常任务 */
  uncertainMin: 18,
  /** 连续创建窗口（毫秒） */
  burstWindowMs: 10 * 60 * 1000,
  /** 「最近仍在使用」保护窗口（毫秒）：窗口内不进入临时调试建议 */
  recentActiveMs: 7 * 24 * 60 * 60 * 1000,
  /** 单条会话参与重复比较的最大消息数 */
  duplicateMaxMessages: 8,
  /** 单条会话参与重复比较的最大文本长度 */
  duplicateMaxChars: 1500,
  /** SimHash 汉明距离上限（≤ 视为近重复，需与 Jaccard 同时满足） */
  simhashMaxDistance: 6,
  /** Jaccard 相似度下限（≥ 视为近重复，需与 SimHash 同时满足） */
  jaccardMin: 0.82,
  /** 近重复比较的最小用户 token 数：1–3 个 token 的短句太容易「看起来像」，只做精确重复 */
  duplicateMinTokens: 4,
});

const CATEGORY = Object.freeze({
  HIGH_TEST: 'high_confidence_test',
  DUPLICATE: 'duplicate',
  DEBUG: 'temporary_debug',
  NORMAL: 'normal',
  IMPORTANT: 'important',
  UNCERTAIN: 'uncertain',
});

const ACTION = Object.freeze({
  MARK_TEST: 'mark_api_test',
  ARCHIVE: 'archive',
  REVIEW: 'review',
  KEEP: 'keep',
});

const CATEGORY_LABEL = Object.freeze({
  high_confidence_test: '高置信度测试任务',
  duplicate: '疑似重复任务',
  temporary_debug: '临时调试任务',
  normal: '正常工作任务',
  important: '重要任务',
  uncertain: '不确定任务（待人工确认）',
});

const ACTION_LABEL = Object.freeze({
  mark_api_test: '移入 API 测试记录',
  archive: '归档',
  review: '人工确认',
  keep: '保持原位',
});

/**
 * 合并用户配置与默认值（只接受有限数值，防止 NaN/负数破坏评分）。
 * @param {object} [input]
 * @returns {{weights: object, thresholds: object}}
 */
function normalizeConfig(input) {
  const src = input && typeof input === 'object' ? input : {};
  const srcWeights = src.weights && typeof src.weights === 'object' ? src.weights : {};
  const srcThresholds = src.thresholds && typeof src.thresholds === 'object' ? src.thresholds : {};
  const weights = { ...DEFAULT_WEIGHTS };
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const n = Number(srcWeights[key]);
    if (Number.isFinite(n)) {
      // 权重绝对值设上限，避免手滑填 1e9 让所有会话同分。
      weights[key] = Math.max(-200, Math.min(200, Math.trunc(n)));
    }
  }
  const thresholds = { ...DEFAULT_THRESHOLDS };
  for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
    const n = Number(srcThresholds[key]);
    if (Number.isFinite(n) && n >= 0) {
      thresholds[key] = Math.trunc(n);
    }
  }
  // 阈值必须单调：uncertainMin ≤ debugMin ≤ highTest。
  // 按升序一次性夹紧（只写 high→debug→high 两遍不够：uncertain 抬升 debug 后
  // high 可能仍低于新的 debug）。
  const uncertainMin = thresholds.uncertainMin;
  const debugMin = Math.max(thresholds.debugMin, uncertainMin);
  const highTest = Math.max(thresholds.highTest, debugMin);
  thresholds.uncertainMin = uncertainMin;
  thresholds.debugMin = debugMin;
  thresholds.highTest = highTest;
  return { weights, thresholds };
}

function hasAttachmentContent(content) {
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) =>
      b &&
      typeof b === 'object' &&
      (b.type === 'image' ||
        b.type === 'image_url' ||
        b.type === 'image_ref' ||
        b.type === 'file' ||
        b.type === 'document' ||
        b.type === 'attachment'),
  );
}

/**
 * 从消息列表提取可解释特征。
 *
 * @param {Array<object>} messages
 * @param {object} [meta] 会话元数据行（来自 listPersistedSessions）
 * @param {object} [config] normalizeConfig 结果
 * @param {number} [now]
 * @returns {object}
 */
function extractFeatures(messages, meta = {}, config = normalizeConfig(), now = Date.now()) {
  const list = Array.isArray(messages) ? messages : [];
  const weights = config.weights;
  const thresholds = config.thresholds;
  let userTurns = 0;
  let assistantTurns = 0;
  let totalChars = 0;
  let hasCode = false;
  let hasAttachment = false;
  let toolCalls = 0;
  const userTexts = [];

  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    const text = flattenContent(msg.content);
    totalChars += text.length;
    if (msg.role === 'user') {
      if (text && !isSyntheticUserText(text)) {
        userTurns += 1;
        userTexts.push(text);
      }
    } else if (msg.role === 'assistant') {
      assistantTurns += 1;
    }
    if (!hasCode && /```[\s\S]*?```/.test(text)) hasCode = true;
    if (Array.isArray(msg._toolCalls) && msg._toolCalls.length > 0) {
      toolCalls += msg._toolCalls.length;
      hasCode = true;
    }
    if (!hasAttachment && (hasAttachmentContent(msg.content) ||
      (Array.isArray(msg.attachments) && msg.attachments.length > 0))) {
      hasAttachment = true;
    }
  }

  const messageCount = Math.max(
    Number.isFinite(Number(meta.messageCount)) ? Number(meta.messageCount) : 0,
    list.length,
  );
  const firstUserText = userTexts[0] || '';
  const phrase = detectInUserTexts(userTexts);
  const multiTurn =
    userTurns >= 4 || (messageCount >= 6 && totalChars >= 800) || toolCalls >= 4;
  const singleTurn = messageCount > 0 && messageCount <= 2 && totalChars <= 160;
  const updatedAt = Number(meta.updatedAt) || 0;
  const recentlyActive = updatedAt > 0 && now - updatedAt <= thresholds.recentActiveMs;
  const protectedFlags =
    meta.starred === true || meta.pinned === true || meta.important === true;

  return {
    userTurns,
    assistantTurns,
    messageCount,
    totalChars,
    hasCode,
    hasAttachment,
    toolCalls,
    firstUserText: firstUserText.slice(0, 200),
    userTexts,
    phrase,
    multiTurn,
    singleTurn,
    recentlyActive,
    protectedFlags,
    empty: messageCount === 0,
    weights,
  };
}

/**
 * 评分（不做分类判断）。返回可解释的加减项。
 *
 * @param {object} features extractFeatures 结果
 * @param {{duplicateOf?: string, isDuplicatePrimary?: boolean, burst?: boolean}} [flags]
 * @returns {{score: number, contributions: Array<{label: string, delta: number}>}}
 */
function scoreFeatures(features, flags = {}) {
  const w = features.weights || DEFAULT_WEIGHTS;
  const contributions = [];
  const add = (label, delta) => {
    if (!delta) return;
    contributions.push({ label, delta });
  };

  if (features.phrase.level === 'strong') {
    add(`整句命中典型测试用语「${features.phrase.phrase.slice(0, 24)}」`, w.testPhrase);
  } else if (features.phrase.level === 'weak') {
    add(`短句包含测试词「${features.phrase.phrase}」`, w.weakPhrase);
  }
  if (flags.duplicateOf && !flags.isDuplicatePrimary) {
    add('与历史测试内容高度重复', w.duplicate);
  } else if (flags.isDuplicatePrimary) {
    add('重复组中信息最完整（建议保留）', w.duplicatePrimary);
  }
  if (features.singleTurn) {
    add('只有一轮简单交互', w.singleTurn);
  }
  if (flags.burst) {
    add('同一时间段连续创建相似测试任务', w.burst);
  }
  if (features.hasCode) {
    add('包含代码/工具调用（保护）', w.hasCode);
  }
  if (features.hasAttachment) {
    add('包含附件/图片（保护）', w.hasAttachment);
  }
  if (features.multiTurn) {
    add('多轮有效讨论（保护）', w.multiTurn);
  }

  const score = contributions.reduce((sum, c) => sum + c.delta, 0);
  return { score, contributions };
}

function reasonText(contributions, extra = '') {
  const parts = contributions.map((c) => `${c.label}（${c.delta > 0 ? '+' : ''}${c.delta}）`);
  if (extra) parts.push(extra);
  return parts.join('；');
}

/**
 * 分类主函数：保护条件优先，其次评分阈值。
 *
 * @param {object} features
 * @param {object} flags
 * @param {object} config normalizeConfig 结果
 * @returns {{
 *   category: string,
 *   categoryLabel: string,
 *   score: number,
 *   confidence: number,
 *   reasons: string[],
 *   recommendedAction: string,
 *   recommendationLabel: string,
 *   protected: boolean,
 *   protectionReason: string
 * }}
 */
function classifyFeatures(features, flags = {}, config = normalizeConfig()) {
  const thresholds = config.thresholds;
  const { score, contributions } = scoreFeatures(features, flags);
  const reasons = [];
  let protectedReason = '';
  if (features.protectedFlags) {
    protectedReason = '会话已被收藏 / 置顶 / 标记重要，强制保护';
  }
  if (features.hasAttachment) {
    protectedReason = protectedReason || '包含附件/图片，按重要任务保护';
  }

  const finish = (category, action, confidence) => ({
    category,
    categoryLabel: CATEGORY_LABEL[category],
    score,
    confidence: Math.max(0, Math.min(1, Number(confidence))),
    reasons: reasons.length > 0 ? reasons : [reasonText(contributions)],
    recommendedAction: action,
    recommendationLabel: ACTION_LABEL[action],
    protected: Boolean(protectedReason),
    protectionReason: protectedReason,
  });

  if (features.protectedFlags) {
    reasons.push(protectedReason, reasonText(contributions));
    return finish(CATEGORY.IMPORTANT, ACTION.KEEP, 0.99);
  }
  if (features.empty) {
    reasons.push('会话没有消息内容，无法判断用途（不做自动处理）');
    return finish(CATEGORY.UNCERTAIN, ACTION.REVIEW, 0.2);
  }
  if (features.hasAttachment) {
    reasons.push(protectedReason, reasonText(contributions));
    return finish(CATEGORY.IMPORTANT, ACTION.KEEP, 0.95);
  }

  const explanation = reasonText(contributions);

  // 重复任务不必命中高置信度阈值：重复本身就是强信号（+30）。
  // 重复组里非保留主条优先判「重复」，即使总分同时达到高置信度阈值 ——
  // 组内只需要一条留在原位，其余建议归档。
  if (flags.duplicateOf && !flags.isDuplicatePrimary && score >= Math.min(thresholds.debugMin, 30)) {
    reasons.push(explanation, '与同组任务内容高度相似，建议保留信息最完整的一条、其余归档');
    return finish(CATEGORY.DUPLICATE, ACTION.ARCHIVE, Math.max(0.6, score / 100));
  }

  if (score >= thresholds.highTest) {
    reasons.push(explanation, `综合评分 ${score} ≥ 高置信度阈值 ${thresholds.highTest}`);
    return finish(CATEGORY.HIGH_TEST, ACTION.MARK_TEST, score / 100);
  }

  // 「整句是典型测试用语 + 只有一轮交互」本身就是高置信度信号，不需要凑够
  // 重复/爆发分。只对**整句命中**生效；包含测试词的真实工作（weak）不走这里。
  const strongShort =
    features.phrase.level === 'strong' &&
    (features.singleTurn || features.messageCount <= 2) &&
    !features.hasCode &&
    !features.multiTurn;
  if (strongShort) {
    reasons.push(explanation, '典型测试用语且只有一轮简单交互');
    return finish(CATEGORY.HIGH_TEST, ACTION.MARK_TEST, 0.85);
  }

  if (features.hasCode) {
    const important = features.userTurns >= 2 || features.multiTurn;
    reasons.push(explanation, '包含代码/工具调用，默认按重要任务保护');
    return finish(important ? CATEGORY.IMPORTANT : CATEGORY.NORMAL, ACTION.KEEP, 0.9);
  }
  if (features.multiTurn || (!features.singleTurn && features.userTurns >= 2 && score < thresholds.uncertainMin)) {
    reasons.push(explanation, '多轮有效讨论，默认按正常任务保留');
    return finish(CATEGORY.NORMAL, ACTION.KEEP, 0.85);
  }

  if (score >= thresholds.debugMin) {
    const recentlyUsed = features.recentlyActive
      ? '（最近 7 天仍在使用，只作建议，交人工确认）'
      : '';
    reasons.push(explanation, `综合评分 ${score} ≥ 临时调试阈值 ${thresholds.debugMin}${recentlyUsed}`);
    return finish(
      features.recentlyActive ? CATEGORY.UNCERTAIN : CATEGORY.DEBUG,
      features.recentlyActive ? ACTION.REVIEW : ACTION.ARCHIVE,
      score / 100,
    );
  }

  if (score >= thresholds.uncertainMin) {
    reasons.push(explanation, `综合评分 ${score} 落在不确定区间 [${thresholds.uncertainMin}, ${thresholds.debugMin})`);
    return finish(CATEGORY.UNCERTAIN, ACTION.REVIEW, score / 100);
  }

  reasons.push(explanation || '未命中测试特征');
  const important =
    (features.userTurns >= 2 && features.totalChars >= 500) || features.messageCount >= 10;
  return important
    ? finish(CATEGORY.IMPORTANT, ACTION.KEEP, 0.8)
    : finish(CATEGORY.NORMAL, ACTION.KEEP, 0.7);
}

/**
 * 一步到位：消息 + 元数据 → 特征 → 评分 → 分类。
 */
function analyzeSession(messages, meta = {}, config = normalizeConfig(), now = Date.now()) {
  const features = extractFeatures(messages, meta, config, now);
  const basic = classifyFeatures(features, {}, config);
  return { features, basic };
}

module.exports = {
  DEFAULT_WEIGHTS,
  DEFAULT_THRESHOLDS,
  CATEGORY,
  ACTION,
  CATEGORY_LABEL,
  ACTION_LABEL,
  normalizeConfig,
  extractFeatures,
  scoreFeatures,
  classifyFeatures,
  analyzeSession,
  isSyntheticUserText,
};
