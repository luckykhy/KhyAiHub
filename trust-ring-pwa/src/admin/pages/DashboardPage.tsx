import { Cloud, Link2, RefreshCw, Users } from 'lucide-react'
import { osLabel } from '@/admin/components/osLabels'

import { AdminPageHeader } from '@/admin/components/AdminPageHeader'
import { AdminTable, type AdminColumn } from '@/admin/components/AdminTable'
import { useAsync } from '@/shared/hooks/useAsync'
import { formatRelativeTime } from '@/shared/lib/format'
import { supabase } from '@/shared/track'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Card, CardBody } from '@/shared/ui/Card'
import { EmptyState, ErrorState } from '@/shared/ui/Feedback'

interface RecentUser {
  id: string
  phone: string | null
  nickname: string
  is_admin: boolean
  created_at: string
}

interface RecentDevice {
  id: string
  device_key: string
  name: string
  device_type: string
  os: string
  last_seen_at: string
}

interface Overview {
  users: number
  devices: number
  links: number
  recentUsers: RecentUser[]
  recentDevices: RecentDevice[]
}

const TYPE_LABELS: Record<string, string> = {
  phone: '手机',
  tablet: '平板',
  pc: '电脑',
  earbuds: '耳机',
  watch: '手表',
}

function friendly(message: string): string {
  if (/does not exist|schema cache|could not find/i.test(message)) return '数据表尚未就绪，请稍后刷新再试'
  return '数据暂时读不到，请稍后刷新再试'
}

async function loadOverview(): Promise<Overview> {
  if (!supabase) throw new Error('服务开通中')
  const [users, devices, links, recentUsers, recentDevices] = await Promise.all([
    // 用普通 GET 计数，避免部分预览代理/网络环境下 HEAD 请求被中断导致概览一直停在骨架屏
    supabase.from('profiles').select('id', { count: 'exact' }),
    supabase.from('trust_devices').select('id', { count: 'exact' }),
    supabase.from('trust_links').select('id', { count: 'exact' }),
    supabase
      .from('profiles')
      .select('id, phone, nickname, is_admin, created_at')
      .order('created_at', { ascending: false })
      .limit(5),
    supabase
      .from('trust_devices')
      .select('id, device_key, name, device_type, os, last_seen_at')
      .order('last_seen_at', { ascending: false })
      .limit(5),
  ])
  for (const result of [users, devices, links, recentUsers, recentDevices]) {
    if (result.error) throw new Error(friendly(result.error.message))
  }
  return {
    users: users.count ?? users.data?.length ?? 0,
    devices: devices.count ?? devices.data?.length ?? 0,
    links: links.count ?? links.data?.length ?? 0,
    recentUsers: (recentUsers.data ?? []) as RecentUser[],
    recentDevices: (recentDevices.data ?? []) as RecentDevice[],
  }
}

const USER_COLUMNS: AdminColumn<RecentUser>[] = [
  {
    key: 'nickname',
    header: '昵称',
    cell: (row) => (
      <span className="block max-w-[160px] truncate font-medium" title={row.nickname}>
        {row.nickname || '—'}
      </span>
    ),
  },
  { key: 'phone', header: '手机号', cell: (row) => <span className="break-all">{row.phone ?? '—'}</span> },
  {
    key: 'role',
    header: '角色',
    cell: (row) => (row.is_admin ? <Badge tone="primary">管理员</Badge> : <Badge>用户</Badge>),
  },
  { key: 'created_at', header: '注册时间', hideOnCard: true, cell: (row) => formatRelativeTime(row.created_at) },
]

const DEVICE_COLUMNS: AdminColumn<RecentDevice>[] = [
  {
    key: 'name',
    header: '设备',
    cell: (row) => (
      <span className="block max-w-[180px] truncate font-medium" title={row.name}>
        {row.name || '未命名设备'}
      </span>
    ),
  },
  {
    key: 'type',
    header: '类型',
    cell: (row) => (
      <span className="flex flex-wrap items-center gap-1">
        <Badge>{TYPE_LABELS[row.device_type] ?? row.device_type}</Badge>
        {osLabel(row.os) ? <Badge tone="primary">{osLabel(row.os)}</Badge> : null}
      </span>
    ),
  },
  { key: 'last_seen_at', header: '最近活跃', cell: (row) => formatRelativeTime(row.last_seen_at) },
]

export function DashboardPage() {
  const state = useAsync(loadOverview, [])

  if (!supabase) {
    return <EmptyState icon={Cloud} title="服务开通中" description="后端就绪后这里会自动显示数据。" />
  }

  const data = state.data
  const cards = [
    { label: '注册用户', value: data?.users, icon: Users },
    { label: '同步设备', value: data?.devices, icon: Cloud },
    { label: '信任关系', value: data?.links, icon: Link2 },
  ]

  return (
    <div className="space-y-4">
      <AdminPageHeader
        title="概览"
        description="账号、设备与信任关系的云同步概况"
        actions={
          <Button variant="outline" size="sm" loading={state.loading} onClick={state.reload}>
            <RefreshCw className="size-4" aria-hidden />
            刷新
          </Button>
        }
      />
      {state.error ? (
        <ErrorState message={state.error.message} onRetry={state.reload} />
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {cards.map((card) => {
              const Icon = card.icon
              return (
                <Card key={card.label} className="border border-border">
                  <CardBody className="flex items-center gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary">
                      <Icon className="size-5" aria-hidden />
                    </span>
                    <div className="min-w-0">
                      <p className="text-title font-semibold tabular-nums">{card.value ?? '—'}</p>
                      <p className="text-caption text-muted-foreground">{card.label}</p>
                    </div>
                  </CardBody>
                </Card>
              )
            })}
          </div>

          <section className="space-y-2">
            <h2 className="text-body font-medium">最近注册用户</h2>
            <AdminTable
              caption="最近注册用户"
              columns={USER_COLUMNS}
              rows={data?.recentUsers ?? []}
              rowKey={(row) => row.id}
              loading={state.loading}
              empty={<EmptyState title="还没有注册用户" description="用户通过手机号登录或注册后会出现在这里。" />}
            />
          </section>

          <section className="space-y-2">
            <h2 className="text-body font-medium">最近活跃设备</h2>
            <AdminTable
              caption="最近活跃设备"
              columns={DEVICE_COLUMNS}
              rows={data?.recentDevices ?? []}
              rowKey={(row) => row.id}
              loading={state.loading}
              empty={<EmptyState title="还没有同步设备" description="用户登录后，本机设备会自动同步到这里。" />}
            />
          </section>
        </>
      )}
    </div>
  )
}
