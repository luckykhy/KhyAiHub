// 上下文上限滑杆的纯逻辑（AIChat.vue 的 ctx-usage-panel 用）。
// 抽出来是因为这些判定要在 node 环境直测 —— AIChat.vue 本体带着 element-plus
// 与浏览器全局，vitest 的 node environment 挂不动它（同 aiChatEventUtils 的拆分理由）。
// 上限的天花板不在这份文件里写死：maxKnownContextWindow 由后端按已知模型窗口
// 目录算好随 context-stats 信封下发，前端只钳位、不假设「最长模型是多少」。

// 滑杆下限 = contextRouter 的硬地板默认值（KHY_CONTEXT_HARD_FLOOR，32768）。
// 再往下拖出的上限在后端预算解算里也保不住，不如不进滑杆。
export const CTX_LIMIT_SLIDER_MIN = 32768;

export const CTX_LIMIT_STORAGE_KEY = 'khy_ai_context_window_limit';

// 挂载恢复时只校验当下能校验的下界：有限整数且 ≥ 下限才采纳。
// 上界此刻校验不了 —— maxKnownContextWindow 是异步晚到的，复检在
// reconcileContextLimitWithMaxKnown，时机钉在它第一次非 0 到达。
export function parseStoredContextLimit(raw, min = CTX_LIMIT_SLIDER_MIN) {
  const v = Number(raw);
  return Number.isFinite(v) && Number.isInteger(v) && v >= min ? v : null;
}

// maxKnown 就绪后的上界复检（幂等，每次 context-stats 响应都跑也无害）：
// - 持久化值超过新表 → 钳到 maxKnown 并回写。真源表可能缩水，不能让请求
//   带着越界值出门；钳回而不是丢弃是保住用户「我要顶格」的意图。
// - maxKnown 连下限都不到（退化）→ 整体丢弃回 null。此时滑杆本身不可用。
export function reconcileContextLimitWithMaxKnown(stored, maxKnown, min = CTX_LIMIT_SLIDER_MIN) {
  if (stored == null) return null;
  if (!(Number(maxKnown) > 0)) return stored;
  if (maxKnown < min) return null;
  return stored > maxKnown ? maxKnown : stored;
}

// 滑杆默认态（未手动设置）的展示值：thumb 停在当前实际分母钳进 [min, max] 的
// 位置，而不是最小刻度 —— 用户看到的是「现在的分母在哪」，拖一下从这里起算。
export function sliderDisplayLimit(autoLimit, currentWindow, maxKnown, min = CTX_LIMIT_SLIDER_MIN) {
  if (autoLimit != null) return autoLimit;
  const max = Number(maxKnown) > 0 ? maxKnown : min;
  const v = Number(currentWindow);
  if (!Number.isFinite(v) || v <= 0) return min;
  return Math.min(Math.max(v, min), max);
}
