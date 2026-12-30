// khy-canary: Khy-20261102-325-4V24DKNZ
// 骨架屏 —— 全仓第一个骨架组件。
//
// 之前加载态只有两套：一句灰字（"加载中…"）或整页空态闪烁。两者都读作
// 「没内容」，而不是「正在来」。骨架把版面先摆出来，内容到位后原地替换，
// 用户的视线不会跳。
//
// 用 Tailwind 内建的 animate-pulse 而非自写 shimmer：全局的
// prefers-reduced-motion 降级（theme/globals.css）会自动把它压成静止灰块，
// 不用在这里再判一次偏好。
//
// 2026-12-11：在 pulse 之上叠一道横向微光（.khy-skeleton-shimmer）。纯呼吸
// 灰块在长列表里读起来像「卡住了」；微光给出「正在来」的方向感，且同样受
// prefers-reduced-motion 降级（动画只播一次即停）。

interface SkeletonProps {
  className?: string
}

export function Skeleton({ className = '' }: SkeletonProps) {
  return (
    <div className={`relative overflow-hidden animate-pulse rounded-md bg-foreground/10 ${className}`} aria-hidden="true">
      <span className="khy-skeleton-shimmer" />
    </div>
  )
}

/** 文本段：若干行灰条，最后一行短一截（真实段落的收尾通常是半行）。 */
export function SkeletonLines({ lines = 3, className = '' }: SkeletonProps & { lines?: number }) {
  return (
    <div className={`space-y-2 ${className}`}>
      {Array.from({ length: lines }).map((_, i) => (
        <Skeleton key={`skeleton-line-${i}`} className={i === lines - 1 ? 'w-2/3' : 'w-full'} />
      ))}
    </div>
  )
}

/**
 * 消息泡骨架：头部行（提示符位 + 名称 + 时间）+ 三行正文。
 * 尺寸对齐 MessageBubble 的真实结构（px-5 / 头部 gap-3 mb-3 / 正文 pl-10），
 * 真实消息到位时版面不跳。
 */
export function SkeletonBubble({ className = '' }: SkeletonProps) {
  return (
    <div className={`px-5 py-4 ${className}`}>
      <div className="flex items-center gap-3 mb-3">
        <Skeleton className="h-3.5 w-3.5 rounded-sm" />
        <Skeleton className="h-3.5 w-16" />
        <Skeleton className="h-3 w-12" />
      </div>
      <div className="pl-10">
        <SkeletonLines lines={3} />
      </div>
    </div>
  )
}

/**
 * 列表行骨架：左侧头像/图标位 + 两行文字。
 * 用于模型、密钥、插件、会话等「形状已知」的列表首屏。
 */
export function SkeletonRow({ className = '' }: SkeletonProps) {
  return (
    <div className={`flex items-center gap-3 px-4 py-3 ${className}`}>
      <Skeleton className="h-8 w-8 rounded-lg shrink-0" />
      <div className="min-w-0 flex-1 space-y-2">
        <Skeleton className="h-3.5 w-2/5" />
        <Skeleton className="h-3 w-3/5" />
      </div>
      <Skeleton className="h-7 w-16 rounded-lg shrink-0" />
    </div>
  )
}

/** 多行列表骨架：行数按首屏可见量给，避免加载完成时版面高度跳变。 */
export function SkeletonList({ rows = 4, className = '' }: SkeletonProps & { rows?: number }) {
  return (
    <div className={`rounded-xl border border-card-border bg-card divide-y divide-card-border overflow-hidden ${className}`} aria-hidden="true">
      {Array.from({ length: rows }).map((_, i) => (
        <SkeletonRow key={`skeleton-row-${i}`} />
      ))}
    </div>
  )
}

/** 卡片骨架：标题 + 三行说明 + 底部动作位（设置页 / 插件市场 / 保险库）。 */
export function SkeletonCard({ className = '' }: SkeletonProps) {
  return (
    <div className={`rounded-xl border border-card-border bg-card p-4 ${className}`} aria-hidden="true">
      <div className="flex items-center gap-3">
        <Skeleton className="h-9 w-9 rounded-lg" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-3.5 w-1/3" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      </div>
      <div className="mt-3 space-y-2">
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-4/5" />
      </div>
    </div>
  )
}
