// 通知镜像（F-06）主进程接线：读 device-link-runtime.json 的 adminPort + adminToken，
// 只打 loopback admin 的 /notifications*（不走 REST authMiddleware；无需 JWT）。
// 渲染层永远拿不到 token，也不自己 fetch；所有失败 fail-soft 返回 ok:false。
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

export type DeviceLinkAdminConnection = {
  adminPort: number
  adminToken: string
}

export type DeviceNotificationMirrorQuery = {
  limit?: number
  unread?: boolean
}

export type DeviceNotificationMirrorAction = {
  id?: string
  ids?: string[]
  all?: boolean
}

export type DeviceNotificationMirrorResult = {
  ok: boolean
  code?: string
  error?: string
  [key: string]: unknown
}

type RequestOptions = {
  logger?: (line: string) => void
  src?: string
  adminConnection?: () => DeviceLinkAdminConnection | null
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 2500

function resolveRepoRoot(): string {
  if (process.env.KHY_OS_DIR) return path.resolve(process.env.KHY_OS_DIR)
  const here = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
  let dir = path.resolve(here)
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(path.join(dir, 'core', 'runtime', 'node', 'backend'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return path.resolve(here, '..', '..', '..')
}

export function resolveDeviceLinkBackendSrc(): string {
  const root = resolveRepoRoot()
  const src = path.join(root, 'core/runtime/node/backend/src')
  if (!fs.existsSync(path.join(src, 'utils', 'deviceLinkRuntime.js'))) {
    throw new Error(
      `未找到设备链路 runtime 模块（${path.join(src, 'utils', 'deviceLinkRuntime.js')}）：请设置 KHY_OS_DIR 指向 khy-os 仓库根后重启`,
    )
  }
  return src
}

export function readDeviceLinkAdminConnection(src: string): DeviceLinkAdminConnection {
  const runtimeMod = nodeRequire(path.join(src, 'utils', 'deviceLinkRuntime.js'))
  let rc: { adminPort?: unknown; adminToken?: unknown } | null = null
  if (typeof runtimeMod.readAdminConnection === 'function') {
    rc = runtimeMod.readAdminConnection()
  } else if (typeof runtimeMod.readDeviceLinkRuntime === 'function') {
    rc = runtimeMod.readDeviceLinkRuntime()
  }
  let adminPort = Number(rc?.adminPort) || 0
  const adminToken = typeof rc?.adminToken === 'string' ? rc.adminToken : ''
  if (!adminPort) {
    try {
      const defaults = nodeRequire(path.join(src, 'constants', 'serviceDefaults.js'))
      adminPort = Number(defaults.DEVICE_LINK_ADMIN_PORT) || 0
    } catch {
      /* port fallback is best-effort */
    }
  }
  return { adminPort, adminToken }
}

async function requestDeviceLinkAdmin(
  method: 'GET' | 'POST',
  pathname: string,
  body: Record<string, unknown> | null,
  opts: RequestOptions = {},
): Promise<DeviceNotificationMirrorResult> {
  let adminPort = 0
  let adminToken = ''
  try {
    if (opts.adminConnection) {
      const conn = opts.adminConnection()
      adminPort = Number(conn?.adminPort) || 0
      adminToken = String(conn?.adminToken || '')
    } else {
      const src = opts.src || resolveDeviceLinkBackendSrc()
      const conn = readDeviceLinkAdminConnection(src)
      adminPort = conn.adminPort
      adminToken = conn.adminToken
    }
  } catch (err) {
    const message = `读取设备链路 admin 连接失败：${String((err as Error)?.message || err).slice(0, 200)}，请设置 KHY_OS_DIR 指向 khy-os 仓库根后重启`
    opts.logger?.(`[notifications] ${message}`)
    return { ok: false, code: 'admin_connection_unavailable', error: message }
  }
  if (!adminPort || !adminToken) {
    const message = '通知镜像管理口不可用：出向链路 runtime 文件缺少 adminToken 或端口（链路未启动？），请先在电脑端启动 khy server start 并确认设备链路服务运行后重试'
    opts.logger?.('[notifications] 跳过调用：未读到 adminToken 或端口')
    return { ok: false, code: 'admin_token_missing', error: message }
  }
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Math.min(Math.floor(Number(opts.timeoutMs)), 30000)
    : DEFAULT_TIMEOUT_MS
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  timer.unref?.()
  const fetchImpl = opts.fetchImpl || fetch
  const headers: Record<string, string> = { 'x-khy-admin-token': adminToken }
  const payload = body === null ? undefined : JSON.stringify(body)
  if (payload !== undefined) headers['content-type'] = 'application/json'
  try {
    const res = await fetchImpl(`http://127.0.0.1:${adminPort}${pathname}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: ctrl.signal,
    })
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = (await res.json()) as Record<string, unknown>
    } catch {
      parsed = null
    }
    if (!res.ok) {
      const code = `admin_http_${res.status}`
      const message = res.status === 401
        ? '通知镜像请求被拒（HTTP 401）：runtime 里的 adminToken 缺失或已过期，请重启电脑端服务后重试'
        : res.status === 403
          ? '通知镜像请求被拒（HTTP 403）：管理口只接受 127.0.0.1 loopback 且不接受 Origin，请勿在浏览器中直接访问'
          : `通知镜像管理口返回 HTTP ${res.status}：请重启电脑端设备链路服务后重试`
      opts.logger?.(`[notifications] ${method} ${pathname} 失败：HTTP ${res.status}`)
      return { ok: false, code, error: message }
    }
    if (!parsed || typeof parsed !== 'object') {
      opts.logger?.(`[notifications] ${method} ${pathname} 回包不是 JSON：无法解析`)
      return {
        ok: false,
        code: 'admin_bad_response',
        error: '通知镜像管理口回包不是合法 JSON：请重启电脑端设备链路服务后重试',
      }
    }
    return { ok: true, ...parsed }
  } catch (err) {
    const aborted = (err as Error)?.name === 'AbortError'
    const message = aborted
      ? `通知镜像管理口请求超时（${Math.round(timeoutMs / 1000)}s）：电脑端设备链路服务可能未启动，请运行 khy server start 后重试`
      : `通知镜像管理口不可达（127.0.0.1:${adminPort}）：请确认电脑端设备链路服务已启动后重试`
    opts.logger?.(
      `[notifications] ${method} ${pathname} 失败：${aborted ? 'timeout' : String((err as Error)?.message || err).slice(0, 160)}`,
    )
    return {
      ok: false,
      code: aborted ? 'admin_timeout' : 'admin_unreachable',
      error: message,
    }
  } finally {
    clearTimeout(timer)
  }
}

function buildQueryString(query: DeviceNotificationMirrorQuery | undefined): string {
  const parts: string[] = []
  const limit = Number(query?.limit)
  if (Number.isFinite(limit) && limit > 0) parts.push(`limit=${Math.floor(limit)}`)
  if (query?.unread === true) parts.push('unread=1')
  return parts.length > 0 ? `?${parts.join('&')}` : ''
}

function sanitizeActionInput(input: DeviceNotificationMirrorAction | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  if (!input || typeof input !== 'object') return body
  if (input.all === true) body.all = true
  if (typeof input.id === 'string' && input.id.trim()) body.id = input.id.trim()
  if (Array.isArray(input.ids)) {
    const ids = input.ids
      .filter((id) => typeof id === 'string' && id.trim())
      .map((id) => id.trim())
      .slice(0, 500)
    if (ids.length > 0) body.ids = ids
  }
  return body
}

export async function deviceLinkNotifications(
  opts: RequestOptions & { query?: DeviceNotificationMirrorQuery } = {},
): Promise<DeviceNotificationMirrorResult> {
  return requestDeviceLinkAdmin('GET', `/notifications${buildQueryString(opts.query)}`, null, opts)
}

export async function deviceLinkRead(
  input: DeviceNotificationMirrorAction = {},
  opts: RequestOptions = {},
): Promise<DeviceNotificationMirrorResult> {
  return requestDeviceLinkAdmin('POST', '/notifications/read', sanitizeActionInput(input), opts)
}

export async function deviceLinkDismiss(
  input: DeviceNotificationMirrorAction = {},
  opts: RequestOptions = {},
): Promise<DeviceNotificationMirrorResult> {
  return requestDeviceLinkAdmin('POST', '/notifications/dismiss', sanitizeActionInput(input), opts)
}

export { requestDeviceLinkAdmin }
