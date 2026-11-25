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

/** 复合模型串剥裸名（`api:pool:model` → `model`）；剥不动原样返回。 */
function _bare(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const m = s.match(/^api[:/][a-z0-9_-]+[:/](.+)$/i) || s.match(/^[a-z0-9_-]+[:/](.+)$/i);
  return m ? String(m[1]).trim() : s;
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
    const cascade = Array.isArray(f.cascade) ? f.cascade : [];
    // 真正发过请求的跳（virtualSkip 没出网）。
    const tried = cascade.filter((h) => h && typeof h === 'object' && String(h.decision) !== 'skip');
    if (tried.length === 0) return null;
    // 实际发出模型的跳：优先取首跳之后第一个带 model 的（那正是被换掉的那个），
    // 否则退首跳。判据与 routeFact.formatCascadeFailureNotice 同口径。
    const swapped = tried.slice(1).find((h) => _bare(h.model)) || null;
    const hop = swapped || tried[0];
    const actualModel = _bare(hop.model);
    const actualAdapter = String(hop.adapter || '').trim();
    if (!actualModel && !actualAdapter) return null;
    // 没有模型证据时不说「换了模型」——只可能猜，而猜错的页脚比没有页脚更糟。
    if (!actualModel) return null;
    // 与实际显示一致 → 没有 mismatch，不提示（成功回合照旧静默）。
    const shown = String((opts && opts.displayedModel) || '').trim();
    if (shown && shown.toLowerCase() === actualModel.toLowerCase()) return null;
    const where = actualAdapter ? `${actualAdapter}/` : '';
    // 换上来的是免费层模型时点明「免费层」：用户的付费钉选被一个免费默认值顶掉了，
    // 这与换成另一个付费模型的后续动作完全不同（前者是配额墙，后者大概率为 404）。
    const freeTag = require('../../services/gateway/routeFact').isFreeTierModel(actualModel)
      ? '（免费层）'
      : '';
    // 没有显示值（未钉选）时**整个省掉**「非 X」子句——写「非 所选模型」是病句，
    // 而页脚一行里病句比少半句更刺眼。
    const vsShown = shown ? `，非 ${shown}` : '';
    return {
      adapter: actualAdapter,
      model: actualModel,
      freeTier: !!freeTag,
      fullText: `⟲ 本轮实际打 ${where}${actualModel}${freeTag}${vsShown}`,
      // 短标记只保最关键的信息：哪个模型。宽度不够时由 footerWidthBudget 降级。
      shortMark: `⟲ ${actualModel}`,
    };
  } catch {
    return null;
  }
}

module.exports = { buildRouteMismatch };
