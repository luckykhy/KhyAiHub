import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'

import { AdminFormField, AdminFormGrid } from '@/admin/components/AdminForm'
import { AdminPageHeader } from '@/admin/components/AdminPageHeader'
import { useAuth } from '@/shared/auth/AuthProvider'
import { isValidCNPhone } from '@/shared/auth/phone'
import { supabase } from '@/shared/track'
import { Button } from '@/shared/ui/Button'
import { Card, CardBody } from '@/shared/ui/Card'
import { LoadingState } from '@/shared/ui/Feedback'
import { Input } from '@/shared/ui/Input'

/**
 * 后台登录页（参考实现，按需拷到 `src/admin/pages/AuthPage.tsx`，在 `src/admin/App.tsx` 注册为 `/auth`——
 * 路由守卫 `RequireAdmin` 未登录时跳的就是这个路径）。
 *
 * ## 形态：手机号双模式，与前台一致
 * - **密码登录（默认）**：`signInWithPassword(phone, password)`
 * - **验证码登录**：`signInWithOtp(phone)` → `verifyOtp(phone, code)`，未注册手机号自动建号（没有独立注册表单）
 * 口径见 app-creator-skill 的 `references/14-phone-otp.md`，不要改用邮箱方法（那是备用形态）。
 *
 * ## 后台特有的两件事
 * 1. **不另做引导页**：验证码建号后若 `profiles.password_set_at` 为空，就在本页**内联**设置密码。
 * 2. **首个管理员**：登录（并设好密码）后调一次 `claim_admin()`——没有管理员时把当前账号置为管理员，
 *    已有管理员则返回 false、不会重复授予。之后由管理员在后台按手机号授予 / 收回。
 *
 * ## 依赖（先落库再接页面）
 * `platform-supabase` 迁移模板第 7 节：`profiles`（含 `is_admin` / `password_set_at`）+ `claim_admin()`。
 * 表还没有时本页按「跳过内联设密码 / 不抢管理员」处理，不挡登录；权限最终由 RLS 与云函数在服务端兜底，
 * 界面上藏菜单不算授权。
 *
 * ## 窄屏口径（ui-design 03 §9 / app-creator-skill 07 §9）
 * 卡片 `w-full max-w-md` + 页面 `px-4`，输入与按钮 `min-h-tap`（≥44px），表单单列、不横滚；
 * 后台跑在真浏览器里，**没有壳注入的安全区**，不要靠 `--safe-*` 留白。
 */
type Mode = 'password' | 'otp'
type Stage = 'login' | 'setup'
type FieldErrors = { phone?: string; password?: string; code?: string; newPassword?: string }

export function AuthPage() {
  const { user, ready, available, signInWithPassword, signInWithOtp, verifyOtp, setPassword: applyPassword } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  // 守卫跳过来时带了来源页；登录成功后回到那里，而不是固定回首页
  const from = (location.state as { from?: string } | null)?.from ?? '/'

  const [mode, setMode] = useState<Mode>('password')
  const [stage, setStage] = useState<Stage>('login')
  const [phone, setPhone] = useState('')
  const [password, setPassword] = useState('')
  // 补设密码阶段单独一份输入，避免与登录密码混用（同名会和 useAuth 的 setPassword 撞）
  const [newPassword, setNewPassword] = useState('')
  const [code, setCode] = useState('')
  const [countdown, setCountdown] = useState(0)
  const [busy, setBusy] = useState(false)
  // 错误跟着字段走：手机号错误不能挂到验证码下面，否则用户不知道该改哪一格。
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const phoneRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const codeRef = useRef<HTMLInputElement>(null)
  const newPasswordRef = useRef<HTMLInputElement>(null)

  function focusField(field: keyof FieldErrors) {
    const refs = { phone: phoneRef, password: passwordRef, code: codeRef, newPassword: newPasswordRef }
    refs[field].current?.focus()
  }

  function clearFieldError(field: keyof FieldErrors) {
    setFieldErrors((previous) => (previous[field] ? { ...previous, [field]: undefined } : previous))
  }

  // 60 秒重发倒计时：按钮禁用但不发请求，避免短信频控
  useEffect(() => {
    if (countdown <= 0) return
    const timer = window.setTimeout(() => setCountdown((n) => n - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [countdown])

  /** 首个管理员抢占：没有管理员时把当前账号置为管理员；失败不影响登录 */
  async function claimAdmin() {
    if (!supabase) return
    await supabase.rpc('claim_admin')
  }

  /** 建号后是否还要设密码：表还没建（查询报错）时返回 false，宁可让路由守卫判权限 */
  async function needsPasswordSetup(): Promise<boolean> {
    if (!supabase) return false
    // RLS 下普通用户只能读到自己那一行；不直接触碰 supabase.auth.*（会话统一经 useAuth）
    const { data, error: queryError } = await supabase
      .from('profiles')
      .select('password_set_at')
      .limit(1)
      .maybeSingle()
    if (queryError) return false
    return !data?.password_set_at
  }

  async function sendCode() {
    setFieldErrors({})
    if (!isValidCNPhone(phone)) {
      setFieldErrors({ phone: '请输入 11 位大陆手机号' })
      focusField('phone')
      return
    }
    if (countdown > 0 || busy) return
    setBusy(true)
    try {
      await signInWithOtp(phone)
      setCountdown(60)
    } catch (cause) {
      // Provider 已把频控 / 过期折成中文文案，直接展示在手机号下方。
      setFieldErrors({ phone: cause instanceof Error ? cause.message : '验证码发送失败，请稍后再试' })
      focusField('phone')
    } finally {
      setBusy(false)
    }
  }

  async function submitLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFieldErrors({})
    // 本地校验不通过就不发请求，也不清空已填内容
    if (!isValidCNPhone(phone)) {
      setFieldErrors({ phone: '请输入 11 位大陆手机号' })
      focusField('phone')
      return
    }
    if (mode === 'password' && password.length < 6) {
      setFieldErrors({ password: '请输入密码（至少 6 位）' })
      focusField('password')
      return
    }
    if (mode === 'otp' && !/^\d{6}$/.test(code)) {
      setFieldErrors({ code: '请输入 6 位验证码' })
      focusField('code')
      return
    }
    setBusy(true)
    try {
      if (mode === 'password') {
        await signInWithPassword(phone, password)
        await claimAdmin()
        navigate(from, { replace: true })
        return
      }
      await verifyOtp(phone, code)
      const needSetup = await needsPasswordSetup()
      await claimAdmin()
      if (needSetup) {
        setStage('setup')
        setNewPassword('')
      } else {
        navigate(from, { replace: true })
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '登录失败，请重试'
      const field = mode === 'password' ? 'password' : 'code'
      setFieldErrors({ [field]: message })
      focusField(field)
    } finally {
      setBusy(false)
    }
  }

  async function submitSetup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFieldErrors({})
    if (newPassword.length < 6) {
      setFieldErrors({ newPassword: '密码至少 6 位' })
      focusField('newPassword')
      return
    }
    setBusy(true)
    try {
      await applyPassword(newPassword)
      // 记下「已设过密码」：下次可直接密码登录（RLS 允许改自己这一行）
      if (supabase && user) {
        await supabase
          .from('profiles')
          .update({ password_set_at: new Date().toISOString() })
          .eq('id', user.id)
      }
      navigate(from, { replace: true })
    } catch (cause) {
      setFieldErrors({ newPassword: cause instanceof Error ? cause.message : '设置失败，请重试' })
      focusField('newPassword')
    } finally {
      setBusy(false)
    }
  }

  // 首次会话读取未完成时显示加载态，**不要 return null 留空白**——这一窗口包含 Dev 免登
  // （匿名注册 + 补 profile + claim_admin + 退避重试），直开 /auth 或 devlogin 关闭时都会经历
  if (!ready) {
    return (
      <main className="flex min-h-screen-dvh items-center justify-center bg-background px-4">
        <LoadingState />
      </main>
    )
  }

  if (!available) {
    return (
      <main className="flex min-h-screen-dvh items-center justify-center bg-background px-4">
        <Card className="w-full max-w-md border border-border">
          <CardBody className="space-y-2">
            <AdminPageHeader title="服务开通中" />
            <p className="text-caption text-muted-foreground">后端还没就绪，稍后刷新本页再试。</p>
          </CardBody>
        </Card>
      </main>
    )
  }

  // 已登录且不在「补设密码」阶段：直接回来源页，权限交给 RequireAdmin 判
  if (user && stage === 'login' && !busy) return <Navigate to={from} replace />

  const isSetup = stage === 'setup'

  return (
    <main className="flex min-h-screen-dvh items-center justify-center bg-background px-4 py-8">
      <Card className="w-full max-w-md border border-border">
        <CardBody className="space-y-4">
          <AdminPageHeader title={isSetup ? '设置登录密码' : '登录'} description={
            isSetup ? '设置后可用密码登录，也可以继续用验证码' : '未注册的手机号将自动创建账号'
          } />

          {isSetup ? (
            <form className="space-y-3" onSubmit={(event) => void submitSetup(event)} noValidate>
              <AdminFormGrid><AdminFormField wide>
              <Input
                ref={newPasswordRef}
                label="新密码"
                type="password"
                autoComplete="new-password"
                placeholder="至少 6 位"
                value={newPassword}
                error={fieldErrors.newPassword}
                onChange={(event) => {
                  setNewPassword(event.target.value)
                  clearFieldError('newPassword')
                }}
              />
              </AdminFormField></AdminFormGrid>
              <Button type="submit" block loading={busy}>
                保存并进入
              </Button>
            </form>
          ) : (
            <>
              {/* 两种模式在同一张卡上切换，不跳页 */}
              <div className="flex gap-1 rounded-md border border-border p-1">
                <button
                  type="button"
                  aria-pressed={mode === 'password'}
                  onClick={() => {
                    setMode('password')
                    setFieldErrors({})
                  }}
                  className={
                    'min-h-11 flex-1 rounded-md px-3 text-body transition-colors ' +
                    (mode === 'password' ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground')
                  }
                >
                  密码登录
                </button>
                <button
                  type="button"
                  aria-pressed={mode === 'otp'}
                  onClick={() => {
                    setMode('otp')
                    setFieldErrors({})
                  }}
                  className={
                    'min-h-11 flex-1 rounded-md px-3 text-body transition-colors ' +
                    (mode === 'otp' ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground')
                  }
                >
                  验证码登录
                </button>
              </div>

              <form className="space-y-3" onSubmit={(event) => void submitLogin(event)} noValidate>
                <AdminFormGrid><AdminFormField wide>
                <Input
                  ref={phoneRef}
                  label="手机号"
                  hint="+86 中国大陆手机号"
                  inputMode="numeric"
                  autoComplete="tel"
                  maxLength={11}
                  value={phone}
                  error={fieldErrors.phone}
                  onChange={(event) => {
                    setPhone(event.target.value.replace(/\D/g, ''))
                    clearFieldError('phone')
                  }}
                />

                </AdminFormField>
                <AdminFormField wide>
                {mode === 'password' ? (
                  <Input
                    ref={passwordRef}
                    label="密码"
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    error={fieldErrors.password}
                    onChange={(event) => {
                      setPassword(event.target.value)
                      clearFieldError('password')
                    }}
                  />
                ) : (
                  // 验证码一行：输入框吃掉剩余宽度，按钮定宽不被挤掉（窄屏尤其要 shrink-0）
                  <div className="flex items-end gap-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        ref={codeRef}
                        label="验证码"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        value={code}
                        error={fieldErrors.code}
                        onChange={(event) => {
                          setCode(event.target.value.replace(/\D/g, ''))
                          clearFieldError('code')
                        }}
                      />
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      className="shrink-0"
                      disabled={countdown > 0 || busy}
                      onClick={() => void sendCode()}
                    >
                      {countdown > 0 ? `${countdown}s 后重发` : '获取验证码'}
                    </Button>
                  </div>
                )}

                </AdminFormField></AdminFormGrid>
                <Button type="submit" block loading={busy}>
                  {mode === 'password' ? '登录' : '登录 / 注册'}
                </Button>
              </form>
            </>
          )}
        </CardBody>
      </Card>
    </main>
  )
}
