import {
  ClipboardCopy,
  Headphones,
  Image as ImageIcon,
  LayoutGrid,
  Laptop,
  MonitorUp,
  Smartphone,
  Sparkles,
  Tablet,
  Watch,
  type LucideIcon,
} from 'lucide-react'

import type { DeviceOS, DeviceType, ServiceId } from './types'

export interface DeviceTypeDef {
  id: DeviceType
  label: string
  icon: LucideIcon
}

export const DEVICE_TYPES: DeviceTypeDef[] = [
  { id: 'phone', label: '手机', icon: Smartphone },
  { id: 'tablet', label: '平板', icon: Tablet },
  { id: 'pc', label: '电脑', icon: Laptop },
  { id: 'earbuds', label: '耳机', icon: Headphones },
  { id: 'watch', label: '手表', icon: Watch },
]

export interface ServiceDef {
  id: ServiceId
  name: string
  short: string
  desc: string
  icon: LucideIcon
  /** 来源设备需要的内容交互类型 */
  provide: 'pick-image' | 'prompt-text' | 'prompt-task' | 'share-screen' | 'pick-app'
}

export const SERVICES: ServiceDef[] = [
  {
    id: 'image',
    name: '图片流转',
    short: '图片',
    desc: '选一张图片，直接发到目标设备',
    icon: ImageIcon,
    provide: 'pick-image',
  },
  {
    id: 'clipboard',
    name: '剪贴板',
    short: '剪贴板',
    desc: '把一段文本流转到目标设备',
    icon: ClipboardCopy,
    provide: 'prompt-text',
  },
  {
    id: 'screen',
    name: '屏幕共享',
    short: '屏幕',
    desc: '把本机屏幕共享给平板或电脑',
    icon: MonitorUp,
    provide: 'share-screen',
  },
  {
    id: 'task',
    name: 'AI 任务',
    short: '任务',
    desc: '把一条 Khy 任务交给目标设备继续',
    icon: Sparkles,
    provide: 'prompt-task',
  },
  {
    id: 'app',
    name: '应用流转',
    short: '应用',
    desc: '把已识别的应用发送到目标设备继续使用',
    icon: LayoutGrid,
    provide: 'pick-app',
  },
]

const PROVIDE: Record<DeviceType, ServiceId[]> = {
  phone: ['image', 'clipboard', 'screen', 'task', 'app'],
  tablet: ['image', 'clipboard', 'screen', 'task', 'app'],
  pc: ['image', 'clipboard', 'screen', 'task', 'app'],
  earbuds: [],
  watch: [],
}

const RECEIVE: Record<DeviceType, ServiceId[]> = {
  phone: ['image', 'clipboard', 'screen', 'task', 'app'],
  tablet: ['image', 'clipboard', 'screen', 'task', 'app'],
  pc: ['image', 'clipboard', 'screen', 'task', 'app'],
  earbuds: [],
  watch: [],
}

export function getService(id: ServiceId): ServiceDef {
  return SERVICES.find((item) => item.id === id) ?? SERVICES[0]
}

export function getDeviceTypeMeta(type: DeviceType): DeviceTypeDef {
  return DEVICE_TYPES.find((item) => item.id === type) ?? DEVICE_TYPES[0]
}

export function deviceTypeLabel(type: DeviceType): string {
  return getDeviceTypeMeta(type).label
}

export function canProvide(type: DeviceType, serviceId: ServiceId): boolean {
  return PROVIDE[type].includes(serviceId)
}

export function canReceive(type: DeviceType, serviceId: ServiceId): boolean {
  return RECEIVE[type].includes(serviceId)
}

/** 是否能从 fromType 设备的服务流转到 toType 设备（同设备不能流转到自己） */
export function canFlow(serviceId: ServiceId, from: DeviceType, to: DeviceType): boolean {
  return canProvide(from, serviceId) && canReceive(to, serviceId)
}

/** BLE 设备地址 → 信任环里的稳定设备 ID */
export function blePeerId(mac: string): string {
  return `ble_${mac.replace(/[^a-zA-Z0-9]/g, '')}`
}

export interface BleInference {
  type: DeviceType
  os?: DeviceOS
}

/** 从蓝牙设备名推断设备类型与系统（能识别的才给出系统，否则只给类型） */
export function inferBleDevice(name: string): BleInference {
  const lower = name.toLowerCase()
  if (/iphone|ipod/.test(lower)) return { type: 'phone', os: 'ios' }
  if (/ipad/.test(lower)) return { type: 'tablet', os: 'ipados' }
  if (/macbook|imac|mac mini|mac studio|mac pro|apple mac/.test(lower)) return { type: 'pc', os: 'macos' }
  if (/harmonyos|鸿蒙/.test(lower)) return { type: 'phone', os: 'harmonyos' }
  if (/耳机|耳麦|headphone|earbud|buds|airpods|audio/.test(lower)) return { type: 'earbuds' }
  if (/手表|手环|watch|band|bracelet/.test(lower)) return { type: 'watch' }
  if (/平板|pad|tablet/.test(lower)) return { type: 'tablet' }
  if (/windows|surface|thinkpad|thinkbook|ideapad|latitude|elitebook|desktop|\bpc\b/.test(lower)) {
    return { type: 'pc', os: 'windows' }
  }
  if (/android|galaxy|pixel|redmi|xiaomi|honor|huawei|oppo|vivo|oneplus|realme|meizu|三星|华为|荣耀|小米|红米/.test(lower)) {
    return { type: 'phone', os: 'android' }
  }
  if (/电脑|laptop|macbook/.test(lower)) return { type: 'pc' }
  if (/手机|phone/.test(lower)) return { type: 'phone' }
  return { type: 'watch' }
}

/** 从蓝牙设备名推断设备类型（耳机 / 手表 / 平板 / 电脑 / 手机，默认按穿戴设备展示） */
export function inferBleDeviceType(name: string): DeviceType {
  return inferBleDevice(name).type
}
