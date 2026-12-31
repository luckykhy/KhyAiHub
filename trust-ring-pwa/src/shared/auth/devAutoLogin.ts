import { shortCode, supabase, uiScope } from '@/shared/track'
import type { Session, User } from '@/shared/track'

const EMAIL_PREFIX = 'dev-admin+'
const METHOD_KEY = `__sb_dev_login_${shortCode || 'project'}__`
let confirmedUserId: string | null = null
let revision = 0

function readFlag(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}
function writeFlag(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    // 忽略：localStorage 不可用不影响功能
  }
}

function isAnonymous(user: User): boolean {
  return (user as { is_anonymous?: boolean }).is_anonymous === true
}
function isDevIdentity(user: User): boolean {
  return isAnonymous(user) || (user.email ?? '').startsWith(EMAIL_PREFIX)
}
function syntheticPhone(uid: string): string {
  let h = 7
  for (let i = 0; i < uid.length; i += 1) h = (h * 31 + uid.charCodeAt(i)) >>> 0
  return `+8600${String(h % 1_000_000_000).padStart(9, '0')}`
}

/** 未确认（报错）时的固定退避；整段在 `import.meta.env.DEV` 守卫内，生产构建静态剔除。 */
const RETRY_DELAYS_MS = [1000, 2500, 5000]

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 退避到下一次尝试；超过次数或任务已失效（退出 / 换号）就放弃。 */
async function retryLater(attempt: number, attemptRevision: number): Promise<boolean> {
  const delay = RETRY_DELAYS_MS[attempt]
  if (delay === undefined || attemptRevision !== revision) return false
  await sleep(delay)
  return attemptRevision === revision
}

/**
 * 补写自己的 profile 行并自领管理员。只有**服务端明确成功**才记确认：
 * `profiles.is_admin === true` 或 `claim_admin()` 返回 `true`。
 *
 * `claim_admin()` 返回 `false` 是明确拒绝（库里已有真实管理员），不重试；报错（迁移未应用 /
 * PostgREST schema cache 未刷新 / 共享 dev 库抖动）原因未知，按退避重试——否则用户会停在
 * "没有权限"空态里手动刷新，而这几秒窗口通常自己就好。
 */
async function ensureDevAdmin(user: User, existing: boolean, attemptRevision: number): Promise<void> {
  const sb = supabase
  if (!sb || confirmedUserId === user.id) return
  let checked = false
  let upserted = false
  for (let attempt = 0; ; attempt += 1) {
    if (existing && !checked) {
      checked = true
      const { data, error } = await sb.from('profiles').select('is_admin').eq('id', user.id).maybeSingle()
      if (error) {
        if (await retryLater(attempt, attemptRevision)) continue
        return
      }
      if (data?.is_admin === true) {
        if (attemptRevision === revision) confirmedUserId = user.id
        return
      }
    }
    if (!upserted) {
      upserted = true
      // 匿名注册不镜像手机号，先补自己的行才能自领管理员。
      const upsert = await sb
        .from('profiles')
        .upsert(
          { id: user.id, phone: syntheticPhone(user.id) },
          { onConflict: 'id', ignoreDuplicates: true },
        )
      if (upsert.error) {
        if (await retryLater(attempt, attemptRevision)) continue
        return
      }
    }
    const { data, error } = await sb.rpc('claim_admin')
    if (error) {
      if (await retryLater(attempt, attemptRevision)) continue
      return
    }
    // 返回 false = 明确拒绝（已有真实管理员），不重试。
    if (data === true && attemptRevision === revision) confirmedUserId = user.id
    return
  }
}

async function anonymousSession(): Promise<Session | null> {
  if (!supabase) return null
  try {
    const { data, error } = await supabase.auth.signInAnonymously()
    return error ? null : data.session
  } catch {
    return null
  }
}

async function passwordSession(email: string, password: string): Promise<Session | null> {
  if (!supabase) return null
  try {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password })
    return error ? null : data.session
  } catch {
    return null
  }
}

async function signUpSession(email: string, password: string): Promise<Session | null> {
  if (!supabase) return null
  const base: string = import.meta.env.VITE_SUPABASE_BASE ?? ''
  try {
    // 预览是共享用户池，注册要带 app_id 归属标记（与 track.ts 的 signUp 一致）
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      ...(base ? { options: { data: { app_id: shortCode } } } : {}),
    })
    return error ? null : data.session
  } catch {
    return null
  }
}

async function run(existing: Session | null, attemptRevision: number): Promise<Session | null> {
  if (!supabase) return null

  if (existing) {
    if (isDevIdentity(existing.user)) await ensureDevAdmin(existing.user, true, attemptRevision)
    return existing
  }

  const email = `${EMAIL_PREFIX}${shortCode || 'project'}@ai-builder.local`
  const password = `ai-builder-dev-${shortCode || 'project'}`

  // 按记住的方式排优先级；没有记忆（首次）时匿名优先
  const saved = readFlag(METHOD_KEY)
  const attempts: Array<() => Promise<Session | null>> =
    saved === 'email'
      ? [() => passwordSession(email, password), anonymousSession, () => signUpSession(email, password)]
      : [anonymousSession, () => signUpSession(email, password), () => passwordSession(email, password)]

  let session: Session | null = null
  for (const attempt of attempts) {
    session = await attempt()
    if (attemptRevision !== revision) return null
    if (session) break
  }
  if (!session) return null

  writeFlag(METHOD_KEY, isAnonymous(session.user) ? 'anon' : 'email')
  await ensureDevAdmin(session.user, false, attemptRevision)
  return session
}

let inflight: Promise<Session | null> | null = null

export function resetDevAdmin(): void {
  if (!import.meta.env.DEV) return
  revision += 1
  confirmedUserId = null
  inflight = null
}

export function confirmedDevAdminUserId(): string | null {
  if (!import.meta.env.DEV || uiScope !== 'admin') return null
  if (new URLSearchParams(location.search).get('devlogin') === '0') return null
  return confirmedUserId
}

export function maybeDevAutoLogin(existing: Session | null): Promise<Session | null> {
  if (!import.meta.env.DEV) return Promise.resolve(null)
  if (uiScope !== 'admin' || !supabase) return Promise.resolve(null)
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('devlogin') === '0') {
    return Promise.resolve(null)
  }
  if (!inflight) {
    const pending = run(existing, revision).catch(() => existing).finally(() => {
      if (inflight === pending) inflight = null
    })
    inflight = pending
  }
  return inflight
}
