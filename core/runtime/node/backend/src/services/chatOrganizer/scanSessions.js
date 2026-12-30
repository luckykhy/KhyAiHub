'use strict';

/**
 * scanSessions.js — 历史会话扫描编排（本地、分页、可取消、可缓存）。
 *
 * 任务书 §八 性能要求：
 *   · 优先读元数据，按需读消息（readMessages 由调用方注入）；
 *   · 分页/分批扫描，每批让出事件循环（调用方在 readMessages 里 await）；
 *   · 支持取消；
 *   · 避免重复计算相同内容指纹（sessionId + updatedAt 缓存）；
 *   · 不产生任何 API 请求（本文件只做本地计算）。
 *
 * 本模块只产出**建议**：不写盘、不删除、不移动。应用操作由主进程校验后执行。
 */

const {
  normalizeConfig,
  extractFeatures,
  classifyFeatures,
  CATEGORY,
} = require('./classifySession');
const { fingerprintMessages, hammingDistanceHex, jaccard } = require('./contentFingerprint');

/**
 * 缓存键：会话内容变了（updatedAt 变）才重算。
 * @param {{sessionId?: string, updatedAt?: number}} row
 */
function cacheKeyOf(row) {
  return `${String(row && row.sessionId)}@${Number(row && row.updatedAt) || 0}`;
}

/** 压缩缓存条目：只留分类需要的字段 + 小的相似度指纹。 */
function toCacheEntry(row, features, fp) {
  const { userTexts, weights, ...rest } = features; // eslint-disable-line no-unused-vars
  return {
    updatedAt: Number(row && row.updatedAt) || 0,
    features: rest,
    fingerprint: {
      userDigest: fp.userDigest,
      fullDigest: fp.fullDigest,
      simhash: fp.simhash,
      userSimhash: fp.userSimhash,
      shingleSet: fp.shingleSet.slice(0, 120),
      userShingleSet: (fp.userShingleSet || []).slice(0, 120),
      userTokenCount: fp.userTokenCount,
      normalizedUserText: fp.normalizedUserText.slice(0, 500),
    },
  };
}

/** 从缓存条目还原分析结果（权重与时间相关特征用本次配置重算）。 */
function fromCacheEntry(entry, config, now) {
  const features = { ...entry.features, weights: config.weights };
  // 「最近仍在使用」随墙钟变化，不能从缓存原样继承：否则十天后仍按缓存当时
  // 的 recentlyActive=true 处理。updatedAt 未变才命中缓存，故这里只重算这一项。
  features.recentlyActive =
    Number(entry.updatedAt) > 0 &&
    now - Number(entry.updatedAt) <= config.thresholds.recentActiveMs;
  return { features, fingerprint: entry.fingerprint };
}

/**
 * Union-Find（小型、就地）。
 */
function makeUnionFind(size) {
  const parent = new Array(size);
  for (let i = 0; i < size; i++) parent[i] = i;
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) {
      const next = parent[x];
      parent[x] = r;
      x = next;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  return { find, union };
}

/**
 * 重复检测：只比较「短会话」（消息少、文本短、无代码/附件）。
 * 不符条件的正常长对话根本不进入比较集合 —— 既省 CPU，也避免误判无关对话。
 *
 * @param {Array<object>} analyses
 * @param {object} thresholds
 * @returns {Array<{groupIndex: number, primary: number, members: number[]}>}
 */
function buildDuplicateGroups(analyses, thresholds) {
  const eligible = [];
  for (let i = 0; i < analyses.length; i++) {
    const a = analyses[i];
    const f = a.features;
    if (!f || f.empty || f.protectedFlags) continue;
    if (f.hasCode || f.hasAttachment) continue;
    if (f.messageCount > thresholds.duplicateMaxMessages) continue;
    if (f.totalChars > thresholds.duplicateMaxChars) continue;
    if (f.userTurns > 5) continue;
    const fp = a.fingerprint;
    if (!fp || fp.userTokenCount < 2) continue;
    eligible.push(i);
  }
  if (eligible.length < 2) return [];

  const uf = makeUnionFind(analyses.length);

  // ① 精确重复：用户侧文本 SHA-256 相等。
  const byDigest = new Map();
  for (const idx of eligible) {
    const digest = analyses[idx].fingerprint.userDigest;
    if (byDigest.has(digest)) uf.union(byDigest.get(digest), idx);
    else byDigest.set(digest, idx);
  }

  // ② 近重复：与「组代表」比 SimHash 汉明距离或 Jaccard。
  //    代表集合远小于全量，比较量可控；不比较无意义的正常长对话。
  const reps = [];
  const isNear = (a, b) => {
    const fa = a.fingerprint;
    const fb = b.fingerprint;
    // 只比用户侧文本：助手回复是模型样板，不代表用户重复了同一条测试。
    // 缺失用户侧指纹（旧缓存）时不做近重复，宁可漏判也不误并。
    if (!fa.userSimhash || !fb.userSimhash) return false;
    if (!Array.isArray(fa.userShingleSet) || !Array.isArray(fb.userShingleSet)) return false;
    // 1–3 个 token 的短句（「测试」「笑话」「收到」）在 SimHash/Jaccard 上不可靠：
    // 两个完全不同的短句也可能共享一两个 bigram。短句只走精确指纹分组。
    if (Math.min(fa.userTokenCount, fb.userTokenCount) < thresholds.duplicateMinTokens) return false;
    // 两个判据必须**同时**满足（交叉校验），不能任一命中就并组 —— 真实数据里
    // 单靠 Jaccard 曾把「笑话」并进 60 条测试组。
    const distance = hammingDistanceHex(fa.userSimhash, fb.userSimhash);
    if (distance > thresholds.simhashMaxDistance * 2) return false;
    return jaccard(new Set(fa.userShingleSet), new Set(fb.userShingleSet)) >= thresholds.jaccardMin;
  };
  for (const idx of eligible) {
    let matched = -1;
    for (const rep of reps) {
      if (isNear(analyses[idx], analyses[rep])) {
        matched = rep;
        break;
      }
    }
    if (matched === -1) {
      reps.push(idx);
    } else {
      uf.union(matched, idx);
    }
  }

  // ③ 成组：只保留 size ≥ 2 的组；主条 = 信息最完整（消息数、文本量）。
  const groupsByRoot = new Map();
  for (const idx of eligible) {
    const root = uf.find(idx);
    if (!groupsByRoot.has(root)) groupsByRoot.set(root, []);
    groupsByRoot.get(root).push(idx);
  }
  const groups = [];
  for (const members of groupsByRoot.values()) {
    if (members.length < 2) continue;
    let primary = members[0];
    for (const idx of members) {
      const a = analyses[idx].features;
      const b = analyses[primary].features;
      if (
        a.messageCount > b.messageCount ||
        (a.messageCount === b.messageCount && a.totalChars > b.totalChars) ||
        (a.messageCount === b.messageCount &&
          a.totalChars === b.totalChars &&
          Number(analyses[idx].meta && analyses[idx].meta.createdAt) <
            Number(analyses[primary].meta && analyses[primary].meta.createdAt))
      ) {
        primary = idx;
      }
    }
    groups.push({ primary, members });
  }
  return groups;
}

/**
 * 连续创建检测：同一测试用语在窗口内重复出现。
 * 只对**整句命中**的会话生效（weak 命中不参与，避免把「帮我测试一下」判成爆发）。
 */
function markBursts(analyses, thresholds) {
  const entries = [];
  for (let i = 0; i < analyses.length; i++) {
    const f = analyses[i].features;
    if (!f || f.phrase.level !== 'strong') continue;
    entries.push({ idx: i, at: Number(analyses[i].meta && analyses[i].meta.createdAt) || 0, key: f.phrase.phrase });
  }
  entries.sort((a, b) => a.at - b.at);
  const lastByKey = new Map();
  for (const e of entries) {
    const prev = lastByKey.get(e.key);
    if (prev && e.at > 0 && prev.at > 0 && e.at - prev.at <= thresholds.burstWindowMs) {
      analyses[e.idx].flags.burst = true;
      analyses[prev.idx].flags.burst = true;
    }
    lastByKey.set(e.key, e);
  }
}

/**
 * 执行一次扫描。
 *
 * @param {object} opts
 * @param {Array<object>} opts.rows 会话元数据行（调用方已排除 api_test / archived）
 * @param {(sessionId: string) => Promise<Array<object>>} opts.readMessages 按需读取消息
 * @param {object} [opts.config] 用户配置（权重/阈值）
 * @param {(progress: {processed: number, total: number, found: number, phase: string}) => void} [opts.onProgress]
 * @param {() => boolean} [opts.shouldCancel]
 * @param {number} [opts.batchSize=20]
 * @param {number} [opts.now]
 * @param {Record<string, object>} [opts.cache] 持久缓存（sessionId → entry），就地更新
 * @returns {Promise<{items: Array<object>, summary: object, cancelled: boolean, scannedAt: number, durationMs: number}>}
 */
async function scanSessions(opts) {
  const startedAt = Date.now();
  const config = normalizeConfig(opts && opts.config);
  const thresholds = config.thresholds;
  const rows = Array.isArray(opts && opts.rows) ? opts.rows : [];
  const readMessages = typeof (opts && opts.readMessages) === 'function' ? opts.readMessages : async () => [];
  const onProgress = typeof (opts && opts.onProgress) === 'function' ? opts.onProgress : () => {};
  const shouldCancel = typeof (opts && opts.shouldCancel) === 'function' ? opts.shouldCancel : () => false;
  const batchSize = Math.max(1, Math.min(200, Number(opts && opts.batchSize) || 20));
  const now = Number(opts && opts.now) || Date.now();
  const cache = opts && opts.cache && typeof opts.cache === 'object' ? opts.cache : {};
  const total = rows.length;
  const analyses = [];
  let cancelled = false;
  // 断点续扫：命中持久指纹缓存的会话不再读盘。cancel 后缓存仍会写回，
  // 下次扫描自动从已分析处继续（缓存命中数在结果里如实上报）。
  let cacheHits = 0;

  for (let i = 0; i < rows.length; i++) {
    if (shouldCancel()) {
      cancelled = true;
      break;
    }
    const row = rows[i] || {};
    const sessionId = String(row.sessionId || '');
    if (!sessionId) continue;

    const key = cacheKeyOf(row);
    const cached = cache[sessionId];
    let analyzed;
    if (cached && cacheKeyOf({ sessionId, updatedAt: cached.updatedAt }) === key) {
      analyzed = fromCacheEntry(cached, config, now);
      cacheHits += 1;
    } else {
      let messages = [];
      try {
        messages = await readMessages(sessionId);
      } catch {
        messages = []; // 单条读失败不阻断整次扫描；该条按「不确定」处理
      }
      const features = extractFeatures(messages, row, config, now);
      const fingerprint = fingerprintMessages(messages);
      analyzed = { features, fingerprint };
      cache[sessionId] = toCacheEntry(row, features, fingerprint);
    }

    analyses.push({
      row,
      meta: row,
      sessionId,
      features: analyzed.features,
      fingerprint: analyzed.fingerprint,
      flags: {},
    });

    if ((i + 1) % batchSize === 0 || i + 1 === rows.length) {
      // 让出事件循环：几百条会话的纯计算也不能把正常聊天卡住。
      await new Promise((resolve) => setImmediate(resolve));
      onProgress({
        phase: 'scanning',
        processed: i + 1,
        total,
        found: countActionable(analyses),
      });
    }
  }

  const items = [];
  if (!cancelled) {
    markBursts(analyses, thresholds);
    const groups = buildDuplicateGroups(analyses, thresholds);
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      group.members.forEach((idx, order) => {
        const a = analyses[idx];
        a.flags.duplicateGroup = g + 1;
        a.flags.duplicateSize = group.members.length;
        a.flags.duplicateOrder = order + 1;
        if (idx === group.primary) {
          a.flags.isDuplicatePrimary = true;
        } else {
          a.flags.duplicateOf = analyses[group.primary].sessionId;
        }
      });
    }

    for (const a of analyses) {
      const verdict = classifyFeatures(a.features, a.flags, config);
      items.push(shapeItem(a, verdict));
    }
  }

  const summary = summarize(items, total, cancelled);
  summary.cacheHits = cacheHits;
  summary.cacheMisses = Math.max(0, analyses.length - cacheHits);
  const result = {
    items,
    summary,
    cancelled,
    scannedAt: now,
    durationMs: Date.now() - startedAt,
  };
  onProgress({
    phase: cancelled ? 'cancelled' : 'done',
    processed: cancelled ? items.length : total,
    total,
    found: result.summary.actionable,
  });
  return result;
}

/**
 * 输出行：足够 UI 展示与解释，**不含完整消息内容**（预览走按需 IPC）。
 */
function shapeItem(analysis, verdict) {
  const f = analysis.features;
  return {
    sessionId: analysis.sessionId,
    title: String(analysis.row.title || ''),
    firstUserMessage: String(analysis.row.firstUserMessage || f.firstUserText || '').slice(0, 120),
    model: String(analysis.row.model || ''),
    cwd: String(analysis.row.cwd || ''),
    projectDir: String(analysis.row.projectDir || ''),
    messageCount: f.messageCount,
    createdAt: Number(analysis.row.createdAt) || 0,
    updatedAt: Number(analysis.row.updatedAt) || 0,
    hasCode: f.hasCode,
    hasAttachment: f.hasAttachment,
    userTurns: f.userTurns,
    totalChars: f.totalChars,
    recentlyActive: f.recentlyActive,
    protected: f.protectedFlags,
    phraseLevel: f.phrase.level,
    phrase: f.phrase.phrase,
    duplicateGroup: analysis.flags.duplicateGroup || 0,
    duplicateSize: analysis.flags.duplicateSize || 0,
    duplicateOf: analysis.flags.duplicateOf || '',
    isDuplicatePrimary: analysis.flags.isDuplicatePrimary === true,
    burst: analysis.flags.burst === true,
    userDigest: String((analysis.fingerprint && analysis.fingerprint.userDigest) || '').slice(0, 16),
    simhash: String((analysis.fingerprint && analysis.fingerprint.simhash) || ''),
    category: verdict.category,
    categoryLabel: verdict.categoryLabel,
    score: verdict.score,
    confidence: verdict.confidence,
    reasons: verdict.reasons,
    recommendedAction: verdict.recommendedAction,
    recommendationLabel: verdict.recommendationLabel,
    protectionReason: verdict.protectionReason,
  };
}

/**
 * 扫描中的进度计数（便宜估算，不做完整分类）：
 * 整句命中测试用语 / 已标记爆发 / 已并入重复组 都算「疑似可整理」。
 */
function countActionable(analyses) {
  let n = 0;
  for (const a of analyses) {
    if (a.features.phrase.level === 'strong' || a.flags.burst || a.flags.duplicateOf) n += 1;
  }
  return n;
}

function summarize(items, total, cancelled) {
  const counts = {
    [CATEGORY.HIGH_TEST]: 0,
    [CATEGORY.DUPLICATE]: 0,
    [CATEGORY.DEBUG]: 0,
    [CATEGORY.NORMAL]: 0,
    [CATEGORY.IMPORTANT]: 0,
    [CATEGORY.UNCERTAIN]: 0,
  };
  let actionable = 0;
  let protectedCount = 0;
  for (const it of items) {
    if (counts[it.category] !== undefined) counts[it.category] += 1;
    if (it.recommendedAction === 'archive' || it.recommendedAction === 'mark_api_test') actionable += 1;
    if (it.protected) protectedCount += 1;
  }
  return {
    total,
    scanned: items.length,
    cancelled,
    actionable,
    protected: protectedCount,
    counts,
  };
}

module.exports = {
  scanSessions,
  buildDuplicateGroups,
  markBursts,
  cacheKeyOf,
  summarize,
  countActionable,
};
