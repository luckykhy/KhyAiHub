import { useEffect, useState } from 'react'
import { Cloud, Search } from 'lucide-react'
import { osLabel } from '@/admin/components/osLabels'

import { AdminPageHeader } from '@/admin/components/AdminPageHeader'
import { AdminPagination } from '@/admin/components/AdminPagination'
import { AdminTable, type AdminColumn } from '@/admin/components/AdminTable'
import { AdminToolbar } from '@/admin/components/AdminToolbar'
import { useAsync } from '@/shared/hooks/useAsync'
import { formatDateTime, formatRelativeTime } from '@/shared/lib/format'
import { supabase } from '@/shared/track'
import { Badge } from '@/shared/ui/Badge'
import { EmptyState } from '@/shared/ui/Feedback'
import { Input } from '@/shared/ui/Input'

interface DeviceRow {
  id: string
  device_key: string
  name: string
  device_type: string
  os: string
  last_seen_at: string
}

interface LinkRow {
  id: string
  device_key: string
  peer_key: string
  peer_name: string
  peer_type: string
  peer_os: string
  transport: string
  updated_at: string
}

const PAGE_SIZE = 10
const LINK_LIMIT = 20

const TYPE_LABELS: Record<string, string> = {
  phone: '手机',
  tablet: '平板',
  pc: '电脑',
  earbuds: '耳机',
  watch: '手表',
}

const TRANSPORT_LABELS: Record<string, string> = {
  ble: '蓝牙',
  p2p: 'Wi-Fi',
  local: '同窗口',
  host: 'KhyAiHub',
  cloud: '云端',
}

function friendly(message: string): string {
  if (/does not exist|schema cache|could not find/i.test(message)) return '数据表尚未就绪，请稍后刷新再试'
  return '数据暂时读不到，请稍后刷新再试'
}

async function listDevices(page: number, keyword: string): Promise<{ list: DeviceRow[]; total: number }> {
  if (!supabase) return { list: [], total: 0 }
  let query = supabase
    .from('trust_devices')
    .select('id, device_key, name, device_type, os, last_seen_at', { count: 'exact' })
    .order('last_seen_at', { ascending: false })
  if (keyword) query = query.ilike('name', `%${keyword}%`)
  const { data, error, count } = await query.range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1)
  if (error) throw new Error(friendly(error.message))
  return { list: (data ?? []) as DeviceRow[], total: count ?? 0 }
}

async function listLinks(): Promise<LinkRow[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('trust_links')
    .select('id, device_key, peer_key, peer_name, peer_type, peer_os, transport, updated_at')
    .order('updated_at', { ascending: false })
    .limit(LINK_LIMIT)
  if (error) throw new Error(friendly(error.message))
  return (data ?? []) as LinkRow[]
}

const DEVICE_COLUMNS: AdminColumn<DeviceRow>[] = [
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
    header: '类型与系统',
    cell: (row) => (
      <span className="flex flex-wrap items-center gap-1">
        <Badge>{TYPE_LABELS[row.device_type] ?? row.device_type}</Badge>
        {osLabel(row.os) ? <Badge tone="primary">{osLabel(row.os)}</Badge> : <Badge>未识别系统</Badge>}
      </span>
    ),
  },
  {
    key: 'device_key',
    header: '设备标识',
    hideOnCard: true,
    cell: (row) => <span className="block max-w-[140px] truncate text-caption text-muted-foreground">{row.device_key}</span>,
  },
  { key: 'last_seen_at', header: '最近活跃', cell: (row) => formatRelativeTime(row.last_seen_at) },
]

const LINK_COLUMNS: AdminColumn<LinkRow>[] = [
  {
    key: 'peer_name',
    header: '信任设备',
    cell: (row) => (
      <span className="block max-w-[180px] truncate font-medium" title={row.peer_name}>
        {row.peer_name || '未命名设备'}
      </span>
    ),
  },
  {
    key: 'peer_type',
    header: '类型与系统',
    cell: (row) => (
      <span className="flex flex-wrap items-center gap-1">
        <Badge>{TYPE_LABELS[row.peer_type] ?? row.peer_type}</Badge>
        {osLabel(row.peer_os) ? <Badge tone="primary">{osLabel(row.peer_os)}</Badge> : null}
      </span>
    ),
  },
  {
    key: 'transport',
    header: '方式',
    cell: (row) => <Badge tone="primary">{TRANSPORT_LABELS[row.transport] ?? row.transport}</Badge>,
  },
  {
    key: 'device_key',
    header: '发起设备',
    hideOnCard: true,
    cell: (row) => <span className="block max-w-[140px] truncate text-caption text-muted-foreground">{row.device_key}</span>,
  },
  { key: 'updated_at', header: '更新时间', cell: (row) => formatDateTime(row.updated_at, true) },
]

export function DevicesPage() {
  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setKeyword(keywordInput.trim().toLowerCase())
      setPage(1)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [keywordInput])

  const devices = useAsync(() => listDevices(page, keyword), [page, keyword])
  const links = useAsync(listLinks, [])

  if (!supabase) {
    return (
      <EmptyState icon={Cloud} title="服务开通中" description="后端就绪后这里会自动显示设备与信任关系。" />
    )
  }

  return (
    <div className="space-y-4">
      <AdminPageHeader title="设备与信任关系" description="同步到云端的账号设备与信任关系" />

      <section className="space-y-3">
        <h2 className="text-body font-medium">设备</h2>
        <AdminToolbar
          search={
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                className="pl-9"
                value={keywordInput}
                onChange={(event) => setKeywordInput(event.target.value)}
                placeholder="按设备名称搜索"
                aria-label="搜索设备"
              />
            </div>
          }
        />
        <AdminTable
          caption="云端设备列表"
          columns={DEVICE_COLUMNS}
          rows={devices.data?.list ?? []}
          rowKey={(row) => row.id}
          loading={devices.loading}
          error={devices.error?.message}
          empty={<EmptyState title="没有匹配的设备" description={keyword ? '换个关键词试试。' : '用户登录后本机会自动同步到这里。'} />}
        />
        {!devices.error && (devices.data?.total ?? 0) > PAGE_SIZE && (
          <AdminPagination
            page={page}
            pageSize={PAGE_SIZE}
            total={devices.data?.total ?? 0}
            loading={devices.loading}
            onChange={setPage}
          />
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-body font-medium">信任关系</h2>
        <AdminTable
          caption="最近同步的信任关系"
          columns={LINK_COLUMNS}
          rows={links.data ?? []}
          rowKey={(row) => row.id}
          loading={links.loading}
          error={links.error?.message}
          empty={<EmptyState title="还没有信任关系" description="设备在信任环里配对后，会同步到这里。" />}
        />
      </section>
    </div>
  )
}
