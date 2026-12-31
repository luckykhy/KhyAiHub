import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Cable,
  ExternalLink,
  Link2,
  MonitorSmartphone,
  Play,
  QrCode,
  RefreshCw,
  ScreenShare,
  Server,
  Square,
  Trash2,
  Upload,
} from 'lucide-react'

import {
  CROSS_DEVICE_CHANGED_EVENT,
  listPairingConnections,
  parsePairingInput,
  removePairingConnection,
  savePairingConnection,
  type PairingConnection,
} from '@/app/khy-os/crossDevice'
import { bridgeStatusLabel, useBridge } from '@/app/khy-os/bridge'
import {
  configureHostDeviceLink,
  getHostClipboardSync,
  getHostDesktopMirror,
  getHostDeviceLinkStatus,
  getHostNotificationMirror,
  getHostScreenStream,
  openHostPcRemote,
  setHostClipboardSync,
  setHostDeviceLinkEnabled,
  setHostNotificationMirror,
  startHostDesktopMirror,
  startHostScreenStream,
  stopHostDesktopMirror,
  stopHostScreenStream,
  transferHostFileToPc,
  type HostDeviceLinkStatus,
  type HostLinkControlState,
} from '@/app/khy-os/hostProtocol'
import { useKhyHost } from '@/app/khy-os/useKhyHost'
import { usePageTitle } from '@/app/layout/PageTitle'
import { openClientExternalUrl } from '@/app/trust-ring/khyClientBridge'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { getBridgeMode, initBridge, invokeNative } from '@/shared/bridge'
import { Badge, type BadgeTone } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Switch, Textarea } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

const EMPTY_LINK_STATE: HostLinkControlState = { available: false, enabled: false, running: false, detail: '' }

function HostRow({
  name,
  note,
  state,
  tone,
  children,
}: {
  name: string
  note: string
  state: string
  tone: BadgeTone
  children?: ReactNode
}) {
  return (
    <div className="list-row min-h-tap py-2.5">
      <span className="min-w-0 flex-1">
        <span className="block text-body text-foreground">{name}</span>
        <span className="block text-caption text-muted-foreground">{note}</span>
      </span>
      {children}
      <Badge tone={tone}>{state}</Badge>
    </div>
  )
}

async function openExternal(url: string): Promise<boolean> {
  if (await openClientExternalUrl(url)) return true
  let mode: string | undefined = getBridgeMode()
  if (!mode) {
    try {
      mode = await initBridge()
    } catch {
      mode = 'browser'
    }
  }
  if (mode === 'native') {
    try {
      await invokeNative('openUrl', { url })
      return true
    } catch {
      return false
    }
  }
  const opened = window.open(url, '_blank', 'noopener,noreferrer')
  return opened !== null
}

export function CrossDevicePage() {
  usePageTitle('跨端互联')
  const navigate = useNavigate()
  const { toast } = useToast()
  const tr = useTrustRing()
  const { snapshot: bridgeSnapshot } = useBridge()
  const { embedded, caps } = useKhyHost()
  const [connections, setConnections] = useState<PairingConnection[]>(() => listPairingConnections())
  const [pairInput, setPairInput] = useState('')
  const [remoteInput, setRemoteInput] = useState('')
  const [scanBusy, setScanBusy] = useState(false)
  const [hostBusyId, setHostBusyId] = useState('')
  const [linkStatus, setLinkStatus] = useState<HostDeviceLinkStatus | null>(null)
  const [clip, setClip] = useState<HostLinkControlState>(EMPTY_LINK_STATE)
  const [notif, setNotif] = useState<HostLinkControlState>(EMPTY_LINK_STATE)
  const [screen, setScreen] = useState<HostLinkControlState>(EMPTY_LINK_STATE)
  const [desktop, setDesktop] = useState<HostLinkControlState>(EMPTY_LINK_STATE)
  const [hostAction, setHostAction] = useState('')

  useEffect(() => {
    const sync = () => setConnections(listPairingConnections())
    window.addEventListener(CROSS_DEVICE_CHANGED_EVENT, sync)
    return () => window.removeEventListener(CROSS_DEVICE_CHANGED_EVENT, sync)
  }, [])

  const refreshHost = async () => {
    if (!embedded) return
    const [nextLink, nextClip, nextNotif, nextScreen, nextDesktop] = await Promise.all([
      getHostDeviceLinkStatus(),
      getHostClipboardSync(),
      getHostNotificationMirror(),
      getHostScreenStream(),
      getHostDesktopMirror(),
    ])
    if (nextLink) setLinkStatus(nextLink)
    setClip(nextClip)
    setNotif(nextNotif)
    setScreen(nextScreen)
    setDesktop(nextDesktop)
  }

  useEffect(() => {
    if (!embedded) return
    void refreshHost()
    const timer = window.setInterval(() => {
      void refreshHost()
    }, 6000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded])

  const runHostAction = async (key: string, action: () => Promise<{ ok: boolean; message: string }>) => {
    setHostAction(key)
    try {
      const result = await action()
      if (result.message) toast({ title: result.message })
      await refreshHost()
    } finally {
      setHostAction('')
    }
  }

  const applyParsed = async (raw: string) => {
    const result = parsePairingInput(raw)
    if (result.kind === 'pairing') {
      savePairingConnection(result.connection)
      setConnections(listPairingConnections())
      setPairInput('')
      if (embedded && caps.deviceLink) {
        const configured = await configureHostDeviceLink({
          apiBaseUrl: result.connection.apiBaseUrl,
          wssPort: result.connection.wssPort,
          certFingerprint: result.connection.certFingerprint,
          enrollTicket: result.connection.enrollTicket,
          relayUrl: result.connection.relayUrl,
          relayRoom: result.connection.relayRoom,
          relayPeerDeviceId: result.connection.relayPeerDeviceId,
          relayCertFingerprint: result.connection.relayCertFingerprint,
        })
        toast({ title: configured.message || `已保存 ${result.connection.label} 的配对信息` })
        await refreshHost()
      } else {
        toast({ title: `已保存 ${result.connection.label} 的配对信息` })
      }
      return
    }
    if (result.kind === 'remote') {
      setRemoteInput(result.remoteLink)
      const existing = listPairingConnections().find((item) => item.apiBaseUrl === result.baseUrl)
      if (existing) {
        savePairingConnection({ ...existing, remoteLink: result.remoteLink })
      } else {
        savePairingConnection({
          id: `pc_${Date.now().toString(36)}`,
          label: `电脑 · ${new URL(result.baseUrl).host}`,
          apiBaseUrl: result.baseUrl,
          wssPort: '8792',
          certFingerprint: '',
          enrollTicket: '',
          relayUrl: '',
          relayRoom: '',
          relayPeerDeviceId: '',
          relayCertFingerprint: '',
          remoteLink: result.remoteLink,
          savedAt: Date.now(),
        })
      }
      setConnections(listPairingConnections())
      setPairInput('')
      toast({ title: `已识别电脑远控链接${result.pairCode ? `（配对码 ${result.pairCode.slice(0, 6)}…）` : ''}` })
      return
    }
    toast({ title: result.message })
  }

  const scan = async () => {
    setScanBusy(true)
    try {
      const result = await invokeNative('scanCode')
      if (result?.result) await applyParsed(result.result)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持扫码，请手动粘贴配对信息' })
      else if (code === 'denied') toast({ title: '需要相机权限后才能扫码' })
      else toast({ title: '扫码失败，请手动粘贴配对信息' })
    } finally {
      setScanBusy(false)
    }
  }

  const connectAsHost = async (connection: PairingConnection) => {
    setHostBusyId(connection.id)
    try {
      const info = await tr.connectKhyHost({ baseUrl: connection.apiBaseUrl, name: connection.label })
      toast({ title: info.status === 'online' ? '已连接为 KhyAiHub 主机' : `主机已保存：${info.status}` })
    } catch (error) {
      toast({ title: error instanceof Error && error.message ? error.message : '连接主机失败，请检查地址' })
    } finally {
      setHostBusyId('')
    }
  }

  const openRemote = async (link: string) => {
    const url = link.trim()
    if (!url) {
      toast({ title: '请先填写或扫描电脑远控链接' })
      return
    }
    if (embedded && caps.pcRemote) {
      const result = await openHostPcRemote(url)
      if (result.ok) {
        toast({ title: result.message || '已打开电脑远控' })
        return
      }
    }
    const ok = await openExternal(url)
    if (!ok) {
      toast({ title: '无法打开链接，请复制到浏览器访问' })
      return
    }
    toast({ title: '已打开电脑远控' })
  }

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <MonitorSmartphone className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-title font-semibold text-foreground">跨端互联</p>
              <Badge tone={bridgeSnapshot.status === 'online' ? 'success' : 'neutral'}>{bridgeStatusLabel(bridgeSnapshot.status)}</Badge>
              {embedded && <Badge tone="success">Khy 客户端宿主</Badge>}
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              扫码或粘贴电脑端的配对信息，连接 Khy-OS 后端与出向链路；也可以直接输入 `/r#p=` 远控链接在浏览器里查看任务与会话。
            </p>
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-body font-medium text-foreground">扫码配对电脑</p>
        <p className="mt-1 text-caption text-muted-foreground">
          配对载荷只包含后端地址、出向链路端口与证书指纹，不包含令牌；电脑端弹出二维码时直接用手机扫描。
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button loading={scanBusy} onClick={() => void scan()}>
            <QrCode className="size-4" aria-hidden />
            扫描配对二维码
          </Button>
        </div>
        <div className="mt-3 space-y-2">
          <Textarea
            label="或手动粘贴配对 JSON / 远控链接"
            value={pairInput}
            onChange={(event) => setPairInput(event.target.value)}
            placeholder='{"apiBaseUrl":"http://192.168.1.10:3000","wssPort":8792,"certFingerprint":"..."} 或 https://电脑地址/r#p=...'
            rows={3}
          />
          <Button variant="secondary" disabled={!pairInput.trim()} onClick={() => void applyParsed(pairInput)}>
            <Link2 className="size-4" aria-hidden />
            解析并保存
          </Button>
        </div>
      </section>

      {connections.length > 0 && (
        <section className="rounded-lg border border-border bg-surface p-4">
          <p className="text-body font-medium text-foreground">已配对电脑</p>
          <div className="mt-3 space-y-2">
            {connections.map((item) => (
              <div key={item.id} className="rounded-md border border-border bg-surface-muted p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-body font-medium text-foreground">{item.label}</p>
                    <p className="mt-0.5 break-all text-caption text-muted-foreground">{item.apiBaseUrl}</p>
                  </div>
                  <button
                    type="button"
                    aria-label={`移除 ${item.label}`}
                    onClick={() => {
                      removePairingConnection(item.id)
                      setConnections(listPairingConnections())
                      toast({ title: '已移除配对信息' })
                    }}
                    className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </button>
                </div>
                <div className="mt-2 space-y-1 text-caption text-muted-foreground">
                  <p>出向链路端口：{item.wssPort || '8792'} · 证书指纹：{item.certFingerprint ? `${item.certFingerprint.slice(0, 12)}…` : '未提供'}</p>
                  {item.relayUrl && <p>Relay：{item.relayUrl}{item.relayRoom ? ` · 房间 ${item.relayRoom}` : ''}</p>}
                  {item.remoteLink && <p className="break-all">远控：{item.remoteLink}</p>}
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    className="px-3"
                    loading={hostBusyId === item.id}
                    onClick={() => void connectAsHost(item)}
                  >
                    <Server className="size-4" aria-hidden />
                    用作 KhyAiHub 主机
                  </Button>
                  {item.remoteLink && (
                    <Button variant="secondary" className="px-3" onClick={() => void openRemote(item.remoteLink)}>
                      <ExternalLink className="size-4" aria-hidden />
                      打开电脑远控
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-body font-medium text-foreground">电脑远控</p>
        <p className="mt-1 text-caption text-muted-foreground">
          粘贴电脑端复制的 `/r#p=...` 链接，在浏览器中查看工作区、任务、会话并发消息；viewer 只能查看，发消息与中止任务需要 operator 权限。
        </p>
        <div className="mt-3 space-y-2">
          <Textarea
            label="远控链接"
            value={remoteInput}
            onChange={(event) => setRemoteInput(event.target.value)}
            placeholder="https://电脑地址/r#p=xxxx"
            rows={2}
          />
          <Button disabled={!remoteInput.trim()} onClick={() => void openRemote(remoteInput)}>
            <ExternalLink className="size-4" aria-hidden />
            打开电脑远控
          </Button>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-body font-medium text-foreground">设备出向链路</p>
            <p className="mt-0.5 truncate text-caption text-muted-foreground">
              {embedded && linkStatus
                ? `${linkStatus.link || '未连接'} · 鉴权 ${linkStatus.auth || '—'}${linkStatus.deviceId ? ` · ${linkStatus.deviceId}` : ''}`
                : bridgeSnapshot.detail || '尚未配置助手桥'}
            </p>
          </div>
          <div className="flex shrink-0 gap-2">
            {embedded && caps.deviceLink && (
              <>
                <Button
                  variant="secondary"
                  className="px-3"
                  loading={hostAction === 'link-on'}
                  onClick={() => void runHostAction('link-on', () => setHostDeviceLinkEnabled(true))}
                >
                  连接
                </Button>
                <Button
                  variant="ghost"
                  className="px-3"
                  loading={hostAction === 'link-off'}
                  onClick={() => void runHostAction('link-off', () => setHostDeviceLinkEnabled(false))}
                >
                  断开
                </Button>
              </>
            )}
            <Button variant="secondary" className="px-3" onClick={() => navigate('/settings/bridge')}>
              <Cable className="size-4" aria-hidden />
              助手桥
            </Button>
          </div>
        </div>
        {embedded && linkStatus && (
          <p className="mt-2 text-caption text-muted-foreground">
            出向链路：{linkStatus.connected ? '已连接' : '未连接'} · 鉴权：{linkStatus.authenticated ? '已通过' : '未通过'}
            {linkStatus.error ? ` · ${linkStatus.error}` : linkStatus.detail ? ` · ${linkStatus.detail}` : ''}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="ghost" className="px-3" onClick={() => navigate('/device')}>
            返回设备
          </Button>
          <Button variant="ghost" className="px-3" onClick={() => navigate('/device/shell')}>
            Shell 提权
          </Button>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center gap-2">
          <RefreshCw className="size-4 text-primary" aria-hidden />
          <p className="text-body font-medium text-foreground">跨端能力状态</p>
        </div>
        <div className="mt-3 overflow-hidden rounded-md border border-border">
          <HostRow
            name="文件传输"
            note="手机 ↔ 电脑双向传输与断点续传"
            state={!embedded ? '需 Khy 客户端' : caps.fileTransfer ? '可用' : '宿主未提供'}
            tone={!embedded ? 'neutral' : caps.fileTransfer ? 'success' : 'warning'}
          >
            {caps.fileTransfer && (
              <Button
                variant="secondary"
                className="shrink-0 px-3"
                loading={hostAction === 'file'}
                onClick={() => void runHostAction('file', transferHostFileToPc)}
              >
                <Upload className="size-4" aria-hidden />
                发送文件
              </Button>
            )}
          </HostRow>
          <HostRow
            name="剪贴板双向同步"
            note={clip.detail || '默认关闭；仅文本，带回声抑制'}
            state={!embedded ? '需 Khy 客户端' : !caps.clipboardSync ? '宿主未提供' : clip.enabled ? '已开启' : '已关闭'}
            tone={!embedded ? 'neutral' : !caps.clipboardSync ? 'warning' : clip.enabled ? 'success' : 'neutral'}
          >
            {caps.clipboardSync && (
              <Switch
                checked={clip.enabled}
                onChange={(next) => void runHostAction('clip', () => setHostClipboardSync(next))}
              />
            )}
          </HostRow>
          <HostRow
            name="通知镜像"
            note={notif.detail || '默认关闭；验证码与银行类默认屏蔽'}
            state={!embedded ? '需 Khy 客户端' : !caps.notificationMirror ? '宿主未提供' : notif.enabled ? '已开启' : '已关闭'}
            tone={!embedded ? 'neutral' : !caps.notificationMirror ? 'warning' : notif.enabled ? 'success' : 'neutral'}
          >
            {caps.notificationMirror && (
              <Switch
                checked={notif.enabled}
                onChange={(next) => void runHostAction('notif', () => setHostNotificationMirror(next))}
              />
            )}
          </HostRow>
          <HostRow
            name="手机屏幕串流"
            note={screen.detail || 'MJPEG / H.264 实时画面到电脑'}
            state={!embedded ? '需 Khy 客户端' : !caps.screenStream ? '宿主未提供' : screen.running ? '串流中' : '待机'}
            tone={!embedded ? 'neutral' : !caps.screenStream ? 'warning' : screen.running ? 'success' : 'neutral'}
          >
            {caps.screenStream && (
              <Button
                variant="secondary"
                className="shrink-0 px-3"
                loading={hostAction === 'screen'}
                onClick={() => void runHostAction('screen', screen.running ? stopHostScreenStream : startHostScreenStream)}
              >
                {screen.running ? <Square className="size-4" aria-hidden /> : <ScreenShare className="size-4" aria-hidden />}
                {screen.running ? '停止' : '开始'}
              </Button>
            )}
          </HostRow>
          <HostRow
            name="电脑桌面投屏"
            note={desktop.detail || '电脑桌面投到手机并反向操控'}
            state={!embedded ? '需 Khy 客户端' : !caps.desktopMirror ? '宿主未提供' : desktop.running ? '投屏中' : '待机'}
            tone={!embedded ? 'neutral' : !caps.desktopMirror ? 'warning' : desktop.running ? 'success' : 'neutral'}
          >
            {caps.desktopMirror && (
              <Button
                variant="secondary"
                className="shrink-0 px-3"
                loading={hostAction === 'desktop'}
                onClick={() =>
                  void runHostAction('desktop', desktop.running ? stopHostDesktopMirror : () => startHostDesktopMirror(true))
                }
              >
                {desktop.running ? <Square className="size-4" aria-hidden /> : <Play className="size-4" aria-hidden />}
                {desktop.running ? '停止' : '开始'}
              </Button>
            )}
          </HostRow>
          <HostRow
            name="敏感数据"
            note="短信 / 联系人 / 通话 / 日历，默认关闭"
            state="默认关闭"
            tone="neutral"
          >
            <Button variant="secondary" className="shrink-0 px-3" onClick={() => navigate('/device/permissions')}>
              管理
            </Button>
          </HostRow>
          <HostRow
            name="电脑远控"
            note="通过 /r#p= 链接查看任务与会话"
            state="可用"
            tone="success"
          />
        </div>
        {!embedded && (
          <p className="mt-2 text-caption text-muted-foreground">
            当前为独立 Web APK，未检测到 Khy 客户端宿主；以上原生能力保持如实标注。在 Khy 客户端内嵌打开后，将自动通过宿主协议执行。
          </p>
        )}
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-body font-medium text-foreground">配对步骤</p>
        <ul className="mt-2 space-y-1.5 text-caption text-muted-foreground">
          <li>1. 在电脑上启动 Khy-OS，并打开「扫码配对」窗口。</li>
          <li>2. 手机点上方「扫描配对二维码」，或复制电脑生成的配对信息粘贴解析。</li>
          <li>3. 配对信息保存后，可把该地址用作 KhyAiHub 主机，并按需连接助手桥。</li>
          <li>4. 文件传输、剪贴板同步、通知镜像、屏幕串流与桌面投屏需要 Khy 客户端的原生通道；当前独立 Web APK 只如实展示状态。</li>
        </ul>
      </section>
    </div>
  )
}
