'use strict';

/**
 * unavailableCooldownScope — 纯叶子:把 `unavailable` 的 fast-fail 冷却从「按通道(adapter)」
 * 收窄为「按池(pool)」。
 *
 * 背景(用户实测,桌面端 2026-12-05 09:59):另一条请求在 api 通道上把某个密钥池试败,
 * 上游回 404(request_scheme_not_found,该池的 key 无权访问那个方案),错误文本不命中
 * model_not_found 词族,被状态码兜底归成 `unavailable`,冷却于是写到整条 `api` 通道键。
 * 紧接着用户钉选的请求(`api:<健康池>:<模型>`,strict 不回退)进池循环第一件事就是
 * inspectCachedFastFail('api') → 命中这条冷却 → virtualSkip → 零次上游请求,被报成
 * 「被钉选的通道不存在或未启用」。把「某个池的方案不可用」当成「整条 api 通道不可用」
 * 来冷却,是健康池被连坐的根因。
 *
 * 契约(与 serverErrorCooldownScope / modelNotFoundCooldownScope 一致):
 *   - 零 IO(只读 env 门控;不碰 fs / 网络 / 子进程 / 时钟 / 随机)。
 *   - 确定性:同输入恒同输出(纯字符串比较)。
 *   - 绝不抛:任何异常路径返回 false(尊重今日冷却,逐字节回退)。
 *   - 门控默认开;关 / 熔断已开 / 任一侧归不出池段 → false。归不出池段时不退化成
 *     按整串比较:`unavailable` 不带模型语义,裸名不同不代表端点不同。
 */

const _FALSY = new Set(['0', 'false', 'off', 'no']); // CANON off-words

function _gateOn(env, name) {
  try {
    return require('../flagRegistry').isFlagEnabled(name, env || process.env);
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env)[name];
    const v = String(raw === undefined || raw === null ? 'true' : raw)
      .trim()
      .toLowerCase();
    return !_FALSY.has(v);
  } catch {
    return true;
  }
}

/** 门控 KHY_UNAVAILABLE_COOLDOWN_PER_POOL(冷却按池放行)是否启用。绝不抛。 */
function isEnabled(env = process.env) {
  return _gateOn(env, 'KHY_UNAVAILABLE_COOLDOWN_PER_POOL');
}

function _norm(s) {
  return String(s == null ? '' : s)
    .trim()
    .toLowerCase();
}

/**
 * 从模型串提取池段。三段式 `<adapter>:<pool>:<model>` → 池段;两段式 `<pool>:<model>`
 * → 首段;裸名 → ''(无法归池)。纯字符串解析,不读注册表,绝不抛。
 * @param {*} model
 * @returns {string} 归一化池段,提取不出返回 ''
 */
function extractPoolSegment(model) {
  try {
    const m = _norm(model);
    if (!m) {
      return '';
    }
    const parts = m.split(':');
    if (parts.length >= 3) {
      return parts[1].trim();
    }
    if (parts.length === 2) {
      return parts[0].trim();
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 是否应对**当前请求的池**放行一条已缓存的 unavailable 冷却。
 *
 * true 的充要条件(全部满足):门开 + 缓存项确为 unavailable + 未开熔断 +
 * 当前尝试与缓存记录的模型串**都**归得出池段 + 两个池段**不相等**。
 * 任何一项不满足 → false(尊重今日冷却,逐字节回退)。
 *
 * @param {object} [opts]
 * @param {object} [opts.cached]        _getRecentFastFail 返回的缓存失败项(含 errorType / model / circuitOpen)
 * @param {*}      [opts.currentModel]  当前这次尝试实际要送出的模型串
 * @param {object} [opts.env]
 * @returns {boolean} true → 放行(视为未冷却,继续真实尝试)
 */
function shouldBypassUnavailableCooldown(opts = {}) {
  try {
    if (!isEnabled(opts && opts.env)) {
      return false;
    }
    const cached = opts && opts.cached;
    if (!cached) {
      return false;
    }
    if (_norm(cached.errorType) !== 'unavailable') {
      return false;
    }
    if (cached.circuitOpen === true) {
      return false;
    } // 熔断已开 → 保守,尊重冷却
    const curPool = extractPoolSegment(opts.currentModel);
    const cachedPool = extractPoolSegment(cached.model);
    if (!curPool || !cachedPool) {
      return false;
    } // 任一侧归不出池 → 保守,不拿裸名差异冒充端点差异
    return curPool !== cachedPool;
  } catch {
    return false;
  }
}

/** 自描述(给工具 / CLI / 文档 / 提示词用)。 */
function describeUnavailableCooldownScope() {
  return {
    gates: ['KHY_UNAVAILABLE_COOLDOWN_PER_POOL'],
    defaultOn: true,
    summary:
      'unavailable 的 fast-fail 冷却从「按通道」收窄为「按池」:当前请求的池段与造成失败的' +
      '池段不同 → 放行做真实尝试,健康池不再被别的池的失败连坐;同池仍尊重冷却。' +
      '门控关 / 熔断已开 / 任一侧归不出池段 → 逐字节回退今日行为。',
  };
}

module.exports = {
  isEnabled,
  extractPoolSegment,
  shouldBypassUnavailableCooldown,
  describeUnavailableCooldownScope,
};
