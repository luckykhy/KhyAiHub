import { useEffect, useState } from 'react'
import { Cloud, Download, Search } from 'lucide-react'

import { AdminPageHeader } from '@/admin/components/AdminPageHeader'
import { AdminPagination } from '@/admin/components/AdminPagination'
import { AdminSheet } from '@/admin/components/AdminSheet'
import { AdminTable, type AdminColumn } from '@/admin/components/AdminTable'
import { AdminToolbar } from '@/admin/components/AdminToolbar'
import { useAuth } from '@/shared/auth/AuthProvider'
import { useAsync } from '@/shared/hooks/useAsync'
import { formatDateTime, formatRelativeTime, maskPhone } from '@/shared/lib/format'
import { callFunction, supabase } from '@/shared/track'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { EmptyState } from '@/shared/ui/Feedback'
import { Input } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

/**
 * 用户管理页（参考实现，按需拷进 src/admin/pages/ 并按需求改造）。
 *
 * 数据与权限模型见 platform-supabase 的「管理员与用户管理」：
 *  - 列表 / 搜索读 `profiles`（管理员由 RLS 放行读全表；分页 + ilike，不拉全表）；
 *  - 授予 / 收回管理员 = update `profiles.is_admin`（RLS 在服务端校验管理员身份）；
 *  - 详情（注册时间 / 登录方式 / 最近活跃）与删除用户走 `admin-users` 云函数
 *    （service role 调认证服务；样板见 platform-supabase 的 assets/edge-function-admin-users.ts）。
 *
 * 页面上的「不能删 / 不能收回自己」是体验层防线，服务端同样会拦（云函数里写了）。
 * 使用前先把迁移模板第 7 节与管理员云函数落地（表没建时列表会报后端原文错误）。
 */

interface ProfileRow {
  id: string
  phone: string | null
  nickname: string
  is_admin: boolean
  created_at: string
}

interface UserDetail {
  id: string
  phone: string
  createdAt: string
  lastSignInAt: string | null
  providers: string[]
}

const TABLE = 'profiles'
const ADMIN_FUNCTION = 'admin-users'
const PAGE_SIZE = 10
const EXPORT_LIMIT = 5000

async function listProfiles(page: number, keyword: string): Promise<{ list: ProfileRow[]; total: number }> {
  if (!supabase) return { list: [], total: 0 }
  let query = supabase
    .from(TABLE)
    .select('id, phone, nickname, is_admin, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
  if (keyword) query = query.ilike('phone', `%${keyword}%`)
  const { data, error, count } = await query.range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1)
  // 表未建时这里会报"找不到表"一类的后端原文——先按 platform-supabase 的迁移模板第 7 节建 profiles
  if (error) throw new Error(`读取用户列表失败：${error.message}`)
  return { list: (data ?? []) as ProfileRow[], total: count ?? 0 }
}

async function setAdmin(userId: string, isAdmin: boolean): Promise<void> {
  if (!supabase) throw new Error('服务开通中，请稍后再试')
  const { error } = await supabase.from(TABLE).update({ is_admin: isAdmin }).eq('id', userId)
  if (error) throw new Error(`${isAdmin ? '授予' : '收回'}管理员失败：${error.message}`)
}

/** 调 admin-users 云函数：带当前用户令牌（callFunction 不自动携带会话） */
async function invokeAdminUsers<T>(payload: unknown, accessToken: string | null): Promise<T> {
  if (!accessToken) throw new Error('登录状态已失效，请重新登录')
  const res = await callFunction(ADMIN_FUNCTION, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let message = `请求失败（${res.status}）`
    try {
      const body = (await res.json()) as { error?: string }
      if (body.error) message = body.error
    } catch {
      // 响应不是 JSON：保留默认文案
    }
    throw new Error(message)
  }
  return (await res.json()) as T
}

export function UsersPage() {
  const { accessToken, user } = useAuth()
  const { toast } = useToast()
  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [busy, setBusy] = useState(false)
  const [detail, setDetail] = useState<UserDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [actionUser, setActionUser] = useState<ProfileRow | null>(null)
  const [pendingDelete, setPendingDelete] = useState<ProfileRow | null>(null)

  // 输入防抖：避免每敲一个字就打一次接口
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setKeyword(keywordInput.trim().toLowerCase())
      setPage(1)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [keywordInput])

  const list = useAsync(() => listProfiles(page, keyword), [page, keyword])
  const selfId = user?.id ?? ''

  if (!supabase) {
    return (
      <EmptyState
        icon={Cloud}
        title="管理服务开通中"
        description="服务开通后，这里会自动显示用户列表。"
      />
    )
  }

  const refresh = () => list.reload()

  const changeAdmin = async (row: ProfileRow, isAdmin: boolean) => {
    if (!isAdmin && row.id === selfId) {
      // 体验层防线：别把自己收回普通用户（只剩一个管理员时会把自己锁在外面）；服务端也会拦
      toast({ title: '不能收回自己的管理员权限', description: '换一个管理员账号来操作。', tone: 'warning' })
      return
    }
    setBusy(true)
    try {
      await setAdmin(row.id, isAdmin)
      toast({
        title: `${isAdmin ? '已授予' : '已收回'} ${maskPhone(row.phone ?? '')} 的管理员`,
        tone: 'success',
      })
      refresh()
    } catch (err) {
      toast({ title: err instanceof Error ? err.message : '操作失败', tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const openDetail = async (row: ProfileRow) => {
    setDetailLoading(true)
    setDetail({ id: row.id, phone: row.phone ?? '', createdAt: row.created_at, lastSignInAt: null, providers: [] })
    try {
      const { user: info } = await invokeAdminUsers<{ user: UserDetail }>(
        { action: 'detail', userId: row.id },
        accessToken,
      )
      setDetail(info)
    } catch (err) {
      setDetail(null)
      toast({ title: err instanceof Error ? err.message : '读取用户详情失败', tone: 'danger' })
    } finally {
      setDetailLoading(false)
    }
  }

  const confirmDelete = async () => {
    if (!pendingDelete) return
    if (pendingDelete.id === selfId) {
      toast({ title: '不能删除自己的账号', tone: 'warning' })
      setPendingDelete(null)
      return
    }
    setBusy(true)
    try {
      await invokeAdminUsers<{ ok: boolean }>({ action: 'delete', userId: pendingDelete.id }, accessToken)
      toast({ title: '用户已删除', tone: 'success' })
      setPendingDelete(null)
      refresh()
    } catch (err) {
      toast({ title: err instanceof Error ? err.message : '删除失败', tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const exportCsv = async () => {
    setBusy(true)
    try {
      const rows: ProfileRow[] = []
      for (let current = 1; current <= 100; current += 1) {
        const chunk = await listProfiles(current, keyword)
        rows.push(...chunk.list)
        if (chunk.list.length < PAGE_SIZE || rows.length >= EXPORT_LIMIT) break
      }
      const csv = [
        '昵称,手机号,is_admin,created_at',
        ...rows.map((row) => `${row.nickname ?? ''},${row.phone ?? ''},${row.is_admin ? '1' : '0'},${row.created_at}`),
      ].join('\n')
      const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `users-${new Date().toISOString().slice(0, 10)}.csv`
      link.click()
      URL.revokeObjectURL(url)
      toast({ title: `已导出 ${rows.length} 条`, tone: 'success' })
    } catch (err) {
      toast({ title: err instanceof Error ? err.message : '导出失败', tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const columns: AdminColumn<ProfileRow>[] = [
    {
      key: 'nickname', header: '昵称',
      cell: (row) => <span className="block max-w-[160px] truncate font-medium" title={row.nickname}>{row.nickname || '—'}</span>,
    },
    { key: 'phone', header: '手机号', cell: (row) => <span className="break-all">{row.phone ?? '—'}</span> },
    { key: 'created_at', header: '注册时间', cell: (row) => formatDateTime(row.created_at, true) },
    { key: 'is_admin', header: '角色', cell: (row) => row.is_admin ? <Badge tone="primary">管理员</Badge> : <Badge>用户</Badge> },
  ]

  return (
    <div className="space-y-4">
      <AdminPageHeader title="用户管理" description="搜索用户、查看详情与管理权限" actions={
        <Button variant="outline" loading={busy} onClick={() => void exportCsv()}>
          <Download className="size-4" aria-hidden />导出 CSV
        </Button>
      } />
      <AdminToolbar search={
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input className="pl-9" value={keywordInput} onChange={(event) => setKeywordInput(event.target.value)} placeholder="按手机号搜索用户" aria-label="搜索用户" />
        </div>
      } />
      <AdminTable
        caption="用户列表"
        columns={columns}
        rows={list.data?.list ?? []}
        rowKey={(row) => row.id}
        loading={list.loading}
        error={list.error?.message}
        empty={<EmptyState title="没有匹配的用户" description={keyword ? '换个关键词试试；用户注册后会自动出现在这里。' : '用户注册后会自动出现在这里。'} />}
        actions={(row) => (
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => void openDetail(row)}>详情</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActionUser(row)}>更多</Button>
          </div>
        )}
      />
      {!list.error && (list.data?.total ?? 0) > PAGE_SIZE && (
        <AdminPagination page={page} pageSize={PAGE_SIZE} total={list.data?.total ?? 0} loading={list.loading} onChange={setPage} />
      )}

      {/* 三个操作不挤进行内：特权动作收进共享抽屉，鉴权仍由 RLS / 云函数负责。 */}
      <AdminSheet open={actionUser !== null} onClose={() => setActionUser(null)} title="用户操作" side="bottom">
        {actionUser && (
          <div className="space-y-3">
            <p className="break-all text-body">{actionUser.nickname || actionUser.phone || '—'}</p>
            <Button block variant="outline" disabled={busy} onClick={() => {
              void changeAdmin(actionUser, !actionUser.is_admin)
              setActionUser(null)
            }}>{actionUser.is_admin ? '收回管理员' : '设为管理员'}</Button>
            <Button block variant="danger-ghost" disabled={busy} onClick={() => {
              setPendingDelete(actionUser)
              setActionUser(null)
            }}>删除用户</Button>
          </div>
        )}
      </AdminSheet>

      <Dialog
        open={detail !== null}
        onClose={() => setDetail(null)}
        title="用户详情"
        description="登录与活跃信息由平台提供"
        footer={
          <Button variant="outline" size="sm" onClick={() => setDetail(null)}>
            关闭
          </Button>
        }
      >
        {detail && (
          <dl className="space-y-3 text-body">
            <div>
              <dt className="text-caption text-muted-foreground">手机号</dt>
              <dd className="break-all">{detail.phone || '—'}</dd>
            </div>
            <div>
              <dt className="text-caption text-muted-foreground">注册时间</dt>
              <dd>{detail.createdAt ? formatDateTime(detail.createdAt, true) : '—'}</dd>
            </div>
            <div>
              <dt className="text-caption text-muted-foreground">登录方式</dt>
              <dd>{detailLoading ? '读取中…' : detail.providers.length ? detail.providers.join(' / ') : '手机号'}</dd>
            </div>
            <div>
              <dt className="text-caption text-muted-foreground">最近活跃</dt>
              <dd>
                {detailLoading
                  ? '读取中…'
                  : detail.lastSignInAt
                    ? formatRelativeTime(detail.lastSignInAt)
                    : '还没有登录记录'}
              </dd>
            </div>
          </dl>
        )}
      </Dialog>

      <Dialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        title="删除用户"
        description={pendingDelete ? `将删除 ${pendingDelete.phone ?? '该用户'} 的登录账号与资料，不能恢复。` : undefined}
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="danger" size="sm" loading={busy} onClick={() => void confirmDelete()}>
              确认删除
            </Button>
          </>
        }
      />
    </div>
  )
}
