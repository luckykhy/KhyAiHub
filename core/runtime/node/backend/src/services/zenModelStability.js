'use strict';

/**
 * zenModelStability — Zen 免费模型的「抖动评分」账本。
 *
 * 为什么需要（用户实测 2026-10-09，存证 works/data/khy/feedback/upstream-truth-label-20261009/）：
 *   step-5-preview-free 在同一天里 429「Endpoint is unavailable」与 200 交替出现，
 *   而 mimo-v2.6-flash-free 稳定。用户**选之前**对这件事零知情——选中了才知道抖。
 *   废弃账本（zenRetiredModels）管的是「永久没了」，抖动是另一回事：不能因 429 就
 *   把模型藏起来，但应该把「近期失败率」端到选型面上。
 *
 * 落盘：<dataHome>/zen_model_stability.json，形态
 *   { "<modelId>": { "outcomes": [ { ok: true|false, at: <ms> }, … ] } }
 *   每模型只留最近 MAX_OUTCOMES 条（滚动窗口），账本不无限增长。
 *
 * 冷启动无样本 → classify 返回 null，列表不打标、不误报。
 * 零成本换来的收益：只增一条同步小 JSON 写盘，fail-soft（写失败不影响调用）。
 */

const fs = require('fs');
const path = require('path');

const { getDataHome, getLegacyDataHome } = require('../utils/dataHome');
// 「免费额度用尽」词族的单一真源在 upstreamTruthLabel（展示层与判级层共用同一家），
// 不在此处重打正则——两处「几乎一样」的字面量就是漂移的开始。
// 层级合法：两者同在 src/services（D1），fallbackEligibilityPolicy 已这么 require 过。
const { isQuotaExhaustedMessage } = require('./gateway/upstreamTruthLabel');

const _OFF = new Set(['0', 'false', 'off', 'no']);

/** 门控 KHY_ZEN_MODEL_STABILITY：默认开；0/false/off/no → 关（读写全停）。 */
function isEnabled(env = process.env) {
  const v = String((env && env.KHY_ZEN_MODEL_STABILITY) || '')
    .trim()
    .toLowerCase();
  return !_OFF.has(v);
}

/** 每模型滚动窗口大小：只看最近 N 次调用结果。 */
const MAX_OUTCOMES = 30;

/** 观测窗口：窗口外的样本不参与判级。 */
const WINDOW_MS = 24 * 60 * 60 * 1000;

/** 判级的样本下限：低于它一律 insufficient（不打标），宁可无标记不误报。 */
const MIN_SAMPLES = 5;

/** 抖动阈值：窗口内失败率 ≥ 它判 flappy。 */
const FLAPPY_FAIL_RATE = 0.3;

/**
 * 「免费额度用尽」判级门控 KHY_ZEN_QUOTA_WALL（默认开）。
 *
 * 为什么单独一个门，而不复用 KHY_ZEN_MODEL_STABILITY：后者是**整个账本**的主门
 * （读写全停），复用它会顺带关掉记账；也不复用 KHY_UPSTREAM_QUOTA_TRUTH——那个管的是
 * upstreamTruthLabel 的展示规则表，语义比「额度用尽」宽（还含缺 Key / 免费层指纹 /
 * 模型不支持）。本仓惯例是「一个行为变更一个可回退门」。
 *
 * 形状照 upstreamTruthLabel 的 _ruleGateEnabled：flagRegistry 优先（集中真源），
 * 不可用则退本地 CANON 四词判定。绝不抛。
 */
function _quotaWallEnabled(env = process.env) {
  try {
    const reg = require('../utils/flagRegistry');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(env) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_ZEN_QUOTA_WALL', env);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const v = String((env && env.KHY_ZEN_QUOTA_WALL) ?? '')
    .trim()
    .toLowerCase();
  return !_OFF.has(v);
}

let _cache = null;
let _cacheMtimeMs = -1;
let _outcomeVersion = 0;

/** Monotonic local revision; cross-process changes are covered by the consumer TTL. */
function getOutcomeVersion() {
  return _outcomeVersion;
}

function _file() {
  const override = process.env.KHY_ZEN_STABILITY_FILE;
  if (override && String(override).trim()) {
    return String(override).trim();
  }
  try {
    return path.join(getDataHome(), 'zen_model_stability.json');
  } catch {
    return path.join(getLegacyDataHome(), 'zen_model_stability.json');
  }
}

function _norm(id) {
  return String(id == null ? '' : id).trim().toLowerCase();
}

/** 读账本带 mtime 复查（多进程共写，纯内存缓存会让别的进程的记录不可见）。 */
function _read() {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(_file()).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  if (_cache && _cacheMtimeMs === mtimeMs) {
    return _cache;
  }
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(_file(), 'utf8'));
  } catch {
    parsed = {};
  }
  _cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  _cacheMtimeMs = mtimeMs;
  return _cache;
}

function _write(state) {
  _cache = state;
  _cacheMtimeMs = 0;
  try {
    const file = _file();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmp, file);
  } catch {
    /* 记不上账只意味着少一个样本，不值得让调用失败 */
  }
}

function _pruneOutcomes(outcomes, now) {
  return outcomes
    .filter((o) => o && Number(o.at || 0) > 0 && now - Number(o.at) <= WINDOW_MS)
    .slice(-MAX_OUTCOMES);
}

/**
 * 记一次调用结果。
 *
 * ok=false 时的 meta 分两类，别混：
 *   · errorType / statusCode —— **只进 detail 字段**，供排障时看，不参与判级。
 *   · errorMsg / quotaResetAt —— **参与判级**（'exhausted' 档），因为「免费额度用尽」
 *     与「真抖动」是两件不同的事，只看 ok/at 分不开（2026-11-25 实测：mimo 18/18
 *     全失败是配额墙，却被报成「近期失败 18/18（抖动）」，还把用户引去换一个
 *     共享同一份额度的 *-free 模型）。
 *
 * ⚠ 刻意**不分门控**存 errorMsg/quotaResetAt：门关时无人读它们，用户可见行为逐字节
 * 回到今日；而不分门控意味着将来把门打开时，**已有账本立刻重新判级**，不必再等一堵
 * 17 小时的墙。若严格「字节等价」就连存储一起 gate 掉，但那次修复在墙解除前是惰性的。
 *
 * @param {string} modelId
 * @param {boolean} ok
 * @param {object} [opts] { env, errorType, statusCode, errorMsg, quotaResetAt }
 */
function recordOutcome(modelId, ok, opts = {}) {
  try {
    if (!isEnabled(opts.env)) {
      return;
    }
    const key = _norm(modelId);
    if (!key) {
      return;
    }
    const state = _read();
    const rec = state[key] && Array.isArray(state[key].outcomes) ? state[key] : { outcomes: [] };
    rec.outcomes.push({ ok: !!ok, at: Date.now() });
    // 先推再剪（不是先剪再推）：保证落盘条数封顶在 MAX_OUTCOMES，窗口不越界。
    rec.outcomes = _pruneOutcomes(rec.outcomes, Date.now());
    if (!ok && opts.errorType) {
      rec.lastErrorType = String(opts.errorType).slice(0, 60);
    }
    if (!ok && Number(opts.statusCode) > 0) {
      rec.lastStatusCode = Number(opts.statusCode);
    }
    // 配额墙证据：成功即清空，免得恢复后的模型背着上一堵墙过日子。
    if (!ok && opts.errorMsg) {
      rec.lastErrorMsg = String(opts.errorMsg).slice(0, 200);
    }
    if (!ok && Number(opts.quotaResetAt) > 0) {
      rec.lastQuotaResetAt = Number(opts.quotaResetAt);
    }
    if (ok) {
      delete rec.lastErrorMsg;
      delete rec.lastQuotaResetAt;
    }
    state[key] = rec;
    _write(state);
    _outcomeVersion += 1;
  } catch {
    /* fail-soft */
  }
}

/**
 * 该模型的近期稳定度。样本不足 / 门关 → null（调用方不打标）。
 *
 * 三档，判据是「不同」的而不是「同一个数的大小」：
 *   · exhausted —— 窗口内**全失败**且末次失败带免费额度语义。这是**配额墙**
 *     （按出口 IP 计，retry-after 常以小时计），重试无用，必须与抖动分开说。
 *   · flappy    —— 失败率 ≥ 30%。真抖动（同日 429/200 交替），等一下可能自愈。
 *   · stable    —— 其余。
 *
 * exhausted 必须排在 flappy 之前：配额墙的失败率恰好是 1.0，先判 flappy 就永远
 * 走不到 exhausted，截图里那句「近期失败 18/18（抖动）」正是这么来的。
 *
 * @param {string} modelId
 * @param {object} [opts] { env }
 * @returns {{tier:'stable'|'flappy'|'exhausted', label:string, failRate:number,
 *            samples:number, quotaResetAt?:number}|null}
 */
function classify(modelId, opts = {}) {
  try {
    if (!isEnabled(opts.env)) {
      return null;
    }
    const key = _norm(modelId);
    if (!key) {
      return null;
    }
    const rec = _read()[key];
    if (!rec || !Array.isArray(rec.outcomes)) {
      return null;
    }
    const now = Date.now();
    const outcomes = _pruneOutcomes(rec.outcomes, now);
    if (outcomes.length < MIN_SAMPLES) {
      return null;
    }
    const fails = outcomes.filter((o) => !o.ok).length;
    const failRate = fails / outcomes.length;

    // ── 配额墙档 ───────────────────────────────────────────────────────────
    // 判据用**记录级** errorMsg 而非逐样本元数据，是严谨的：窗内任一成功即被下面的
    // 全失败合取否掉；而末次失败若已出窗，则窗内不可能全失败。两者不可能互相矛盾。
    // 反过来只按 statusCode===429 判是**错的**——真抖动也是 429（2026-10-09 实测
    // step-5-preview-free 同日 429/200 交替），会把可自愈的抖动误报成配额墙。
    if (
      fails === outcomes.length &&
      _quotaWallEnabled(opts.env) &&
      isQuotaExhaustedMessage(rec.lastErrorMsg)
    ) {
      const resetAt = Number(rec.lastQuotaResetAt) > 0 ? Number(rec.lastQuotaResetAt) : 0;
      // ETA 只在还没到时才说；已过期就整个省掉子句，绝不印「约 -3 小时后恢复」。
      const etaText =
        resetAt > now ? `，约 ${Math.max(1, Math.round((resetAt - now) / 3600000))} 小时后恢复` : '';
      return {
        tier: 'exhausted',
        label: `免费额度已用尽（${fails}/${outcomes.length} 次全失败${etaText}）`,
        failRate,
        samples: outcomes.length,
        quotaResetAt: resetAt,
      };
    }

    if (failRate >= FLAPPY_FAIL_RATE) {
      return {
        tier: 'flappy',
        label: `近期失败 ${fails}/${outcomes.length}（抖动）`,
        failRate,
        samples: outcomes.length,
      };
    }
    return {
      tier: 'stable',
      label: `近期 ${outcomes.length} 次稳定`,
      failRate,
      samples: outcomes.length,
    };
  } catch {
    return null;
  }
}

/**
 * 从账本里挑一个当前最稳的替代模型（排除 excludeId）：先筛 stable，再按样本多、
 * 失败率低排序取第一。无可判级项 / 门关 → null（调用方不给替代建议，不硬塞）。
 *
 * `d.tier !== 'exhausted'` 这一句**不是修复**：exhausted 的 failRate 恒为 1，
 * 本来就不可能是 stable，加不加都已被排除。它只是把「不推荐配额墙模型」这条不变量
 * 钉在代码里——将来若加「恢复中」之类中间档，这条合取就是防止墙模型被推荐出去的那道闸。
 *
 * @param {string} excludeId
 * @param {object} [opts] { env }
 * @returns {string|null}
 */
function suggestStableAlternative(excludeId, opts = {}) {
  try {
    if (!isEnabled(opts.env)) {
      return null;
    }
    const skip = _norm(excludeId);
    const state = _read();
    const cands = [];
    for (const [id, rec] of Object.entries(state)) {
      if (id === skip || !rec || !Array.isArray(rec.outcomes)) {
        continue;
      }
      const d = classify(id, opts);
      if (d && d.tier === 'stable' && d.tier !== 'exhausted') {
        cands.push({ id, samples: d.samples, failRate: d.failRate });
      }
    }
    if (cands.length === 0) {
      return null;
    }
    cands.sort((a, b) => b.samples - a.samples || a.failRate - b.failRate);
    return cands[0].id;
  } catch {
    return null;
  }
}

/** 清空内存态（落盘文件不动）。测试与人工复位用。 */
function _reset() {
  _cache = null;
  _cacheMtimeMs = -1;
  _outcomeVersion += 1;
}

module.exports = {
  MAX_OUTCOMES,
  WINDOW_MS,
  MIN_SAMPLES,
  FLAPPY_FAIL_RATE,
  isEnabled,
  recordOutcome,
  getOutcomeVersion,
  classify,
  suggestStableAlternative,
  _file,
  _reset,
};
