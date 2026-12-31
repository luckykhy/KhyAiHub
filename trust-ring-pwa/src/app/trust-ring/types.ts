export type DeviceType = 'phone' | 'tablet' | 'pc' | 'earbuds' | 'watch'

export type ServiceId = 'image' | 'clipboard' | 'screen' | 'task' | 'app'

export type Transport = 'local' | 'p2p' | 'ble' | 'host' | 'cloud'

export type DeviceOS =
  | 'windows'
  | 'macos'
  | 'linux'
  | 'chromeos'
  | 'android'
  | 'ios'
  | 'ipados'
  | 'harmonyos'
  | 'unknown'

/** 本地 khyaihub 账号（仅保存在本机，不联网校验） */
export interface Account {
  id: string
  handle: string
  nickname: string
  avatar: number
  joinedAt: number
}

export interface DeviceProfile {
  id: string
  name: string
  type: DeviceType
  os?: DeviceOS
  cloudKey?: string
}

export interface PeerDevice extends DeviceProfile {
  accountId: string
  transport: Transport
  online: boolean
  lastSeen: number
}

/** 主屏环外展示的「附近设备」：拖到中心即可配对 */
export interface NearbyDevice {
  key: string
  kind: 'ble' | 'khy' | 'cloud'
  name: string
  type: DeviceType
  os?: DeviceOS
  cloudKey?: string
  detail: string
  ble?: BleDevice
  baseUrl?: string
}

/** 附近蓝牙设备（BLE 扫描结果） */
export interface BleDevice {
  deviceId: string
  name: string
  rssi: number | null
}

export interface Flow {
  id: string
  serviceId: ServiceId
  fromDeviceId: string
  toDeviceId: string
  createdAt: number
}

export interface InboxEntry {
  id: string
  kind: 'image' | 'text' | 'task' | 'app'
  direction: 'in' | 'out'
  deviceId: string
  deviceName: string
  name?: string
  mime?: string
  size?: number
  text?: string
  title?: string
  assetId?: string
  appName?: string
  packageName?: string
  appLink?: string
  flowId?: string
  createdAt: number
}

export interface TransferProgress {
  name: string
  done: number
  total: number
  direction: 'in' | 'out'
}

/** 设备间互相同步的应用清单条目（最小字段集） */
export interface CatalogApp {
  name: string
  packageName: string
  link?: string
}

interface EnvelopeBase {
  from: string
  to?: string
}

export type Envelope =
  | (EnvelopeBase & { t: 'presence'; accountId: string; device: DeviceProfile })
  | (EnvelopeBase & { t: 'bye' })
  | (EnvelopeBase & { t: 'flow'; op: 'add'; flow: Flow })
  | (EnvelopeBase & { t: 'flow'; op: 'remove'; flowId: string })
  | (EnvelopeBase & {
      t: 'asset-begin'
      transferId: string
      flowId: string
      name: string
      mime: string
      size: number
      chunks: number
    })
  | (EnvelopeBase & { t: 'asset-chunk'; transferId: string; index: number; data: string })
  | (EnvelopeBase & { t: 'asset-end'; transferId: string })
  | (EnvelopeBase & { t: 'text'; flowId: string; text: string })
  | (EnvelopeBase & { t: 'task'; flowId: string; title: string; body: string })
  | (EnvelopeBase & { t: 'app'; flowId: string; appName: string; packageName: string; link?: string })
  | (EnvelopeBase & { t: 'app-catalog'; apps: CatalogApp[]; reqId?: string })
  | (EnvelopeBase & { t: 'app-catalog-request'; reqId: string })
  | (EnvelopeBase & { t: 'khy-task-result'; flowId: string; state: string; result: string })
  | (EnvelopeBase & { t: 'screen-offer'; flowId: string; sdp: string })
  | (EnvelopeBase & { t: 'screen-answer'; flowId: string; sdp: string })
  | (EnvelopeBase & { t: 'screen-end'; flowId: string })

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

export type OutgoingEnvelope = DistributiveOmit<Envelope, 'from'>

export interface PairingState {
  status: 'idle' | 'inviting' | 'joining' | 'connected'
  inviteCode?: string
  answerCode?: string
  error?: string
}
