import type { ReactNode } from 'react'

/**
 * 后台页面头：标题 + 说明 + 本页主操作。
 *
 * 每页只用这一个头部，不要在页面里自写 `<h1>` + 按钮组：
 * 窄屏时主操作换行到下一排、标题可换行不撑宽（`break-words` + `min-w-0`），
 * 这是"手机可用"里最容易各写一套的地方。口径见 ui-design 03 §9 与 07 §9。
 */
export function AdminPageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode
  description?: ReactNode
  /** 本页主操作（新建 / 导出…）；超过 2 个时收进"更多"或工具栏 */
  actions?: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 border-b border-border pb-3 [overflow-wrap:anywhere] md:flex-row md:flex-wrap md:items-end md:justify-between">
      <div className="min-w-0 md:flex-1">
        <h1 className="text-title font-semibold">{title}</h1>
        {description && <p className="mt-1 text-caption text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_a]:min-h-11 max-md:[&_a]:min-w-11 max-md:[&_a]:inline-flex max-md:[&_a]:items-center [&>*]:min-w-0 [&>*]:max-w-full [&>*]:flex-wrap [&>*]:whitespace-normal">{actions}</div>}
    </div>
  )
}
