#!/usr/bin/env node
'use strict';

/**
 * aiBodyLimit.js — AI 守护进程请求体上限的解析叶子。
 *
 * 为什么从 aiManagementServer.js 里抽出来：那里原本是 `:74` 的一个字面量
 * `const MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MB body limit`。聊天转录持久化
 * （PUT /api/ai/conversations/:id）现在要把工具步骤 / 思考过程一起落库，实测
 * 20 轮「瘦身」转录（每轮 6 步、无 thinking、无 diff）序列化后已有 483 KB ——
 * 只要带上任何 thinking 或 diff 就越过 1 MB。而 `parseBody()` 超限时是
 * `req.destroy()` 摧毁请求流，不是干净的 413；前端 `persistActiveOnce` 的 catch
 * 又只 `console.warn`。两者相乘的结果是「历史不再更新」在用户毫无察觉时发生。
 *
 * 抬上限只是让「带过程的转录」不再必然撞墙，真正的保护在前端的字节预算与降级链
 * （见 AIChat.vue persistActiveOnce 的 processTruncated）。所以默认值取 16 MB
 * 而不是「无限」：仍然是一道闸。
 *
 * 字符串形态（'16mb' / '256kb' / 纯数字字节）与本文件其余 12 个 KHY_*_BODY_LIMIT
 * 站点保持一致，区别是这里返回字节数而不是喂给 express 的 limit。
 *
 * 只读、零依赖、绝不抛：坏值静默回退默认值。
 */

const DEFAULT_AI_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

const UNIT_MULTIPLIERS = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};

/**
 * 解析 '16mb' / '256kb' / '1048576' 这类形态。无法解析返回 fallback。
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number} 正整数字节数
 */
function parseLimit(raw, fallback) {
  if (raw == null) return fallback;
  const text = String(raw).trim().toLowerCase();
  if (!text) return fallback;
  const m = text.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/);
  if (!m) return fallback;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n * UNIT_MULTIPLIERS[m[2] || 'b']);
}

/**
 * 通用形态：读指定 env，坏值回退。
 * @param {string} envVar
 * @param {number} fallbackBytes
 * @returns {number}
 */
function resolveBodyLimitBytes(envVar, fallbackBytes) {
  const fallback = fallbackBytes > 0 ? fallbackBytes : DEFAULT_AI_BODY_LIMIT_BYTES;
  const parsed = parseLimit(process.env[envVar], fallback);
  return parsed > 0 ? parsed : fallback;
}

/**
 * AI 守护进程（aiManagementServer）那一个上限的具体入口。
 * env：KHY_AI_BODY_LIMIT_BYTES，默认 16 MB。
 * @returns {number}
 */
function resolveAiBodyLimitBytes() {
  return resolveBodyLimitBytes('KHY_AI_BODY_LIMIT_BYTES', DEFAULT_AI_BODY_LIMIT_BYTES);
}

module.exports = {
  DEFAULT_AI_BODY_LIMIT_BYTES,
  parseLimit,
  resolveBodyLimitBytes,
  resolveAiBodyLimitBytes,
};
