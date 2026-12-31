import { storage } from '@/shared/lib/storage'

import { detectDeviceOS, osLabel } from './platform'
import type { Account, DeviceOS, DeviceProfile, DeviceType } from './types'
import { deviceTypeLabel } from './services'

const ACCOUNT_KEY = 'khy-ring.account'
const DEVICE_PROFILE_KEY = 'khy-ring.device-profile'
const SESSION_DEVICE_KEY = 'khy-ring.device-id'

export const ACCOUNT_STORAGE_KEY = ACCOUNT_KEY
export const DEVICE_PROFILE_STORAGE_KEY = DEVICE_PROFILE_KEY
export const INBOX_STORAGE_KEY = 'khy-ring.inbox'
export const SESSION_DEVICE_STORAGE_KEY = SESSION_DEVICE_KEY
export const GUEST_STORAGE_KEY = 'khy-ring.guest'
export const CLOUD_DEVICE_KEY_STORAGE = 'khy-ring.cloud-device'
export const CLOUD_TRUSTED_STORAGE = 'khy-ring.cloud-trusted'

/** 免登录局域网模式使用的本地身份标识（不联网、不上云） */
export const GUEST_IDENTITY = 'khy_local'

function randomChars(len: number): string {
  const bytes = new Uint8Array(len)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < len; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  let out = ''
  for (const byte of bytes) out += (byte % 36).toString(36)
  return out
}

export function newId(prefix: string, len = 8): string {
  return `${prefix}${randomChars(len)}`
}

/** 账号标识由 khyaihub 账号名确定性派生：同一账号名在重新登录后仍是同一个账号 */
function accountIdFromHandle(handle: string): string {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let i = 0; i < handle.length; i += 1) {
    const code = handle.charCodeAt(i)
    first = Math.imul(first ^ code, 0x01000193) >>> 0
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0
  }
  return `khy_${(first.toString(36) + second.toString(36)).padEnd(10, '0').slice(0, 10)}`
}

export function createAccount(handle: string, nickname: string, avatar: number): Account {
  const cleanHandle = handle.trim().replace(/^@+/, '')
  return {
    id: accountIdFromHandle(cleanHandle.toLowerCase()),
    handle: cleanHandle,
    nickname: nickname.trim() || cleanHandle || 'Khy 用户',
    avatar,
    joinedAt: Date.now(),
  }
}

export function loadAccount(): Account | null {
  const value = storage.get<Account | null>(ACCOUNT_KEY, null)
  if (!value || typeof value.id !== 'string' || typeof value.handle !== 'string') return null
  return value
}

export function saveAccount(account: Account): void {
  storage.set(ACCOUNT_KEY, account)
}

export function clearAccount(): void {
  storage.remove(ACCOUNT_KEY)
}

export interface StoredDeviceProfile {
  name: string
  type: DeviceType
}

const VALID_TYPES: DeviceType[] = ['phone', 'tablet', 'pc', 'earbuds', 'watch']

export function loadDeviceProfile(): StoredDeviceProfile | null {
  const value = storage.get<StoredDeviceProfile | null>(DEVICE_PROFILE_KEY, null)
  if (!value || typeof value.name !== 'string' || !VALID_TYPES.includes(value.type)) return null
  return value
}

export function saveDeviceProfile(profile: StoredDeviceProfile): void {
  storage.set(DEVICE_PROFILE_KEY, profile)
}

export function clearDeviceProfile(): void {
  storage.remove(DEVICE_PROFILE_KEY)
}

function defaultType(os?: DeviceOS): DeviceType {
  const detected = os ?? detectDeviceOS()
  if (detected === 'ios') return 'phone'
  if (detected === 'ipados') return 'tablet'
  if (detected === 'android' || detected === 'harmonyos') {
    return typeof navigator !== 'undefined' && /Mobile/i.test(navigator.userAgent) ? 'phone' : 'tablet'
  }
  if (detected === 'windows' || detected === 'macos' || detected === 'linux' || detected === 'chromeos') return 'pc'
  if (typeof navigator === 'undefined') return 'phone'
  return /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? 'phone' : 'pc'
}

export function getSessionDeviceId(): string {
  try {
    const existing = window.sessionStorage.getItem(SESSION_DEVICE_KEY)
    if (existing) return existing
    const created = newId('dev_', 10)
    window.sessionStorage.setItem(SESSION_DEVICE_KEY, created)
    return created
  } catch {
    return newId('dev_', 10)
  }
}

export function clearSessionDeviceId(): void {
  try {
    window.sessionStorage.removeItem(SESSION_DEVICE_KEY)
  } catch {
    // 忽略不可用的 sessionStorage
  }
}

export function defaultDeviceProfile(deviceId: string): StoredDeviceProfile {
  const os = detectDeviceOS()
  const type = defaultType(os)
  const suffix = deviceId.slice(-4).toUpperCase()
  const prefix = osLabel(os) || deviceTypeLabel(type)
  return { name: `${prefix}·${suffix}`, type }
}

function getCloudDeviceKey(): string {
  const existing = storage.get<string>(CLOUD_DEVICE_KEY_STORAGE, '')
  if (typeof existing === 'string' && existing) return existing
  const created = newId('kdev_', 12)
  storage.set(CLOUD_DEVICE_KEY_STORAGE, created)
  return created
}

export function buildSelfDevice(profile: StoredDeviceProfile | null, deviceId: string): DeviceProfile {
  const os = detectDeviceOS()
  const resolved = profile ?? defaultDeviceProfile(deviceId)
  return { id: deviceId, name: resolved.name, type: resolved.type, os, cloudKey: getCloudDeviceKey() }
}

export interface AuthUserLike {
  id: string
  phone?: string | null
  email?: string | null
  user_metadata?: Record<string, unknown> | null
}

/** 真实登录会话 → 信任环里的账号身份（同一账号在各端得到同一 id，便于同账号窗口识别） */
export function accountFromAuthUser(user: AuthUserLike): Account {
  const rawPhone = user.phone ?? ''
  const rawEmail = user.email ?? ''
  const handle = rawPhone || rawEmail || `khy_${user.id.slice(0, 8)}`
  const meta = user.user_metadata ?? {}
  const metaNickname = typeof meta.nickname === 'string' ? meta.nickname.trim() : ''
  const suffix = rawPhone ? rawPhone.slice(-4) : ''
  const nickname = metaNickname || (suffix ? `Khy 用户${suffix}` : 'Khy 用户')
  const id = `khy_${user.id.replace(/-/g, '').slice(0, 16)}`
  const existing = loadAccount()
  return {
    id,
    handle,
    nickname,
    avatar: existing?.id === id ? existing.avatar : 0,
    joinedAt: existing?.id === id ? existing.joinedAt : Date.now(),
  }
}
