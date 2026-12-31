import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Bluetooth, Cloud, House, Orbit, Server, Settings, Sparkles } from 'lucide-react'

import { DeviceOrb, type OrbFlowState } from '@/app/components/trust-ring/DeviceOrb'
import { AppPicker } from '@/app/components/trust-ring/AppPicker'
import { ScreenViewer } from '@/app/components/trust-ring/ScreenViewer'
import { SelfScreenThumb } from '@/app/components/trust-ring/SelfScreenThumb'
import { avatarInitial, avatarPreset } from '@/app/components/trust-ring/avatar'
import type { AppEntry } from '@/app/trust-ring/apps'
import { KHY_HOST_ID, isKhyTaskTerminal, khyHostStatusLabel, khyTaskStateLabel } from '@/app/trust-ring/khyHost'
import { osLabel } from '@/app/trust-ring/platform'
import { SERVICES, canFlow, canProvide, getDeviceTypeMeta, getService } from '@/app/trust-ring/services'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import type { DeviceProfile, Flow, NearbyDevice, PeerDevice, ServiceId } from '@/app/trust-ring/types'
import { invokeNative } from '@/shared/bridge'
import { cn } from '@/shared/lib/cn'
import { storage } from '@/shared/lib/storage'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { Textarea } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

const PEER_RADIUS = 34
const NEARBY_RADIUS = 41
const ORB_ANGLES_KEY = 'khy-ring.orb-angles'

const STARS = [
  { x: 28, y: 92, r: 1.1, o: 0.5 },
  { x: 74, y: 138, r: 0.9, o: 0.35 },
  { x: 122, y: 86, r: 1.4, o: 0.55 },
  { x: 190, y: 62, r: 1, o: 0.4 },
  { x: 248, y: 108, r: 1.2, o: 0.5 },
  { x: 322, y: 84, r: 0.9, o: 0.45 },
  { x: 356, y: 152, r: 1.3, o: 0.4 },
  { x: 44, y: 214, r: 0.8, o: 0.4 },
  { x: 98, y: 268, r: 1.1, o: 0.35 },
  { x: 288, y: 232, r: 1, o: 0.45 },
  { x: 344, y: 296, r: 1.2, o: 0.35 },
  { x: 60, y: 356, r: 1.3, o: 0.4 },
  { x: 138, y: 398, r: 0.9, o: 0.3 },
  { x: 236, y: 372, r: 1.1, o: 0.4 },
  { x: 310, y: 430, r: 0.8, o: 0.35 },
  { x: 30, y: 486, r: 1, o: 0.3 },
  { x: 102, y: 542, r: 1.2, o: 0.35 },
  { x: 204, y: 566, r: 0.9, o: 0.3 },
  { x: 292, y: 520, r: 1.3, o: 0.4 },
  { x: 350, y: 590, r: 0.9, o: 0.3 },
  { x: 52, y: 646, r: 1.1, o: 0.3 },
  { x: 146, y: 688, r: 0.8, o: 0.3 },
  { x: 252, y: 662, r: 1, o: 0.35 },
  { x: 328, y: 722, r: 1.2, o: 0.3 },
  { x: 88, y: 764, r: 0.9, o: 0.25 },
  { x: 212, y: 792, r: 1, o: 0.3 },
]

function ringPosition(angle: number, radius: number): { left: number; top: number } {
  const rad = (angle * Math.PI) / 180
  return { left: 50 + radius * Math.cos(rad), top: 50 + radius * Math.sin(rad) }
}

function hostStatusHint(status: string): string {
  if (status === 'degraded') return '主机正在初始化，稍等片刻后自动重新探测。'
  if (status === 'restricted') return '真机壳内只允许 HTTPS；请在电脑端信任环里连接本机 Khy-OS。'
  if (status === 'needs-key') return '请到「设置 → KhyAiHub 主机」填写 Khy-OS 的 A2A API Key。'
  if (status === 'incompatible') return '请在 Khy-OS 确认 KHY_A2A_ENABLED=1（默认开启）并重启。'
  return '请确认电脑上的 Khy-OS 已启动（默认 13000 端口），且与本机在同一局域网。'
}

export function TrustRingPage() {
  const tr = useTrustRing()
  const navigate = useNavigate()
  const { toast } = useToast()

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [pinned, setPinned] = useState<{ serviceId: ServiceId; fromDeviceId: string } | null>(null)
  const [drag, setDrag] = useState<{ serviceId: ServiceId; fromDeviceId: string; x: number; y: number } | null>(null)
  const [promptText, setPromptText] = useState('')
  const [pickedApp, setPickedApp] = useState<AppEntry | null>(null)
  const [orbAngles, setOrbAngles] = useState<Record<string, number>>(() =>
    storage.get<Record<string, number>>(ORB_ANGLES_KEY, {}),
  )
  const [orbDragId, setOrbDragId] = useState<string | null>(null)
  const [nearbyDrag, setNearbyDrag] = useState<{
    key: string
    name: string
    kind: NearbyDevice['kind']
    x: number
    y: number
  } | null>(null)
  const [nearbyHover, setNearbyHover] = useState(false)
  const justDraggedRef = useRef(false)
  const justDraggedOrbRef = useRef(false)
  const justDraggedNearbyRef = useRef(false)
  const ringRef = useRef<HTMLDivElement>(null)

  const { bleSupported, startBleScan, stopBleScan } = tr

  const self = tr.selfDevice
  const peers = tr.peers
  const devices = useMemo<DeviceProfile[]>(() => (self ? [self, ...peers] : []), [self, peers])

  const selected = devices.find((device) => device.id === selectedId) ?? self
  const selectedMeta = selected ? getDeviceTypeMeta(selected.type) : null

  const activeService = drag?.serviceId ?? pinned?.serviceId ?? null
  const activeFromId = drag?.fromDeviceId ?? pinned?.fromDeviceId ?? null
  const activeFrom = activeFromId ? devices.find((device) => device.id === activeFromId) : undefined

  const flowsByTarget = useMemo(() => {
    const map = new Map<string, Flow[]>()
    for (const flow of tr.flows) {
      const list = map.get(flow.toDeviceId) ?? []
      list.push(flow)
      map.set(flow.toDeviceId, list)
    }
    return map
  }, [tr.flows])

  const serviceList = selected
    ? selected.id === KHY_HOST_ID
      ? SERVICES.filter((service) => service.id === 'task')
      : SERVICES.filter((service) => canProvide(selected.type, service.id))
    : []
  const nameOf = (id: string): string => devices.find((device) => device.id === id)?.name ?? '设备'

  // 进入信任环自动扫描附近蓝牙设备（真机壳内可用），离开时停止
  useEffect(() => {
    if (!bleSupported) return
    void startBleScan()
    return () => {
      void stopBleScan()
    }
  }, [bleSupported, startBleScan, stopBleScan])

  useEffect(() => {
    const current = tr.prompt
    if (!current) return
    setPromptText('')
    setPickedApp(null)
    if (current.serviceId !== 'clipboard') return
    let cancelled = false
    invokeNative('getClipboardData')
      .then((result) => {
        if (!cancelled && typeof result.data === 'string' && result.data.trim()) setPromptText(result.data)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [tr.prompt])

  const orbStateFor = (device: DeviceProfile): OrbFlowState => {
    if (!activeService || !activeFrom || device.id === activeFrom.id) return 'idle'
    if (peers.find((peer) => peer.id === device.id)?.transport === 'cloud') return 'blocked'
    if (peers.find((peer) => peer.id === activeFrom.id)?.transport === 'cloud') return 'blocked'
    if (device.id === KHY_HOST_ID) {
      if (activeFrom.id !== self?.id) return 'blocked'
      return activeService === 'task' ? 'ok' : 'blocked'
    }
    if (activeFrom.id === KHY_HOST_ID) return 'blocked'
    return canFlow(activeService, activeFrom.type, device.type) ? 'ok' : 'blocked'
  }

  const attemptFlow = (serviceId: ServiceId, fromId: string, toId: string) => {
    const from = devices.find((device) => device.id === fromId)
    const target = devices.find((device) => device.id === toId)
    if (!from || !target) return
    const service = getService(serviceId)
    if (peers.find((peer) => peer.id === fromId)?.transport === 'cloud' || peers.find((peer) => peer.id === toId)?.transport === 'cloud') {
      toast({ title: '云端设备不在当前局域网，暂不能流转' })
      return
    }
    if (target.id === KHY_HOST_ID || from.id === KHY_HOST_ID) {
      if (target.id === KHY_HOST_ID && from.id === self?.id && serviceId === 'task') {
        tr.startFlow(serviceId, fromId, toId)
        setPinned(null)
        setSelectedId(toId)
        return
      }
      toast({ title: 'Khy-OS 主机只接收来自本机的 AI 任务流转' })
      return
    }
    if (!canFlow(serviceId, from.type, target.type)) {
      toast({ title: `「${service.name}」不支持流转到 ${target.name}` })
      return
    }
    tr.startFlow(serviceId, fromId, toId)
    setPinned(null)
    setSelectedId(toId)
  }

  const handleServicePointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
    serviceId: ServiceId,
    fromDeviceId: string,
  ) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const startX = event.clientX
    const startY = event.clientY
    let dragging = false

    const findTarget = (x: number, y: number): string | null => {
      const element = document.elementFromPoint(x, y)
      const orb = element ? (element as HTMLElement).closest('[data-device-id]') : null
      return orb ? orb.getAttribute('data-device-id') : null
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (!dragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 10) return
        dragging = true
      }
      setDrag({ serviceId, fromDeviceId, x: moveEvent.clientX, y: moveEvent.clientY })
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setDrag(null)
    }

    const onUp = (upEvent: PointerEvent) => {
      cleanup()
      if (!dragging) return
      justDraggedRef.current = true
      window.setTimeout(() => {
        justDraggedRef.current = false
      }, 0)
      const targetId = findTarget(upEvent.clientX, upEvent.clientY)
      if (targetId && targetId !== fromDeviceId) attemptFlow(serviceId, fromDeviceId, targetId)
    }

    const onCancel = () => {
      cleanup()
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const handleServiceClick = (serviceId: ServiceId, fromDeviceId: string) => {
    if (justDraggedRef.current) return
    setPinned((prev) =>
      prev && prev.serviceId === serviceId && prev.fromDeviceId === fromDeviceId ? null : { serviceId, fromDeviceId },
    )
  }

  /** 拖动已入环的设备球可沿环调整位置（本机固定在中心）；角度按设备记住 */
  const handleOrbPointerDown = (event: React.PointerEvent<HTMLButtonElement>, deviceId: string) => {
    if (!self || deviceId === self.id) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const ring = ringRef.current
    if (!ring) return
    const rect = ring.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const angleAt = (x: number, y: number) => Math.round((Math.atan2(y - centerY, x - centerX) * 180) / Math.PI)
    const startX = event.clientX
    const startY = event.clientY
    let dragging = false

    const onMove = (moveEvent: PointerEvent) => {
      if (!dragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 8) return
        dragging = true
        setOrbDragId(deviceId)
      }
      const angle = angleAt(moveEvent.clientX, moveEvent.clientY)
      setOrbAngles((prev) => ({ ...prev, [deviceId]: angle }))
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setOrbDragId(null)
    }

    const onUp = (upEvent: PointerEvent) => {
      const angle = angleAt(upEvent.clientX, upEvent.clientY)
      cleanup()
      if (!dragging) return
      justDraggedOrbRef.current = true
      window.setTimeout(() => {
        justDraggedOrbRef.current = false
      }, 0)
      setOrbAngles((prev) => {
        const next = { ...prev, [deviceId]: angle }
        storage.set(ORB_ANGLES_KEY, next)
        return next
      })
    }

    const onCancel = () => cleanup()

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  /** 把环外的附近设备拖到中心（本机）即可配对 */
  const handleNearbyPointerDown = (event: React.PointerEvent<HTMLButtonElement>, item: NearbyDevice) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const ring = ringRef.current
    if (!ring) return
    const rect = ring.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const startX = event.clientX
    const startY = event.clientY
    let dragging = false

    const onMove = (moveEvent: PointerEvent) => {
      if (!dragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 8) return
        dragging = true
      }
      setNearbyDrag({ key: item.key, name: item.name, kind: item.kind, x: moveEvent.clientX, y: moveEvent.clientY })
      setNearbyHover(Math.hypot(moveEvent.clientX - centerX, moveEvent.clientY - centerY) < rect.width * 0.3)
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setNearbyDrag(null)
      setNearbyHover(false)
    }

    const onUp = (upEvent: PointerEvent) => {
      const within = Math.hypot(upEvent.clientX - centerX, upEvent.clientY - centerY) < rect.width * 0.32
      cleanup()
      if (!dragging) return
      justDraggedNearbyRef.current = true
      window.setTimeout(() => {
        justDraggedNearbyRef.current = false
      }, 0)
      if (within) void tr.pairNearby(item.key)
    }

    const onCancel = () => cleanup()

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const handleSelectDevice = (deviceId: string) => {
    if (justDraggedOrbRef.current) return
    if (pinned) {
      const from = devices.find((device) => device.id === pinned.fromDeviceId)
      const target = devices.find((device) => device.id === deviceId)
      if (from && target && from.id !== target.id) {
        attemptFlow(pinned.serviceId, pinned.fromDeviceId, deviceId)
        return
      }
    }
    setSelectedId(deviceId)
    setPinned(null)
  }

  const p2pCount = peers.filter((peer) => peer.transport === 'p2p').length
  const blePeers = peers.filter((peer) => peer.transport === 'ble')
  const bleCount = blePeers.length
  const localCount = peers.filter((peer) => peer.transport === 'local').length
  const hostPeer = peers.find((peer) => peer.transport === 'host')
  const localLabel = tr.account ? '同账号窗口' : '同浏览器窗口'
  const channelParts: string[] = []
  if (p2pCount > 0) channelParts.push(`Wi-Fi ${p2pCount}`)
  if (bleCount > 0) channelParts.push(`蓝牙 ${bleCount}`)
  if (localCount > 0) channelParts.push(`${tr.account ? '同账号' : '同窗口'} ${localCount}`)
  if (hostPeer?.online) channelParts.push('Khy-OS 主机')
  const cloudCount = peers.filter((peer) => peer.transport === 'cloud').length
  if (cloudCount > 0) channelParts.push(`云端 ${cloudCount}`)
  const connectionSummary = channelParts.length > 0 ? channelParts.join(' · ') : '仅本机在线'
  const onlineCount = devices.filter(
    (device) => device.id === self?.id || peers.find((peer) => peer.id === device.id)?.online,
  ).length
  const selectedPeer = peers.find((item) => item.id === selected?.id)
  const selectedChannel =
    selected?.id === self?.id
      ? '本机服务'
      : selectedPeer?.transport === 'p2p'
        ? 'Wi-Fi 直连'
        : selectedPeer?.transport === 'ble'
          ? '蓝牙连接'
          : selectedPeer?.transport === 'host'
            ? `KhyAiHub · ${khyHostStatusLabel(tr.khyHostInfo.status)}`
            : selectedPeer?.transport === 'cloud'
              ? '同账号 · 云端'
              : localLabel
  const isKhyHostSelected = selected?.id === KHY_HOST_ID
  const khyHost = tr.khyHost
  const khyHostInfo = tr.khyHostInfo
  const latestTask = tr.khyTasks[0]
  const nearby = tr.nearby

  const hasAccount = !!tr.account
  const accountName = tr.account?.nickname || tr.account?.handle || 'Khy 用户'
  const avatar = avatarPreset(tr.account?.avatar ?? 0)
  const initial = avatarInitial(accountName)
  const promptService = tr.prompt ? getService(tr.prompt.serviceId) : null
  const promptTarget = tr.prompt ? devices.find((device) => device.id === tr.prompt?.flow.toDeviceId) : undefined
  const screenEntries = Object.entries(tr.screens)
  const listedFlows = tr.flows.filter((flow) => !(flow.serviceId === 'screen' && flow.fromDeviceId === self?.id))

  const channelLabelFor = (peer: PeerDevice): string => {
    if (peer.transport === 'p2p') return 'Wi-Fi'
    if (peer.transport === 'ble') return '蓝牙'
    if (peer.transport === 'host') return 'KhyAiHub'
    if (peer.transport === 'cloud') return '云端'
    return tr.account ? '同账号' : '同窗口'
  }

  const pairFromClick = (item: NearbyDevice) => {
    if (justDraggedNearbyRef.current) return
    setPinned(null)
    void tr.pairNearby(item.key)
  }

  return (
    <div className="relative flex h-screen-dvh flex-col overflow-hidden bg-background text-foreground">
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="animate-glow absolute -top-40 left-1/2 h-96 w-96 -translate-x-1/2 rounded-full bg-primary/20 blur-3xl" />
        <div className="absolute left-1/2 top-1/2 h-72 w-72 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/10 blur-3xl" />
        <div className="absolute -bottom-28 left-1/2 h-64 w-[130%] -translate-x-1/2 rounded-t-full bg-surface-muted/60 blur-3xl" />
        <svg
          viewBox="0 0 390 844"
          preserveAspectRatio="xMidYMid slice"
          className="absolute inset-0 size-full text-foreground/40"
        >
          {STARS.map((star, index) => (
            <circle
              key={`${star.x}-${star.y}`}
              cx={star.x}
              cy={star.y}
              r={star.r}
              fill="currentColor"
              opacity={star.o}
              className={index % 3 === 0 ? 'animate-glow' : undefined}
              style={index % 3 === 0 ? { animationDelay: `${(index % 5) * 0.7}s` } : undefined}
            />
          ))}
        </svg>
      </div>

      <header className="relative z-10 shrink-0 pt-safe-top">
        <div className="flex items-start gap-2 px-4 pt-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-primary">
              {hasAccount ? (
                <span
                  className={cn(
                    'flex size-5 items-center justify-center rounded-full text-caption font-semibold',
                    avatar.bg,
                    avatar.fg,
                  )}
                >
                  {initial}
                </span>
              ) : (
                <Orbit className="size-4" aria-hidden />
              )}
              <span className="text-caption font-medium">khy-os · 信任环</span>
              {tr.inKhyClient && (
                <span className="rounded-full bg-primary-soft px-2 py-0.5 text-caption font-medium text-primary">
                  Khy 客户端内嵌
                </span>
              )}
            </div>
            <h1 className="mt-1 text-display font-semibold tracking-tight">信任环</h1>
            <p className="mt-0.5 text-caption text-muted-foreground">点中心开启屏幕镜像 · 拖设备到中心配对</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              aria-label="返回设备"
              onClick={() => navigate('/device')}
              className="flex size-11 shrink-0 items-center justify-center rounded-full border border-border/60 bg-surface/60 text-muted-foreground backdrop-blur active:bg-accent"
            >
              <House className="size-5" aria-hidden />
            </button>
            <button
              type="button"
              aria-label="设置"
              onClick={() => navigate('/settings')}
              className="flex size-11 shrink-0 items-center justify-center rounded-full border border-border/60 bg-surface/60 text-muted-foreground backdrop-blur active:bg-accent"
            >
              <Settings className="size-5" aria-hidden />
            </button>
          </div>
        </div>
      </header>

      <div className="relative z-10 min-h-0 flex-1 scroll-y">
        <div className="mx-auto flex min-h-full w-full max-w-[420px] flex-col px-4">
          {tr.pendingRequest && (
            <div className="mt-3 rounded-xl border border-primary/40 bg-primary-soft p-3">
              <p className="text-body font-medium text-foreground">
                {nameOf(tr.pendingRequest.fromDeviceId)} 请求发起「{getService(tr.pendingRequest.serviceId).name}」到{' '}
                {nameOf(tr.pendingRequest.toDeviceId)}
              </p>
              <div className="mt-2 flex gap-2">
                <Button onClick={tr.providePending}>提供内容</Button>
                <Button variant="secondary" onClick={tr.dismissPending}>
                  忽略
                </Button>
              </div>
            </div>
          )}

          {screenEntries.map(([flowId, stream]) => {
            const flow = tr.flows.find((item) => item.id === flowId)
            return (
              <div key={flowId} className="mt-3">
                <ScreenViewer
                  stream={stream}
                  title={`${flow ? nameOf(flow.fromDeviceId) : '对方'} 的屏幕`}
                  onStop={() => {
                    if (flow) tr.endFlow(flow.id)
                  }}
                />
              </div>
            )
          })}

          {tr.sharing.length > 0 && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-primary/40 bg-surface/80 px-3 py-2 backdrop-blur">
              <p className="min-w-0 flex-1 truncate text-caption text-foreground">
                {tr.mirrorStream
                  ? `实时屏幕已共享给 ${tr.sharing.length} 台设备`
                  : `正在共享本机屏幕到 ${nameOf(
                      tr.flows.find((item) => item.id === tr.sharing[0])?.toDeviceId ?? tr.sharing[0],
                    )}`}
              </p>
              <Button
                variant="secondary"
                className="px-3"
                onClick={() => {
                  if (tr.mirrorStream) tr.stopMirror()
                  else tr.sharing.forEach((flowId) => tr.endFlow(flowId))
                }}
              >
                停止共享
              </Button>
            </div>
          )}

          <div className="flex flex-1 flex-col justify-center py-1">
            <section className="relative mx-auto w-full max-w-[348px]">
              <div ref={ringRef} className="relative aspect-square w-full">
                <div
                  aria-hidden
                  className="pointer-events-none absolute left-1/2 top-1/2 flex size-40 -translate-x-1/2 -translate-y-1/2 items-center justify-center"
                >
                  <span
                    className={cn(
                      'animate-breathe size-32 rounded-full bg-primary/20 blur-2xl transition-colors duration-base',
                      nearbyHover && 'bg-primary/35',
                    )}
                  />
                  <span className="animate-ripple absolute inset-0 m-auto size-28 rounded-full border border-primary/30" />
                  <span
                    className="animate-ripple absolute inset-0 m-auto size-28 rounded-full border border-primary/20"
                    style={{ animationDelay: '1.4s' }}
                  />
                </div>

                <svg viewBox="0 0 320 320" className="absolute inset-0 size-full" aria-hidden>
                  <circle
                    cx="160"
                    cy="160"
                    r="152"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="0.75"
                    strokeDasharray="2 9"
                    className="animate-orbit-slow text-primary/45"
                  />
                  <circle cx="160" cy="160" r="132" fill="none" stroke="currentColor" strokeWidth="1" className="text-border" />
                  <circle
                    cx="160"
                    cy="160"
                    r="132"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeDasharray="150 680"
                    strokeLinecap="round"
                    className="animate-orbit text-primary/80"
                  />
                  <circle
                    cx="160"
                    cy="160"
                    r="104"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="0.75"
                    strokeDasharray="1 6"
                    className="animate-glow text-primary/30"
                  />
                  <g className="animate-orbit-slow">
                    <circle cx="160" cy="8" r="2.5" fill="currentColor" className="text-primary" />
                    <circle cx="160" cy="312" r="1.6" fill="currentColor" className="text-primary/50" />
                  </g>
                  <g className="animate-orbit-reverse">
                    <circle cx="292" cy="160" r="1.8" fill="currentColor" className="text-primary/70" />
                    <circle cx="28" cy="160" r="1.4" fill="currentColor" className="text-primary/40" />
                  </g>
                </svg>

                {self && (
                  <SelfScreenThumb
                    device={self}
                    selected={self.id === selected?.id}
                    flowState={nearbyHover ? 'ok' : orbStateFor(self)}
                    flowCount={flowsByTarget.get(self.id)?.length ?? 0}
                    mirrorStream={tr.mirrorStream}
                    mirrorSupported={tr.mirrorSupported}
                    mirrorSharedCount={tr.mirrorSharedCount}
                    onSelect={handleSelectDevice}
                    onRequestMirror={() => void tr.startMirror()}
                    onStopMirror={() => tr.stopMirror('屏幕镜像已停止')}
                    onPointerDown={(event) => handleOrbPointerDown(event, self.id)}
                  />
                )}

                {peers.map((peer, index) => {
                  const defaultAngle = -90 + index * (360 / Math.max(1, peers.length))
                  const angle = orbAngles[peer.id] ?? defaultAngle
                  const position = ringPosition(angle, PEER_RADIUS)
                  const draggingThis = orbDragId === peer.id
                  return (
                    <div
                      key={peer.id}
                      className={cn('transition-transform duration-fast', draggingThis && 'scale-110')}
                    >
                      <DeviceOrb
                        device={peer}
                        isSelf={false}
                        online={peer.online}
                        channelLabel={channelLabelFor(peer)}
                        selected={peer.id === selected?.id}
                        flowState={orbStateFor(peer)}
                        flowCount={flowsByTarget.get(peer.id)?.length ?? 0}
                        left={position.left}
                        top={position.top}
                        onSelect={handleSelectDevice}
                        onPointerDown={(event) => handleOrbPointerDown(event, peer.id)}
                      />
                    </div>
                  )
                })}

                {nearby.map((item, index) => {
                  const angle = -45 + index * (360 / Math.max(1, nearby.length))
                  const position = ringPosition(angle, NEARBY_RADIUS)
                  const meta = getDeviceTypeMeta(item.type)
                  const osText = osLabel(item.os)
                  const DeviceIcon = meta.icon
                  const channelLabel = item.kind === 'khy' ? 'KhyAiHub' : item.kind === 'cloud' ? '云端' : '蓝牙'
                  const ChannelIcon = item.kind === 'khy' ? Server : item.kind === 'cloud' ? Cloud : Bluetooth
                  const dragging = nearbyDrag?.key === item.key
                  return (
                    <div
                      key={item.key}
                      className={cn(
                        'absolute z-10 flex -translate-x-1/2 -translate-y-1/2 transition-opacity duration-fast',
                        dragging && 'opacity-30',
                      )}
                      style={{ left: `${position.left}%`, top: `${position.top}%` }}
                    >
                      <button
                        type="button"
                        data-nearby-key={item.key}
                        aria-label={`附近设备 ${item.name}（${[meta.label, osText, channelLabel].filter(Boolean).join('，')}），拖到中心配对`}
                        onPointerDown={(event) => handleNearbyPointerDown(event, item)}
                        onClick={() => pairFromClick(item)}
                        className="flex touch-none flex-col items-center gap-1 whitespace-nowrap active:scale-95"
                      >
                        <span className="relative flex size-16 items-center justify-center">
                          <span aria-hidden className="animate-breathe-soft absolute -inset-1 rounded-full bg-primary/15 blur-md" />
                          <span aria-hidden className="absolute inset-0 rounded-full border border-dashed border-primary/50" />
                          <span className="relative flex size-12 items-center justify-center rounded-full border border-border/70 bg-surface/80 text-primary shadow-md backdrop-blur">
                            <DeviceIcon className="size-5" aria-hidden />
                          </span>
                        </span>
                        <span className="max-w-[104px] truncate whitespace-nowrap rounded-full border border-border/60 bg-surface/70 px-2 py-0.5 text-caption font-medium text-foreground backdrop-blur">
                          {item.name}
                        </span>
                        <span className="flex items-center gap-0.5 whitespace-nowrap text-caption text-muted-foreground">
                          {meta.label}
                          {osText && (
                            <>
                              <span aria-hidden>·</span>
                              {osText}
                            </>
                          )}
                          <span aria-hidden>·</span>
                          <ChannelIcon className="size-3" aria-hidden />
                          {channelLabel}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
              {nearbyHover && (
                <p className="pointer-events-none absolute inset-x-0 bottom-0 text-center text-caption font-medium text-primary">
                  松手即可配对
                </p>
              )}
            </section>

            {listedFlows.length > 0 && (
              <section className="mt-2">
                <ul className="space-y-1.5">
                  {listedFlows.map((flow) => {
                    const service = getService(flow.serviceId)
                    const ServiceIcon = service.icon
                    return (
                      <li
                        key={flow.id}
                        className="flex items-center gap-2 rounded-full border border-border/60 bg-surface/70 px-3 py-1.5 backdrop-blur"
                      >
                        <ServiceIcon className="size-4 shrink-0 text-primary" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-caption">
                          {service.name} · {nameOf(flow.fromDeviceId)} → {nameOf(flow.toDeviceId)}
                        </span>
                        <button
                          type="button"
                          className="min-h-tap shrink-0 px-2 text-caption font-medium text-muted-foreground"
                          aria-label={`断开${service.name}流转`}
                          onClick={() => tr.endFlow(flow.id)}
                        >
                          断开
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </section>
            )}

            {selected && selectedMeta && (
              <section className="mt-3">
                <div className="flex justify-center">
                  <span className="flex max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-surface/70 px-3 py-1 text-caption text-muted-foreground backdrop-blur">
                    <selectedMeta.icon className="size-3.5 shrink-0 text-primary" aria-hidden />
                    <span className="truncate">
                      {selected.id === self?.id ? `本机 · ${selected.name}` : selected.name}
                    </span>
                    <span aria-hidden>·</span>
                    <span className="shrink-0">
                      {[osLabel(selected.os), selectedChannel].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </div>

                {pinned && (
                  <div className="mx-auto mt-2 flex w-fit items-center gap-2 rounded-full border border-primary/40 bg-primary-soft px-3 py-1 text-caption text-foreground">
                    <span>点环上的设备，完成「{getService(pinned.serviceId).name}」</span>
                    <button
                      type="button"
                      className="min-h-tap shrink-0 px-2 text-caption font-medium text-primary"
                      onClick={() => setPinned(null)}
                    >
                      取消
                    </button>
                  </div>
                )}

                {isKhyHostSelected && khyHost ? (
                  <div className="mt-2 rounded-xl border border-border/60 bg-surface/70 p-3 shadow-md backdrop-blur">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-body font-medium">KhyAiHub · {khyHostInfo.agentCard?.name ?? 'Khy-OS'}</p>
                        <p className="truncate text-caption text-muted-foreground">{khyHost.baseUrl}</p>
                      </div>
                      <span className="shrink-0 rounded-full bg-primary-soft px-2 py-0.5 text-caption font-medium text-primary">
                        {khyHostStatusLabel(khyHostInfo.status)}
                      </span>
                    </div>
                    <p className="mt-1.5 text-caption text-muted-foreground">{khyHostInfo.detail}</p>
                    <Button
                      block
                      className="mt-3"
                      disabled={!khyHostInfo.agentCard || khyHostInfo.status === 'probing'}
                      onClick={() => {
                        if (self) tr.startFlow('task', self.id, KHY_HOST_ID)
                      }}
                    >
                      <Sparkles className="size-4" aria-hidden />
                      派发 Khy 任务
                    </Button>
                    {latestTask && (
                      <div className="mt-3 rounded-lg bg-surface-muted/80 p-2">
                        <div className="flex items-center justify-between gap-2">
                          <p className="min-w-0 flex-1 truncate text-caption font-medium">{latestTask.prompt}</p>
                          <span className="shrink-0 text-caption text-primary">{khyTaskStateLabel(latestTask.state)}</span>
                        </div>
                        {latestTask.result && (
                          <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-caption text-muted-foreground">
                            {latestTask.result}
                          </p>
                        )}
                        {!isKhyTaskTerminal(latestTask.state) && (
                          <div className="mt-2 flex justify-end gap-2">
                            <Button variant="secondary" className="px-2" onClick={() => void tr.refreshKhyTask(latestTask.id)}>
                              刷新
                            </Button>
                            <Button variant="secondary" className="px-2" onClick={() => void tr.cancelKhyTask(latestTask.id)}>
                              取消
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                    {khyHostInfo.status !== 'online' && (
                      <p className="mt-2 text-caption text-muted-foreground">{hostStatusHint(khyHostInfo.status)}</p>
                    )}
                  </div>
                ) : selectedPeer?.transport === 'cloud' ? (
                  <p className="mt-2 text-center text-caption text-muted-foreground">同账号云端设备，等它出现在当前局域网后即可流转。</p>
                ) : serviceList.length === 0 ? (
                  <p className="mt-2 text-center text-caption text-muted-foreground">仅作成员展示，可接收图片、剪贴板与任务。</p>
                ) : (
                  <div className="mx-auto mt-2 flex w-fit items-center gap-0.5 rounded-xl border border-border/60 bg-surface/70 p-1 shadow-md backdrop-blur">
                    {serviceList.map((service) => {
                      const ServiceIcon = service.icon
                      const active = pinned?.serviceId === service.id && pinned.fromDeviceId === selected.id
                      return (
                        <button
                          key={service.id}
                          type="button"
                          aria-pressed={active}
                          aria-label={service.name}
                          onPointerDown={(event) => handleServicePointerDown(event, service.id, selected.id)}
                          onClick={() => handleServiceClick(service.id, selected.id)}
                          className={cn(
                            'flex size-12 touch-none flex-col items-center justify-center gap-0.5 rounded-lg transition-colors duration-fast active:bg-accent',
                            active ? 'bg-primary-soft text-primary' : 'text-foreground',
                          )}
                        >
                          <ServiceIcon className="size-5" aria-hidden />
                          <span className="text-caption font-medium">{service.short}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>
            )}

            {Object.entries(tr.transfers).map(([transferId, transfer]) => (
              <div key={transferId} className="mt-2 rounded-full border border-border/60 bg-surface/70 px-3 py-1.5 backdrop-blur">
                <p className="truncate text-caption text-foreground">
                  正在接收 {transfer.name} · {transfer.done}/{transfer.total}
                </p>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="relative z-10 shrink-0 pb-safe-bottom">
        <div className="flex justify-center px-4 pb-3 pt-1">
          <div className="flex max-w-full items-center gap-2 rounded-full border border-border/60 bg-surface/75 px-3 py-1.5 shadow-sm backdrop-blur">
            <span className="relative flex size-2 shrink-0">
              <span aria-hidden className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60" />
              <span aria-hidden className="relative inline-flex size-2 rounded-full bg-primary" />
            </span>
            <span className="shrink-0 text-caption font-medium text-foreground">{onlineCount} 台在线</span>
            <span aria-hidden className="text-caption text-muted-foreground/50">
              ·
            </span>
            <span className="max-w-[150px] truncate text-caption text-muted-foreground">{connectionSummary}</span>
            <span aria-hidden className="text-caption text-muted-foreground/50">
              ·
            </span>
            <span className="shrink-0 text-caption text-primary">{nearby.length > 0 ? '拖到中心配对' : '自动发现中'}</span>
          </div>
        </div>
      </div>

      {tr.prompt && promptService && (
        <Dialog
          open
          onClose={tr.dismissPrompt}
          title={
            promptService.id === 'task'
              ? '流转 Khy 任务'
              : promptService.id === 'app'
                ? '流转应用'
                : '流转剪贴板文本'
          }
          description={`发送到 ${promptTarget?.name ?? '目标设备'}`}
          footer={
            <>
              <Button variant="secondary" onClick={tr.dismissPrompt}>
                取消
              </Button>
              {promptService.id === 'app' ? (
                <Button
                  disabled={!pickedApp}
                  onClick={() => {
                    if (!pickedApp) return
                    tr.answerApp({
                      name: pickedApp.name,
                      packageName: pickedApp.packageName,
                      link: pickedApp.link,
                    })
                  }}
                >
                  发送应用
                </Button>
              ) : (
                <Button onClick={() => tr.answerPrompt(promptText)}>发送</Button>
              )}
            </>
          }
        >
          {promptService.id === 'app' ? (
            <>
              <AppPicker
                selectedId={pickedApp?.id ?? null}
                onSelect={setPickedApp}
                peerId={tr.prompt.flow.toDeviceId}
                peerName={promptTarget?.name}
              />
              <p className="mt-2 text-caption text-muted-foreground">
                把应用名称、包名与链接发到目标设备，不经过云端。
              </p>
            </>
          ) : (
            <>
              <Textarea
                label={promptService.id === 'task' ? '任务内容' : '文本内容'}
                placeholder={
                  promptService.id === 'task' ? '例如：khy ai "总结这个仓库"' : '输入或粘贴要流转的文本'
                }
                value={promptText}
                onChange={(event) => setPromptText(event.target.value)}
                rows={5}
              />
              <p className="mt-2 text-caption text-muted-foreground">内容只发到目标设备，不经过云端。</p>
            </>
          )}
        </Dialog>
      )}

      {drag &&
        (() => {
          const service = getService(drag.serviceId)
          const DragIcon = service.icon
          return (
            <div
              className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-full border border-primary/30 bg-surface/90 px-3 py-2 text-body font-medium text-foreground shadow-lg backdrop-blur"
              style={{ left: drag.x, top: drag.y, transform: 'translate(-50%, -140%)' }}
            >
              <DragIcon className="size-5 text-primary" aria-hidden />
              {service.name}
            </div>
          )
        })()}

      {nearbyDrag && (
        <div
          className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-full border border-primary/30 bg-surface/90 px-3 py-2 text-body font-medium text-foreground shadow-lg backdrop-blur"
          style={{ left: nearbyDrag.x, top: nearbyDrag.y, transform: 'translate(-50%, -50%)' }}
        >
          {nearbyDrag.kind === 'khy' ? (
            <Server className="size-5 text-primary" aria-hidden />
          ) : (
            <Bluetooth className="size-5 text-primary" aria-hidden />
          )}
          {nearbyDrag.name}
        </div>
      )}
    </div>
  )
}
