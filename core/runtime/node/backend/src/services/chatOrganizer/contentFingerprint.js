'use strict';

/**
 * contentFingerprint.js — 本地内容指纹与相似度（纯函数，零依赖、零网络）。
 *
 * 任务书 §三.2 要求：
 *   · SHA-256 内容指纹（精确重复）；
 *   · 文本标准化；
 *   · SimHash（近重复）；
 *   · Jaccard 相似度（近重复的交叉校验）。
 *
 * 设计要点：
 *   · **指纹只用用户侧文本**（模型回复每次措辞不同），否则真正的重复测试永远
 *     不会指纹相等。全文 SimHash 也只在用户+助手两侧拼接后计算，用于「同一条
 *     测试指令 + 类似回复」的近重复。
 *   · 全部同步、无 I/O；调用方负责分页与让出事件循环。
 */

const crypto = require('crypto');

// 合成消息前缀：与 sessionPersistence 的标题口径一致。这些 user-role 消息是
// 协议注入（工具结果 / 系统旁注 / 结构化提示词），不是人敲的提问；把它们算进
// 指纹会让**不同会话**因为相同的系统旁注而「看起来重复」。
const SYNTHETIC_USER_PREFIXES = [
  '[Tool Result]',
  '[Tool execution results]',
  '[SYSTEM:',
  '[SYSTEM]',
  '[结构化提示词]',
];

/** 是否是协议注入的 user-role 消息（不参与指纹与标题）。 */
function isSyntheticUserText(text) {
  const s = String(text || '').trimStart();
  return SYNTHETIC_USER_PREFIXES.some((p) => s.startsWith(p));
}

/**
 * 把消息 content（string / 文本块数组 / {text}）拍平成纯文本。
 * @param {unknown} content
 * @returns {string}
 */
function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
          if (part.type === 'image' || part.type === 'image_url' || part.type === 'image_ref') {
            return '[图片]';
          }
        }
        return '';
      })
      .join(' ');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return content == null ? '' : String(content);
}

/**
 * 归一化文本：小写、去零宽字符、折叠空白、去常见标点。
 * 保留代码符号（反引号/括号）与中英文数字，避免把代码会话抹成同一条。
 * @param {unknown} text
 * @returns {string}
 */
function normalizeText(text) {
  const s = typeof text === 'string' ? text : text == null ? '' : String(text);
  return s
    .toLowerCase()
    .replace(/[​-‏﻿]/g, '')
    .replace(/[\s　]+/g, ' ')
    .replace(/[，。、！？：；…·—_"“”‘’（）【】《》]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** SHA-256 十六进制（完整 64 字符）。 */
function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/**
 * 中文按字、拉丁按词切 token（本地、确定、无词典依赖）。
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  const s = normalizeText(text);
  if (!s) return [];
  const tokens = [];
  const re = /[㐀-鿿]|[a-z0-9_]+/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[0]);
  }
  return tokens;
}

/**
 * 相邻 n-gram 集合（默认 2-gram），用于 Jaccard。
 * @param {string[]} tokens
 * @param {number} [n]
 * @returns {Set<string>}
 */
function shingles(tokens, n = 2) {
  const list = Array.isArray(tokens) ? tokens : [];
  const size = Number(n) > 0 ? Math.floor(Number(n)) : 2;
  if (list.length === 0) return new Set();
  if (list.length <= size) return new Set([list.join('\u0001')]);
  const out = new Set();
  for (let i = 0; i + size <= list.length; i++) {
    out.add(list.slice(i, i + size).join('\u0001'));
  }
  return out;
}

const MASK64 = (1n << 64n) - 1n;

/** 单个 token → 64 位哈希（取 SHA-256 前 8 字节，确定性）。 */
function hashToken64(token) {
  const digest = crypto.createHash('sha256').update(String(token), 'utf8').digest();
  return digest.readBigUInt64BE(0);
}

/**
 * SimHash（64 位，十六进制 16 字符）。
 * 空文本返回全 0；调用方应结合 token 数判断可比性。
 * @param {string[]} tokens
 * @returns {string}
 */
function simhashHex(tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  if (list.length === 0) return '0000000000000000';
  const counts = new Map();
  for (const t of list) {
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const vector = new Array(64).fill(0);
  for (const [token, weight] of counts) {
    const h = hashToken64(token);
    for (let bit = 0; bit < 64; bit++) {
      const set = (h >> BigInt(63 - bit)) & 1n;
      vector[bit] += set === 1n ? weight : -weight;
    }
  }
  let out = 0n;
  for (let bit = 0; bit < 64; bit++) {
    if (vector[bit] > 0) out |= 1n << BigInt(63 - bit);
  }
  return (out & MASK64).toString(16).padStart(16, '0');
}

function popcount64(value) {
  let v = value & MASK64;
  let count = 0;
  while (v !== 0n) {
    v &= v - 1n;
    count += 1;
  }
  return count;
}

/**
 * 两个 SimHash 十六进制的汉明距离（0–64）。
 * @param {string} aHex
 * @param {string} bHex
 * @returns {number}
 */
function hammingDistanceHex(aHex, bHex) {
  try {
    const a = BigInt(`0x${String(aHex || '').replace(/[^0-9a-f]/gi, '') || '0'}`);
    const b = BigInt(`0x${String(bHex || '').replace(/[^0-9a-f]/gi, '') || '0'}`);
    return popcount64(a ^ b);
  } catch {
    return 64;
  }
}

/**
 * Jaccard 相似度：|A∩B| / |A∪B|。空集返回 0。
 * @param {Set<string>|string[]} a
 * @param {Set<string>|string[]} b
 * @returns {number}
 */
function jaccard(a, b) {
  const setA = a instanceof Set ? a : new Set(Array.isArray(a) ? a : []);
  const setB = b instanceof Set ? b : new Set(Array.isArray(b) ? b : []);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const v of small) {
    if (large.has(v)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * 一次算好一条会话需要的全部指纹。
 *
 * @param {Array<{role?: string, content?: unknown, _toolCalls?: unknown[]}>} messages
 * @returns {{
 *   userDigest: string,        // 精确重复指纹（仅用户文本）
 *   fullDigest: string,        // 全文指纹（审计/调试用）
 *   simhash: string,           // 全文 SimHash
 *   userSimhash: string,       // 用户侧 SimHash
 *   shingleSet: string[],      // 2-gram 集合（JSON 可序列化）
 *   userTokenCount: number,
 *   normalizedUserText: string
 * }}
 */
function fingerprintMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const userTexts = [];
  const allTexts = [];
  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    const text = flattenContent(msg.content);
    if (!text) continue;
    // 协议注入的 user-role 消息不算人说的话：跳过，避免相同系统旁注把
    // 不同会话桥接成「重复」。
    if (msg.role === 'user' && isSyntheticUserText(text)) continue;
    allTexts.push(text);
    if (msg.role === 'user') userTexts.push(text);
  }
  const normalizedUserText = normalizeText(userTexts.join('\n')).slice(0, 4000);
  const allText = normalizeText(allTexts.join('\n')).slice(0, 12000);
  const userTokens = tokenize(normalizedUserText);
  const allTokens = tokenize(allText);
  return {
    // 没有人类用户文本（空会话 / 全是系统注入）→ 空指纹，不参与重复分组
    // （否则所有空会话会共享 sha256('')，被误判成彼此重复）。
    userDigest: normalizedUserText ? sha256Hex(normalizedUserText) : '',
    fullDigest: sha256Hex(allText),
    simhash: simhashHex(allTokens),
    userSimhash: simhashHex(userTokens),
    shingleSet: [...shingles(allTokens, 2)].slice(0, 400),
    // 近重复比较只用**用户侧** 2-gram：助手回复的样板话术（「好的」「以下…」）
    // 会把无关的短对话桥接进同一组（真实数据实测过：一条「笑话」被并进 60 条
    // 测试组）。精确重复本来就只看 userDigest，近重复也应对齐同一口径。
    userShingleSet: [...shingles(userTokens, 2)].slice(0, 200),
    userTokenCount: userTokens.length,
    normalizedUserText,
  };
}

module.exports = {
  flattenContent,
  normalizeText,
  sha256Hex,
  tokenize,
  shingles,
  simhashHex,
  hammingDistanceHex,
  jaccard,
  fingerprintMessages,
  isSyntheticUserText,
  SYNTHETIC_USER_PREFIXES,
};
