'use strict';

/**
 * apiTestSuspects.js — 历史会话「疑似测试对话」的**建议器**（纯函数）。
 *
 * 硬约束（任务书 §四 / §九）：
 *   · 本模块只产出**候选 + 理由**，绝不删除、绝不自动标记。
 *   · 判据必须窄：只认「首条用户消息就是一条典型连通性测试用语」且
 *     「会话不超过 2 条消息」。不按字数、时长、是否有回复、是否继续回复判断。
 *   · 普通聊天默认永远不被归入测试类别 —— 用户必须逐条确认后才标记。
 *
 * 为什么不用关键词包含匹配：`你好，帮我改一下登录页` 是真实工作，包含「你好」
 * 但不是测试。所以只做**归一化后完全相等**的匹配（去空白/标点/大小写）。
 */

const SUSPECT_MAX_MESSAGES = 2;

// 归一化后完全相等的测试用语。宁可漏判，不可误判 —— 漏掉的候选用户仍能手动标记。
const TEST_PHRASES = new Set([
  '你好',
  '您好',
  'hello',
  'hi',
  'hey',
  'ping',
  'test',
  'testing',
  '测试',
  '测试一下',
  '测试下',
  '测试一下api',
  'api测试',
  'api是否正常',
  'api正常吗',
  'api是否可用',
  'api能用吗',
  '在吗',
  'are you there',
]);

/**
 * 归一化：去首尾空白、全角/半角标点、空白，转小写。
 * 只用于**相等比较**，不做包含匹配。
 * @param {unknown} value
 * @returns {string}
 */
function normalizePhrase(value) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/[，。、,.!！?？：:；;…·\-—_"'“”‘’()（）[\]【】]/g, '');
}

/**
 * 判断一条已落盘会话是否「疑似 API 测试对话」。
 *
 * @param {{messageCount?: number, firstUserMessage?: string, title?: string}} row
 * @returns {{suspect:boolean, reason:string}}
 */
function classifySuspect(row) {
  const count = Number(row && row.messageCount);
  const messageCount = Number.isFinite(count) && count >= 0 ? count : 0;
  if (messageCount > SUSPECT_MAX_MESSAGES) {
    return { suspect: false, reason: '' };
  }
  const first = normalizePhrase(row && row.firstUserMessage);
  if (!first) {
    return { suspect: false, reason: '' };
  }
  if (!TEST_PHRASES.has(first)) {
    return { suspect: false, reason: '' };
  }
  return {
    suspect: true,
    reason: `首条消息是典型连通性测试用语「${String(row.firstUserMessage).trim().slice(0, 40)}」，且会话仅 ${messageCount} 条消息（仅为建议，不会自动处理）`,
  };
}

/**
 * 从会话列表里筛出候选（保持输入顺序）。
 * @param {Array<object>} rows
 * @param {{limit?: number}} [opts]
 * @returns {Array<object>} 原行 + suspectReason
 */
function findSuspects(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const out = [];
  for (const row of list) {
    const verdict = classifySuspect(row);
    if (!verdict.suspect) continue;
    out.push({ ...row, suspectReason: verdict.reason });
    const limit = Number(opts.limit);
    if (Number.isFinite(limit) && limit > 0 && out.length >= limit) break;
  }
  return out;
}

module.exports = {
  classifySuspect,
  findSuspects,
  normalizePhrase,
  TEST_PHRASES,
  SUSPECT_MAX_MESSAGES,
};
