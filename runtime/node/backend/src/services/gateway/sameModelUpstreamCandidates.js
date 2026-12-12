'use strict';

/**
 * sameModelUpstreamCandidates — 纯叶子:同模型多上游的择优排序。
 *
 * 背景(2026-12-08):用户选定的模型不变，但可能有多张 ccSwitch 卡片(不同端点/密钥)
 * 都能提供同一个裸模型(实测 deepseek/deepseek-v4.1-flash 同时在 Command Code 与
 * opencode-zen)。此前 cardProtocolBridge 把路由钉死在一张卡上，主卡一坏整轮失败。
 * 本叶子只负责「把候选排成一条合理的尝试顺序」，不读盘、不联网、不改路由。
 *
 * 排序口径(稳定、可解释):
 *   1. 硬健康:账本报 broken/tripped 的候选排到最后(不删除 —— 全坏时仍要能试)；
 *   2. 无失败史优先:healthPenalty 越小越靠前(半衰期衰减，刚恢复的候选排在干净候选之后)；
 *   3. 延迟:成功往返 EWMA 越小越靠前；无样本按中性(Infinity)处理，不奖励也不惩罚；
 *   4. 用户当前卡:以上全并列时，请求原本指向的那张卡排第一(避免无谓换上游)。
 *
 * 契约(与全仓纯叶子一致):
 *   - 零 IO;健康/延迟数据由调用方注入 `healthOf` / `latencyOf`；
 *   - 确定性:同输入恒同输出(decorate-sort-undecorate 带原下标)；
 *   - 绝不抛:任何异常返回原序；
 *   - 门控 KHY_SAME_MODEL_MULTI_UPSTREAM 默认开;关 → rankCandidates 原样返回。
 */

const _FALSY = new Set(['0', 'false', 'off', 'no']);

const ENV_NAME = 'KHY_SAME_MODEL_MULTI_UPSTREAM';

/** 门控是否启用。flagRegistry 优先,失败再退本地 CANON 解析。绝不抛。 */
function isEnabled(env = process.env) {
  try {
    return require('../../flagRegistry').isFlagEnabled(ENV_NAME, env || process.env);
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env)[ENV_NAME];
    if (raw == null || raw === '') {
      return true;
    }
    return !_FALSY.has(String(raw).trim().toLowerCase());
  } catch {
    return true;
  }
}

/** 硬健康不可用(应排最后但保留)的状态。 */
const _UNAVAILABLE_STATUSES = new Set(['broken', 'tripped']);

function _numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * @param {Array<{poolId?:string, cardId?:string, endpoint?:string, model?:string}>} candidates
 * @param {object} [opts]
 * @param {(c:object) => 'ok'|'broken'|'tripped'|'probe-due'|'unknown-key'|''} [opts.statusOf]
 * @param {(c:object) => number} [opts.healthPenaltyOf] — 0..1，越大越差
 * @param {(c:object) => {emaMs:number|null}} [opts.latencyOf]
 * @param {string} [opts.preferPool] — 请求原本指向的池，全并列时排第一
 * @param {object} [opts.env]
 * @returns {Array} 排序后的新数组(原数组不被修改)
 */
function rankCandidates(candidates, opts = {}) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (list.length <= 1) {
    return list.slice();
  }
  try {
    if (!isEnabled(opts.env)) {
      return list.slice();
    }
    const statusOf = typeof opts.statusOf === 'function' ? opts.statusOf : () => '';
    const healthPenaltyOf =
      typeof opts.healthPenaltyOf === 'function' ? opts.healthPenaltyOf : () => 0;
    const latencyOf = typeof opts.latencyOf === 'function' ? opts.latencyOf : () => ({});
    const preferPool = String(opts.preferPool || '').trim();

    const decorated = list.map((candidate, index) => {
      const status = String(statusOf(candidate) || '').toLowerCase();
      const penalty = Math.max(0, Math.min(1, _numOr(healthPenaltyOf(candidate), 0)));
      const lat = latencyOf(candidate) || {};
      const ema = _numOr(lat.emaMs, null);
      const poolId = String(candidate && candidate.poolId ? candidate.poolId : '').trim();
      return {
        candidate,
        index,
        unavailable: _UNAVAILABLE_STATUSES.has(status) ? 1 : 0,
        penalty,
        latency: ema && ema > 0 ? ema : Infinity,
        preferred: preferPool && poolId === preferPool ? 0 : 1,
      };
    });

    decorated.sort((a, b) => {
      if (a.unavailable !== b.unavailable) {
        return a.unavailable - b.unavailable;
      }
      if (a.penalty !== b.penalty) {
        return a.penalty - b.penalty;
      }
      if (a.latency !== b.latency) {
        return a.latency - b.latency;
      }
      if (a.preferred !== b.preferred) {
        return a.preferred - b.preferred;
      }
      return a.index - b.index;
    });
    return decorated.map((item) => item.candidate);
  } catch {
    return list.slice();
  }
}

/** 自描述(给工具 / CLI / 文档用)。 */
function describeSameModelUpstreamCandidates() {
  return {
    gate: ENV_NAME,
    defaultOn: true,
    summary:
      '同模型多上游择优排序(纯逻辑):硬健康坏者垫底但保留;无失败史优先;成功延迟 EWMA 低者优先;' +
      '全并列时用户当前池排第一。零 IO、确定性、绝不抛;门关返回原序。',
  };
}

module.exports = {
  ENV_NAME,
  isEnabled,
  rankCandidates,
  describeSameModelUpstreamCandidates,
};
