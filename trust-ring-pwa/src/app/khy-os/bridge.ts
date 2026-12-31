import { useEffect, useSyncExternalStore } from 'react'

import { storage } from '@/shared/lib/storage'

import { errorCodeOf, requestJson } from './http'

export interface BridgeConfig {
  url: string
  token: string
  keepAlive: boolean
  autoReconnect: boolean
}

export type BridgeStatus = 'unconfigured' | 'connecting' | 'online' | 'offline' | 'error'

export interface BridgeSnapshot {
  status: BridgeStatus
  detail: string
  lastError: string
  lastMessage: string
  lastPingAt: number
  attempts: number
  updatedAt: number
}

const BRIDGE_CONFIG_KEY = 'khy-os.bridge.config.v1'

let currentConfig: BridgeConfig = loadStoredBridgeConfig()
let currentSnapshot: BridgeSnapshot = {
  status: 'unconfigured',
  detail: '尚未配置助手桥',
  lastError: '',
  lastMessage: '',
  lastPingAt: 0,
  attempts: 0,
  updatedAt: 0,
}
let socket: WebSocket | null = null
let heartbeatTimer: number | null = null
let reconnectTimer: number | null = null
let probeTimer: number | null = null
let reconnectAttempts = 0
let manualDisconnect = false
let autoStarted = false
const listeners = new Set<() => void>()

function loadStoredBridgeConfig(): BridgeConfig {
  const raw = storage.get<Partial<BridgeConfig>>(BRIDGE_CONFIG_KEY, {})
  return {
    url: typeof raw.url === 'string' ? raw.url : '',
    token: typeof raw.token === 'string' ? raw.token : '',
    keepAlive: raw.keepAlive !== false,
    autoReconnect: raw.autoReconnect !== false,
  }
}

function emit(patch: Partial<BridgeSnapshot>): void {
  currentSnapshot = { ...currentSnapshot, ...patch, updatedAt: Date.now() }
  for (const listener of listeners) listener()
}

function subscribeBridge(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getBridgeSnapshot(): BridgeSnapshot {
  return currentSnapshot
}

export function getBridgeConfig(): BridgeConfig {
  return currentConfig
}

export function bridgeOnline(): boolean {
  return currentSnapshot.status === 'online'
}

export function bridgeStatusLabel(status: BridgeStatus): string {
  if (status === 'online') return '在线'
  if (status === 'connecting') return '连接中'
  if (status === 'error') return '连接失败'
  if (status === 'offline') return '已断开'
  return '未配置'
}

function clearTimers(): void {
  if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer)
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer)
  if (probeTimer !== null) window.clearInterval(probeTimer)
  heartbeatTimer = null
  reconnectTimer = null
  probeTimer = null
}

function closeSocket(): void {
  if (!socket) return
  const current = socket
  socket = null
  current.onopen = null
  current.onmessage = null
  current.onerror = null
  current.onclose = null
  try {
    current.close()
  } catch {
    // 已关闭
  }
}

function authHeaders(config: BridgeConfig): Record<string, string> {
  return config.token.trim() ? { Authorization: `Bearer ${config.token.trim()}` } : {}
}

function scheduleReconnect(config: BridgeConfig): void {
  if (!config.autoReconnect || manualDisconnect) return
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer)
  reconnectAttempts += 1
  const delay = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempts - 1, 5))
  emit({ attempts: reconnectAttempts, detail: `${Math.round(delay / 1000)} 秒后自动重连（第 ${reconnectAttempts} 次）` })
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null
    void connectBridge()
  }, delay)
}

function startHeartbeat(config: BridgeConfig): void {
  if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer)
  if (!config.keepAlive) return
  heartbeatTimer = window.setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
        emit({ lastPingAt: Date.now() })
      } catch {
        // 发送失败由 onclose / onerror 处理
      }
    }
  }, 15000)
}

function summarizePayload(data: unknown): string {
  if (typeof data === 'string') return data.slice(0, 160)
  try {
    const text = JSON.stringify(data)
    return text ? text.slice(0, 160) : ''
  } catch {
    return ''
  }
}

async function probeHttp(config: BridgeConfig): Promise<void> {
  try {
    const response = await requestJson(config.url.trim(), { headers: authHeaders(config), timeoutMs: 10000 })
    if (response.status === 401 || response.status === 403) {
      emit({ status: 'error', lastError: `助手桥拒绝了访问令牌（HTTP ${response.status}）`, detail: '鉴权失败' })
      return
    }
    if (response.status >= 400) {
      emit({ status: 'error', lastError: `助手桥返回 HTTP ${response.status}`, detail: '连接失败' })
      return
    }
    reconnectAttempts = 0
    emit({
      status: 'online',
      detail: `HTTP ${response.status} · 助手桥可达`,
      lastError: '',
      lastMessage: summarizePayload(response.data),
      attempts: 0,
    })
  } catch (error) {
    const code = errorCodeOf(error)
    emit({
      status: 'offline',
      lastError: code === 'TIMEOUT' ? '助手桥健康检查超时' : '无法连接助手桥，请检查地址与网络',
      detail: code === 'TIMEOUT' ? '请求超时' : '网络不可达',
      lastMessage: '',
    })
    scheduleReconnect(config)
  }
}

export async function connectBridge(): Promise<void> {
  const config = currentConfig
  const url = config.url.trim()
  manualDisconnect = false
  clearTimers()
  closeSocket()
  if (!url) {
    emit({ status: 'unconfigured', detail: '尚未配置助手桥', lastError: '' })
    return
  }
  if (!/^(wss?|https?):\/\//i.test(url)) {
    emit({ status: 'error', detail: '助手桥地址格式有误', lastError: '地址必须以 ws://、wss://、http:// 或 https:// 开头' })
    return
  }

  emit({ status: 'connecting', detail: '正在连接助手桥…', lastError: '' })

  if (/^wss?:\/\//i.test(url)) {
    try {
      const ws = new WebSocket(url)
      socket = ws
      ws.onopen = () => {
        if (socket !== ws) return
        reconnectAttempts = 0
        emit({ status: 'online', detail: 'WebSocket 已连接', lastError: '', attempts: 0 })
        startHeartbeat(config)
      }
      ws.onmessage = (event) => {
        if (socket !== ws) return
        const data: unknown = typeof event.data === 'string' ? event.data : ''
        let detail = currentSnapshot.detail
        if (typeof data === 'string') {
          try {
            const parsed = JSON.parse(data) as Record<string, unknown>
            if (parsed.type === 'auth:ok') detail = '链路已鉴权'
            else if (parsed.type === 'auth:error') detail = '鉴权失败'
            else if (parsed.type === 'pong') detail = '链路在线'
            if (parsed.type === 'auth:error') emit({ lastError: '助手桥鉴权失败', detail })
            else emit({ detail })
          } catch {
            // 非 JSON 消息仍保留摘要
          }
        }
        emit({ lastMessage: summarizePayload(data) })
      }
      ws.onerror = () => {
        if (socket !== ws) return
        emit({ lastError: 'WebSocket 连接出错', detail: '连接出错' })
      }
      ws.onclose = () => {
        if (socket !== ws) return
        socket = null
        if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer)
        heartbeatTimer = null
        if (manualDisconnect) {
          emit({ status: 'offline', detail: '已断开' })
          return
        }
        emit({ status: 'offline', detail: '连接已断开' })
        scheduleReconnect(config)
      }
    } catch {
      emit({ status: 'error', detail: '无法创建 WebSocket 连接', lastError: 'WebSocket 不可用或地址无效' })
    }
    return
  }

  await probeHttp(config)
  if (config.keepAlive && currentSnapshot.status === 'online') {
    probeTimer = window.setInterval(() => {
      void probeHttp(config)
    }, 20000)
  }
}

export function disconnectBridge(manual = true): void {
  manualDisconnect = manual
  clearTimers()
  closeSocket()
  emit({ status: 'unconfigured', detail: manual ? '已手动断开' : '已断开', lastError: '' })
}

export function saveBridgeConfig(next: BridgeConfig): void {
  const normalized: BridgeConfig = {
    url: next.url.trim(),
    token: next.token.trim(),
    keepAlive: next.keepAlive,
    autoReconnect: next.autoReconnect,
  }
  const changedUrl = normalized.url !== currentConfig.url
  const changedToken = normalized.token !== currentConfig.token
  currentConfig = normalized
  storage.set(BRIDGE_CONFIG_KEY, normalized)
  emit({ updatedAt: Date.now() })
  if (changedUrl || changedToken) {
    disconnectBridge(false)
    emit({ status: normalized.url ? 'connecting' : 'unconfigured', detail: normalized.url ? '正在连接助手桥…' : '尚未配置助手桥', lastError: '' })
    if (normalized.url) void connectBridge()
  }
}

export function useBridge() {
  const snapshot = useSyncExternalStore(subscribeBridge, getBridgeSnapshot, getBridgeSnapshot)
  useEffect(() => {
    const config = getBridgeConfig()
    if (!autoStarted && config.url.trim() && config.autoReconnect) {
      autoStarted = true
      void connectBridge()
    }
  }, [])
  return {
    config: currentConfig,
    snapshot,
    connect: connectBridge,
    disconnect: disconnectBridge,
    save: saveBridgeConfig,
  }
}
