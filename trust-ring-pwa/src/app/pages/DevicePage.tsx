import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Bluetooth,
  Camera,
  CheckCircle2,
  ChevronRight,
  ClipboardCopy,
  History,
  Image as ImageIcon,
  Info,
  MapPin,
  MonitorSmartphone,
  Orbit,
  Plus,
  QrCode,
  RefreshCw,
  ScreenShare,
  Settings,
  Share2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Terminal,
  Wifi,
} from 'lucide-react'

import { deviceTypeLabel } from '@/app/trust-ring/services'
import { KhyBrandTile } from '@/app/components/brand/KhyBrandMark'
import { osLabel } from '@/app/trust-ring/platform'
import { khyHostStatusLabel } from '@/app/trust-ring/khyHost'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { invokeNative, isNativeApiAvailable } from '@/shared/bridge'
import type { NativeSystemInfo } from '@/shared/bridge/types'
import { APP_VERSION } from '@/shared/config/app'
import { cn } from '@/shared/lib/cn'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { useToast } from '@/shared/ui/Toast'

type CapabilityKey = 'scanCode' | 'getLocation' | 'chooseImage' | 'getClipboardData' | 'shareText' | 'openSetting'

const CAPABILITY_LABELS: Array<{ key: CapabilityKey; label: string; icon: typeof QrCode }> = [
  { key: 'scanCode', label: '扫码', icon: QrCode },
  { key: 'getLocation', label: '定位', icon: MapPin },
  { key: 'chooseImage', label: '相册', icon: ImageIcon },
  { key: 'getClipboardData', label: '剪贴板', icon: ClipboardCopy },
  { key: 'shareText', label: '系统分享', icon: Share2 },
  { key: 'openSetting', label: '权限设置', icon: ShieldCheck },
]

function nativeErrorText(error: unknown): string | null {
  const code = (error as { code?: string } | null)?.code
  if (code === 'cancelled') return null
  if (code === 'unsupported') return '当前环境不支持这项设备能力'
  if (code === 'denied') return '需要授权后才能使用'
  if (code === 'privacy') return '请先同意隐私协议'
  if (code === 'timeout') return '操作超时，请稍后重试'
  return '操作失败，请稍后重试'
}

export function DevicePage() {
  const tr = useTrustRing()
  const navigate = useNavigate()
  const { toast } = useToast()
  const [caps, setCaps] = useState<Record<CapabilityKey, boolean | null>>({
    scanCode: null,
    getLocation: null,
    chooseImage: null,
    getClipboardData: null,
    shareText: null,
    openSetting: null,
  })
  const [systemInfo, setSystemInfo] = useState<NativeSystemInfo | null>(null)
  const [dialog, setDialog] = useState<{ title: string; lines: string[]; image?: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    const keys = CAPABILITY_LABELS.map((item) => item.key)
    Promise.all(keys.map((key) => isNativeApiAvailable(key)))
      .then((values) => {
        if (cancelled) return
        const next = {} as Record<CapabilityKey, boolean | null>
        keys.forEach((key, index) => {
          next[key] = values[index]
        })
        setCaps(next)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const self = tr.selfDevice
  const onlinePeers = tr.peers.filter((peer) => peer.online).length
  const devicesInRing = 1 + onlinePeers
  const hostOnline = tr.khyHostInfo.status === 'online'
  const hostTone = hostOnline ? 'success' : tr.khyHostInfo.status === 'idle' ? 'neutral' : 'warning'

  const runNative = async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      const text = nativeErrorText(error)
      if (text) toast({ title: text })
    } finally {
      setBusy(false)
    }
  }

  const scanCode = () =>
    runNative(async () => {
      const result = await invokeNative('scanCode')
      setDialog({ title: '扫码结果', lines: [result.result || '未识别到内容'] })
    })

  const chooseImage = () =>
    runNative(async () => {
      const result = await invokeNative('chooseImage', { count: 1, sourceType: ['album', 'camera'] })
      const path = result.tempFilePaths?.[0]
      if (!path) return
      setDialog({ title: '已选择图片', lines: ['图片已临时读取，可用于发送到对话或进入信任环。'], image: path })
    })

  const getLocation = () =>
    runNative(async () => {
      const result = await invokeNative('getLocation', { type: 'gcj02', isHighAccuracy: true })
      setDialog({
        title: '当前位置',
        lines: [`纬度：${result.latitude.toFixed(6)}`, `经度：${result.longitude.toFixed(6)}`, `精度：约 ${Math.round(result.accuracy)} 米`],
      })
    })

  const readClipboard = () =>
    runNative(async () => {
      const result = await invokeNative('getClipboardData')
      const text = typeof result.data === 'string' ? result.data : ''
      setDialog({ title: '剪贴板文本', lines: [text.trim() || '剪贴板里没有文本'] })
    })

  const loadSystemInfo = () =>
    runNative(async () => {
      const info = await invokeNative('getSystemInfo')
      setSystemInfo(info)
      setDialog({
        title: '系统信息',
        lines: [
          `设备：${info.manufacturer} ${info.model}`,
          `系统：${info.system} ${info.release}`,
          `屏幕：${info.screenWidth} × ${info.screenHeight}`,
          `应用版本：${APP_VERSION}`,
        ],
      })
    })

  const shareDevice = () =>
    runNative(async () => {
      const text = `我正在使用 KhyAiHub：${self?.name ?? '本机'} · ${self ? deviceTypeLabel(self.type) : '设备'}`
      await invokeNative('shareText', { title: 'KhyAiHub 设备', text })
      toast({ title: '已调起系统分享' })
    })

  const toggleSetting = () =>
    runNative(async () => {
      await invokeNative('openSetting')
      toast({ title: '已打开系统权限设置' })
    })

  const startBleScan = () =>
    runNative(async () => {
      if (!tr.bleSupported) {
        toast({ title: '当前环境没有可用的蓝牙' })
        return
      }
      await tr.startBleScan()
      toast({ title: tr.bleScanning ? '正在扫描附近蓝牙设备' : '已开始扫描附近蓝牙设备' })
    })

  const quickActions: Array<{
    key: string
    label: string
    icon: typeof QrCode
    api?: CapabilityKey
    run: () => void
    primary?: boolean
  }> = [
    { key: 'scan', label: '扫码', icon: QrCode, api: 'scanCode', run: () => void scanCode(), primary: true },
    { key: 'image', label: '选图', icon: ImageIcon, api: 'chooseImage', run: () => void chooseImage() },
    { key: 'location', label: '定位', icon: MapPin, api: 'getLocation', run: () => void getLocation() },
    { key: 'clipboard', label: '剪贴板', icon: ClipboardCopy, api: 'getClipboardData', run: () => void readClipboard() },
    { key: 'system', label: '系统信息', icon: Info, run: () => void loadSystemInfo() },
    { key: 'share', label: '分享设备', icon: Share2, api: 'shareText', run: () => void shareDevice() },
    { key: 'bluetooth', label: '蓝牙扫描', icon: Bluetooth, run: () => void startBleScan() },
    { key: 'setting', label: '权限设置', icon: ShieldCheck, api: 'openSetting', run: () => void toggleSetting() },
  ]

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/85 px-4 py-3 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <KhyBrandTile size={36} />
          <div className="min-w-0 flex-1">
            <h1 className="text-title font-semibold text-foreground">设备</h1>
            <p className="truncate text-caption text-muted-foreground">
              {self ? `${self.name} · ${deviceTypeLabel(self.type)}${self.os ? ` · ${osLabel(self.os)}` : ''}` : '本机设备'}
            </p>
          </div>
          <button
            type="button"
            aria-label="系统信息"
            onClick={() => void loadSystemInfo()}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Info className="size-5" aria-hidden />
          </button>
        </div>
      </header>

      <div className="flex-1 space-y-4 px-4 py-4">
        <section className="rounded-lg border border-border bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-title font-semibold text-foreground">设备能力</p>
              <p className="mt-0.5 text-caption text-muted-foreground">当前宿主提供的能力会直接可用；未提供的能力如实标记。</p>
            </div>
            <Badge className="shrink-0 whitespace-nowrap" tone={hostOnline ? 'success' : 'neutral'}>
              {hostOnline ? '主机在线' : '未连接'}
            </Badge>
          </div>
          <div className="mt-3 overflow-hidden rounded-md border border-border">
            {CAPABILITY_LABELS.map(({ key, label, icon: Icon }) => {
              const available = caps[key]
              return (
                <div key={key} className="list-row min-h-tap py-2.5">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                    <Icon className="size-4" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1 text-body text-foreground">{label}</span>
                  {available === null ? (
                    <span className="text-caption text-muted-foreground">检测中</span>
                  ) : available ? (
                    <span className="flex items-center gap-1 text-caption text-success">
                      <CheckCircle2 className="size-4" aria-hidden />
                      可用
                    </span>
                  ) : (
                    <span className="text-caption text-muted-foreground">当前环境不支持</span>
                  )}
                </div>
              )
            })}
            <div className="list-row min-h-tap py-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-muted text-muted-foreground">
                <Smartphone className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1 text-body text-foreground">屏幕控制 / 无障碍</span>
              <span className="text-caption text-muted-foreground">需在 Khy 客户端内使用</span>
            </div>
            <button
              type="button"
              className="list-row min-h-tap w-full py-2.5 text-left active:bg-accent"
              onClick={() => navigate('/device/shell')}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <Terminal className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">Shell 命令</span>
                <span className="block text-caption text-muted-foreground">白名单：am, pm, dumpsys, input…</span>
              </span>
              <Badge tone="warning">未接入提权</Badge>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
            <button
              type="button"
              className="list-row min-h-tap w-full border-t border-border py-2.5 text-left active:bg-accent"
              onClick={() => navigate('/device/permissions')}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <ShieldCheck className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">权限中心</span>
                <span className="block text-caption text-muted-foreground">系统授权、敏感数据与提权说明</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
            <button
              type="button"
              className="list-row min-h-tap w-full border-t border-border py-2.5 text-left active:bg-accent"
              onClick={() => navigate('/settings/cross-device')}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <MonitorSmartphone className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">跨端互联</span>
                <span className="block text-caption text-muted-foreground">扫码配对电脑 · 电脑远控 · 出向链路</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
            <button
              type="button"
              className="list-row min-h-tap w-full border-t border-border py-2.5 text-left active:bg-accent"
              onClick={() => navigate('/settings/cross-device')}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-muted text-muted-foreground">
                <ScreenShare className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">屏幕串流 / 电脑桌面投屏</span>
                <span className="block text-caption text-muted-foreground">实时画面与反向操控</span>
              </span>
              <Badge tone="neutral">需 Khy 客户端</Badge>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          </div>
        </section>

        <section>
          <h2 className="px-1 pb-2 text-title font-semibold text-foreground">快捷操作</h2>
          <div className="grid grid-cols-4 gap-2.5">
            {quickActions.map((action) => {
              const Icon = action.icon
              const available = action.api ? caps[action.api] !== false : true
              return (
                <button
                  key={action.key}
                  type="button"
                  disabled={busy || !available}
                  onClick={action.run}
                  className={cn(
                    'flex min-h-[84px] flex-col items-center justify-center gap-1.5 rounded-lg border p-2 text-center transition-colors active:scale-[0.97] disabled:opacity-40',
                    action.primary
                      ? 'border-primary bg-gradient-to-br from-primary to-warning text-primary-foreground'
                      : 'border-border bg-surface text-foreground active:bg-accent',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-9 items-center justify-center rounded-full',
                      action.primary ? 'bg-primary-foreground/15 text-primary-foreground' : 'bg-primary/15 text-primary',
                    )}
                  >
                    <Icon className="size-5" aria-hidden />
                  </span>
                  <span className="text-caption font-medium">{action.label}</span>
                </button>
              )
            })}
          </div>
        </section>

        <section className="rounded-lg border border-border bg-surface p-4">
          <div className="flex items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
              <Sparkles className="size-5" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-body font-medium text-foreground">Amoo 服务</p>
              <p className="mt-0.5 text-caption text-muted-foreground">
                {hostOnline ? `已连接 ${tr.khyHost?.name || 'Khy-OS 主机'}，可在聊天页把任务交给 Amoo 执行。` : `当前状态：${khyHostStatusLabel(tr.khyHostInfo.status)}。连接 Khy-OS 主机后启用远程对话。`}
              </p>
            </div>
            <Badge className="shrink-0 whitespace-nowrap" tone={hostTone}>
              {hostOnline ? '已连接' : '未连接'}
            </Badge>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => navigate('/settings')}>
              <Settings className="size-4" aria-hidden />
              主机设置
            </Button>
            <Button variant="ghost" onClick={() => navigate('/chat')}>
              <Sparkles className="size-4" aria-hidden />
              打开聊天
            </Button>
          </div>
        </section>

        <section className="rounded-lg border border-primary/30 bg-primary-soft p-4">
          <div className="flex items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
              <Orbit className="size-5" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-body font-medium text-foreground">信任环</p>
                <Badge tone="primary">{devicesInRing} 台在环</Badge>
              </div>
              <p className="mt-1 text-caption text-muted-foreground">
                Wi-Fi 与蓝牙同时可用时自动一起用；默认不远程、不登录。把手机、电脑与附近设备拖进同一个环即可流转图片、剪贴板、屏幕与应用。
              </p>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={() => navigate('/trust-ring')}>
              <Orbit className="size-4" aria-hidden />
              进入信任环
            </Button>
            <Button variant="secondary" onClick={() => navigate('/connect')}>
              <Plus className="size-4" aria-hidden />
              添加设备
            </Button>
            <Button variant="secondary" onClick={() => navigate('/tasks')}>
              <History className="size-4" aria-hidden />
              流转记录
            </Button>
          </div>
        </section>

        <section className="rounded-lg border border-border bg-surface p-4">
          <p className="text-body font-medium text-foreground">设备信息</p>
          <dl className="mt-3 space-y-2 font-mono text-caption">
            {[
              ['设备名称', self?.name ?? '未就绪'],
              ['设备类型', self ? deviceTypeLabel(self.type) : '—'],
              ['操作系统', self?.os ? osLabel(self.os) || self.os : '—'],
              ['应用版本', `v${APP_VERSION}`],
              ['在环设备', `${devicesInRing} 台`],
              ['当前网络', hostOnline ? 'Khy-OS 主机在线' : '仅本机 / 局域网'],
            ].map(([label, value]) => (
              <div key={label} className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 truncate text-foreground">{value}</dd>
              </div>
            ))}
          </dl>
          {systemInfo && (
            <div className="mt-3 flex items-center gap-2 rounded-md bg-surface-muted px-3 py-2 text-caption text-muted-foreground">
              <Wifi className="size-4 text-primary" aria-hidden />
              {systemInfo.manufacturer} {systemInfo.model} · {systemInfo.system} {systemInfo.release}
            </div>
          )}
        </section>

        <div className="grid grid-cols-2 gap-2">
          <Button variant="secondary" onClick={() => navigate('/connect')}>
            <RefreshCw className="size-4" aria-hidden />
            配对设备
          </Button>
          <Button variant="secondary" onClick={() => navigate('/files')}>
            <Camera className="size-4" aria-hidden />
            文件与媒体
          </Button>
        </div>
      </div>

      <Dialog
        open={!!dialog}
        onClose={() => setDialog(null)}
        title={dialog?.title}
        footer={
          <Button variant="secondary" onClick={() => setDialog(null)}>
            关闭
          </Button>
        }
      >
        {dialog && (
          <div className="space-y-3">
            {dialog.image && <img src={dialog.image} alt="已选图片" className="max-h-64 w-full rounded-md object-contain" />}
            {dialog.lines.map((line, index) => (
              <p key={index} className="whitespace-pre-wrap break-words rounded-md bg-surface-muted p-3 text-body text-foreground">
                {line}
              </p>
            ))}
          </div>
        )}
      </Dialog>
    </div>
  )
}

