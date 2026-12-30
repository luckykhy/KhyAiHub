'use strict';

/**
 * 页脚/横幅该显示哪个「模型」——只回答一件事：Auto 意图有没有被 getActiveAdapter()
 * 解析出的具体通道覆盖掉。
 *
 * 背景：`GATEWAY_PREFERRED_ADAPTER=auto` 是用户显式选的「自动选型」，但
 * getActiveAdapter() 是**状态展示**函数：它会按 lastVerified / 默认可用通道解析出一个
 * 具体 adapter（auto 不是真实通道，不能拿去生成）。调用方若直接取 `activeModel`，
 * 页脚就把「Auto」显示成上一次成功的某个模型 —— 用户下次启动看到的是另一个模型名，
 * 以为选择被改掉了，实际偏好仍是 auto。
 *
 * 纯叶子：零 IO、确定性、绝不抛。Auto 判定不在这里重做 —— 由调用方用
 * autoModelSelect.isAutoSelection()（唯一真源）算好 `autoIntent` 传进来，本叶子只做
 * 「意图优先于解析结果」的取舍。
 *
 * @param {{activeModel?: string, preferredModel?: string, autoIntent?: boolean}} [input]
 * @returns {string} 'auto' 或具体模型名；全空时仍是 'auto'（与历史兜底一致）
 */
function resolveFooterModel(input = {}) {
  if (input && input.autoIntent === true) {
    return 'auto';
  }
  const active = typeof input?.activeModel === 'string' ? input.activeModel.trim() : '';
  if (active) {
    return active;
  }
  const preferred = typeof input?.preferredModel === 'string' ? input.preferredModel.trim() : '';
  return preferred || 'auto';
}

/**
 * 本页「真实使用什么模型就显示什么」：上一回合成功（served 有值）且当前仍
 * 选中同一模型/auto 时，模型显示位改用实际应答模型；换选后/失败回合返回 ''，
 * 由调用方退回偏好链（避免把上一轮旧模型挂到新选择上）。
 */
function resolveServedModel(input = {}) {
  try {
    const f = input.fact && typeof input.fact === 'object' ? input.fact : null;
    if (!f || String(f.outcome || '') !== 'ok') return '';
    const served = f.served && typeof f.served === 'object' ? f.served : null;
    const servedModel = typeof (served && served.model) === 'string' ? served.model.trim() : '';
    if (!servedModel) return '';
    const requested = f.requested && typeof f.requested === 'object' ? f.requested : null;
    const reqModel = typeof (requested && requested.model) === 'string' ? requested.model.trim() : '';
    const reqAdapter = typeof (requested && requested.adapter) === 'string' ? requested.adapter.trim() : '';
    if (input.autoIntent === true) {
      const reqIsAuto =
        !reqModel ||
        reqModel.toLowerCase() === 'auto' ||
        !reqAdapter ||
        reqAdapter.toLowerCase() === 'auto';
      return reqIsAuto ? servedModel : '';
    }
    const prefModel = typeof input.preferredModel === 'string' ? input.preferredModel.trim() : '';
    const prefAdapter = typeof input.preferredAdapter === 'string' ? input.preferredAdapter.trim() : '';
    if (reqModel && prefModel && reqModel.toLowerCase() !== prefModel.toLowerCase()) return '';
    if (reqAdapter && prefAdapter && reqAdapter.toLowerCase() !== prefAdapter.toLowerCase()) return '';
    return prefModel && reqModel ? servedModel : '';
  } catch {
    return '';
  }
}

module.exports = { resolveFooterModel, resolveServedModel };
