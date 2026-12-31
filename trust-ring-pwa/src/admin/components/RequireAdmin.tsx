import { useEffect, useState, type ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router-dom'

import { useAuth } from '@/shared/auth/AuthProvider'
import { supabase } from '@/shared/track'
import { Button } from '@/shared/ui/Button'
import { EmptyState, LoadingState } from '@/shared/ui/Feedback'

type AdminCheck = 'checking' | 'admin' | 'not-admin'

/**
 * 管理后台路由守卫（参考实现，按需拷进 src/admin/components/ 并按需求改造）。
 *
 * - 未登录 → 跳后台自己的 `/auth` 登录页（在 src/admin/App.tsx 注册），并记住来源；
 * - 已登录但还不是管理员 → **先尝试自领管理员**（`claim_admin()`：库里还没有管理员时把当前账号
 *   置为管理员——部署后**第一个进后台的账号**即首个管理员，不需要人工配置）；
 *   自领失败（已有管理员 / 没抢到 / 函数不可用）→ 显示无权限（可退出换账号）；
 * - **会话与权限确认期间显示加载态，不留空白**：Dev 免登要匿名注册 + 补 profile + `claim_admin()`，
 *   报错还有退避重试，整段可能持续数秒；返回 `null` 会让用户对着空白以为页面坏了（app-creator-skill 的 references/14-phone-otp.md「登录页」）；
 * - **只是体验层守卫**：真正的权限由 RLS 与云函数在服务端兜底（见 platform-supabase 的「管理员与用户管理」），
 *   不要靠「藏菜单 / 藏路由」当授权。
 *
 * 依赖：工程已按 platform-supabase 的迁移模板第 7 节建好 profiles（含 is_admin）与 claim_admin()；
 * 表 / 函数还没建时查询 / 自领会失败，这里按「没有权限」处理（界面文案保持用户口径，接线说明只在注释与文档里）。
 */
export function RequireAdmin({ children }: { children: ReactNode }) {
  const { user, devAdminUserId, ready, available, signOut } = useAuth()
  const userId = user?.id
  const location = useLocation()
  const [check, setCheck] = useState<AdminCheck>('checking')

  useEffect(() => {
    if (!ready || !userId || !supabase) {
      setCheck('checking')
      return
    }
    if (import.meta.env.DEV && devAdminUserId === userId) {
      setCheck('admin')
      return
    }
    let cancelled = false
    setCheck('checking')
    void (async () => {
      // profiles 的 RLS 只放行「自己那一行」：is_admin 为 true = 管理员
      const { data, error } = await supabase
        .from('profiles')
        .select('is_admin')
        .eq('id', userId)
        .maybeSingle()
      if (cancelled) return
      if (!error && data?.is_admin === true) {
        setCheck('admin')
        return
      }
      if (error) {
        // 行 / 表都读不到（迁移还没落、网络抖）：不猜身份，走无权限空态
        setCheck('not-admin')
        return
      }
      // 明确读到「当前账号还不是管理员」→ 调一次 claim_admin() 自领（幂等）：
      // 库里还没有**真实**管理员时把当前账号置为管理员并返回 true（部署后第一个进后台
      // 的账号就是首个管理员）；已有管理员 / 当前账号没有 profile 行时返回 false。
      const claimed = await supabase.rpc('claim_admin')
      if (cancelled) return
      if (claimed.error) {
        // 函数没落进迁移 / schema cache 未刷新等：静默走空态（下次进入再试），
        // 不要把 PostgREST 原始报错透给用户。
        console.warn('[RequireAdmin] claim_admin 调用失败：', claimed.error.message)
      }
      setCheck(!claimed.error && claimed.data === true ? 'admin' : 'not-admin')
    })()
    return () => {
      cancelled = true
    }
  }, [ready, userId, devAdminUserId])

  if (!ready) return <LoadingState />
  if (!user) {
    const from = location.pathname + location.search
    return <Navigate to="/auth" replace state={{ from }} />
  }
  if (check === 'checking') return <LoadingState />
  if (check === 'not-admin') {
    return (
      <div className="p-6">
        <EmptyState
          title={available ? '当前账号没有后台权限' : '服务开通中'}
          description={
            available
              ? '请让已有管理员在「管理员」页把你的手机号加入，或换一个有权限的账号登录。'
              : '服务开通后，这里会自动可用。'
          }
          action={
            <Button variant="secondary" size="sm" onClick={() => void signOut()}>
              退出登录
            </Button>
          }
        />
      </div>
    )
  }
  return <>{children}</>
}
