import { storage } from '@/shared/lib/storage'

export interface PairingConnection {
  id: string
  label: string
  apiBaseUrl: string
  wssPort: string
  certFingerprint: string
  enrollTicket: string
  relayUrl: string
  relayRoom: string
  relayPeerDeviceId: string
  relayCertFingerprint: string
  remoteLink: string
  savedAt: number
}

export type PairingParseResult =
  | { kind: 'pairing'; connection: PairingConnection }
  | { kind: 'remote'; remoteLink: string; baseUrl: string; pairCode: string }
  | { kind: 'invalid'; message: string }

const CONNECTIONS_KEY = 'khy-os.cross-device.connections.v1'
export const CROSS_DEVICE_CHANGED_EVENT = 'khy-os:cross-device-changed'

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function newId(): string {
  return `pc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

function emitChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CROSS_DEVICE_CHANGED_EVENT))
}

export function listPairingConnections(): PairingConnection[] {
  const raw = storage.get<PairingConnection[]>(CONNECTIONS_KEY, [])
  return Array.isArray(raw) ? raw.filter((item) => item && typeof item.apiBaseUrl === 'string') : []
}

export function savePairingConnection(connection: PairingConnection): void {
  const rest = listPairingConnections().filter((item) => item.apiBaseUrl !== connection.apiBaseUrl)
  storage.set(CONNECTIONS_KEY, [connection, ...rest].slice(0, 12))
  emitChanged()
}

export function removePairingConnection(id: string): void {
  storage.set(
    CONNECTIONS_KEY,
    listPairingConnections().filter((item) => item.id !== id),
  )
  emitChanged()
}

function connectionFromJson(record: Record<string, unknown>): PairingConnection | null {
  const apiBaseUrl = textOf(record.apiBaseUrl).replace(/\/+$/, '')
  if (!apiBaseUrl || !/^https?:\/\//i.test(apiBaseUrl)) return null
  let host = apiBaseUrl
  try {
    host = new URL(apiBaseUrl).host
  } catch {
    // 保留原值
  }
  const remoteLink = textOf(record.remoteLink) || textOf(record.remoteUrl) || textOf(record.link)
  return {
    id: newId(),
    label: textOf(record.label) || textOf(record.name) || `电脑 · ${host}`,
    apiBaseUrl,
    wssPort: textOf(record.wssPort) || '8792',
    certFingerprint: textOf(record.certFingerprint) || textOf(record.certSha256),
    enrollTicket: textOf(record.enrollTicket),
    relayUrl: textOf(record.relayUrl),
    relayRoom: textOf(record.relayRoom),
    relayPeerDeviceId: textOf(record.relayPeerDeviceId),
    relayCertFingerprint: textOf(record.relayCertFingerprint),
    remoteLink,
    savedAt: Date.now(),
  }
}

function parseRemoteLink(input: string): PairingParseResult | null {
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const path = parsed.pathname.replace(/\/+$/, '')
  if (!/\/r$/i.test(path)) return null
  const hashMatch = /(?:^|[#&?])p=([^&]+)/i.exec(parsed.hash)
  const queryCode = parsed.searchParams.get('p') ?? parsed.searchParams.get('code') ?? ''
  const pairCode = hashMatch ? decodeURIComponent(hashMatch[1]) : queryCode
  return {
    kind: 'remote',
    remoteLink: parsed.toString(),
    baseUrl: `${parsed.protocol}//${parsed.host}`,
    pairCode,
  }
}

export function parsePairingInput(input: string): PairingParseResult {
  const raw = input.trim()
  if (!raw) return { kind: 'invalid', message: '请先粘贴电脑端生成的配对信息或远控链接。' }

  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { kind: 'invalid', message: '配对信息格式不正确：需要 JSON 对象。' }
      }
      const record = parsed as Record<string, unknown>
      const inner =
        record.data && typeof record.data === 'object' && !Array.isArray(record.data)
          ? (record.data as Record<string, unknown>)
          : record
      const connection = connectionFromJson(inner)
      if (!connection) return { kind: 'invalid', message: '配对信息缺少可用的 apiBaseUrl（需要 http:// 或 https:// 地址）。' }
      return { kind: 'pairing', connection }
    } catch {
      return { kind: 'invalid', message: '配对信息不是合法的 JSON，请重新复制二维码内容。' }
    }
  }

  const remote = parseRemoteLink(raw)
  if (remote) return remote
  if (/\/r(?:[#?]|$)/i.test(raw)) {
    return { kind: 'invalid', message: '远控链接缺少协议或主机：请粘贴完整的 https://电脑地址/r#p=... 链接。' }
  }
  return {
    kind: 'invalid',
    message: '无法识别：请粘贴电脑端生成的配对 JSON、二维码内容，或带 /r#p= 的电脑远控链接。',
  }
}
