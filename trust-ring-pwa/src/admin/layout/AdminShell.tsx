import { Outlet } from 'react-router-dom'
import type { ReactNode } from 'react'

import { AdminNav, type AdminNavItem } from './AdminNav'

/**
 * 管理后台外壳：内容容器（**不含品牌顶栏与侧边导航品牌**）。
 *
 * 宿主（IDE 预览的「管理后台」tab / 平台工作台）已经表达了应用身份与"管理后台"这层称呼，
 * 这里不要再重复——界面里不出现「管理后台 / 后台管理」字样，也不放重复应用名的品牌顶栏
 * （顶栏、侧边栏品牌、页头都算）。顶栏（若加）只承载本页上下文：页面标题 / 面包屑 / 本页动作。
 * 页面标题由每个页面自己的页头声明（见 ui-design-skill 的 references/03-admin-ui.md §1）。
 *
 * **多页后台传 `nav`**：桌面固定侧栏、<768px 收成顶部按钮 + 抽屉（`AdminNav` 已处理
 * 滚动锁 / Esc / 触控 44 / 选中后收起）。单页后台不传，保持纯内容容器。
 * `footer` 是导航区底部的动作位（退出登录 / 切换账号），桌面在侧栏底部、手机在抽屉底部。
 * 导航项只放需求里出现的页面（见模板 AGENTS.md §10）。
 *
 * 断点策略：内容区最大宽度收敛（超宽屏不横跨全屏），窄屏由页面自己排成一列；
 * 手机端要能完成登录、看列表关键字段、进详情、做主要编辑（口径见 07-mobile-adaptation §9）。
 */
export function AdminShell({ nav, footer }: { nav?: AdminNavItem[]; footer?: ReactNode }) {
  const hasNav = !!nav?.length
  return (
    <div className="flex min-h-screen-dvh flex-col bg-background text-foreground md:flex-row">
      {hasNav ? <AdminNav items={nav} footer={footer} /> : null}
      <main className="min-w-0 flex-1 px-4 py-4 [overflow-wrap:anywhere] md:px-6 md:py-6">
        <div className="mx-auto w-full max-w-[1200px]">
          <Outlet />
        </div>
      </main>
    </div>
  )
}
