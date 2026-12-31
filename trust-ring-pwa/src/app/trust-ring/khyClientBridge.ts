import { newId } from './identity'

export interface KhyClientAppItem {
  name: string
  packageName: string
  link?: string
}

export interface KhyClientDeviceInfo {
  name?: string
  model?: string
  manufacturer?: string
  os?: string
  osVersion?: string
  deviceId?: string
}

export interface KhyClientHostConfig {
  baseUrl?: string
  apiKey?: string
  name?: string
}

export interface KhyClientHttpRequest {
  url: string
  method: string
  headers?: Record<string, string>
  body?: unknown
  timeoutMs?: number
}

export interface KhyClientHttpResponse {
  statusCode: number
  body: string
}

interface FlutterInAppWebViewBridge {
  callHandler?: (handlerName: string, ...args: unknown[]) => Promise<unknown>
}

interface KhyClientPostMessageBridge {
  postMessage?: (message: string) => void
}

declare global {
  interface Window {
    flutter_inappwebview?: FlutterInAppWebViewBridge
    /** webview_flutter 兼容桥（postMessage + __khyBridgeResolve） */
    KhyClientBridge?: KhyClientPostMessageBridge
    __khyClientEmbedded?: boolean
    __khyBridgeResolve?: (id: string, ok: boolean, payload: unknown) => void
  }
}

const BRIDGE_HANDLER = 'KhyClientBridge'
const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: number }>()

export function isKhyClientAvailable(): boolean {
  if (typeof window === 'undefined') return false
  return (
    typeof window.flutter_inappwebview?.callHandler === 'function' ||
    typeof window.KhyClientBridge?.postMessage === 'function' ||
    window.__khyClientEmbedded === true
  )
}

function installPostMessageResolver(): void {
  if (typeof window === 'undefined' || window.__khyBridgeResolve) return
  window.__khyBridgeResolve = (id, ok, payload) => {
    const entry = pending.get(id)
    if (!entry) return
    window.clearTimeout(entry.timer)
    pending.delete(id)
    if (ok) entry.resolve(payload)
    else entry.reject(new Error(typeof payload === 'string' ? payload : 'Khy 客户端桥接调用失败'))
  }
}

function waitForBridge(timeoutMs: number): Promise<boolean> {
  if (isKhyClientAvailable()) return Promise.resolve(true)
  return new Promise((resolve) => {
    const started = Date.now()
    const tick = () => {
      if (isKhyClientAvailable()) {
        resolve(true)
        return
      }
      if (Date.now() - started >= timeoutMs) {
        resolve(false)
        return
      }
      window.setTimeout(tick, 60)
    }
    tick()
  })
}

/** 等 Khy 客户端注入的 JS 桥就绪；独立 App / 浏览器下返回 false */
export async function initKhyClientBridge(timeoutMs = 1500): Promise<boolean> {
  if (typeof window === 'undefined') return false
  installPostMessageResolver()
  return waitForBridge(timeoutMs)
}

async function invokeBridge(method: string, params?: unknown, timeoutMs = 8000): Promise<unknown> {
  if (typeof window === 'undefined') return null
  installPostMessageResolver()
  const host = window.flutter_inappwebview
  if (host && typeof host.callHandler === 'function') {
    return await host.callHandler(BRIDGE_HANDLER, method, params ?? {})
  }
  const post = window.KhyClientBridge?.postMessage
  if (typeof post !== 'function') return null
  const id = newId('kb_', 10)
  return await new Promise<unknown>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id)
      reject(new Error('Khy 客户端桥接超时'))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    try {
      post.call(window.KhyClientBridge, JSON.stringify({ id, method, params: params ?? {} }))
    } catch (error) {
      window.clearTimeout(timer)
      pending.delete(id)
      reject(error instanceof Error ? error : new Error('Khy 客户端桥接不可用'))
    }
  })
}

/** 直接调用 Khy 客户端宿主协议方法；宿主不可用或未实现时抛出错误。 */
export async function invokeKhyHost(method: string, params?: unknown, timeoutMs = 8000): Promise<unknown> {
  if (!isKhyClientAvailable()) throw new Error('Khy 客户端宿主未连接')
  const result = await invokeBridge(method, params, timeoutMs)
  if (result === null || result === undefined) throw new Error('宿主未实现该方法或返回空结果')
  return result
}

function asString(value: unknown, max = 128): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** 读取手机已安装应用（由 Khy 客户端 PackageManager 提供，需 QUERY_ALL_PACKAGES） */
export async function getClientInstalledApps(): Promise<KhyClientAppItem[]> {
  if (!isKhyClientAvailable()) return []
  try {
    const raw = await invokeBridge('getInstalledApps', {}, 15000)
    if (!Array.isArray(raw)) return []
    const result: KhyClientAppItem[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      const record = asRecord(item)
      if (!record) continue
      const packageName = asString(record.packageName, 128)
      const name = asString(record.name, 64)
      if (!packageName || !name || seen.has(packageName)) continue
      seen.add(packageName)
      const link = asString(record.link, 512)
      result.push({ name, packageName, ...(link ? { link } : {}) })
      if (result.length >= 300) break
    }
    return result
  } catch {
    return []
  }
}

/** 调用 Khy 客户端原生能力启动已安装应用 */
export async function launchClientApp(packageName: string): Promise<boolean> {
  const pkg = packageName.trim()
  if (!pkg || !isKhyClientAvailable()) return false
  try {
    return (await invokeBridge('launchApp', { packageName: pkg })) === true
  } catch {
    return false
  }
}

export async function getClientDeviceInfo(): Promise<KhyClientDeviceInfo | null> {
  if (!isKhyClientAvailable()) return null
  try {
    const raw = asRecord(await invokeBridge('getDeviceInfo', {}))
    if (!raw) return null
    return {
      name: asString(raw.name, 64) || undefined,
      model: asString(raw.model, 64) || undefined,
      manufacturer: asString(raw.manufacturer, 64) || undefined,
      os: asString(raw.os, 32) || undefined,
      osVersion: asString(raw.osVersion, 32) || undefined,
      deviceId: asString(raw.deviceId, 64) || undefined,
    }
  } catch {
    return null
  }
}

/** 读取 Khy 客户端已连接的 Khy-OS 主机地址（免手填） */
export async function getClientHostConfig(): Promise<KhyClientHostConfig | null> {
  if (!isKhyClientAvailable()) return null
  try {
    const raw = asRecord(await invokeBridge('getHostConfig', {}))
    if (!raw) return null
    const baseUrl = asString(raw.baseUrl, 256)
    if (!baseUrl) return null
    return {
      baseUrl,
      apiKey: asString(raw.apiKey, 256) || undefined,
      name: asString(raw.name, 64) || undefined,
    }
  } catch {
    return null
  }
}

export async function openClientScreen(screen: string, payload?: Record<string, unknown>): Promise<boolean> {
  if (!isKhyClientAvailable()) return false
  try {
    return (await invokeBridge('openNativeScreen', { screen, payload: payload ?? {} })) === true
  } catch {
    return false
  }
}

/** 由 Khy 客户端原生侧用系统浏览器打开外部链接 */
export async function openClientExternalUrl(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url) || !isKhyClientAvailable()) return false
  try {
    return (await invokeBridge('openExternalUrl', { url })) === true
  } catch {
    return false
  }
}

/** 由 Khy 客户端原生侧代发 HTTP 请求：绕过 WebView CORS / 明文限制 */
export async function clientHttpRequest(input: KhyClientHttpRequest): Promise<KhyClientHttpResponse | null> {
  if (!isKhyClientAvailable()) return null
  try {
    const timeoutMs = Math.max(3000, input.timeoutMs ?? 6000)
    const raw = asRecord(await invokeBridge('httpRequest', input, timeoutMs + 2000))
    if (!raw) return null
    const statusCode = typeof raw.statusCode === 'number' ? raw.statusCode : 0
    const body = typeof raw.body === 'string' ? raw.body : ''
    if (!statusCode && !body) return null
    return { statusCode, body }
  } catch {
    return null
  }
}
