/**
 * 管理员特权操作云函数样板：用户详情 / 删除用户（platform-supabase assets）
 *
 * 要点（详见 Skill 的 02 篇「管理员与用户管理」与 04 篇）：
 *  - 云函数默认公开可调：先验调用者会话，再用 service role 查 profiles.is_admin，非管理员一律 403；
 *  - 特权动作（读 auth 用户信息 / 删除 auth 用户）只在这个进程里做——service role 密钥不下发、不落前端；
 *  - 删除 auth 用户会级联删除 profiles（迁移模板第 7 节的 FK on delete cascade 负责），不需要自己删；
 *  - 不能删除自己：避免把最后一个管理员删没。
 *
 * 落位：supabase/functions/admin-users/index.ts；配套 edge-shared-http.ts 放 _shared/http.ts。
 * 前端调用：callFunction('admin-users', init)——记得带 `Authorization: Bearer <useAuth().accessToken>`。
 */
import { HttpError, json, readJson, toErrorResponse } from '../_shared/http.ts'

const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '')
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
// 平台部署时会把占位符替换成本项目实际使用的 schema——源码保留占位符，不要硬编码
const SCHEMA = '__PROJECT_SCHEMA__'

interface Payload {
  action?: 'detail' | 'delete'
  userId?: string
}

interface AdminUser {
  id: string
  phone: string
}

/** 服务端数据访问（PostgREST + service role；schema 由 Accept-Profile / Content-Profile 指定） */
function dbHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    'Content-Type': 'application/json',
    'Accept-Profile': SCHEMA,
    'Content-Profile': SCHEMA,
    ...extra,
  }
}

/** 校验调用者是管理员：先验会话，再用 service role 查 profiles.is_admin（不信任请求体里的任何身份字段） */
async function requireAdmin(req: Request): Promise<AdminUser> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!token) throw new HttpError('未登录', 401)
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new HttpError('登录状态无效', 401)
  const user = (await res.json()) as { id?: string; phone?: string }
  if (!user.id) throw new HttpError('登录状态无效', 401)

  const query = `id=eq.${encodeURIComponent(user.id)}&is_admin=is.true&select=id,phone`
  const check = await fetch(`${SUPABASE_URL}/rest/v1/profiles?${query}`, { headers: dbHeaders() })
  if (!check.ok) throw new Error(`查询管理员身份失败（${check.status}）`)
  const rows = (await check.json()) as Array<{ id: string; phone: string | null }>
  if (!rows[0]) throw new HttpError('没有管理员权限', 403)
  return { id: rows[0].id, phone: rows[0].phone ?? user.phone ?? '' }
}

interface UserDetail {
  id: string
  phone: string
  createdAt: string
  lastSignInAt: string | null
  providers: string[]
}

/** 单个用户的注册 / 登录信息（认证服务 Admin API；service role 才能调） */
async function fetchUserDetail(userId: string): Promise<UserDetail> {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  })
  if (!res.ok) throw new HttpError('用户不存在', 404)
  const user = (await res.json()) as {
    id: string
    phone?: string
    created_at?: string
    last_sign_in_at?: string | null
    app_metadata?: { providers?: string[]; provider?: string }
  }
  return {
    id: user.id,
    phone: user.phone ?? '',
    createdAt: user.created_at ?? '',
    lastSignInAt: user.last_sign_in_at ?? null,
    providers: user.app_metadata?.providers ?? (user.app_metadata?.provider ? [user.app_metadata.provider] : []),
  }
}

/** 删除用户：auth 账号删除后，profiles 靠外键级联清理 */
async function deleteUser(userId: string): Promise<void> {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  })
  if (!res.ok) throw new Error(`删除用户失败（${res.status}）`)
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json({ error: '仅支持 POST' }, 405)
  try {
    const admin = await requireAdmin(req)
    const body = await readJson<Payload>(req)
    const userId = (body.userId ?? '').trim()
    if (!userId) throw new HttpError('userId 不能为空', 400)

    if (body.action === 'detail') {
      return json({ user: await fetchUserDetail(userId) })
    }
    if (body.action === 'delete') {
      if (userId === admin.id) throw new HttpError('不能删除自己的账号', 400)
      await deleteUser(userId)
      return json({ ok: true })
    }
    throw new HttpError('不支持的 action', 400)
  } catch (err) {
    return toErrorResponse(err)
  }
})
