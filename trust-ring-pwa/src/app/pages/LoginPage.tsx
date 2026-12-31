import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, Navigate, useNavigate } from 'react-router-dom'
import { ChevronLeft, Orbit } from 'lucide-react'

import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { useAuth } from '@/shared/auth/AuthProvider'
import { isValidCNPhone } from '@/shared/auth/phone'
import { supabase } from '@/shared/track'
import { Button } from '@/shared/ui/Button'
import { LoadingState } from '@/shared/ui/Feedback'
import { Input } from '@/shared/ui/Input'

type Mode = 'password' | 'otp'
type Stage = 'login' | 'checking' | 'setup'
type FieldErrors = { phone?: string; password?: string; code?: string; newPassword?: string }

export function LoginPage() {
  const tr = useTrustRing()
  const auth = useAuth()
  const navigate = useNavigate()

  const [mode, setMode] = useState<Mode>('password')
  const [stage, setStage] = useState<Stage>('login')
  const [phone, setPhone] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [nickname, setNickname] = useState('')
  const [resendAt, setResendAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState('')
  const phoneRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const codeRef = useRef<HTMLInputElement>(null)
  const newPasswordRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!resendAt) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [resendAt])

  const countdown = resendAt > 0 ? Math.max(0, Math.ceil((resendAt - now) / 1000)) : 0

  const focusField = (field: keyof FieldErrors) => {
    const refs = { phone: phoneRef, password: passwordRef, code: codeRef, newPassword: newPasswordRef }
    refs[field].current?.focus()
  }

  const clearFieldError = (field: keyof FieldErrors) => {
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  async function needsPasswordSetup(): Promise<boolean> {
    if (!supabase) return false
    const { data, error } = await supabase.from('profiles').select('password_set_at').limit(1).maybeSingle()
    if (error) return false
    return !data?.password_set_at
  }

  async function sendCode() {
    setFieldErrors({})
    setFormError('')
    if (!isValidCNPhone(phone)) {
      setFieldErrors({ phone: '请输入 11 位大陆手机号' })
      focusField('phone')
      return
    }
    if (countdown > 0 || busy) return
    setBusy(true)
    try {
      await auth.signInWithOtp(phone)
      setResendAt(Date.now() + 60_000)
      setNow(Date.now())
    } catch (cause) {
      setFieldErrors({ phone: cause instanceof Error ? cause.message : '验证码发送失败，请稍后再试' })
      focusField('phone')
    } finally {
      setBusy(false)
    }
  }

  async function submitLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFieldErrors({})
    setFormError('')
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
        await auth.signInWithPassword(phone, password)
        return
      }
      setStage('checking')
      await auth.verifyOtp(phone, code)
      const needSetup = await needsPasswordSetup()
      setStage(needSetup ? 'setup' : 'login')
    } catch (cause) {
      if (mode === 'otp') setStage('login')
      const message = cause instanceof Error ? cause.message : '登录失败，请重试'
      if (mode === 'password') {
        setFieldErrors({ password: message })
        focusField('password')
      } else {
        setFieldErrors({ code: message })
        focusField('code')
      }
    } finally {
      setBusy(false)
    }
  }

  async function submitSetup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFieldErrors({})
    setFormError('')
    if (newPassword.length < 6) {
      setFieldErrors({ newPassword: '密码至少 6 位' })
      focusField('newPassword')
      return
    }
    setBusy(true)
    try {
      await auth.setPassword(newPassword)
      const cleanNickname = nickname.trim()
      if (cleanNickname) await auth.updateNickname(cleanNickname)
      if (supabase && auth.user) {
        const nowIso = new Date().toISOString()
        await supabase
          .from('profiles')
          .update({ password_set_at: nowIso, onboarded_at: nowIso })
          .eq('id', auth.user.id)
      }
      setStage('login')
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : '设置失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const enterGuest = async () => {
    if (auth.user) await auth.signOut()
    tr.enterGuest()
    navigate('/', { replace: true })
  }

  if (stage === 'checking') return <LoadingState className="min-h-screen-dvh" />
  if (stage === 'login' && auth.ready && auth.user) {
    if (tr.account) return <Navigate to="/" replace />
    return <LoadingState className="min-h-screen-dvh" />
  }

  const isSetup = stage === 'setup'

  return (
    <div className="flex h-screen-dvh flex-col overflow-hidden bg-background text-foreground">
      <div className="relative z-10 min-h-0 flex-1 scroll-y">
        <div className="mx-auto flex min-h-full w-full max-w-md flex-col px-4 pt-safe-top">
          {tr.guestMode && (
            <button
              type="button"
              onClick={() => navigate('/', { replace: true })}
              className="-ml-2 mt-2 flex min-h-tap w-fit items-center gap-1 rounded-md px-2 text-body text-muted-foreground active:bg-accent"
            >
              <ChevronLeft className="size-5" aria-hidden />
              返回信任环
            </button>
          )}
          <div className="flex flex-1 flex-col justify-center py-6">
            <div className="flex flex-col items-center text-center">
              <div className="flex size-16 items-center justify-center rounded-full bg-gradient-to-br from-primary to-primary/60 text-primary-foreground shadow-lg">
                <Orbit className="size-8" aria-hidden />
              </div>
              <h1 className="mt-4 text-display font-semibold">Khy 信任环</h1>
              <p className="mt-1 text-body text-muted-foreground">你的 AI 主机，多端围绕</p>
              <p className="mt-1 text-caption text-muted-foreground">
                {isSetup ? '设置登录密码，下次可直接用密码登录' : '手机号登录，设备与信任关系自动云同步'}
              </p>
            </div>

            {!auth.available && !isSetup && (
              <div className="mt-6 rounded-md border border-border bg-surface p-3">
                <p className="text-body font-medium">服务开通中</p>
                <p className="mt-1 text-caption text-muted-foreground">云端账号暂不可用，可以先不登录，直接使用局域网。</p>
              </div>
            )}

            {isSetup ? (
              <form className="mt-6 space-y-4" onSubmit={(event) => void submitSetup(event)} noValidate>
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
                <Input
                  label="昵称（可选）"
                  placeholder="在信任环里显示的名字"
                  value={nickname}
                  maxLength={32}
                  onChange={(event) => setNickname(event.target.value)}
                />
                {formError && <p className="text-caption text-danger">{formError}</p>}
                <Button type="submit" block size="lg" loading={busy}>
                  保存并进入信任环
                </Button>
              </form>
            ) : (
              auth.available && (
                <div className="mt-6 space-y-4">
                  <div className="flex rounded-md border border-border bg-surface p-1" role="tablist" aria-label="登录方式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'password'}
                      onClick={() => {
                        setMode('password')
                        setFieldErrors({})
                        setFormError('')
                      }}
                      className={
                        'min-h-tap flex-1 rounded-md text-body font-medium transition-colors ' +
                        (mode === 'password' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground')
                      }
                    >
                      密码登录
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'otp'}
                      onClick={() => {
                        setMode('otp')
                        setFieldErrors({})
                        setFormError('')
                      }}
                      className={
                        'min-h-tap flex-1 rounded-md text-body font-medium transition-colors ' +
                        (mode === 'otp' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground')
                      }
                    >
                      验证码登录
                    </button>
                  </div>

                  <form className="space-y-4" onSubmit={(event) => void submitLogin(event)} noValidate>
                    <Input
                      ref={phoneRef}
                      label="手机号"
                      hint="+86 中国大陆手机号"
                      inputMode="numeric"
                      autoComplete="tel"
                      maxLength={11}
                      placeholder="11 位手机号"
                      value={phone}
                      error={fieldErrors.phone}
                      onChange={(event) => {
                        setPhone(event.target.value.replace(/\D/g, ''))
                        clearFieldError('phone')
                      }}
                    />
                    {mode === 'password' ? (
                      <Input
                        ref={passwordRef}
                        label="密码"
                        type="password"
                        autoComplete="current-password"
                        placeholder="至少 6 位"
                        value={password}
                        error={fieldErrors.password}
                        onChange={(event) => {
                          setPassword(event.target.value)
                          clearFieldError('password')
                        }}
                      />
                    ) : (
                      <div className="flex items-end gap-2">
                        <div className="min-w-0 flex-1">
                          <Input
                            ref={codeRef}
                            label="验证码"
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            maxLength={6}
                            placeholder="6 位验证码"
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
                          variant="secondary"
                          className="shrink-0 px-3"
                          disabled={countdown > 0 || busy}
                          onClick={() => void sendCode()}
                        >
                          {countdown > 0 ? `${countdown}s 后重发` : '获取验证码'}
                        </Button>
                      </div>
                    )}
                    {formError && <p className="text-caption text-danger">{formError}</p>}
                    <Button type="submit" block size="lg" loading={busy}>
                      {mode === 'password' ? '登录并进入信任环' : '登录 / 注册'}
                    </Button>
                  </form>
                  <button
                    type="button"
                    className="w-full text-center text-caption text-muted-foreground"
                    onClick={() => {
                      const next: Mode = mode === 'password' ? 'otp' : 'password'
                      setMode(next)
                      setFieldErrors({})
                      setFormError('')
                    }}
                  >
                    {mode === 'password' ? '还没有设置密码？用验证码登录 / 注册' : '已有密码？改用密码登录'}
                  </button>
                </div>
              )
            )}

            <div className="mt-4">
              <Button block size="lg" variant="secondary" onClick={() => void enterGuest()}>
                不登录，直接使用局域网
              </Button>
            </div>

            <p className="mt-4 text-caption text-muted-foreground">
              局域网配对与流转不需要登录；登录 khyaihub 账号后，设备名单与信任关系会同步到账号下，图片、剪贴板与屏幕内容仍只在设备间点对点传输。
            </p>
          </div>

          <div className="shrink-0 pb-safe-bottom pt-2 text-center">
            <p className="text-caption text-muted-foreground">
              了解数据如何处理：
              <Link to="/privacy?doc=privacy_policy" className="text-primary underline underline-offset-2">
                《隐私政策》
              </Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}
