'use strict';

/**
 * pinnedRequestTriesFirst.js — 钉选通道在**请求路径**是否仍会被先试(T-002 实判投影)。
 *
 * 背景:getActiveAdapter()(展示路)在钉选通道不可用时静默落 Tier2/3 并打
 * pinnedSkipped 标记,页脚据此渲染「已自动回退」;但 generate()(请求路)仍把钉选通道排
 * orderedAdapters 第一位先试 —— 页脚宣称的回退并未在请求侧发生。本叶子把请求路径的
 * 准入实判投影成展示路可消费的布尔值,让页脚按实情渲染(同步回退 vs 仍先试死通道)。
 *
 * 判定口径对齐 aiGatewayGenerateMethod 级联循环的准入条件:
 *   - 入口未注册 / 未启用 → adapter_disabled virtualSkip → 请求不碰它(false);
 *   - entry.available === false → 「不可用,跳过」分支 → false;
 *   - 快速失败冷却在册(_getRecentFastFail 内存镜像)→ attempt 虚拟跳过 → false;
 *   - 其余情况(含状态读不到)→ 保守按「仍先试」—— 页脚必须如实说
 *     「请求仍会先试该通道」,不得宣称「已自动回退」。
 *
 * 纯判定:零 IO、零副作用、绝不抛。调用方负责只读已有状态,
 * 与 getActiveAdapter 同约束(绝不额外触发网络/进程探测)。
 *
 * @param {object} params
 * @param {Array}  params.adapters          网关 _adapters(entry 含 key/enabled/available)
 * @param {string} params.adapterKey        被跳过的钉选通道 key
 * @param {Function} [params.recentFastFail] (key) => 缓存失败项|null(通常传 _getRecentFastFail)
 * @returns {boolean} true = 请求路径仍会先试该通道
 */
function pinnedRequestTriesFirst({ adapters, adapterKey, recentFastFail }) {
  try {
    const entry = (Array.isArray(adapters) ? adapters : []).find(
      (a) => a && a.key === adapterKey
    );
    if (!entry || !entry.enabled) {
      return false;
    }
    if (entry.available === false) {
      return false;
    }
    if (typeof recentFastFail === 'function' && recentFastFail(adapterKey)) {
      return false;
    }
  } catch {
    /* 状态读不到 → 保守按「仍先试」 */
  }
  return true;
}

module.exports = { pinnedRequestTriesFirst };
