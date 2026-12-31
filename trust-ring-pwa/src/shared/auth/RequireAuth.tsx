import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { LoadingState } from '@/shared/ui/Feedback'
import { useAuth } from './AuthProvider'

/**
 * 路由守卫：需要登录的路由用它包住。
 * - 会话未就绪（!ready）：显示加载态，**不要返回 null**——这一窗口包含首次会话读取与
 *   Dev 后台免登（匿名注册 / 补 profile / `claim_admin()` 及其退避重试），可能持续数秒，
 *   空白会让用户以为页面坏了（app-creator-skill 的 references/14-phone-otp.md「登录页」）；
 * - 未登录：重定向 /auth 并记来源（登录页成功后 navigate(from, { replace: true }) 跳回）。
 * 服务未开通（available=false）不在此放行——那种情况数据功能本就不可用，
 * 由登录页显示「服务开通中」的提示。
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, ready } = useAuth()
  const location = useLocation()

  if (!ready) return <LoadingState />
  if (!user) {
    const from = location.pathname + location.search
    return <Navigate to="/auth" replace state={{ from }} />
  }
  return children
}
