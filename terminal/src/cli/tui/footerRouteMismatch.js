'use strict';

/**
 * footerRouteMismatch.js — 页脚「本轮实际没用你选的那个」提示（纯叶子）。
 *
 * 背景（2026-11-25 用户实测）：页脚显示 `step-5-preview(claude 桥)`，请求却实际打在
 * `mimo-v2.6-flash-free` 上。根因是页脚模型名**只从偏好链投影**
 * （refreshFooter → getActiveAdapter() → GATEWAY_PREFERRED_ADAPTER/_MODEL），
 * 从来不用回合结果回写；而级联在跨适配器那一跳会**故意丢掉**只属于首选通道的模型名
 * （cascadeModelScope.shouldCarryPreferredModel），由目标池用自己的默认模型补位
 * （apiAdapter 的 defaultModelForPoolProvider）——这件事只活在适配器内部。
 *
 * 与 pinnedSkip 段的分工：那段讲「钉选的**通道**不可用」（状态面，通道死时才亮）；
 * 本段讲「通道活着、但这**一轮**实际发了别的模型」（回合面，失败/降级时亮）。
 * 两者都可能同时成立，故本段独立成段，不抢 pinnedSkip 的文案。
 *
 * 契约：纯函数、零 IO、不读 env、绝不抛。入参畸形 → null（调用方据此不渲该段，
 * 逐字节回退今日页脚）。
 */

/** 复合模型串剥裸名（`api:pool:vendor/model` → `model`）；剥不动原样返回。 */
function _bare(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const api = s.match(/^api[:/]([a-z0-9_-]+)[:/](.+)$/i);
  if (api) {
    s = String(api[2]).trim();
  } else {
    const colon = s.match(/^([a-z0-9_-]+):(.+)$/i);
    // 只剥池前缀：余段必须带 / 或 :（如 commandcode:deepseek/...），
    // 避免把模型自带后缀 `glyph-cluster:free` 的前半段当池名剥掉。
    if (colon && /[:/]/.test(colon[2])) s = String(colon[2]).trim();
  }
  const slash = s.indexOf('/');
  if (slash > 0 && slash < s.length - 1) s = s.slice(slash + 1);
  return s;
}

function _buildMismatch(actualAdapter, actualModel, displayedRaw) {
  if (!actualModel) return null;
  const rawShown = String(displayedRaw == null ? '' : displayedRaw).trim();
  const isAuto = rawShown.toLowerCase() === 'auto';
  // auto 是模式名（允许自动切换），不写「非 auto」；但仍展示本轮实际模型。
  const shown = isAuto ? '' : _bare(rawShown) || rawShown;
  if (shown && shown.toLowerCase() === actualModel.toLowerCase()) return null;
  const where = actualAdapter ? `${actualAdapter}/` : '';
  let freeTag = '';
  try {
    freeTag = require('../../../../core/runtime/node/backend/src/services/gateway/routeFact').isFreeTierModel(actualModel)
      ? '（免费层）'
      : '';
  } catch {
    freeTag = '';
  }
  const vsShown = shown ? `，非 ${shown}` : '';
  return {
    adapter: actualAdapter,
    model: actualModel,
    freeTier: !!freeTag,
    fullText: `⟲ 本轮实际打 ${where}${actualModel}${freeTag}${vsShown}`,
    shortMark: `⟲ ${actualModel}`,
  };
}

/**
 * 从上一回合的路由事实推导页脚提示段。
 *
 * @param {object|null} fact routeFact.buildRouteFact 的产物
 * @param {object} [opts]
 * @param {string} [opts.displayedModel] 页脚当前显示的模型名（偏好链投影值）
 * @returns {{fullText:string, shortMark:string, adapter:string, model:string}|null}
 *          无需提示 → null
 */
function buildRouteMismatch(fact, opts = {}) {
  try {
    const f = fact && typeof fact === 'object' ? fact : null;
    if (!f) return null;
    const shownRaw = String((opts && opts.displayedModel) || '').trim();
    // 成功回合以 served 为准（实际应答模型唯一真源）；旧 heuristic 只看前几跳的
    // attempts，会在兜底成功时误把失败的偏好模型当成「实际打的模型」。
    const served = f.served && typeof f.served === 'object' ? f.served : null;
    if (String(f.outcome || '') === 'ok' && served) {
      const servedModel = _bare(served.model);
      if (servedModel) {
        return _buildMismatch(String(served.adapter || '').trim(), servedModel, shownRaw);
      }
    }
    const cascade = Array.isArray(f.cascade) ? f.cascade : [];
    // 真正发过请求的跳（virtualSkip 没出网）。
    const tried = cascade.filter((h) => h && typeof h === 'object' && String(h.decision) !== 'skip');
    if (tried.length === 0) return null;
    const swapped = tried.slice(1).find((h) => _bare(h.model)) || null;
    const hop = swapped || tried[0];
    const actualModel = _bare(hop.model);
    if (!actualModel) return null;
    return _buildMismatch(String(hop.adapter || '').trim(), actualModel, shownRaw);
  } catch {
    return null;
  }
}

module.exports = { buildRouteMismatch };
