import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import { useAuth } from '@/shared/auth/AuthProvider'
import { BridgeError, getBridgeMode, invokeNative, isNativeApiAvailable, onNativeEvent } from '@/shared/bridge'
import { storage } from '@/shared/lib/storage'
import { useToast } from '@/shared/ui/Toast'

import { clearAssets, putAsset } from './assets'
import {
  catalogToEntries,
  loadApps,
  mergeApps,
  saveApps,
  sanitizeCatalog,
  toCatalog,
  type AppEntry,
} from './apps'
import { base64ToBytes, bytesToBase64 } from './codec'
import {
  accountFromAuthUser,
  buildSelfDevice,
  clearAccount,
  CLOUD_TRUSTED_STORAGE,
  clearDeviceProfile,
  clearSessionDeviceId,
  createAccount,
  getSessionDeviceId,
  GUEST_IDENTITY,
  GUEST_STORAGE_KEY,
  loadDeviceProfile,
  newId,
  saveAccount,
  saveDeviceProfile,
} from './identity'
import {
  acceptInviteLink,
  acceptScreenOffer,
  applyAnswer,
  applyScreenAnswer,
  createInviteLink,
  createScreenOffer,
  waitForOpen,
  type PeerHandlers,
  type PeerLink,
} from './peers'
import {
  cancelKhyTask as requestCancelKhyTask,
  clearKhyHostConfig,
  clearKhyTasks,
  DEFAULT_KHY_HOST_URL,
  fetchKhyHostApps,
  fetchKhyTask as requestFetchKhyTask,
  KHY_HOST_ID,
  khyHostIsReachable,
  khyHostStatusLabel,
  khyTaskStateLabel,
  loadKhyHostConfig,
  loadKhyTasks,
  normalizeKhyHostUrl,
  probeKhyHost,
  pushKhyHostApps,
  saveKhyHostConfig,
  saveKhyTasks,
  sendKhyTask as requestKhyTask,
  type KhyHostConfig,
  type KhyHostInfo,
  type KhyTaskRecord,
} from './khyHost'
import {
  deleteCloudLink,
  fetchCloudSnapshot,
  pruneCloudLinks,
  upsertCloudDevice,
  upsertCloudLink,
  type CloudDeviceRow,
  type CloudLinkRow,
} from './cloudSync'
import {
  getClientDeviceInfo,
  getClientHostConfig,
  initKhyClientBridge,
  type KhyClientDeviceInfo,
} from './khyClientBridge'
import { osFromNativeSystem } from './platform'
import { blePeerId, canFlow, canReceive, getService, inferBleDevice } from './services'
import type {
  Account,
  BleDevice,
  DeviceOS,
  DeviceProfile,
  DeviceType,
  Envelope,
  Flow,
  InboxEntry,
  NearbyDevice,
  OutgoingEnvelope,
  PairingState,
  PeerDevice,
  ServiceId,
  TransferProgress,
  Transport,
} from './types'

const CHANNEL_NAME = 'khy-trust-ring'
const INBOX_PREFIX = 'khy-ring.inbox.'
const CHUNK_SIZE = 64 * 1024
const LOCAL_PEER_TTL = 30_000

interface PromptState {
  flow: Flow
  serviceId: ServiceId
}

interface TrustRingContextValue {
  ready: boolean
  account: Account | null
  guestMode: boolean
  selfDevice: DeviceProfile | null
  peers: PeerDevice[]
  flows: Flow[]
  inbox: InboxEntry[]
  screens: Record<string, MediaStream>
  sharing: string[]
  transfers: Record<string, TransferProgress>
  pendingRequest: Flow | null
  prompt: PromptState | null
  pairing: PairingState
  bleSupported: boolean
  bleScanning: boolean
  bleDevices: BleDevice[]
  bleConnectingId: string | null
  nearby: NearbyDevice[]
  pairNearby: (key: string) => Promise<boolean>
  khyHost: KhyHostConfig | null
  khyHostInfo: KhyHostInfo
  mirrorStream: MediaStream | null
  mirrorSupported: boolean
  mirrorSharedCount: number
  startMirror: () => Promise<void>
  stopMirror: (message?: string) => void
  cloudDevices: CloudDeviceRow[]
  cloudLinks: CloudLinkRow[]
  cloudSyncState: 'off' | 'syncing' | 'synced' | 'error'
  cloudLastSyncAt: number
  cloudError: string
  syncCloud: () => Promise<void>
  /** 是否运行在 Khy 客户端内嵌模式（可读已安装应用、启动原生应用、复用主机配置） */
  inKhyClient: boolean
  localApps: AppEntry[]
  peerApps: Record<string, AppEntry[]>
  khyAppsState: { status: 'idle' | 'ok' | 'unsupported' | 'error'; detail: string }
  saveLocalApps: (apps: AppEntry[]) => void
  requestPeerApps: (deviceId: string) => Promise<void>
  pullPeerApp: (deviceId: string, app: AppEntry) => void
  khyTasks: KhyTaskRecord[]
  connectKhyHost: (input: { baseUrl: string; name?: string; apiKey?: string }) => Promise<KhyHostInfo>
  disconnectKhyHost: () => void
  refreshKhyHost: () => Promise<KhyHostInfo>
  sendKhyTask: (prompt: string) => Promise<KhyTaskRecord | null>
  cancelKhyTask: (taskId: string) => Promise<void>
  refreshKhyTask: (taskId: string) => Promise<void>
  login: (handle: string, nickname: string, avatar: number) => void
  enterGuest: () => void
  logout: () => void
  updateAccount: (patch: Partial<Pick<Account, 'nickname' | 'avatar'>>) => void
  updateDevice: (patch: Partial<Pick<DeviceProfile, 'name' | 'type'>>) => void
  startFlow: (serviceId: ServiceId, fromDeviceId: string, toDeviceId: string) => Flow | null
  endFlow: (flowId: string) => void
  answerPrompt: (text: string) => void
  answerApp: (app: { name: string; packageName: string; link?: string }) => void
  dismissPrompt: () => void
  providePending: () => void
  dismissPending: () => void
  removePeer: (deviceId: string) => void
  startBleScan: () => Promise<void>
  stopBleScan: () => Promise<void>
  connectBle: (device: BleDevice) => Promise<void>
  disconnectBle: (peerId: string) => Promise<void>
  clearInbox: () => void
  createInvite: () => Promise<void>
  completeInvite: (answerCode: string) => Promise<void>
  acceptInvite: (inviteCode: string) => Promise<void>
  cancelPairing: () => void
  wipeLocalData: () => Promise<void>
}

const TrustRingContext = createContext<TrustRingContextValue | null>(null)

export function useTrustRing(): TrustRingContextValue {
  const value = useContext(TrustRingContext)
  if (!value) throw new Error('useTrustRing 需要在 TrustRingProvider 内使用')
  return value
}

function clockLabel(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function imageExtension(mime: string): string {
  if (mime.includes('png')) return 'png'
  if (mime.includes('webp')) return 'webp'
  if (mime.includes('gif')) return 'gif'
  return 'jpg'
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  return fallback
}

/** 蓝牙错误码（capsule-native-api 蓝牙分册）：优先读原始 errCode */
function bleErrorText(error: unknown, fallback: string): string {
  const raw = (error as { raw?: { errCode?: number } } | null)?.raw
  const code = typeof raw?.errCode === 'number' ? raw.errCode : (error as { errCode?: number } | null)?.errCode
  if (code === 10001) return '请先打开手机蓝牙后重试'
  if (code === 10009) return '当前设备不支持蓝牙'
  if (code === 10003 || code === 10012) return '蓝牙连接失败，请靠近设备后重试'
  return fallback
}

function removeOwnLocalData(): void {
  try {
    const keys: string[] = []
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i)
      if (key && key.includes('khy-ring.')) keys.push(key)
    }
    for (const key of keys) window.localStorage.removeItem(key)
  } catch {
    // 忽略不可用的 localStorage
  }
}

interface IncomingTransfer {
  meta: Extract<Envelope, { t: 'asset-begin' }>
  chunks: string[]
  got: number
}

export function TrustRingProvider({ children }: { children: ReactNode }) {
  const { toast } = useToast()
  const auth = useAuth()
  const toastRef = useRef(toast)
  toastRef.current = toast

  const mirrorSupported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia
  const [ready, setReady] = useState(false)
  const [account, setAccount] = useState<Account | null>(null)
  const [guestMode, setGuestMode] = useState(false)
  const [selfDevice, setSelfDevice] = useState<DeviceProfile | null>(null)
  const [localPeers, setLocalPeers] = useState<PeerDevice[]>([])
  const [p2pPeers, setP2pPeers] = useState<PeerDevice[]>([])
  const [flows, setFlows] = useState<Flow[]>([])
  const [inbox, setInbox] = useState<InboxEntry[]>([])
  const [screens, setScreens] = useState<Record<string, MediaStream>>({})
  const [sharing, setSharing] = useState<string[]>([])
  const [transfers, setTransfers] = useState<Record<string, TransferProgress>>({})
  const [pendingRequest, setPendingRequest] = useState<Flow | null>(null)
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  const [pairing, setPairing] = useState<PairingState>({ status: 'idle' })
  const [bleSupported, setBleSupported] = useState(false)
  const [bleScanning, setBleScanning] = useState(false)
  const [bleDevices, setBleDevices] = useState<BleDevice[]>([])
  const [bleConnectingId, setBleConnectingId] = useState<string | null>(null)
  const [blePeers, setBlePeers] = useState<PeerDevice[]>([])
  const [khyHost, setKhyHost] = useState<KhyHostConfig | null>(null)
  const [khyHostInfo, setKhyHostInfo] = useState<KhyHostInfo>({
    status: 'idle',
    detail: '未连接 Khy-OS 主机',
    checkedAt: 0,
  })
  const [khyTasks, setKhyTasks] = useState<KhyTaskRecord[]>([])
  const [khyAutoInfo, setKhyAutoInfo] = useState<KhyHostInfo | null>(null)
  const [mirrorStream, setMirrorStream] = useState<MediaStream | null>(null)
  const [mirrorSharedCount, setMirrorSharedCount] = useState(0)
  const [cloudDevices, setCloudDevices] = useState<CloudDeviceRow[]>([])
  const [cloudLinks, setCloudLinks] = useState<CloudLinkRow[]>([])
  const [cloudSyncState, setCloudSyncState] = useState<'off' | 'syncing' | 'synced' | 'error'>('off')
  const [cloudLastSyncAt, setCloudLastSyncAt] = useState(0)
  const [cloudError, setCloudError] = useState('')
  const [inKhyClient, setInKhyClient] = useState(false)
  const [localApps, setLocalApps] = useState<AppEntry[]>(() => loadApps())
  const [peerApps, setPeerApps] = useState<Record<string, AppEntry[]>>({})
  const [khyAppsState, setKhyAppsState] = useState<{
    status: 'idle' | 'ok' | 'unsupported' | 'error'
    detail: string
  }>({ status: 'idle', detail: '尚未同步主机应用清单' })
  const [cloudTrustedKeys, setCloudTrustedKeys] = useState<string[]>(() =>
    storage.get<string[]>(CLOUD_TRUSTED_STORAGE, []),
  )

  const accountRef = useRef<Account | null>(null)
  const guestRef = useRef(false)
  const selfRef = useRef<DeviceProfile | null>(null)
  const channelRef = useRef<BroadcastChannel | null>(null)
  const localPeersRef = useRef(new Map<string, PeerDevice>())
  const p2pPeersMapRef = useRef(new Map<string, PeerDevice>())
  const p2pLinksRef = useRef(new Map<string, PeerLink>())
  const allLinksRef = useRef(new Set<PeerLink>())
  const incomingRef = useRef(new Map<string, IncomingTransfer>())
  const screenSendRef = useRef(new Map<string, { pc: RTCPeerConnection; stream: MediaStream; owned: boolean }>())
  const screenRecvRef = useRef(new Map<string, RTCPeerConnection>())
  const flowsRef = useRef<Flow[]>([])
  const peersRef = useRef<PeerDevice[]>([])
  const authRef = useRef(auth.user)
  const cloudTrustedRef = useRef<string[]>([])
  const cloudSyncingRef = useRef(false)
  const mirrorStreamRef = useRef<MediaStream | null>(null)
  const mirrorFlowIdsRef = useRef<Set<string>>(new Set())
  const mirrorPendingRef = useRef<Set<string>>(new Set())
  const mirrorDeclinedRef = useRef<Set<string>>(new Set())
  const promptRef = useRef<PromptState | null>(null)
  const pendingRef = useRef<Flow | null>(null)
  const inviteLinkRef = useRef<PeerLink | null>(null)
  const joinCloseRef = useRef<(() => void) | null>(null)
  const localTriggeredRef = useRef(new Set<string>())
  const revokedRef = useRef(false)
  const inboxLoadedRef = useRef(false)
  const blePeersRef = useRef(new Map<string, PeerDevice>())
  const bleMacByIdRef = useRef(new Map<string, string>())
  const bleListenersRef = useRef<Array<() => void>>([])
  const bleListeningRef = useRef(false)
  const bleSupportedRef = useRef(false)
  const khyHostRef = useRef<KhyHostConfig | null>(null)
  const khyProbeSeqRef = useRef(0)
  const khyTasksRef = useRef<KhyTaskRecord[]>([])
  const nearbyRef = useRef<NearbyDevice[]>([])
  const clientDeviceInfoRef = useRef<KhyClientDeviceInfo | null>(null)
  const localAppsRef = useRef<AppEntry[]>(localApps)
  const peerAppSyncAtRef = useRef<Record<string, number>>({})
  const khyHostInfoRef = useRef<KhyHostInfo>(khyHostInfo)
  const khyAppSyncAtRef = useRef(0)
  const handleRef = useRef<(env: Envelope, transport: Transport, link?: PeerLink) => void>(() => undefined)

  accountRef.current = account
  bleSupportedRef.current = bleSupported
  guestRef.current = guestMode
  selfRef.current = selfDevice
  flowsRef.current = flows
  promptRef.current = prompt
  pendingRef.current = pendingRequest
  khyHostRef.current = khyHost
  khyTasksRef.current = khyTasks
  authRef.current = auth.user
  cloudTrustedRef.current = cloudTrustedKeys
  localAppsRef.current = localApps
  khyHostInfoRef.current = khyHostInfo

  const toastMsg = useCallback((title: string) => {
    toastRef.current({ title })
  }, [])

  const pushInbox = useCallback((entry: InboxEntry) => {
    setInbox((prev) => [entry, ...prev].slice(0, 120))
  }, [])

  const upsertKhyTask = useCallback((task: KhyTaskRecord) => {
    const next = [task, ...khyTasksRef.current.filter((item) => item.id !== task.id)].slice(0, 20)
    khyTasksRef.current = next
    saveKhyTasks(next)
    setKhyTasks(next)
  }, [])

  const deviceFromId = useCallback((id: string): DeviceProfile | null => {
    if (selfRef.current?.id === id) return selfRef.current
    if (id === KHY_HOST_ID && khyHostRef.current) {
      return { id: KHY_HOST_ID, name: khyHostRef.current.name || 'Khy-OS 主机', type: 'pc' }
    }
    const local = localPeersRef.current.get(id)
    if (local) return local
    return (
      p2pPeersMapRef.current.get(id) ??
      blePeersRef.current.get(id) ??
      peersRef.current.find((peer) => peer.id === id) ??
      null
    )
  }, [])

  const peerName = useCallback((id: string): string => {
    if (selfRef.current?.id === id) return selfRef.current.name
    if (id === KHY_HOST_ID) return khyHostRef.current?.name || 'Khy-OS 主机'
    return (
      localPeersRef.current.get(id)?.name ??
      p2pPeersMapRef.current.get(id)?.name ??
      blePeersRef.current.get(id)?.name ??
      peersRef.current.find((peer) => peer.id === id)?.name ??
      '设备'
    )
  }, [])

  const sendEnvelope = useCallback((env: OutgoingEnvelope) => {
    const self = selfRef.current
    if (!self || revokedRef.current) return
    const full = { ...env, from: self.id } as Envelope
    try {
      channelRef.current?.postMessage(full)
    } catch {
      // 广播通道关闭时忽略
    }
    for (const link of allLinksRef.current) link.send(full)
  }, [])

  const announcePresence = useCallback(() => {
    const self = selfRef.current
    if (!self) return
    const accountId = accountRef.current?.id ?? (guestRef.current ? GUEST_IDENTITY : null)
    if (!accountId) return
    sendEnvelope({ t: 'presence', accountId, device: self })
  }, [sendEnvelope])

  const releaseScreen = useCallback(
    (flowId: string, notify: boolean) => {
      const sender = screenSendRef.current.get(flowId)
      if (sender) {
        screenSendRef.current.delete(flowId)
        if (sender.stream === mirrorStreamRef.current) {
          const flow = flowsRef.current.find((item) => item.id === flowId)
          if (flow && flow.fromDeviceId === selfRef.current?.id && flow.toDeviceId) {
            mirrorDeclinedRef.current.add(flow.toDeviceId)
          }
        }
        if (sender.owned) sender.stream.getTracks().forEach((track) => track.stop())
        try {
          sender.pc.close()
        } catch {
          // ignore
        }
      }
      if (mirrorFlowIdsRef.current.delete(flowId)) setMirrorSharedCount(mirrorFlowIdsRef.current.size)
      const receiver = screenRecvRef.current.get(flowId)
      if (receiver) {
        screenRecvRef.current.delete(flowId)
        try {
          receiver.close()
        } catch {
          // ignore
        }
      }
      setSharing((prev) => (prev.includes(flowId) ? prev.filter((id) => id !== flowId) : prev))
      setScreens((prev) => {
        if (!(flowId in prev)) return prev
        const next = { ...prev }
        delete next[flowId]
        return next
      })
      if (notify) sendEnvelope({ t: 'screen-end', flowId })
    },
    [sendEnvelope],
  )

  const endFlow = useCallback(
    (flowId: string) => {
      releaseScreen(flowId, true)
      const next = flowsRef.current.filter((flow) => flow.id !== flowId)
      flowsRef.current = next
      setFlows(next)
      sendEnvelope({ t: 'flow', op: 'remove', flowId })
      setPendingRequest((current) => (current?.id === flowId ? null : current))
      setPrompt((current) => (current?.flow.id === flowId ? null : current))
    },
    [releaseScreen, sendEnvelope],
  )

  const dropFlowsForDevice = useCallback(
    (deviceId: string) => {
      const affected = flowsRef.current.filter((flow) => flow.fromDeviceId === deviceId || flow.toDeviceId === deviceId)
      if (!affected.length) return
      for (const flow of affected) releaseScreen(flow.id, false)
      const next = flowsRef.current.filter((flow) => flow.fromDeviceId !== deviceId && flow.toDeviceId !== deviceId)
      flowsRef.current = next
      setFlows(next)
      setPendingRequest((current) =>
        current && (current.fromDeviceId === deviceId || current.toDeviceId === deviceId) ? null : current,
      )
    },
    [releaseScreen],
  )

  const startScreen = useCallback(
    async (flow: Flow) => {
      const mirror = mirrorStreamRef.current
      if (!mirror && (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia)) {
        toastMsg('当前环境不支持屏幕共享')
        endFlow(flow.id)
        return
      }
      try {
        let stream: MediaStream
        let owned = false
        if (mirror) {
          stream = mirror
        } else {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
          owned = true
        }
        const { pc, sdp } = await createScreenOffer(stream)
        screenSendRef.current.set(flow.id, { pc, stream, owned })
        setSharing((prev) => (prev.includes(flow.id) ? prev : [...prev, flow.id]))
        sendEnvelope({ t: 'screen-offer', to: flow.toDeviceId, flowId: flow.id, sdp })
        if (owned) {
          const track = stream.getVideoTracks()[0]
          if (track) track.addEventListener('ended', () => endFlow(flow.id))
        }
        toastMsg(`屏幕已共享到 ${peerName(flow.toDeviceId)}`)
      } catch (error) {
        const name = (error as { name?: string } | null)?.name
        if (name !== 'NotAllowedError' && name !== 'AbortError') toastMsg('屏幕共享失败，请重试')
        endFlow(flow.id)
      }
    },
    [endFlow, peerName, sendEnvelope, toastMsg],
  )

  const shareMirrorWithPeer = useCallback(
    (peer: PeerDevice, stream: MediaStream) => {
      const self = selfRef.current
      if (!self || peer.id === self.id) return
      if (peer.transport !== 'p2p' && peer.transport !== 'local') return
      if (!peer.online) return
      if (!canReceive(peer.type, 'screen')) return
      if (mirrorDeclinedRef.current.has(peer.id)) return
      if (mirrorPendingRef.current.has(peer.id)) return
      const existing = flowsRef.current.some(
        (flow) =>
          flow.serviceId === 'screen' &&
          flow.fromDeviceId === self.id &&
          flow.toDeviceId === peer.id &&
          screenSendRef.current.has(flow.id),
      )
      if (existing) return
      const flow: Flow = {
        id: newId('flow_', 10),
        serviceId: 'screen',
        fromDeviceId: self.id,
        toDeviceId: peer.id,
        createdAt: Date.now(),
      }
      const nextFlows = [...flowsRef.current, flow]
      flowsRef.current = nextFlows
      setFlows(nextFlows)
      mirrorPendingRef.current.add(peer.id)
      sendEnvelope({ t: 'flow', op: 'add', flow })
      void createScreenOffer(stream)
        .then(({ pc, sdp }) => {
          mirrorPendingRef.current.delete(peer.id)
          if (!flowsRef.current.some((item) => item.id === flow.id)) {
            try {
              pc.close()
            } catch {
              // ignore
            }
            return
          }
          screenSendRef.current.set(flow.id, { pc, stream, owned: false })
          mirrorFlowIdsRef.current.add(flow.id)
          setMirrorSharedCount(mirrorFlowIdsRef.current.size)
          setSharing((prev) => (prev.includes(flow.id) ? prev : [...prev, flow.id]))
          sendEnvelope({ t: 'screen-offer', to: peer.id, flowId: flow.id, sdp })
        })
        .catch(() => {
          mirrorPendingRef.current.delete(peer.id)
          endFlow(flow.id)
          toastMsg(`无法共享屏幕到 ${peer.name}`)
        })
    },
    [endFlow, sendEnvelope, toastMsg],
  )

  const stopMirror = useCallback(
    (message?: string) => {
      const stream = mirrorStreamRef.current
      const flowIds = [...mirrorFlowIdsRef.current]
      mirrorFlowIdsRef.current.clear()
      mirrorPendingRef.current.clear()
      setMirrorSharedCount(0)
      for (const flowId of flowIds) endFlow(flowId)
      if (stream) {
        mirrorStreamRef.current = null
        stream.getTracks().forEach((track) => track.stop())
      }
      setMirrorStream(null)
      if (message) toastMsg(message)
    },
    [endFlow, toastMsg],
  )

  const startMirror = useCallback(async () => {
    if (mirrorStreamRef.current) return
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
      toastMsg('当前环境不支持实时屏幕镜像，保持设备缩影')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      const track = stream.getVideoTracks()[0]
      if (!track) {
        stream.getTracks().forEach((item) => item.stop())
        toastMsg('未获取到屏幕画面')
        return
      }
      mirrorStreamRef.current = stream
      mirrorDeclinedRef.current.clear()
      mirrorPendingRef.current.clear()
      setMirrorStream(stream)
      track.addEventListener('ended', () => {
        if (mirrorStreamRef.current !== stream) return
        stopMirror('屏幕镜像已停止')
      })
      const targets = peersRef.current.filter(
        (peer) =>
          (peer.transport === 'p2p' || peer.transport === 'local') &&
          peer.online &&
          canReceive(peer.type, 'screen'),
      )
      for (const peer of targets) shareMirrorWithPeer(peer, stream)
      toastMsg(targets.length > 0 ? `实时镜像已开启，共享给 ${targets.length} 台设备` : '实时镜像已开启')
    } catch (error) {
      const name = (error as { name?: string } | null)?.name
      if (name === 'NotAllowedError' || name === 'AbortError') toastMsg('未开启屏幕镜像，点中心可重试')
      else toastMsg('当前环境不支持实时屏幕镜像，保持设备缩影')
    }
  }, [shareMirrorWithPeer, stopMirror, toastMsg])

  const sendImage = useCallback(
    async (flow: Flow, blob: Blob) => {
      const transferId = newId('img_', 12)
      const mime = blob.type || 'image/jpeg'
      const name = `图片-${clockLabel(new Date())}.${imageExtension(mime)}`
      try {
        await putAsset(transferId, blob)
      } catch {
        // 本地留底失败不影响发送
      }
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK_SIZE))
      const targetName = peerName(flow.toDeviceId)
      pushInbox({
        id: transferId,
        kind: 'image',
        direction: 'out',
        deviceId: flow.toDeviceId,
        deviceName: targetName,
        name,
        mime,
        size: blob.size,
        assetId: transferId,
        flowId: flow.id,
        createdAt: Date.now(),
      })
      sendEnvelope({
        t: 'asset-begin',
        to: flow.toDeviceId,
        transferId,
        flowId: flow.id,
        name,
        mime,
        size: blob.size,
        chunks,
      })
      for (let index = 0; index < chunks; index += 1) {
        const start = index * CHUNK_SIZE
        const slice = bytes.subarray(start, Math.min(bytes.length, start + CHUNK_SIZE))
        sendEnvelope({
          t: 'asset-chunk',
          to: flow.toDeviceId,
          transferId,
          index,
          data: bytesToBase64(slice),
        })
        if (index % 4 === 3) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
        }
      }
      sendEnvelope({ t: 'asset-end', to: flow.toDeviceId, transferId })
      toastMsg(`图片已流转到 ${targetName}`)
    },
    [peerName, pushInbox, sendEnvelope, toastMsg],
  )

  const pickImage = useCallback(
    async (flow: Flow) => {
      try {
        const result = await invokeNative('chooseImage', { count: 1, sourceType: ['album'] })
        const path = result.tempFilePaths[0]
        if (!path) throw new Error('没有选中图片')
        const response = await fetch(path)
        const blob = await response.blob()
        await sendImage(flow, blob)
      } catch (error) {
        if (error instanceof BridgeError && error.code === 'cancelled') {
          endFlow(flow.id)
          return
        }
        if (error instanceof BridgeError && error.code === 'denied') {
          toastMsg('需要相册权限才能选择图片')
        } else {
          toastMsg(errorText(error, '图片选择失败'))
        }
        endFlow(flow.id)
      }
    },
    [endFlow, sendImage, toastMsg],
  )

  const beginProvide = useCallback(
    (flow: Flow) => {
      const service = getService(flow.serviceId)
      if (service.provide === 'pick-image') {
        void pickImage(flow)
        return
      }
      if (service.provide === 'share-screen') {
        void startScreen(flow)
        return
      }
      setPrompt({ flow, serviceId: flow.serviceId })
    },
    [pickImage, startScreen],
  )

  const finalizeIncoming = useCallback(
    async (transferId: string, fromId: string) => {
      const packet = incomingRef.current.get(transferId)
      if (!packet) return
      incomingRef.current.delete(transferId)
      try {
        const parts = packet.chunks.map((chunk) => (chunk ? base64ToBytes(chunk) : new Uint8Array(0)))
        const total = parts.reduce((sum, part) => sum + part.length, 0)
        const merged = new Uint8Array(total)
        let offset = 0
        for (const part of parts) {
          merged.set(part, offset)
          offset += part.length
        }
        const blob = new Blob([merged], { type: packet.meta.mime })
        await putAsset(transferId, blob)
        const deviceName = peerName(fromId)
        pushInbox({
          id: transferId,
          kind: 'image',
          direction: 'in',
          deviceId: fromId,
          deviceName,
          name: packet.meta.name,
          mime: packet.meta.mime,
          size: blob.size,
          assetId: transferId,
          flowId: packet.meta.flowId,
          createdAt: Date.now(),
        })
        toastMsg(`收到来自 ${deviceName} 的图片`)
      } catch {
        toastMsg('图片接收失败，请重新流转')
      } finally {
        setTransfers((prev) => {
          if (!(transferId in prev)) return prev
          const next = { ...prev }
          delete next[transferId]
          return next
        })
      }
    },
    [peerName, pushInbox, toastMsg],
  )

  const receiveScreenOffer = useCallback(
    async (env: Extract<Envelope, { t: 'screen-offer' }>) => {
      const existing = screenRecvRef.current.get(env.flowId)
      if (existing) {
        screenRecvRef.current.delete(env.flowId)
        try {
          existing.close()
        } catch {
          // ignore
        }
      }
      try {
        const { pc, answerSdp } = await acceptScreenOffer(env.sdp, (stream) => {
          setScreens((prev) => ({ ...prev, [env.flowId]: stream }))
        })
        screenRecvRef.current.set(env.flowId, pc)
        sendEnvelope({ t: 'screen-answer', to: env.from, flowId: env.flowId, sdp: answerSdp })
      } catch {
        toastMsg('无法接收屏幕共享')
      }
    },
    [sendEnvelope, toastMsg],
  )

  const removePeerById = useCallback(
    (deviceId: string) => {
      if (!deviceId) return
      localPeersRef.current.delete(deviceId)
      setLocalPeers([...localPeersRef.current.values()])
      p2pPeersMapRef.current.delete(deviceId)
      setP2pPeers([...p2pPeersMapRef.current.values()])
      const link = p2pLinksRef.current.get(deviceId)
      if (link) {
        p2pLinksRef.current.delete(deviceId)
        link.close()
      }
      blePeersRef.current.delete(deviceId)
      setBlePeers([...blePeersRef.current.values()])
      bleMacByIdRef.current.delete(deviceId)
      delete peerAppSyncAtRef.current[deviceId]
      setPeerApps((prev) => {
        if (!(deviceId in prev)) return prev
        const next = { ...prev }
        delete next[deviceId]
        return next
      })
      dropFlowsForDevice(deviceId)
    },
    [dropFlowsForDevice],
  )

  const mergeBleDevices = useCallback(
    (incoming: Array<{ deviceId?: string; name?: string; localName?: string; RSSI?: number }>) => {
      const list = Array.isArray(incoming) ? incoming : []
      if (!list.length) return
      setBleDevices((prev) => {
        const map = new Map(prev.map((item) => [item.deviceId, item]))
        for (const item of list) {
          if (!item || typeof item.deviceId !== 'string' || !item.deviceId) continue
          const name = (item.name || item.localName || '蓝牙设备').trim() || '蓝牙设备'
          const rssi = typeof item.RSSI === 'number' ? item.RSSI : null
          map.set(item.deviceId, { deviceId: item.deviceId, name, rssi })
        }
        return [...map.values()].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999))
      })
    },
    [],
  )

  const handleBleDisconnected = useCallback(
    (mac: string) => {
      let peerId: string | null = null
      for (const [id, value] of bleMacByIdRef.current) {
        if (value === mac) {
          peerId = id
          break
        }
      }
      if (!peerId) return
      bleMacByIdRef.current.delete(peerId)
      blePeersRef.current.delete(peerId)
      setBlePeers([...blePeersRef.current.values()])
      dropFlowsForDevice(peerId)
    },
    [dropFlowsForDevice],
  )

  const ensureBleListeners = useCallback(async () => {
    if (bleListeningRef.current) return
    bleListeningRef.current = true
    try {
      const offFound = await onNativeEvent('bluetoothDeviceFound', (payload) => mergeBleDevices(payload.devices))
      const offConn = await onNativeEvent('BLEConnectionStateChange', (payload) => {
        if (!payload.connected) handleBleDisconnected(payload.deviceId)
      })
      const offState = await onNativeEvent('bluetoothAdapterStateChange', (payload) => {
        setBleScanning(payload.discovering)
      })
      bleListenersRef.current = [offFound, offConn, offState]
    } catch {
      bleListeningRef.current = false
    }
  }, [handleBleDisconnected, mergeBleDevices])

  const startBleScan = useCallback(async () => {
    if (!bleSupportedRef.current) return
    try {
      await ensureBleListeners()
      await invokeNative('openBluetoothAdapter')
      await invokeNative('startBluetoothDevicesDiscovery', { allowDuplicatesKey: true, powerLevel: 'high' })
      setBleScanning(true)
    } catch (error) {
      setBleScanning(false)
      toastMsg(bleErrorText(error, '无法开始蓝牙扫描'))
    }
  }, [ensureBleListeners, toastMsg])

  const stopBleScan = useCallback(async () => {
    if (!bleSupportedRef.current) return
    try {
      await invokeNative('stopBluetoothDevicesDiscovery')
    } catch {
      // 未开始扫描时忽略
    }
    setBleScanning(false)
  }, [])

  const connectBle = useCallback(
    async (device: BleDevice) => {
      if (!bleSupportedRef.current) {
        toastMsg('当前环境不支持蓝牙，请在真机上使用')
        return
      }
      setBleConnectingId(device.deviceId)
      try {
        await ensureBleListeners()
        await invokeNative('openBluetoothAdapter')
        await invokeNative('createBLEConnection', { deviceId: device.deviceId, timeout: 12000 })
        let rssi = device.rssi
        try {
          const result = await invokeNative('getBLEDeviceRSSI', { deviceId: device.deviceId })
          rssi = result.RSSI
        } catch {
          // 读不到信号强度不影响连接
        }
        try {
          await invokeNative('getBLEDeviceServices', { deviceId: device.deviceId })
        } catch {
          // 服务发现失败不阻断成员入环
        }
        const peerId = blePeerId(device.deviceId)
        const inferred = inferBleDevice(device.name)
        const profile: PeerDevice = {
          id: peerId,
          name: device.name,
          type: inferred.type,
          os: inferred.os,
          accountId: 'ble',
          transport: 'ble',
          online: true,
          lastSeen: Date.now(),
        }
        const next = new Map(blePeersRef.current)
        next.set(peerId, profile)
        blePeersRef.current = next
        bleMacByIdRef.current.set(peerId, device.deviceId)
        setBlePeers([...next.values()])
        toastMsg(`已通过蓝牙连接 ${device.name}${typeof rssi === 'number' ? `（${rssi} dBm）` : ''}`)
      } catch (error) {
        toastMsg(bleErrorText(error, '蓝牙连接失败，请靠近设备后重试'))
      } finally {
        setBleConnectingId(null)
      }
    },
    [ensureBleListeners, toastMsg],
  )

  const disconnectBle = useCallback(
    async (peerId: string) => {
      const mac = bleMacByIdRef.current.get(peerId)
      bleMacByIdRef.current.delete(peerId)
      if (blePeersRef.current.delete(peerId)) setBlePeers([...blePeersRef.current.values()])
      dropFlowsForDevice(peerId)
      if (mac && bleSupportedRef.current) {
        try {
          await invokeNative('closeBLEConnection', { deviceId: mac })
        } catch {
          // 已断开时忽略
        }
      }
    },
    [dropFlowsForDevice],
  )

  const handleEnvelope = useCallback(
    (env: Envelope, transport: Transport, link?: PeerLink) => {
      const self = selfRef.current
      const identityId = accountRef.current?.id ?? (guestRef.current ? GUEST_IDENTITY : null)
      if (!self || !identityId) return
      if (!env || typeof env !== 'object') return
      if (env.from === self.id) return
      if (env.to && env.to !== self.id) return

      switch (env.t) {
        case 'presence': {
          if (transport === 'local' && env.accountId !== identityId) return
          if (env.device.id === self.id) return
          const peer: PeerDevice = {
            id: env.device.id,
            name: env.device.name,
            type: env.device.type,
            os: env.device.os,
            accountId: env.accountId,
            transport,
            online: true,
            lastSeen: Date.now(),
          }
          if (transport === 'local') {
            const next = new Map(localPeersRef.current)
            next.set(peer.id, peer)
            localPeersRef.current = next
            setLocalPeers([...next.values()])
          } else {
            if (link) {
              link.deviceId = peer.id
              p2pLinksRef.current.set(peer.id, link)
            }
            const next = new Map(p2pPeersMapRef.current)
            next.set(peer.id, peer)
            p2pPeersMapRef.current = next
            setP2pPeers([...next.values()])
          }
          break
        }
        case 'bye': {
          removePeerById(env.from)
          break
        }
        case 'flow': {
          if (env.op === 'add') {
            if (flowsRef.current.some((flow) => flow.id === env.flow.id)) break
            const next = [...flowsRef.current, env.flow]
            flowsRef.current = next
            setFlows(next)
            if (env.flow.fromDeviceId === self.id && env.flow.toDeviceId !== self.id) {
              if (localTriggeredRef.current.has(env.flow.id)) {
                localTriggeredRef.current.delete(env.flow.id)
              } else {
                setPendingRequest(env.flow)
              }
            }
          } else {
            releaseScreen(env.flowId, false)
            const next = flowsRef.current.filter((flow) => flow.id !== env.flowId)
            flowsRef.current = next
            setFlows(next)
            setPendingRequest((current) => (current?.id === env.flowId ? null : current))
            setPrompt((current) => (current?.flow.id === env.flowId ? null : current))
          }
          break
        }
        case 'asset-begin': {
          incomingRef.current.set(env.transferId, {
            meta: env,
            chunks: new Array<string>(env.chunks),
            got: 0,
          })
          setTransfers((prev) => ({
            ...prev,
            [env.transferId]: { name: env.name, done: 0, total: env.chunks, direction: 'in' },
          }))
          break
        }
        case 'asset-chunk': {
          const packet = incomingRef.current.get(env.transferId)
          if (!packet || env.index < 0 || env.index >= packet.chunks.length) break
          if (packet.chunks[env.index] === undefined) packet.got += 1
          packet.chunks[env.index] = env.data
          if (packet.got === packet.chunks.length || packet.got % 8 === 0) {
            setTransfers((prev) => ({
              ...prev,
              [env.transferId]: {
                name: packet.meta.name,
                done: packet.got,
                total: packet.chunks.length,
                direction: 'in',
              },
            }))
          }
          break
        }
        case 'asset-end': {
          void finalizeIncoming(env.transferId, env.from)
          break
        }
        case 'text': {
          const deviceName = peerName(env.from)
          pushInbox({
            id: newId('txt_', 10),
            kind: 'text',
            direction: 'in',
            deviceId: env.from,
            deviceName,
            text: env.text,
            flowId: env.flowId,
            createdAt: Date.now(),
          })
          toastMsg(`收到来自 ${deviceName} 的文字`)
          break
        }
        case 'app': {
          const deviceName = peerName(env.from)
          pushInbox({
            id: newId('app_', 10),
            kind: 'app',
            direction: 'in',
            deviceId: env.from,
            deviceName,
            appName: env.appName,
            packageName: env.packageName,
            appLink: env.link,
            flowId: env.flowId,
            createdAt: Date.now(),
          })
          toastMsg(`收到来自 ${deviceName} 的应用：${env.appName}`)
          break
        }
        case 'app-catalog': {
          const entries = catalogToEntries(sanitizeCatalog(env.apps), 'remote')
          peerAppSyncAtRef.current[env.from] = Date.now()
          setPeerApps((prev) => ({ ...prev, [env.from]: entries }))
          break
        }
        case 'app-catalog-request': {
          sendEnvelope({
            t: 'app-catalog',
            to: env.from,
            apps: toCatalog(localAppsRef.current),
            reqId: env.reqId,
          })
          break
        }
        case 'task': {
          const deviceName = peerName(env.from)
          pushInbox({
            id: newId('task_', 10),
            kind: 'task',
            direction: 'in',
            deviceId: env.from,
            deviceName,
            title: env.title,
            text: env.body,
            flowId: env.flowId,
            createdAt: Date.now(),
          })
          const hostConfig = khyHostRef.current
          if (hostConfig) {
            // 本机连着 Khy-OS：把收到的任务交给 Khy-OS 执行，再把结果回传给发起设备
            toastMsg(`正在把来自 ${deviceName} 的任务交给 Khy-OS`)
            void requestKhyTask(hostConfig, env.body)
              .then((task) => {
                upsertKhyTask(task)
                sendEnvelope({
                  t: 'khy-task-result',
                  to: env.from,
                  flowId: env.flowId,
                  state: task.state,
                  result: task.result,
                })
                pushInbox({
                  id: task.id,
                  kind: 'task',
                  direction: 'in',
                  deviceId: env.from,
                  deviceName,
                  title: `Khy-OS 结果 · ${task.prompt.split('\n')[0].slice(0, 24)}`,
                  text: task.result || `任务${khyTaskStateLabel(task.state)}`,
                  flowId: env.flowId,
                  createdAt: task.createdAt,
                })
                toastMsg(`Khy-OS 已执行来自 ${deviceName} 的任务`)
              })
              .catch((error: unknown) => {
                const reason = errorText(error, 'Khy-OS 任务执行失败')
                sendEnvelope({
                  t: 'khy-task-result',
                  to: env.from,
                  flowId: env.flowId,
                  state: 'failed',
                  result: reason,
                })
                toastMsg(reason)
              })
          } else {
            toastMsg(`收到来自 ${deviceName} 的 Khy 任务`)
          }
          break
        }
        case 'khy-task-result': {
          const deviceName = peerName(env.from)
          if (env.state === 'failed' || !env.result) {
            toastMsg(`${deviceName} 的 Khy-OS 任务未完成：${env.result || khyTaskStateLabel(env.state)}`)
            break
          }
          pushInbox({
            id: newId('khy_', 10),
            kind: 'task',
            direction: 'out',
            deviceId: env.from,
            deviceName,
            title: `${deviceName} 的 Khy-OS 结果`,
            text: env.result,
            flowId: env.flowId,
            createdAt: Date.now(),
          })
          toastMsg(`${deviceName} 已回传 Khy-OS 任务结果`)
          break
        }
        case 'screen-offer': {
          void receiveScreenOffer(env)
          break
        }
        case 'screen-answer': {
          const sender = screenSendRef.current.get(env.flowId)
          if (sender) {
            applyScreenAnswer(sender.pc, env.sdp).catch(() => toastMsg('屏幕共享连接失败'))
          }
          break
        }
        case 'screen-end': {
          releaseScreen(env.flowId, false)
          break
        }
      }
    },
    [
      finalizeIncoming,
      peerName,
      pushInbox,
      receiveScreenOffer,
      releaseScreen,
      removePeerById,
      sendEnvelope,
      toastMsg,
      upsertKhyTask,
    ],
  )

  handleRef.current = handleEnvelope

  const handlersRef = useRef<PeerHandlers>({
    onOpen: () => undefined,
    onMessage: () => undefined,
    onClose: () => undefined,
  })

  handlersRef.current = {
    onOpen: (link) => {
      allLinksRef.current.add(link)
      const self = selfRef.current
      const accountId = accountRef.current?.id ?? (guestRef.current ? GUEST_IDENTITY : null)
      if (self && accountId) link.send({ t: 'presence', from: self.id, accountId, device: self })
      setPairing((prev) => (prev.status === 'idle' ? prev : { status: 'connected' }))
      toastMsg('设备已加入信任环')
    },
    onMessage: (link, env) => {
      handleRef.current(env, 'p2p', link)
    },
    onClose: (link) => {
      allLinksRef.current.delete(link)
      const deviceId = link.deviceId
      if (deviceId) {
        p2pLinksRef.current.delete(deviceId)
        p2pPeersMapRef.current.delete(deviceId)
        setP2pPeers([...p2pPeersMapRef.current.values()])
        const affected = flowsRef.current.filter((flow) => flow.fromDeviceId === deviceId || flow.toDeviceId === deviceId)
        if (affected.length) {
          for (const flow of affected) releaseScreen(flow.id, false)
          const next = flowsRef.current.filter((flow) => flow.fromDeviceId !== deviceId && flow.toDeviceId !== deviceId)
          flowsRef.current = next
          setFlows(next)
        }
      }
    },
  }

  // 账号来自真实登录会话；没有会话时默认进入免登录局域网模式
  const authUser = auth.user
  const authNickname =
    typeof authUser?.user_metadata?.nickname === 'string' ? authUser.user_metadata.nickname : ''
  useEffect(() => {
    if (!auth.ready) return
    const deviceId = getSessionDeviceId()
    if (authUser) {
      revokedRef.current = false
      const acc = accountFromAuthUser(authUser)
      storage.remove(GUEST_STORAGE_KEY)
      saveAccount(acc)
      setAccount(acc)
      setGuestMode(false)
      setSelfDevice((prev) => prev ?? buildSelfDevice(loadDeviceProfile(), deviceId))
      setReady(true)
      return
    }
    if (!guestRef.current) {
      storage.set(GUEST_STORAGE_KEY, true)
      setGuestMode(true)
    }
    setAccount(null)
    setSelfDevice((prev) => prev ?? buildSelfDevice(loadDeviceProfile(), deviceId))
    setReady(true)
  }, [auth.ready, authUser, authNickname])

  // Khy-OS 主机：本机保存的连接配置与任务记录（免登录可用）
  useEffect(() => {
    const config = loadKhyHostConfig()
    if (config) {
      khyHostRef.current = config
      setKhyHost(config)
      setKhyHostInfo({ status: 'probing', detail: '正在探测 Khy-OS 主机…', checkedAt: Date.now() })
    }
    const savedTasks = loadKhyTasks()
    khyTasksRef.current = savedTasks
    setKhyTasks(savedTasks)
  }, [])

  // 蓝牙能力探测：真机壳内可用；预览 / PWA 自动降级为不可用
  useEffect(() => {
    let cancelled = false
    void isNativeApiAvailable('openBluetoothAdapter').then((available) => {
      if (!cancelled) setBleSupported(available)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // 壳内优先用系统信息校准本机系统；浏览器 / PWA 用 UA 识别结果（预览 mock 不参与校准）
  useEffect(() => {
    if (!selfDevice || getBridgeMode() !== 'native') return
    let cancelled = false
    void isNativeApiAvailable('getSystemInfo').then(async (available) => {
      if (!available || cancelled) return
      try {
        const info = await invokeNative('getSystemInfo')
        const nativeOs = osFromNativeSystem({
          system: info.system,
          platform: info.platform,
          brand: info.brand,
        })
        if (cancelled || nativeOs === 'unknown') return
        const current = selfRef.current
        if (!current || current.os === nativeOs) return
        const next = { ...current, os: nativeOs }
        selfRef.current = next
        setSelfDevice(next)
        announcePresence()
      } catch {
        // 壳不提供系统信息时保留 UA 识别结果
      }
    })
    return () => {
      cancelled = true
    }
  }, [announcePresence, selfDevice?.id])

  // 卸载时取消蓝牙事件订阅
  useEffect(
    () => () => {
      for (const off of bleListenersRef.current) off()
      bleListenersRef.current = []
      bleListeningRef.current = false
    },
    [],
  )

  const pushLocalAppsToKhyHost = useCallback(async (config: KhyHostConfig) => {
    const self = selfRef.current
    return pushKhyHostApps(config, {
      deviceId: self?.id ?? '',
      deviceName: self?.name ?? '',
      apps: toCatalog(localAppsRef.current),
    })
  }, [])

  /** 双向主动同步主机应用清单：GET /api/apps 拉取 + POST /api/apps 回推本机清单 */
  const syncKhyHostApps = useCallback(
    async (silent = false): Promise<void> => {
      const config = khyHostRef.current
      if (!config) return
      khyAppSyncAtRef.current = Date.now()
      if (!silent) setKhyAppsState({ status: 'idle', detail: '正在同步主机应用清单…' })
      const fetched = await fetchKhyHostApps(config)
      if (fetched.status === 'ok') {
        setPeerApps((prev) => ({ ...prev, [KHY_HOST_ID]: catalogToEntries(fetched.apps, 'remote') }))
      }
      const pushed = await pushLocalAppsToKhyHost(config)
      let status: 'ok' | 'unsupported' | 'error'
      let detail: string
      if (fetched.status === 'ok') {
        status = 'ok'
        detail = `${fetched.detail}${pushed.status === 'ok' ? ' · 已主动推送本机清单' : ''}`
      } else if (fetched.status === 'unsupported') {
        status = pushed.status === 'ok' ? 'ok' : 'unsupported'
        detail =
          pushed.status === 'ok'
            ? '已把本机应用清单推送到主机；主机尚未提供 GET /api/apps 应用清单接口'
            : fetched.detail
      } else {
        status = 'error'
        detail = fetched.detail
      }
      setKhyAppsState({ status, detail })
      if (!silent) {
        if (fetched.status === 'ok') toastMsg(`${fetched.detail}${pushed.status === 'ok' ? '，已推送本机应用' : ''}`)
        else toastMsg(detail)
      }
    },
    [pushLocalAppsToKhyHost, toastMsg],
  )

  const refreshKhyHost = useCallback(async (): Promise<KhyHostInfo> => {
    const config = khyHostRef.current
    if (!config) {
      const idle: KhyHostInfo = { status: 'idle', detail: '未连接 Khy-OS 主机', checkedAt: Date.now() }
      setKhyHostInfo(idle)
      return idle
    }
    const seq = khyProbeSeqRef.current + 1
    khyProbeSeqRef.current = seq
    setKhyHostInfo((prev) => ({ ...prev, status: 'probing', detail: '正在探测 Khy-OS 主机…' }))
    const info = await probeKhyHost(config)
    if (khyProbeSeqRef.current === seq) setKhyHostInfo(info)
    if (info.status === 'online' && khyProbeSeqRef.current === seq) {
      if (Date.now() - khyAppSyncAtRef.current > 30_000) void syncKhyHostApps(true)
    }
    return info
  }, [syncKhyHostApps])

  // Khy-OS 主机自动探测：页面可见时每 12 秒一次，切回前台 / 网络恢复时立即探测
  useEffect(() => {
    if (!khyHost || !khyHost.autoProbe) return
    let cancelled = false
    const run = () => {
      if (cancelled || document.visibilityState === 'hidden') return
      void refreshKhyHost()
    }
    run()
    const timer = window.setInterval(run, 12_000)
    window.addEventListener('online', run)
    document.addEventListener('visibilitychange', run)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('online', run)
      document.removeEventListener('visibilitychange', run)
    }
  }, [khyHost?.baseUrl, khyHost?.apiKey, khyHost?.autoProbe, refreshKhyHost])

  // 电脑上的信任环自动发现本机默认端口的 Khy-OS，作为环外「附近设备」；拖到中心即可配对
  useEffect(() => {
    if (khyHost || !selfDevice || selfDevice.type !== 'pc') {
      setKhyAutoInfo(null)
      return
    }
    let cancelled = false
    const autoConfig: KhyHostConfig = {
      baseUrl: DEFAULT_KHY_HOST_URL,
      name: 'Khy-OS 主机',
      apiKey: '',
      autoProbe: true,
    }
    const run = async () => {
      if (cancelled || document.visibilityState === 'hidden') return
      try {
        const info = await probeKhyHost(autoConfig)
        if (cancelled) return
        setKhyAutoInfo(khyHostIsReachable(info.status) ? info : null)
      } catch {
        if (!cancelled) setKhyAutoInfo(null)
      }
    }
    void run()
    const timer = window.setInterval(() => void run(), 15_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [khyHost, selfDevice?.type])

  // 同浏览器多窗口：同账号自动入环（BroadcastChannel，不经过网络）
  useEffect(() => {
    const identityId = account?.id ?? (guestMode ? GUEST_IDENTITY : null)
    const self = selfDevice
    if (!identityId || !self) return
    if (typeof BroadcastChannel === 'undefined') return

    localPeersRef.current = new Map()
    setLocalPeers([])

    const channel = new BroadcastChannel(CHANNEL_NAME)
    channelRef.current = channel
    channel.onmessage = (event: MessageEvent) => {
      const data = event.data as Envelope | null
      if (!data || typeof data !== 'object') return
      handleRef.current(data, 'local')
    }
    announcePresence()
    const heartbeat = window.setInterval(announcePresence, 2000)
    const prune = window.setInterval(() => {
      const now = Date.now()
      let changed = false
      const next = new Map(localPeersRef.current)
      for (const [id, peer] of next) {
        if (now - peer.lastSeen > LOCAL_PEER_TTL) {
          next.delete(id)
          changed = true
        }
      }
      if (changed) {
        localPeersRef.current = next
        setLocalPeers([...next.values()])
      }
    }, 5000)
    const onPageHide = () => {
      try {
        channel.postMessage({ t: 'bye', from: selfRef.current?.id ?? '' } as Envelope)
      } catch {
        // ignore
      }
    }
    window.addEventListener('pagehide', onPageHide)

    return () => {
      window.clearInterval(heartbeat)
      window.clearInterval(prune)
      window.removeEventListener('pagehide', onPageHide)
      onPageHide()
      try {
        channel.close()
      } catch {
        // ignore
      }
      if (channelRef.current === channel) channelRef.current = null
    }
  }, [account?.id, selfDevice?.id, guestMode, announcePresence])

  // 当前标签页的流转收件箱（每个设备身份各自一份，避免多窗口互相覆盖）
  useEffect(() => {
    if (!selfDevice) {
      inboxLoadedRef.current = false
      return
    }
    const loaded = storage.get<InboxEntry[]>(`${INBOX_PREFIX}${selfDevice.id}`, [])
    setInbox(Array.isArray(loaded) ? loaded : [])
    inboxLoadedRef.current = true
  }, [selfDevice?.id])

  useEffect(() => {
    if (!selfDevice || !inboxLoadedRef.current || revokedRef.current) return
    if (!account && !guestMode) return
    storage.set(`${INBOX_PREFIX}${selfDevice.id}`, inbox.slice(0, 100))
  }, [inbox, selfDevice?.id, account, guestMode])

  const login = useCallback((handle: string, nickname: string, avatar: number) => {
    const created = createAccount(handle, nickname, avatar)
    const self = selfRef.current ?? buildSelfDevice(loadDeviceProfile(), getSessionDeviceId())
    revokedRef.current = false
    storage.remove(GUEST_STORAGE_KEY)
    saveAccount(created)
    setGuestMode(false)
    setAccount(created)
    setSelfDevice(self)
    setPairing({ status: 'idle' })
  }, [])

  /** 免登录局域网模式：不创建/不读取账号，只用本机设备身份入环与配对 */
  const enterGuest = useCallback(() => {
    const self = selfRef.current ?? buildSelfDevice(loadDeviceProfile(), getSessionDeviceId())
    revokedRef.current = false
    clearAccount()
    storage.set(GUEST_STORAGE_KEY, true)
    setAccount(null)
    setSelfDevice(self)
    setGuestMode(true)
    setPairing({ status: 'idle' })
  }, [])

  const logout = useCallback(() => {
    revokedRef.current = true
    for (const link of allLinksRef.current) link.close()
    allLinksRef.current.clear()
    p2pLinksRef.current.clear()
    p2pPeersMapRef.current.clear()
    const channel = channelRef.current
    if (channel) {
      try {
        channel.postMessage({ t: 'bye', from: selfRef.current?.id ?? '' } as Envelope)
        channel.close()
      } catch {
        // ignore
      }
      channelRef.current = null
    }
    clearAccount()
    storage.remove(GUEST_STORAGE_KEY)
    clearInboxStorage(selfRef.current?.id)
    void clearAssets().catch(() => undefined)
    setGuestMode(false)
    setAccount(null)
    setSelfDevice(null)
    setLocalPeers([])
    setP2pPeers([])
    blePeersRef.current.clear()
    bleMacByIdRef.current.clear()
    setBlePeers([])
    setBleDevices([])
    setBleConnectingId(null)
    setBleScanning(false)
    if (bleSupportedRef.current) {
      void invokeNative('stopBluetoothDevicesDiscovery').catch(() => undefined)
      void invokeNative('closeBluetoothAdapter').catch(() => undefined)
    }
    const mirror = mirrorStreamRef.current
    if (mirror) {
      mirrorStreamRef.current = null
      mirror.getTracks().forEach((track) => track.stop())
    }
    mirrorFlowIdsRef.current.clear()
    mirrorPendingRef.current.clear()
    setMirrorStream(null)
    setMirrorSharedCount(0)
    setCloudDevices([])
    setCloudLinks([])
    setCloudSyncState('off')
    setCloudLastSyncAt(0)
    setCloudError('')
    setPeerApps({})
    peerAppSyncAtRef.current = {}
    khyAppSyncAtRef.current = 0
    setKhyAppsState({ status: 'idle', detail: '尚未同步主机应用清单' })
    cloudTrustedRef.current = []
    setCloudTrustedKeys([])
    storage.remove(CLOUD_TRUSTED_STORAGE)
    setFlows([])
    setInbox([])
    setScreens({})
    setSharing([])
    setPendingRequest(null)
    setPrompt(null)
    setPairing({ status: 'idle' })
    window.setTimeout(() => {
      revokedRef.current = false
    }, 0)
  }, [])

  const updateAccount = useCallback((patch: Partial<Pick<Account, 'nickname' | 'avatar'>>) => {
    const current = accountRef.current
    if (!current) return
    const next = { ...current, ...patch }
    accountRef.current = next
    saveAccount(next)
    setAccount(next)
  }, [])

  const announceRef = useRef(announcePresence)
  announceRef.current = announcePresence

  const updateDevice = useCallback((patch: Partial<Pick<DeviceProfile, 'name' | 'type'>>) => {
    const current = selfRef.current
    if (!current) return
    const next = { ...current, ...patch }
    if (typeof next.name !== 'string' || !next.name.trim()) return
    next.name = next.name.trim().slice(0, 24)
    selfRef.current = next
    setSelfDevice(next)
    saveDeviceProfile({ name: next.name, type: next.type })
    announceRef.current()
  }, [])

  const startFlow = useCallback(
    (serviceId: ServiceId, fromDeviceId: string, toDeviceId: string): Flow | null => {
      const self = selfRef.current
      if (!self || fromDeviceId === toDeviceId) return null
      if (toDeviceId === KHY_HOST_ID && serviceId !== 'task') {
        toastMsg('Khy-OS 主机只接收 AI 任务流转')
        return null
      }
      if (fromDeviceId === KHY_HOST_ID) {
        toastMsg('请从本机向 Khy-OS 主机派发任务')
        return null
      }
      if (toDeviceId.startsWith('cloud_') || fromDeviceId.startsWith('cloud_')) {
        toastMsg('云端设备不在当前局域网，暂不能流转')
        return null
      }
      const from = deviceFromId(fromDeviceId)
      const to = deviceFromId(toDeviceId)
      if (!from || !to) return null
      if (!canFlow(serviceId, from.type, to.type)) return null
      const existing = flowsRef.current.find(
        (flow) => flow.serviceId === serviceId && flow.fromDeviceId === fromDeviceId && flow.toDeviceId === toDeviceId,
      )
      if (existing) {
        if (fromDeviceId === self.id) beginProvide(existing)
        return existing
      }
      const flow: Flow = {
        id: newId('flow_', 10),
        serviceId,
        fromDeviceId,
        toDeviceId,
        createdAt: Date.now(),
      }
      const next = [...flowsRef.current, flow]
      flowsRef.current = next
      setFlows(next)
      sendEnvelope({ t: 'flow', op: 'add', flow })
      if (fromDeviceId === self.id) {
        localTriggeredRef.current.add(flow.id)
        beginProvide(flow)
      }
      return flow
    },
    [beginProvide, deviceFromId, sendEnvelope, toastMsg],
  )

  const connectKhyHost = useCallback(
    async (input: { baseUrl: string; name?: string; apiKey?: string }): Promise<KhyHostInfo> => {
      const baseUrl = normalizeKhyHostUrl(input.baseUrl)
      const next: KhyHostConfig = {
        baseUrl,
        name: (input.name ?? '').trim().slice(0, 24) || 'Khy-OS 主机',
        apiKey: (input.apiKey ?? '').trim(),
        autoProbe: true,
      }
      khyHostRef.current = next
      saveKhyHostConfig(next)
      setKhyHost(next)
      const seq = khyProbeSeqRef.current + 1
      khyProbeSeqRef.current = seq
      setKhyHostInfo({ status: 'probing', detail: '正在探测 Khy-OS 主机…', checkedAt: Date.now() })
      const info = await probeKhyHost(next)
      if (khyProbeSeqRef.current === seq) setKhyHostInfo(info)
      if (info.status === 'online') void syncKhyHostApps(true)
      return info
    },
    [syncKhyHostApps],
  )

  const disconnectKhyHost = useCallback(() => {
    khyHostRef.current = null
    khyProbeSeqRef.current += 1
    khyAppSyncAtRef.current = 0
    clearKhyHostConfig()
    clearKhyTasks()
    khyTasksRef.current = []
    setKhyHost(null)
    setKhyTasks([])
    setKhyHostInfo({ status: 'idle', detail: '未连接 Khy-OS 主机', checkedAt: Date.now() })
    setPeerApps((prev) => {
      if (!(KHY_HOST_ID in prev)) return prev
      const next = { ...prev }
      delete next[KHY_HOST_ID]
      return next
    })
    setKhyAppsState({ status: 'idle', detail: '尚未同步主机应用清单' })
    toastMsg('已断开 Khy-OS 主机')
  }, [toastMsg])

  const syncCloud = useCallback(async (): Promise<void> => {
    const user = authRef.current
    const self = selfRef.current
    if (!user || !self || guestRef.current) return
    if (cloudSyncingRef.current) return
    cloudSyncingRef.current = true
    setCloudSyncState('syncing')
    try {
      const selfKey = self.cloudKey ?? self.id
      await upsertCloudDevice(user.id, { key: selfKey, name: self.name, type: self.type, os: self.os ?? 'unknown' })
      const currentPeers = peersRef.current.filter((peer) => peer.transport !== 'host' && peer.transport !== 'cloud')
      for (const peer of currentPeers) {
        await upsertCloudLink(user.id, selfKey, {
          key: peer.cloudKey ?? peer.id,
          name: peer.name,
          type: peer.type,
          os: peer.os ?? 'unknown',
          transport: peer.transport,
        })
      }
      await pruneCloudLinks(
        user.id,
        selfKey,
        currentPeers.map((peer) => peer.cloudKey ?? peer.id),
      )
      const snapshot = await fetchCloudSnapshot(user.id)
      setCloudDevices(snapshot.devices)
      setCloudLinks(snapshot.links)
      const trusted = new Set(cloudTrustedRef.current)
      for (const link of snapshot.links) {
        if (link.device_key === selfKey) trusted.add(link.peer_key)
        if (link.peer_key === selfKey) trusted.add(link.device_key)
      }
      const nextTrusted = [...trusted]
      cloudTrustedRef.current = nextTrusted
      storage.set(CLOUD_TRUSTED_STORAGE, nextTrusted)
      setCloudTrustedKeys(nextTrusted)
      setCloudLastSyncAt(Date.now())
      setCloudError('')
      setCloudSyncState('synced')
    } catch (error) {
      setCloudSyncState('error')
      setCloudError(error instanceof Error ? error.message : '云同步失败')
    } finally {
      cloudSyncingRef.current = false
    }
  }, [])

  const pairNearby = useCallback(
    async (key: string): Promise<boolean> => {
      const item = nearbyRef.current.find((entry) => entry.key === key)
      if (!item) return false
      if (item.kind === 'ble' && item.ble) {
        await connectBle(item.ble)
        return true
      }
      if (item.kind === 'khy' && item.baseUrl) {
        try {
          const info = await connectKhyHost({ baseUrl: item.baseUrl, name: 'Khy-OS 主机' })
          if (info.status === 'online') {
            toastMsg('已配对 Khy-OS 主机')
            return true
          }
          if (info.status === 'needs-key') {
            toastMsg('Khy-OS 需要 API Key，已加入信任环，请到设置里填写')
            return true
          }
          toastMsg(`Khy-OS ${khyHostStatusLabel(info.status)}，已加入信任环`)
          return khyHostIsReachable(info.status)
        } catch (error) {
          toastMsg(errorText(error, '连接 Khy-OS 失败'))
          return false
        }
      }
      if (item.kind === 'cloud' && item.cloudKey) {
        const user = authRef.current
        const self = selfRef.current
        if (!user || !self) {
          toastMsg('登录 khyaihub 账号后可同步信任关系')
          return false
        }
        const cloudKey = item.cloudKey
        if (!cloudTrustedRef.current.includes(cloudKey)) {
          const next = [...cloudTrustedRef.current, cloudKey]
          cloudTrustedRef.current = next
          storage.set(CLOUD_TRUSTED_STORAGE, next)
          setCloudTrustedKeys(next)
        }
        try {
          await upsertCloudLink(user.id, self.cloudKey ?? self.id, {
            key: cloudKey,
            name: item.name,
            type: item.type,
            os: item.os ?? 'unknown',
            transport: 'cloud',
          })
        } catch {
          // 同步失败不阻塞本地信任
        }
        toastMsg(`已把 ${item.name} 加入信任环，同局域网时自动上线`)
        return true
      }
      return false
    },
    [connectBle, connectKhyHost, toastMsg],
  )


  const sendKhyHostTask = useCallback(
    async (prompt: string): Promise<KhyTaskRecord | null> => {
      const config = khyHostRef.current
      if (!config) {
        toastMsg('请先在设置中连接 Khy-OS 主机')
        return null
      }
      const trimmed = prompt.trim()
      if (!trimmed) {
        toastMsg('请先填写任务内容')
        return null
      }
      const targetName = config.name || 'Khy-OS 主机'
      try {
        const task = await requestKhyTask(config, trimmed)
        upsertKhyTask(task)
        pushInbox({
          id: task.id,
          kind: 'task',
          direction: 'out',
          deviceId: KHY_HOST_ID,
          deviceName: targetName,
          title: trimmed.split('\n')[0].slice(0, 40) || 'Khy 任务',
          text: task.result || trimmed,
          createdAt: task.createdAt,
        })
        setKhyHostInfo((prev) =>
          prev.status === 'online'
            ? prev
            : {
                ...prev,
                status: 'online',
                detail: prev.agentCard ? `Khy-OS 在线 · ${prev.agentCard.name} ${prev.agentCard.version}`.trim() : 'Khy-OS 在线',
                checkedAt: Date.now(),
              },
        )
        toastMsg(`Khy 任务${khyTaskStateLabel(task.state)}`)
        return task
      } catch (error) {
        toastMsg(errorText(error, 'Khy 任务派发失败'))
        return null
      }
    },
    [pushInbox, toastMsg, upsertKhyTask],
  )

  const cancelKhyHostTask = useCallback(
    async (taskId: string) => {
      const config = khyHostRef.current
      const task = khyTasksRef.current.find((item) => item.id === taskId)
      if (!config || !task) return
      try {
        const next = await requestCancelKhyTask(config, task)
        upsertKhyTask(next)
        toastMsg(`任务${khyTaskStateLabel(next.state)}`)
      } catch (error) {
        toastMsg(errorText(error, '取消任务失败'))
      }
    },
    [toastMsg, upsertKhyTask],
  )

  const refreshKhyHostTask = useCallback(
    async (taskId: string) => {
      const config = khyHostRef.current
      const task = khyTasksRef.current.find((item) => item.id === taskId)
      if (!config || !task) return
      try {
        const next = await requestFetchKhyTask(config, task)
        upsertKhyTask(next)
      } catch (error) {
        toastMsg(errorText(error, '查询任务失败'))
      }
    },
    [toastMsg, upsertKhyTask],
  )

  const answerPrompt = useCallback(
    (text: string) => {
      const current = promptRef.current
      if (!current) return
      const trimmed = text.trim()
      if (!trimmed) {
        toastMsg('先填写要流转的内容')
        return
      }
      const targetName = peerName(current.flow.toDeviceId)
      if (current.flow.toDeviceId === KHY_HOST_ID) {
        if (current.serviceId === 'task') void sendKhyHostTask(trimmed)
        else toastMsg('Khy-OS 主机只接收 AI 任务流转')
        setPrompt(null)
        return
      }
      if (current.serviceId === 'task') {
        const title = trimmed.split('\n')[0].slice(0, 40) || 'Khy 任务'
        pushInbox({
          id: newId('task_', 10),
          kind: 'task',
          direction: 'out',
          deviceId: current.flow.toDeviceId,
          deviceName: targetName,
          title,
          text: trimmed,
          flowId: current.flow.id,
          createdAt: Date.now(),
        })
        sendEnvelope({ t: 'task', to: current.flow.toDeviceId, flowId: current.flow.id, title, body: trimmed })
        toastMsg(`任务已流转到 ${targetName}`)
      } else {
        pushInbox({
          id: newId('txt_', 10),
          kind: 'text',
          direction: 'out',
          deviceId: current.flow.toDeviceId,
          deviceName: targetName,
          text: trimmed,
          flowId: current.flow.id,
          createdAt: Date.now(),
        })
        sendEnvelope({ t: 'text', to: current.flow.toDeviceId, flowId: current.flow.id, text: trimmed })
        toastMsg(`文字已流转到 ${targetName}`)
      }
      setPrompt(null)
    },
    [peerName, pushInbox, sendEnvelope, sendKhyHostTask, toastMsg],
  )

  const dismissPrompt = useCallback(() => setPrompt(null), [])

  const answerApp = useCallback(
    (app: { name: string; packageName: string; link?: string }) => {
      const current = promptRef.current
      if (!current) return
      const targetName = peerName(current.flow.toDeviceId)
      if (current.flow.toDeviceId === KHY_HOST_ID) {
        toastMsg('Khy-OS 主机只接收 AI 任务流转')
        setPrompt(null)
        return
      }
      const name = app.name.trim().slice(0, 32) || '应用'
      const packageName = app.packageName.trim().slice(0, 128)
      pushInbox({
        id: newId('app_', 10),
        kind: 'app',
        direction: 'out',
        deviceId: current.flow.toDeviceId,
        deviceName: targetName,
        appName: name,
        packageName,
        appLink: app.link,
        flowId: current.flow.id,
        createdAt: Date.now(),
      })
      sendEnvelope({
        t: 'app',
        to: current.flow.toDeviceId,
        flowId: current.flow.id,
        appName: name,
        packageName,
        link: app.link,
      })
      toastMsg(`应用「${name}」已流转到 ${targetName}`)
      setPrompt(null)
    },
    [peerName, pushInbox, sendEnvelope, toastMsg],
  )

  /** 保存本机应用并主动推送给所有在线设备与 Khy-OS 主机（双向主动） */
  const saveLocalApps = useCallback(
    (next: AppEntry[]) => {
      const cleaned = next.slice(0, 300)
      localAppsRef.current = cleaned
      setLocalApps(cleaned)
      saveApps(cleaned)
      const catalog = toCatalog(cleaned)
      for (const peer of peersRef.current) {
        if (!peer.online || (peer.transport !== 'local' && peer.transport !== 'p2p')) continue
        peerAppSyncAtRef.current[peer.id] = Date.now()
        sendEnvelope({ t: 'app-catalog', to: peer.id, apps: catalog })
        sendEnvelope({ t: 'app-catalog-request', to: peer.id, reqId: newId('req_', 8) })
      }
      const hostConfig = khyHostRef.current
      if (hostConfig && khyHostInfoRef.current.status === 'online') {
        void pushLocalAppsToKhyHost(hostConfig)
      }
    },
    [pushLocalAppsToKhyHost, sendEnvelope],
  )

  /** 主动向某台设备请求应用清单（主机则走 GET/POST /api/apps） */
  const requestPeerApps = useCallback(
    async (deviceId: string) => {
      if (!deviceId) return
      if (deviceId === KHY_HOST_ID) {
        await syncKhyHostApps(false)
        return
      }
      if (deviceId.startsWith('cloud_')) {
        toastMsg('云端设备不在当前局域网，暂时无法同步应用')
        return
      }
      const peer = peersRef.current.find((item) => item.id === deviceId)
      if (!peer || !peer.online) {
        toastMsg('设备当前离线，暂时无法同步应用')
        return
      }
      peerAppSyncAtRef.current[deviceId] = Date.now()
      sendEnvelope({ t: 'app-catalog', to: deviceId, apps: toCatalog(localAppsRef.current) })
      sendEnvelope({ t: 'app-catalog-request', to: deviceId, reqId: newId('req_', 8) })
    },
    [sendEnvelope, syncKhyHostApps, toastMsg],
  )

  /** 主动把对方设备上的某个应用拉到本机应用列表 */
  const pullPeerApp = useCallback(
    (deviceId: string, app: AppEntry) => {
      const entry: AppEntry = {
        id: newId('app_', 10),
        name: app.name,
        packageName: app.packageName,
        link: app.link,
        source: 'remote',
        platform: app.platform,
        addedAt: Date.now(),
      }
      const merged = mergeApps(localAppsRef.current, [entry])
      if (merged.length === localAppsRef.current.length) {
        toastMsg(`本机应用里已有「${app.name}」`)
        return
      }
      saveLocalApps(merged)
      toastMsg(`已把 ${peerName(deviceId)}的「${app.name}」加入本机应用`)
    },
    [peerName, saveLocalApps, toastMsg],
  )

  const applyClientDeviceInfo = useCallback(() => {
    const info = clientDeviceInfoRef.current
    const self = selfRef.current
    if (!info?.name || !self) return
    const name = info.name.trim().slice(0, 24)
    const reported = (info.os ?? '').toLowerCase()
    const nextOs: DeviceOS =
      reported === 'android' ? 'android' : reported === 'harmonyos' ? 'harmonyos' : (self.os ?? 'unknown')
    if ((!name || name === self.name) && nextOs === self.os) return
    const next = { ...self, name: name || self.name, os: nextOs }
    selfRef.current = next
    setSelfDevice(next)
    saveDeviceProfile({ name: next.name, type: next.type })
    announceRef.current()
  }, [])

  // Khy 客户端内嵌模式：读取客户端设备信息与 Khy-OS 主机配置，自动完成融合初始化
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const available = await initKhyClientBridge()
      if (cancelled || !available) return
      setInKhyClient(true)
      const [info, host] = await Promise.all([getClientDeviceInfo(), getClientHostConfig()])
      if (cancelled) return
      clientDeviceInfoRef.current = info
      applyClientDeviceInfo()
      if (host?.baseUrl && !loadKhyHostConfig()) {
        try {
          await connectKhyHost({
            baseUrl: host.baseUrl,
            name: host.name || 'Khy-OS 主机',
            apiKey: host.apiKey || '',
          })
        } catch {
          // 客户端主机自动接入失败不阻塞信任环
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [applyClientDeviceInfo, connectKhyHost])

  useEffect(() => {
    if (inKhyClient) applyClientDeviceInfo()
  }, [inKhyClient, selfDevice?.id, applyClientDeviceInfo])

  const providePending = useCallback(() => {
    const flow = pendingRef.current
    if (!flow) return
    setPendingRequest(null)
    beginProvide(flow)
  }, [beginProvide])

  const dismissPending = useCallback(() => {
    const flow = pendingRef.current
    if (!flow) return
    setPendingRequest(null)
    endFlow(flow.id)
  }, [endFlow])

  const removePeer = useCallback(
    (deviceId: string) => {
      if (deviceId === KHY_HOST_ID) {
        disconnectKhyHost()
        return
      }
      if (deviceId.startsWith('cloud_')) {
        const key = deviceId.slice('cloud_'.length)
        const next = cloudTrustedRef.current.filter((item) => item !== key)
        cloudTrustedRef.current = next
        storage.set(CLOUD_TRUSTED_STORAGE, next)
        setCloudTrustedKeys(next)
        const user = authRef.current
        const self = selfRef.current
        if (user && self) void deleteCloudLink(user.id, self.cloudKey ?? self.id, key).catch(() => undefined)
        toastMsg('已移出信任环')
        return
      }
      if (blePeersRef.current.has(deviceId)) {
        void disconnectBle(deviceId)
        return
      }
      const link = p2pLinksRef.current.get(deviceId)
      if (!link) return
      p2pLinksRef.current.delete(deviceId)
      p2pPeersMapRef.current.delete(deviceId)
      setP2pPeers([...p2pPeersMapRef.current.values()])
      link.close()
    },
    [disconnectBle, disconnectKhyHost, toastMsg],
  )

  const clearInbox = useCallback(() => {
    setInbox([])
    const self = selfRef.current
    if (self) storage.remove(`${INBOX_PREFIX}${self.id}`)
    void clearAssets().catch(() => undefined)
  }, [])

  const cancelPairing = useCallback(() => {
    if (inviteLinkRef.current) {
      inviteLinkRef.current.close()
      inviteLinkRef.current = null
    }
    if (joinCloseRef.current) {
      joinCloseRef.current()
      joinCloseRef.current = null
    }
    setPairing({ status: 'idle' })
  }, [])

  const createInvite = useCallback(async () => {
    const self = selfRef.current
    if (!self) return
    cancelPairing()
    setPairing({ status: 'inviting' })
    try {
      const { link, code } = await createInviteLink(self, handlersRef.current)
      inviteLinkRef.current = link
      setPairing({ status: 'inviting', inviteCode: code })
    } catch (error) {
      setPairing({ status: 'idle', error: errorText(error, '生成邀请失败') })
      toastMsg('生成邀请失败，请重试')
    }
  }, [cancelPairing, toastMsg])

  const completeInvite = useCallback(
    async (answerCode: string) => {
      const link = inviteLinkRef.current
      if (!link) {
        toastMsg('请先生成邀请码')
        return
      }
      try {
        await applyAnswer(link, answerCode)
        await waitForOpen(link)
      } catch (error) {
        toastMsg(errorText(error, '应答码无效或连接超时，请重试'))
      }
    },
    [toastMsg],
  )

  const acceptInvite = useCallback(
    async (inviteCode: string) => {
      const self = selfRef.current
      if (!self) return
      cancelPairing()
      setPairing({ status: 'joining' })
      try {
        const created = await acceptInviteLink(self, inviteCode, handlersRef.current)
        joinCloseRef.current = created.close
        setPairing({ status: 'joining', answerCode: created.answerCode })
      } catch (error) {
        setPairing({ status: 'idle', error: errorText(error, '邀请码无效') })
        toastMsg('邀请码无效或已失效')
      }
    },
    [cancelPairing, toastMsg],
  )

  const wipeLocalData = useCallback(async () => {
    revokedRef.current = true
    cancelPairing()
    for (const link of allLinksRef.current) link.close()
    allLinksRef.current.clear()
    p2pLinksRef.current.clear()
    p2pPeersMapRef.current.clear()
    const channel = channelRef.current
    if (channel) {
      try {
        channel.close()
      } catch {
        // ignore
      }
      channelRef.current = null
    }
    for (const flowId of [...screenSendRef.current.keys()]) releaseScreen(flowId, false)
    for (const flowId of [...screenRecvRef.current.keys()]) releaseScreen(flowId, false)
    const mirror = mirrorStreamRef.current
    if (mirror) {
      mirrorStreamRef.current = null
      mirror.getTracks().forEach((track) => track.stop())
    }
    mirrorFlowIdsRef.current.clear()
    mirrorPendingRef.current.clear()
    setMirrorStream(null)
    setMirrorSharedCount(0)
    setCloudDevices([])
    setCloudLinks([])
    setCloudSyncState('off')
    setCloudLastSyncAt(0)
    setCloudError('')
    cloudTrustedRef.current = []
    setCloudTrustedKeys([])
    removeOwnLocalData()
    clearSessionDeviceId()
    clearDeviceProfile()
    await clearAssets()
    localAppsRef.current = []
    setLocalApps([])
    setPeerApps({})
    peerAppSyncAtRef.current = {}
    khyAppSyncAtRef.current = 0
    setKhyAppsState({ status: 'idle', detail: '尚未同步主机应用清单' })
    accountRef.current = null
    selfRef.current = null
    localPeersRef.current = new Map()
    setLocalPeers([])
    setP2pPeers([])
    blePeersRef.current.clear()
    bleMacByIdRef.current.clear()
    setBlePeers([])
    setBleDevices([])
    setBleConnectingId(null)
    setBleScanning(false)
    if (bleSupportedRef.current) {
      void invokeNative('closeBluetoothAdapter').catch(() => undefined)
    }
    setGuestMode(false)
    setAccount(null)
    setSelfDevice(null)
    setFlows([])
    setInbox([])
    setScreens({})
    setSharing([])
    setPendingRequest(null)
    setPrompt(null)
    setPairing({ status: 'idle' })
  }, [cancelPairing, releaseScreen])

  const nearby = useMemo<NearbyDevice[]>(() => {
    const list: NearbyDevice[] = []
    if (khyAutoInfo && !khyHost) {
      list.push({
        key: 'khy:auto',
        kind: 'khy',
        name: 'Khy-OS 主机',
        type: 'pc',
        detail: khyAutoInfo.agentCard ? `${khyAutoInfo.agentCard.name} · 在线` : 'Khy-OS · 在线',
        baseUrl: DEFAULT_KHY_HOST_URL,
      })
    }
    for (const device of bleDevices) {
      if (blePeers.some((peer) => peer.id === blePeerId(device.deviceId))) continue
      const inferred = inferBleDevice(device.name)
      list.push({
        key: `ble:${device.deviceId}`,
        kind: 'ble',
        name: device.name,
        type: inferred.type,
        os: inferred.os,
        detail: typeof device.rssi === 'number' ? `蓝牙 · 信号 ${device.rssi} dBm` : '蓝牙设备',
        ble: device,
      })
    }
    return list
  }, [khyAutoInfo, khyHost, bleDevices, blePeers])
  nearbyRef.current = nearby

  const khyHostPeer = useMemo<PeerDevice | null>(() => {
    if (!khyHost) return null
    return {
      id: KHY_HOST_ID,
      name: khyHost.name || khyHostInfo.agentCard?.name || 'Khy-OS 主机',
      type: 'pc',
      accountId: 'khy-os',
      transport: 'host',
      online: khyHostIsReachable(khyHostInfo.status),
      lastSeen: khyHostInfo.checkedAt || Date.now(),
    }
  }, [khyHost, khyHostInfo.checkedAt, khyHostInfo.status, khyHostInfo.agentCard?.name])

  const peers = useMemo(() => {
    const map = new Map<string, PeerDevice>()
    for (const peer of localPeers) map.set(peer.id, peer)
    for (const peer of p2pPeers) map.set(peer.id, peer)
    for (const peer of blePeers) map.set(peer.id, peer)
    if (khyHostPeer) map.set(khyHostPeer.id, khyHostPeer)
    const selfKey = selfDevice?.cloudKey ?? selfDevice?.id
    const onlineCloudKeys = new Set(
      [...localPeers, ...p2pPeers, ...blePeers]
        .map((peer) => peer.cloudKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0),
    )
    for (const key of cloudTrustedKeys) {
      if (!key || key === selfKey || onlineCloudKeys.has(key)) continue
      const device = cloudDevices.find((item) => item.device_key === key)
      const link = cloudLinks.find(
        (item) =>
          (item.device_key === selfKey && item.peer_key === key) ||
          (item.peer_key === selfKey && item.device_key === key),
      )
      map.set(`cloud_${key}`, {
        id: `cloud_${key}`,
        name: device?.name || link?.peer_name || '同账号设备',
        type: (device?.device_type ?? link?.peer_type ?? 'phone') as DeviceType,
        os: (device?.os ?? link?.peer_os ?? 'unknown') as DeviceOS,
        cloudKey: key,
        accountId: 'cloud',
        transport: 'cloud',
        online: false,
        lastSeen: Date.now(),
      })
    }
    return [...map.values()].filter((peer) => peer.id !== selfDevice?.id)
  }, [
    localPeers,
    p2pPeers,
    blePeers,
    khyHostPeer,
    selfDevice?.id,
    selfDevice?.cloudKey,
    cloudTrustedKeys,
    cloudDevices,
    cloudLinks,
  ])
  peersRef.current = peers

  // 双向主动同步：环上在线设备定时互推本机应用清单并互相请求最新清单（新入环立即同步）
  useEffect(() => {
    const now = Date.now()
    for (const peer of peersRef.current) {
      if (!peer.online || (peer.transport !== 'local' && peer.transport !== 'p2p')) continue
      const last = peerAppSyncAtRef.current[peer.id] ?? 0
      if (now - last < 15_000) continue
      peerAppSyncAtRef.current[peer.id] = now
      sendEnvelope({ t: 'app-catalog', to: peer.id, apps: toCatalog(localAppsRef.current) })
      sendEnvelope({ t: 'app-catalog-request', to: peer.id, reqId: newId('req_', 8) })
    }
  }, [peers, sendEnvelope])

  const nearbyAll = useMemo<NearbyDevice[]>(() => {
    const list = [...nearby]
    const selfKey = selfDevice?.cloudKey ?? selfDevice?.id
    const trusted = new Set(cloudTrustedKeys)
    for (const device of cloudDevices) {
      if (!device.device_key || device.device_key === selfKey) continue
      if (trusted.has(device.device_key)) continue
      if (peers.some((peer) => peer.transport !== 'cloud' && (peer.cloudKey ?? peer.id) === device.device_key)) continue
      list.push({
        key: `cloud:${device.device_key}`,
        kind: 'cloud',
        name: device.name || '同账号设备',
        type: (device.device_type as DeviceType) || 'phone',
        os: (device.os as DeviceOS) || 'unknown',
        cloudKey: device.device_key,
        detail: '同账号 · 云端',
      })
    }
    return list
  }, [nearby, cloudDevices, cloudTrustedKeys, peers, selfDevice?.cloudKey, selfDevice?.id])
  nearbyRef.current = nearbyAll

  const peerCloudKey = peers
    .filter((peer) => peer.transport !== 'host' && peer.transport !== 'cloud')
    .map((peer) => peer.cloudKey ?? peer.id)
    .sort()
    .join('|')

  useEffect(() => {
    if (!authUser || guestMode) {
      setCloudSyncState('off')
      return
    }
    const timer = window.setTimeout(() => void syncCloud(), 800)
    return () => window.clearTimeout(timer)
  }, [authUser?.id, guestMode, selfDevice?.id, peerCloudKey, syncCloud])

  useEffect(() => {
    if (!authUser || guestMode) return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void syncCloud()
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [authUser?.id, guestMode, syncCloud])

  // 镜像开启期间新入环 / 重新上线的设备自动接入屏幕共享；只看可接收设备集合，避免心跳触发重发
  const screenShareKey = peers
    .filter(
      (peer) =>
        (peer.transport === 'p2p' || peer.transport === 'local') && peer.online && canReceive(peer.type, 'screen'),
    )
    .map((peer) => peer.id)
    .join('|')
  useEffect(() => {
    if (!mirrorStream) return
    for (const peer of peersRef.current) shareMirrorWithPeer(peer, mirrorStream)
  }, [mirrorStream, screenShareKey, shareMirrorWithPeer])

  const value = useMemo<TrustRingContextValue>(
    () => ({
      ready,
      account,
      guestMode,
      selfDevice,
      peers,
      flows,
      inbox,
      screens,
      sharing,
      transfers,
      pendingRequest,
      prompt,
      pairing,
      bleSupported,
      bleScanning,
      bleDevices,
      bleConnectingId,
      nearby: nearbyAll,
      pairNearby,
      khyHost,
      khyHostInfo,
      mirrorStream,
      mirrorSupported,
      mirrorSharedCount,
      startMirror,
      stopMirror,
      cloudDevices,
      cloudLinks,
      cloudSyncState,
      cloudLastSyncAt,
      cloudError,
      syncCloud,
      inKhyClient,
      localApps,
      peerApps,
      khyAppsState,
      saveLocalApps,
      requestPeerApps,
      pullPeerApp,
      khyTasks,
      connectKhyHost,
      disconnectKhyHost,
      refreshKhyHost,
      sendKhyTask: sendKhyHostTask,
      cancelKhyTask: cancelKhyHostTask,
      refreshKhyTask: refreshKhyHostTask,
      login,
      enterGuest,
      logout,
      updateAccount,
      updateDevice,
      startFlow,
      endFlow,
      answerPrompt,
      answerApp,
      dismissPrompt,
      providePending,
      dismissPending,
      removePeer,
      startBleScan,
      stopBleScan,
      connectBle,
      disconnectBle,
      clearInbox,
      createInvite,
      completeInvite,
      acceptInvite,
      cancelPairing,
      wipeLocalData,
    }),
    [
      ready,
      account,
      guestMode,
      selfDevice,
      peers,
      flows,
      inbox,
      screens,
      sharing,
      transfers,
      pendingRequest,
      prompt,
      pairing,
      bleSupported,
      bleScanning,
      bleDevices,
      bleConnectingId,
      nearbyAll,
      pairNearby,
      khyHost,
      khyHostInfo,
      mirrorStream,
      mirrorSupported,
      mirrorSharedCount,
      startMirror,
      stopMirror,
      cloudDevices,
      cloudLinks,
      cloudSyncState,
      cloudLastSyncAt,
      cloudError,
      syncCloud,
      inKhyClient,
      localApps,
      peerApps,
      khyAppsState,
      saveLocalApps,
      requestPeerApps,
      pullPeerApp,
      khyTasks,
      connectKhyHost,
      disconnectKhyHost,
      refreshKhyHost,
      sendKhyHostTask,
      cancelKhyHostTask,
      refreshKhyHostTask,
      login,
      enterGuest,
      logout,
      updateAccount,
      updateDevice,
      startFlow,
      endFlow,
      answerPrompt,
      answerApp,
      dismissPrompt,
      providePending,
      dismissPending,
      removePeer,
      startBleScan,
      stopBleScan,
      connectBle,
      disconnectBle,
      clearInbox,
      createInvite,
      completeInvite,
      acceptInvite,
      cancelPairing,
      wipeLocalData,
    ],
  )

  return <TrustRingContext.Provider value={value}>{children}</TrustRingContext.Provider>
}

function clearInboxStorage(deviceId: string | undefined): void {
  if (deviceId) storage.remove(`${INBOX_PREFIX}${deviceId}`)
}
