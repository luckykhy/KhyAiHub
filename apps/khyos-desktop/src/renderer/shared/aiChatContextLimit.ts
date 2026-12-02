// 上下文上限滑杆的纯逻辑（Composer 的上下文容量弹窗用）。
// 拆出组件文件的理由同 web 端 aiChatContextLimit.js：这些判定要在 node 环境
// 直测 —— Composer.tsx 带着 React 与浏览器全局，contract 测试挂不动它。
// 上限的天花板不在这份文件里写死：maxKnownContextWindow 由宿主从后端窗口真源
// （constants/modelContextWindows.js getMaxKnownContextWindow）取来随
// context.sizeResult 下发，前端只钳位、不假设「最长模型是多少」。

// 滑杆下限 = contextRouter 的硬地板默认值（KHY_CONTEXT_HARD_FLOOR，32768）。
// 再往下拖出的上限在后端预算解算里也保不住，不如不进滑杆。
export const CTX_LIMIT_SLIDER_MIN = 32768

export const CTX_LIMIT_STORAGE_KEY = 'khyos_ai_context_window_limit'

// 挂载恢复时只校验当下能校验的下界：有限整数且 ≥ 下限才采纳。
// 上界此刻校验不了 —— maxKnownContextWindow 是异步晚到的，复检在
// reconcileContextLimitWithMaxKnown，时机钉在它第一次非 0 到达。
export function parseStoredContextLimit(raw: unknown, min: number = CTX_LIMIT_SLIDER_MIN): number | null {
  const v = Number(raw)
  return Number.isFinite(v) && Number.isInteger(v) && v >= min ? v : null
}

// maxKnown 就绪后的上界复检（幂等，每次 context.sizeResult 都跑也无害）：
// - 持久化值超过新表 → 钳到 maxKnown 并回写。真源表可能缩水，不能让请求
//   带着越界值出门；钳回而不是丢弃是保住用户「我要顶格」的意图。
// - maxKnown 连下限都不到（退化）→ 整体丢弃回 null。此时滑杆本身不可用。
export function reconcileContextLimitWithMaxKnown(stored: number | null, maxKnown: unknown, min: number = CTX_LIMIT_SLIDER_MIN): number | null {
  if (stored == null) return null
  const ceiling = Number(maxKnown)
  if (!(Number.isFinite(ceiling) && ceiling > 0)) return stored
  if (ceiling < min) return null
  return stored > ceiling ? ceiling : stored
}

// 滑杆默认态（未手动设置）的展示值：thumb 停在当前实际分母钳进 [min, max] 的
// 位置，而不是最小刻度 —— 用户看到的是「现在的分母在哪」，拖一下从这里起算。
export function sliderDisplayLimit(autoLimit: number | null, currentWindow: unknown, maxKnown: unknown, min: number = CTX_LIMIT_SLIDER_MIN): number {
  if (autoLimit != null) return autoLimit
  const max = Number(maxKnown) > 0 ? Number(maxKnown) : min
  const v = Number(currentWindow)
  if (!Number.isFinite(v) || v <= 0) return min
  return Math.min(Math.max(v, min), max)
}

// 生效上限的真实语义（后端 _resolveContextBudget 同构：只降不升）：客户端上限
// 与当前模型窗口取小，模型真实窗口是硬顶 —— 拖到 1M 而模型 128K 时实际生效
// 128K，UI 必须把这个差如实说出去，不假装 1M 生效了。
export function effectiveContextLimit(clientLimit: number | null, modelWindow: unknown): number | null {
  const w = Number(modelWindow)
  if (clientLimit == null) return Number.isFinite(w) && w > 0 ? w : null
  if (!(Number.isFinite(w) && w > 0)) return clientLimit
  return Math.min(clientLimit, w)
}
