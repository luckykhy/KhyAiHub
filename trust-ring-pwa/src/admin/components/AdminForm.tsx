import type { ReactNode } from 'react'

import { cn } from '@/shared/lib/cn'

/**
 * 后台表单的栅格与字段壳：**单列是默认，双列只在 `≥768px` 出现**。
 *
 * 手写表单最容易犯的错是 `grid-cols-2` 忘了加 `md:` 前缀——手机上两个字段各占 160px、
 * label 与输入框互相挤。这里把断点写死一次：`AdminFormGrid` + `AdminFormField`（`wide` 占满两列），
 * 页面只负责放控件。
 *
 * 口径见 ui-design 03 §9。
 */
export function AdminFormGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('grid min-w-0 grid-cols-1 gap-4 [overflow-wrap:anywhere] [&>*]:min-w-0 [&>*]:max-w-full md:grid-cols-2', className)}>{children}</div>
}

export function AdminFormField({
  label,
  htmlFor,
  hint,
  error,
  wide = false,
  children,
}: {
  /** 字段标签；用 `Input` 等自带可见 label 的控件时省略（不会渲染空 `<label>`） */
  label?: ReactNode
  /** 对应控件的 id；用 `Input` 等自带 label 的组件时可以不给 */
  htmlFor?: string
  hint?: ReactNode
  /** 校验失败的原因；有值时替换 hint 并用 `role="alert"` 播报 */
  error?: string
  /** 在双列栅格里占满一行（长文本、说明、富输入） */
  wide?: boolean
  children: ReactNode
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5 [overflow-wrap:anywhere] [&>*]:min-w-0 [&>*]:max-w-full', wide && 'md:col-span-2')}>
      {label != null && (
        <label htmlFor={htmlFor} className="text-caption font-medium text-muted-foreground">
          {label}
        </label>
      )}
      {children}
      {error ? (
        <p role="alert" className="text-caption text-danger">
          {error}
        </p>
      ) : (
        hint && <p className="text-caption text-muted-foreground">{hint}</p>
      )}
    </div>
  )
}

/**
 * 表单底部动作条：吸底、上边一条分隔线。
 *
 * 放在页面根的最后一排（不要再套一层带 padding 的 Card，否则吸底条会被裁在里面）。
 * 真浏览器里后台没有壳注入的安全区，**不要**用 `--safe-*` 变量。
 */
export function AdminFormFooter({ children }: { children: ReactNode }) {
  return (
    <div className="sticky bottom-0 mt-4 flex min-w-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-surface py-3 [overflow-wrap:anywhere] max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_a]:min-h-11 max-md:[&_a]:min-w-11 max-md:[&_a]:inline-flex max-md:[&_a]:items-center [&>*]:min-w-0 [&>*]:max-w-full [&>*]:flex-wrap [&>*]:whitespace-normal">
      {children}
    </div>
  )
}
