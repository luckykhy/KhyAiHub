import type { ReactNode } from 'react'

import { Card } from '@/shared/ui/Card'
import { EmptyState, ErrorState, SkeletonList } from '@/shared/ui/Feedback'
import { cn } from '@/shared/lib/cn'

export interface AdminColumn<T> {
  /** 稳定 key（不要用数组下标） */
  key: string
  header: ReactNode
  cell: (row: T) => ReactNode
  /** 桌面表格的列样式：`w-40` / `text-right` / `whitespace-nowrap`（数字列才用 nowrap） */
  className?: string
  /** 窄屏卡片里不显示这一列（纯辅助信息，如 ID、更新时间） */
  hideOnCard?: boolean
}

/**
 * 后台表格：**一份 columns，两种形态**。
 *
 * - `≥768px`：真表格，外层 `overflow-x-auto`（宽表格最多自己滚，页面不横向溢出）；
 * - `<768px`：卡片列表（主字段 + 次要字段 + 行内操作），不用横向滚动去读数据。
 *
 * 这就是"响应式表格"的唯一写法：页面不要再手写 `<table>` 或另写一套移动端 DOM，
 * 否则两边的列一定会漂移。门禁 G59 会拦没降级的 `<table>`。
 *
 * **详情入口一律用标题 `Link` 或 `actions`，不提供整行点击**：整行可点与行内按钮同时存在时，
 * 手机上点"删除"极易误触（ui-design 03 §9.1 二选一）；两形态也就不用各接一套点击语义。
 *
 * 口径见 ui-design 03 §9 与 07 §9。
 */
export function AdminTable<T>({
  columns,
  rows,
  rowKey,
  renderCard,
  actions,
  loading = false,
  error,
  empty,
  caption,
  actionsWidthClass = 'w-48',
}: {
  columns: AdminColumn<T>[]
  rows: T[]
  rowKey: (row: T) => string
  /** 窄屏卡片的主字段排布；不给则按 columns 顺序平铺（第一列加粗） */
  renderCard?: (row: T) => ReactNode
  /**
   * 行内操作。默认宽度只保证两个四字操作同排；第三个操作应尽量收进详情 / 更多菜单。
   * 确实需要三个且放得下时，才显式传更宽的 `actionsWidthClass`（如 `w-80`）。
   */
  actions?: (row: T) => ReactNode
  /** 操作列宽度类，默认 `w-48`；改动后要重新跑 768px 行内操作断言 */
  actionsWidthClass?: string
  loading?: boolean
  /** 有值时优先显示错误态（不再显示空态） */
  error?: string
  empty?: ReactNode
  caption?: string
}) {
  if (loading) {
    return (
      <Card className="border border-border">
        <SkeletonList rows={5} />
      </Card>
    )
  }

  if (error) {
    return (
      <Card className="border border-border">
        <ErrorState message={error} />
      </Card>
    )
  }

  if (rows.length === 0) {
    return (
      <Card className="border border-border">
        {empty ?? <EmptyState title="暂无数据" description="换一个筛选条件，或稍后再试" />}
      </Card>
    )
  }

  const cardColumns = columns.filter((column) => !column.hideOnCard)

  return (
    <>
      {/* 桌面：真表格，宽了只让表格自己滚，页面不横滚 */}
      <Card className="hidden overflow-x-auto border border-border md:block">
        <table data-admin-loaded={caption ?? ''} className="w-full min-w-[640px] table-fixed text-left [overflow-wrap:anywhere]">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead className="bg-muted text-caption text-muted-foreground">
            <tr>
              {columns.map((column, index) => (
                <th
                  key={column.key}
                  scope="col"
                  className={cn(
                    'whitespace-nowrap px-3 py-2 font-medium',
                    // 列多时只让表格自己横滚：主字段与操作列固定，滚动时仍能定位当前行。
                    index === 0 && 'sticky left-0 z-20 bg-muted',
                    column.className,
                  )}
                >
                  {column.header}
                </th>
              ))}
              {/* 操作列按两个「4 字按钮 / 文字 + 图标按钮」留宽；超过两个由页面收进详情或更多菜单。 */}
              {actions && <th scope="col" className={cn('sticky right-0 z-20 whitespace-nowrap bg-muted px-3 py-2 text-right font-medium', actionsWidthClass)}>操作</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={rowKey(row)} className="group border-t border-border transition-colors hover:bg-accent">
                {columns.map((column, index) => (
                  <td
                    key={column.key}
                    className={cn(
                      'px-3 py-2.5 text-body',
                      index === 0 && 'sticky left-0 z-10 bg-surface group-hover:bg-accent',
                      column.className,
                    )}
                  >
                    {column.cell(row)}
                  </td>
                ))}
                {actions && <td className="sticky right-0 z-10 bg-surface px-3 py-2.5 text-right group-hover:bg-accent"><div className="flex min-w-0 flex-wrap justify-end gap-2 [&>*]:min-w-0 [&>*]:max-w-full [&>button]:whitespace-nowrap [&>a]:whitespace-nowrap" onClick={(event) => event.stopPropagation()}>{actions(row)}</div></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {/* 手机：卡片列表（不是把表格缩小，而是换一种读法） */}
      <ul data-admin-loaded={caption ?? ''} className="space-y-2 md:hidden">
        {rows.map((row) => (
          <li key={rowKey(row)}>
            <Card className="border border-border p-3">
              <div className="flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">
                <div className="min-w-0 flex-1">
                  {renderCard ? (
                    renderCard(row)
                  ) : (
                    <div className="space-y-1">
                      {cardColumns.map((column, index) => (
                        <div
                          key={column.key}
                          className={cn(
                            index === 0
                              ? 'min-w-0 text-body font-medium'
                              : 'min-w-0 text-caption text-muted-foreground',
                          )}
                        >
                          {column.cell(row)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                {actions && <div className="flex min-w-0 flex-wrap items-center gap-2 [&_button]:min-h-11 [&_button]:min-w-11 [&_a]:min-h-11 [&_a]:min-w-11 [&_a]:inline-flex [&_a]:items-center [&>*]:min-w-0 [&>*]:max-w-full [&>*]:flex-wrap [&>*]:whitespace-normal">{actions(row)}</div>}
              </div>
            </Card>
          </li>
        ))}
      </ul>
    </>
  )
}
