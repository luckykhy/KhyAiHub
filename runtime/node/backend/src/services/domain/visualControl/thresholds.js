/**
 * thresholds.js — 视觉闭环阈值的单一真源（T-V3）。
 *
 * 纯叶子：零 IO、确定性、绝不抛。历史上同一组魔数在四个文件各写一份
 * （computerUseAgent:49-50、stateDetector:322-323、elementModel:255、
 * safetyGate:28），换分辨率/换模型后无法判断是否退化（DESIGN-MATH-010 G-2/G-3）。
 * 现在全部从这里读；新增 opt-in env 旋钮只改值不改行为：
 *   KHY_VISUAL_CHANGE_BITS   dHash 汉明距离阈值（默认 3）
 *   KHY_VISUAL_CHANGE_LUMA   亮度网格平均绝对差阈值（默认 2.0）
 *   KHY_VISUAL_IOU           元素去重 IoU 阈值（默认 0.85）
 *   KHY_DESKTOP_MAX_ACTUATIONS  已由 safetyGate 读取；默认值也走这里
 */

'use strict';

const DEFAULTS = Object.freeze({
  screenChangeBits: 3,
  screenChangeLuma: 2.0,
  iouDedup: 0.85,
  safetyBudget: 500,
  stuckStreak: 2,
});

function _num(env, key, fallback, min, max) {
  const raw = (env || process.env || {})[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  if (n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function screenChangeBits(env) {
  return _num(env, 'KHY_VISUAL_CHANGE_BITS', DEFAULTS.screenChangeBits, 1, 64);
}

function screenChangeLuma(env) {
  return _num(env, 'KHY_VISUAL_CHANGE_LUMA', DEFAULTS.screenChangeLuma, 0.1, 255);
}

function iouDedup(env) {
  return _num(env, 'KHY_VISUAL_IOU', DEFAULTS.iouDedup, 0.1, 1);
}

function safetyBudget(env) {
  return _num(env, 'KHY_DESKTOP_MAX_ACTUATIONS', DEFAULTS.safetyBudget, 1, 100000);
}

function stuckStreak() {
  return DEFAULTS.stuckStreak;
}

/** 当前生效的全量读数（供目录/测试核对）。 */
function snapshot(env) {
  return {
    screenChangeBits: screenChangeBits(env),
    screenChangeLuma: screenChangeLuma(env),
    iouDedup: iouDedup(env),
    safetyBudget: safetyBudget(env),
    stuckStreak: stuckStreak(),
  };
}

module.exports = {
  DEFAULTS,
  screenChangeBits,
  screenChangeLuma,
  iouDedup,
  safetyBudget,
  stuckStreak,
  snapshot,
};
