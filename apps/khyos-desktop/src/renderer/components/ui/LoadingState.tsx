// khy-canary: Khy-20261211-001-LOADSTATE
import type { ReactNode } from 'react'
import { Spinner } from './Spinner'

interface LoadingStateProps {
  /** 动作 + 目标（规则 2）：例如「正在读取受管模型列表」。 */
  label: string
  /** 补充说明：为什么慢、还能做什么（可选）。 */
  hint?: string
  /** 用骨架替代转圈（形状已知的列表/卡片首屏优先用这个）。 */
  skeleton?: ReactNode
  className?: string
}

/**
 * 统一的加载态。此前各页各写一句灰字（「正在读取…」），既没有可读的
 * role/aria-busy，也没有「正在来」的视觉节奏。这里把三件事收口：
 *   · 可访问性：role=status + aria-live=polite + aria-busy；
 *   · 文案口径：动作 + 目标（规则 2），hint 只补充不重复；
 *   · 视觉：形状已知时用骨架（skeleton），否则用转圈 + 文案。
 */
export function LoadingState({ label, hint, skeleton, className = '' }: LoadingStateProps) {
  if (skeleton) {
    return (
      <div role="status" aria-live="polite" aria-busy="true" className={className}>
        <span className="sr-only">{label}{hint ? `：${hint}` : ''}</span>
        {skeleton}
      </div>
    )
  }
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={`flex flex-col items-center justify-center gap-3 px-6 py-10 text-center ${className}`}
    >
      <Spinner size="md" className="text-brand" />
      <p className="text-sm text-foreground-muted">{label}</p>
      {hint && <p className="max-w-sm text-xs leading-relaxed text-foreground-subtle">{hint}</p>}
    </div>
  )
}

/** 行内加载：按钮旁 / 列表底部这类「不打断版面」的位置。 */
export function InlineLoading({ label, className = '' }: { label: string; className?: string }) {
  return (
    <span role="status" aria-live="polite" aria-busy="true" className={`inline-flex items-center gap-1.5 text-xs text-foreground-muted ${className}`}>
      <Spinner size="sm" className="text-brand" />
      {label}
    </span>
  )
}
