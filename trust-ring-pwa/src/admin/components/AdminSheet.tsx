import { useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

import { cn } from '@/shared/lib/cn'
import { useModalLayer } from '@/shared/ui/useModalLayer'

/**
 * 后台抽屉 / 底部弹层：统一遮罩、焦点管理、Esc 关闭与叠层滚动锁。
 * 内容自己放进 children，宽度与圆角由 side 决定。
 * - left：左侧抽屉（导航、筛选树），宽 min(80vw, 280px)；
 * - bottom：底部弹层（筛选、快捷操作），整宽 + 顶部圆角。
 */
export function AdminSheet({
  open,
  onClose,
  title,
  side = 'left',
  children,
}: {
  open: boolean
  onClose: () => void
  title: string
  side?: 'left' | 'bottom'
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const zIndex = useModalLayer(open, onClose, panelRef)

  if (!open) return null

  return createPortal(
    <div
      className={cn('fixed inset-0 z-50 flex bg-overlay/50', side === 'left' ? 'items-stretch' : 'items-end')}
      style={{ zIndex }}
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          'flex min-h-0 min-w-0 flex-col overflow-y-auto overscroll-contain bg-surface shadow-lg [overflow-wrap:anywhere]',
          side === 'left' ? 'h-full w-[min(80vw,280px)]' : 'max-h-[85dvh] w-full rounded-t-xl',
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-3">
          <span className="min-w-0 text-caption font-medium text-muted-foreground">{title}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={`关闭${title}`}
            className="-mr-1 flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-5" aria-hidden />
          </button>
        </div>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-3 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_a]:min-h-11 max-md:[&_a]:min-w-11 max-md:[&_a]:inline-flex max-md:[&_a]:items-center">{children}</div>
      </div>
    </div>,
    document.body,
  )
}
