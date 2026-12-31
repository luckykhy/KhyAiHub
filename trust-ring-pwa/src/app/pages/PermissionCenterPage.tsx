import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Accessibility,
  BatteryCharging,
  Bell,
  BellRing,
  Calendar,
  FolderLock,
  MessageSquare,
  MonitorSmartphone,
  Phone,
  ScreenShare,
  ShieldCheck,
  Terminal,
  Trash2,
  Users,
  type LucideIcon,
} from 'lucide-react'

import {
  clearHostSensitiveCache,
  getHostPermissionStatus,
  getHostSensitiveDataState,
  queryHostSensitiveData,
  requestHostPermission,
  setHostSensitiveData,
  type HostPermissionStatus,
  type HostSensitiveKindState,
  type SensitiveKind,
} from '@/app/khy-os/hostProtocol'
import { useKhyHost } from '@/app/khy-os/useKhyHost'
import { usePageTitle } from '@/app/layout/PageTitle'
import { invokeNative, isNativeApiAvailable } from '@/shared/bridge'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { Switch } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

interface PermissionRow {
  id: string
  title: string
  why: string
  granted: boolean
  icon: LucideIcon
  actionLabel: string
  action: () => void
}

const SENSITIVE_ROWS: Array<{ id: string; title: string; note: string; icon: LucideIcon }> = [
  { id: 'sms', title: '短信', note: '需要 READ_SMS；仅本机读取，不上传云端', icon: MessageSquare },
  { id: 'contacts', title: '联系人', note: '需要 READ_CONTACTS；用于选择与拨号', icon: Users },
  { id: 'calls', title: '通话记录', note: '需要 READ_CALL_LOG；默认关闭', icon: Phone },
  { id: 'calendar', title: '日历', note: '需要 READ_CALENDAR；默认关闭', icon: Calendar },
]

export function PermissionCenterPage() {
  usePageTitle('权限中心')
  const navigate = useNavigate()
  const { toast } = useToast()
  const { embedded, caps: hostCaps } = useKhyHost()
  const [caps, setCaps] = useState<Record<string, boolean | null>>({
    openSetting: null,
    chooseContact: null,
    makePhoneCall: null,
  })
  const [captureReady, setCaptureReady] = useState(false)
  const [contact, setContact] = useState<{ displayName: string; phoneNumber: string } | null>(null)
  const [contactOpen, setContactOpen] = useState(false)
  const [cacheCleared, setCacheCleared] = useState(false)
  const [hostPerm, setHostPerm] = useState<HostPermissionStatus | null>(null)
  const [sensitive, setSensitive] = useState<Record<SensitiveKind, HostSensitiveKindState> | null>(null)
  const [sensitiveBusy, setSensitiveBusy] = useState('')
  const [queryResult, setQueryResult] = useState<{ title: string; items: Array<Record<string, unknown>>; message: string } | null>(null)

  const refreshHost = async () => {
    if (!embedded) return
    const [perms, sens] = await Promise.all([getHostPermissionStatus(), getHostSensitiveDataState()])
    if (perms) setHostPerm(perms)
    if (sens) setSensitive(sens)
  }

  useEffect(() => {
    let cancelled = false
    const keys = ['openSetting', 'chooseContact', 'makePhoneCall']
    Promise.all(keys.map((key) => isNativeApiAvailable(key)))
      .then((values) => {
        if (cancelled) return
        const next: Record<string, boolean | null> = {}
        keys.forEach((key, index) => {
          next[key] = values[index]
        })
        setCaps(next)
      })
      .catch(() => undefined)
    setCaptureReady(
      typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function',
    )
    if (embedded) void refreshHost()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded])

  const openSystemSettings = async (label: string) => {
    if (caps.openSetting === false) {
      toast({ title: `${label}：当前环境不能直接打开系统授权页，请在系统设置里为应用授权` })
      return
    }
    try {
      await invokeNative('openSetting')
      toast({ title: '已打开系统权限设置' })
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'unsupported') toast({ title: '当前环境不支持打开系统设置' })
      else if (code === 'cancelled') return
      else toast({ title: '无法打开系统设置，请手动前往系统设置授权' })
    }
  }

  const guideOnly = (title: string) => {
    toast({ title: `${title}需要 Khy 客户端的原生权限通道；当前独立 Web APK 无法申请，页面如实标记未授权` })
  }

  const runPermissionAction = async (kind: string, title: string, fallback: () => void) => {
    if (embedded && hostCaps.permissions) {
      const result = await requestHostPermission(kind)
      toast({ title: result.message || (result.ok ? `${title}已处理` : `${title}未完成`) })
      await refreshHost()
      return
    }
    fallback()
  }

  const rows: PermissionRow[] = [
    {
      id: 'allFiles',
      title: '所有文件访问',
      why: '手机桥令牌落盘与文件信箱前提；缺了它 PC 侧拿不到令牌',
      granted: hostPerm?.allFiles ?? false,
      icon: FolderLock,
      actionLabel: '去授权',
      action: () => void runPermissionAction('allFiles', '所有文件访问', () => guideOnly('所有文件访问')),
    },
    {
      id: 'a11y',
      title: '无障碍服务',
      why: hostPerm?.accessibilityDisconnected
        ? '已启用，但服务未连接（后台可能被冻结）；重开一次即可恢复'
        : 'UI 自动化、点按、输入文字与无障碍截屏都靠它',
      granted: hostPerm?.a11yGranted ?? false,
      icon: Accessibility,
      actionLabel: '去开启',
      action: () => void runPermissionAction('a11y', '无障碍服务', () => guideOnly('无障碍服务')),
    },
    {
      id: 'overlay',
      title: '悬浮窗权限',
      why: '工作悬浮框、任务进度胶囊与系统桌宠要画在别的应用上层',
      granted: hostPerm?.overlay ?? false,
      icon: MonitorSmartphone,
      actionLabel: '去授权',
      action: () => void runPermissionAction('overlay', '悬浮窗权限', () => guideOnly('悬浮窗权限')),
    },
    {
      id: 'notifications',
      title: '通知权限',
      why: '桥事件与「重装后自动恢复无障碍」的回执走通知',
      granted: hostPerm?.notifications ?? false,
      icon: Bell,
      actionLabel: '去授权',
      action: () => void runPermissionAction('notifications', '通知权限', () => void openSystemSettings('通知权限')),
    },
    {
      id: 'notificationListener',
      title: '通知使用权',
      why: '把手机通知镜像到电脑；镜像默认关闭，验证码与银行类默认屏蔽',
      granted: hostPerm?.notificationListener ?? false,
      icon: BellRing,
      actionLabel: '去授权',
      action: () => void runPermissionAction('notificationListener', '通知使用权', () => guideOnly('通知使用权')),
    },
    {
      id: 'capture',
      title: '屏幕捕获',
      why: '信任环屏幕镜像与截屏分析（浏览器授权后按会话共享）',
      granted: captureReady || (hostPerm?.captureReady ?? false),
      icon: ScreenShare,
      actionLabel: captureReady ? '可用' : '不可用',
      action: () =>
        void runPermissionAction('capture', '屏幕捕获', () =>
          toast({
            title: captureReady
              ? '屏幕捕获可用：在信任环点中心即可发起屏幕镜像，授权只对本次会话生效'
              : '当前环境不支持屏幕捕获',
          }),
        ),
    },
  ]

  const readyCount = rows.filter((row) => row.granted).length
  const missing = rows.filter((row) => !row.granted).map((row) => row.title)

  const pickContact = async () => {
    try {
      const result = await invokeNative('chooseContact')
      if (result?.phoneNumber || result?.displayName) {
        setContact({ displayName: result.displayName || '联系人', phoneNumber: result.phoneNumber || '' })
        setContactOpen(true)
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持选择联系人' })
      else toast({ title: '选择联系人失败，请稍后重试' })
    }
  }

  const callContact = async () => {
    if (!contact?.phoneNumber) {
      toast({ title: '请先选择一个联系人或号码' })
      return
    }
    try {
      await invokeNative('makePhoneCall', { phoneNumber: contact.phoneNumber })
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持直接拨号' })
      else toast({ title: '拨号失败，请检查拨号权限' })
    }
  }

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <ShieldCheck className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-title font-semibold text-foreground">权限中心</p>
              {embedded && <Badge tone="success">Khy 客户端宿主</Badge>}
              <Badge tone={readyCount === rows.length ? 'success' : 'warning'}>
                {readyCount}/{rows.length} 已就绪
              </Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              {missing.length === 0 ? '全部授权已就绪' : `缺少：${missing.join('、')}`}
            </p>
          </div>
        </div>
      </section>

      <section className="overflow-hidden rounded-lg border border-border bg-surface">
        {rows.map((row, index) => {
          const Icon = row.icon
          return (
            <div
              key={row.id}
              className={index === 0 ? 'list-row min-h-tap py-3' : 'list-row min-h-tap border-t border-border py-3'}
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <Icon className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="text-body text-foreground">{row.title}</span>
                  <Badge tone={row.granted ? 'success' : 'neutral'}>{row.granted ? '已就绪' : '未授权'}</Badge>
                </span>
                <span className="mt-0.5 block text-caption text-muted-foreground">{row.why}</span>
              </span>
              <Button variant="secondary" className="shrink-0 px-3" onClick={row.action}>
                {row.actionLabel}
              </Button>
            </div>
          )
        })}
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning">
            <BatteryCharging className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-body font-medium text-foreground">电池与后台运行</p>
              <Badge tone={hostPerm?.batteryIgnoring ? 'success' : 'neutral'}>
                {hostPerm?.batteryIgnoring ? '已放行' : '非权限位'}
              </Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              省电策略冻结后台时，无障碍会掉线、助手与电脑断连；需要把本应用加入电池白名单并允许后台活动。
            </p>
          </div>
        </div>
        <Button
          variant="secondary"
          className="mt-3"
          onClick={() => void runPermissionAction('battery', '电池白名单', () => void openSystemSettings('电池与后台运行'))}
        >
          打开系统设置
        </Button>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-body font-medium text-foreground">敏感数据</p>
            <p className="mt-1 text-caption text-muted-foreground">短信 / 联系人 / 通话记录 / 日历默认全部关闭，仅本机处理、不上传云端。</p>
          </div>
          <Badge tone="neutral">默认关闭</Badge>
        </div>
        <div className="mt-3 overflow-hidden rounded-md border border-border">
          {SENSITIVE_ROWS.map((row) => {
            const Icon = row.icon
            const kind = row.id as SensitiveKind
            const state = sensitive?.[kind]
            const checked = embedded && hostCaps.sensitiveData ? (state?.enabled ?? false) : false
            return (
              <div key={row.id} className="list-row min-h-tap py-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-muted text-muted-foreground">
                  <Icon className="size-4" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body text-foreground">{row.title}</span>
                  <span className="block text-caption text-muted-foreground">
                    {row.note}
                    {checked && state && !state.permissionGranted ? ' · 已开启但未授权' : ''}
                  </span>
                </span>
                {checked && hostCaps.sensitiveData && (
                  <Button
                    variant="secondary"
                    className="shrink-0 px-3"
                    loading={sensitiveBusy === `query_${kind}`}
                    onClick={async () => {
                      setSensitiveBusy(`query_${kind}`)
                      try {
                        const result = await queryHostSensitiveData(kind, 5)
                        setQueryResult({ title: row.title, items: result.items, message: result.message })
                      } finally {
                        setSensitiveBusy('')
                      }
                    }}
                  >
                    查看
                  </Button>
                )}
                <Switch
                  checked={checked}
                  onChange={async (next) => {
                    if (!embedded || !hostCaps.sensitiveData) {
                      toast({ title: `${row.title}默认关闭；开启需要 Khy 客户端的原生权限授权，当前独立 Web APK 不支持` })
                      return
                    }
                    setSensitiveBusy(kind)
                    try {
                      const result = await setHostSensitiveData(kind, next)
                      toast({ title: result.message || (result.ok ? `${row.title}已${next ? '开启' : '关闭'}` : '操作失败') })
                      await refreshHost()
                    } finally {
                      setSensitiveBusy('')
                    }
                  }}
                />
              </div>
            )
          })}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="secondary" disabled={caps.chooseContact === false} onClick={() => void pickContact()}>
            <Users className="size-4" aria-hidden />
            选择联系人
          </Button>
          <Button variant="secondary" disabled={caps.makePhoneCall === false || !contact} onClick={() => void callContact()}>
            <Phone className="size-4" aria-hidden />
            拨打电话
          </Button>
          <Button
            variant="ghost"
            onClick={async () => {
              setContact(null)
              if (embedded && hostCaps.sensitiveData) {
                const result = await clearHostSensitiveCache()
                toast({ title: result.message || '已清除本机敏感数据缓存' })
              } else {
                toast({ title: '已清除本机敏感数据缓存' })
              }
              setCacheCleared(true)
            }}
          >
            <Trash2 className="size-4" aria-hidden />
            清除本机缓存
          </Button>
        </div>
        {cacheCleared && <p className="mt-2 text-caption text-success">本机敏感数据缓存已清空。</p>}
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-surface-muted text-primary">
            <Terminal className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-body font-medium text-foreground">提权代理（参考）</p>
              <Badge tone="neutral">不算授权位</Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              部分系统命令需要 shell 层（uid 2000）；提权代理与上面的授权位分开，不参与权限就绪计数。
            </p>
          </div>
        </div>
        <Button variant="secondary" className="mt-3" onClick={() => navigate('/device/shell')}>
          <Terminal className="size-4" aria-hidden />
          查看 Shell 提权说明
        </Button>
      </section>

      <Dialog
        open={contactOpen}
        onClose={() => setContactOpen(false)}
        title="已选择联系人"
        footer={
          <>
            <Button variant="secondary" onClick={() => setContactOpen(false)}>
              关闭
            </Button>
            <Button onClick={() => void callContact()}>拨打电话</Button>
          </>
        }
      >
        <div className="space-y-2 text-body">
          <p className="text-foreground">{contact?.displayName || '联系人'}</p>
          <p className="font-mono text-caption text-muted-foreground">{contact?.phoneNumber || '无号码'}</p>
        </div>
      </Dialog>

      <Dialog
        open={!!queryResult}
        onClose={() => setQueryResult(null)}
        title={queryResult ? `${queryResult.title} · 前 5 条` : '敏感数据'}
        description="仅在本机读取，不上传云端"
        footer={
          <Button variant="secondary" onClick={() => setQueryResult(null)}>
            关闭
          </Button>
        }
      >
        {queryResult && (
          <div className="space-y-2">
            {queryResult.message && <p className="text-caption text-muted-foreground">{queryResult.message}</p>}
            {queryResult.items.length === 0 ? (
              <p className="text-caption text-muted-foreground">没有读取到记录，或尚未授权对应系统权限。</p>
            ) : (
              <pre className="max-h-[52dvh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-muted p-3 font-mono text-caption text-foreground">
                {JSON.stringify(queryResult.items, null, 2)}
              </pre>
            )}
          </div>
        )}
      </Dialog>
    </div>
  )
}
