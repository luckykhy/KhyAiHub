import { Button } from '@/shared/ui/Button'

/**
 * 列表分页：桌面显示"共 N 条 · 区间"+ 页码，窄屏只留上一页 / 下一页。
 *
 * 分页条不要自己拼：窄屏下页码按钮一多就挤成一条细缝（批量操作条同理），
 * 这是后台在手机上第二常见的"用不了"。口径见 ui-design 03 §9。
 */
export function AdminPagination({
  page,
  pageSize,
  total,
  onChange,
  loading = false,
}: {
  /** 从 1 开始 */
  page: number
  pageSize: number
  total: number
  onChange: (page: number) => void
  loading?: boolean
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const current = Math.min(Math.max(1, page), pages)
  const from = total === 0 ? 0 : (current - 1) * pageSize + 1
  const to = Math.min(total, current * pageSize)

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 pt-3 text-caption text-muted-foreground [overflow-wrap:anywhere] max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11">
      <span className="min-w-0 truncate">
        共 {total} 条 · 第 {from}-{to} 条
      </span>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
        <Button
          variant="outline"
          size="sm"
          disabled={current <= 1 || loading}
          onClick={() => onChange(current - 1)}
        >
          上一页
        </Button>
        <span className="px-1 tabular-nums">
          {current}/{pages}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={current >= pages || loading}
          onClick={() => onChange(current + 1)}
        >
          下一页
        </Button>
      </div>
    </div>
  )
}
