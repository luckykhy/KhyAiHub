import { type ReactNode, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'

import { Button } from '@/shared/ui/Button'

import { AdminSheet } from './AdminSheet'

/**
 * 列表页工具栏：搜索常驻 + 筛选（窄屏收进底部弹层）+ 批量条。
 *
 * 桌面上搜索与筛选同一行、批量条在下一行；`<768px` 时筛选整块收进"筛选"按钮，
 * 搜索仍常驻（运营在手机上第一件事就是搜）。这样页面层不需要再关心断点。
 *
 * `filters` 会在桌面行与弹层里各渲染一份（共享同一份受控 state），
 * 所以筛选控件请用受控写法，不要依赖它自己的内部非受控状态。
 */
export function AdminToolbar({
  search,
  filters,
  bulk,
  actions,
  filterCount,
}: {
  /** 搜索框等常驻控件 */
  search?: ReactNode
  /** 筛选条件（下拉 / 日期 / chip），窄屏收进弹层 */
  filters?: ReactNode
  /** 批量操作条（有选中项时才显示） */
  bulk?: ReactNode
  /** 右侧操作（导出 / 列设置…） */
  actions?: ReactNode
  /** 已生效的筛选个数，显示在"筛选"按钮上 */
  filterCount?: number
}) {
  const [filterOpen, setFilterOpen] = useState(false)

  return (
    <div className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere] max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_a]:min-h-11 max-md:[&_a]:min-w-11 max-md:[&_a]:inline-flex max-md:[&_a]:items-center">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {search && <div className="min-w-0 flex-1">{search}</div>}
        {filters && (
          <Button
            variant="outline"
            size="sm"
            className="shrink-0 md:hidden"
            onClick={() => setFilterOpen(true)}
          >
            <SlidersHorizontal className="size-4" aria-hidden />
            筛选{filterCount ? ` (${filterCount})` : ''}
          </Button>
        )}
        {actions && <div className="flex min-w-0 max-w-full basis-full flex-wrap items-center gap-2 [&>*]:max-w-full [&>*]:flex-wrap [&>*]:whitespace-normal md:basis-auto">{actions}</div>}
      </div>

      {filters && (
        <div className="hidden min-w-0 flex-wrap items-center gap-2 [&>*]:min-w-0 [&>*]:max-w-full md:flex">{filters}</div>
      )}

      {bulk && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md bg-muted px-3 py-2 text-caption [&>*]:min-w-0 [&>*]:max-w-full [&>*]:flex-wrap [&>*]:whitespace-normal">
          {bulk}
        </div>
      )}

      {filters && (
        <AdminSheet open={filterOpen} onClose={() => setFilterOpen(false)} title="筛选" side="bottom">
          <div className="flex min-w-0 flex-col gap-3 [&>*]:min-w-0 [&>*]:max-w-full [&>*]:w-full">{filters}</div>
          <div className="pt-3">
            <Button block onClick={() => setFilterOpen(false)}>
              查看结果
            </Button>
          </div>
        </AdminSheet>
      )}
    </div>
  )
}
