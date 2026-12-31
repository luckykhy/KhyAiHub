import { useState, type ReactNode } from 'react'
import { NavLink } from 'react-router-dom'
import { Menu } from 'lucide-react'

import { AdminSheet } from '@/admin/components/AdminSheet'
import { cn } from '@/shared/lib/cn'

export interface AdminNavItem {
  /** 站内路径；首页传 `/` 并设 `end`，否则它会一直高亮 */
  to: string
  label: string
  end?: boolean
}

/**
 * 后台导航：桌面固定侧栏（240），<768px 收成顶栏按钮 + 抽屉。
 *
 * 只在**多页**后台用（单页后台不给 `AdminShell` 传 nav，保持纯内容容器）：
 * 需求里没有的入口一个都不要加（见模板 AGENTS.md §10）。
 *
 * 为什么放在模板里而不是让每个页面自己写：窄屏抽屉要处理滚动锁、Esc、
 * 路由切换后收起、触控目标 ≥44 —— 各页各写一套必然漏。桌面用侧栏、手机用抽屉，
 * 同一份 `items` 两处渲染，口径见 ui-design 03 §1 与 07 §9。
 */
export function AdminNav({ items, footer }: { items: AdminNavItem[]; footer?: ReactNode }) {
  const [open, setOpen] = useState(false)

  const links = (onSelect?: () => void) => (
    <nav className="flex flex-col gap-1" aria-label="管理页面">
      {items.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          onClick={onSelect}
          className={({ isActive }) =>
            cn(
              // min-h-11 = 44px：触屏可点，与 ui-design 03 §1 的触控口径一致
              'flex min-h-11 min-w-0 items-center rounded-md px-3 text-body [overflow-wrap:anywhere]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              isActive
                ? 'bg-accent font-medium text-foreground'
                : 'text-muted-foreground hover:bg-accent hover:text-foreground',
            )
          }
        >
          {item.label}
        </NavLink>
      ))}
    </nav>
  )

  return (
    <>
      {/* 桌面：固定侧栏（sticky + 视口高度内滚动：内容再长也不随整页滚走，footer 停在视口底部） */}
      <aside className="hidden h-dvh w-60 shrink-0 flex-col overflow-y-auto border-r border-border p-3 [overflow-wrap:anywhere] md:sticky md:top-0 md:flex md:self-start">
        {links()}
        {footer && <div className="mt-auto pt-3">{footer}</div>}
      </aside>

      {/* 手机：顶部一条窄栏放导航入口，内容区仍在下方单列 */}
      <div className="flex items-center gap-2 border-b border-border px-3 py-2 md:hidden">
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="打开导航"
          aria-expanded={open}
          className="flex size-11 items-center justify-center rounded-md text-foreground hover:bg-accent"
        >
          <Menu className="size-5" />
        </button>
      </div>

      {/* 抽屉外壳（遮罩 / Esc / 滚动锁）统一由 AdminSheet 负责，别在这里再写一遍 */}
      <AdminSheet open={open} onClose={() => setOpen(false)} title="管理页面" side="left">
        {/* 选中后收起：手机上抽屉盖住内容，不收起等于点了没反应 */}
        {links(() => setOpen(false))}
        {/* 手机端的退出登录等动作放抽屉底部（顶栏那条只放导航入口，避免和页面动作抢位置） */}
        {footer && <div className="mt-auto pt-3">{footer}</div>}
      </AdminSheet>
    </>
  )
}
