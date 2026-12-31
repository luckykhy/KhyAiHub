import { storage } from '@/shared/lib/storage'

import { errorCodeOf, requestJson } from './http'

export interface RemoteConnection {
  baseUrl: string
  accessToken: string
  refreshToken: string
  userLabel: string
}

export interface RemoteSource {
  id: string
  title: string
  kind: string
  status: string
  eco: string
  entries: number
  blocked: number
  fetchedAt: string
  message: string
}

export interface RemoteEco {
  eco: string
  title: string
  live: boolean
  surveyedAt: string
  entries: Array<Record<string, unknown>>
  blockedCount: number
}

export interface RemoteTotals {
  ecosystems: number
  entries: number
  blocked: number
  installed: number
  live: number
}

export interface RemoteMarketPayload {
  ecosystems: RemoteEco[]
  sources: RemoteSource[]
  totals: RemoteTotals
  warnings: string[]
  rules: string[]
  licenseGate: string
  degraded: string
  fetchedAt: string
  refreshing: boolean
  refreshError: string
}

export interface RemoteInstallResult {
  ok: boolean
  mode: string
  partial: boolean
  message: string
  artifacts: string[]
}

export class RemoteMarketError extends Error {
  readonly status: number
  constructor(message: string, status = 0) {
    super(message)
    this.name = 'RemoteMarketError'
    this.status = status
  }
}

const CONNECTION_KEY = 'khy-os.market.remote-connection.v1'

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Number.parseInt(`${value ?? ''}`, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function mapOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function normalizeRemoteBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

export function loadRemoteConnection(): RemoteConnection {
  const raw = storage.get<Partial<RemoteConnection>>(CONNECTION_KEY, {})
  return {
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    accessToken: typeof raw.accessToken === 'string' ? raw.accessToken : '',
    refreshToken: typeof raw.refreshToken === 'string' ? raw.refreshToken : '',
    userLabel: typeof raw.userLabel === 'string' ? raw.userLabel : '',
  }
}

export function saveRemoteConnection(connection: RemoteConnection): void {
  storage.set(CONNECTION_KEY, connection)
}

export function clearRemoteAccessToken(): void {
  const current = loadRemoteConnection()
  saveRemoteConnection({ ...current, accessToken: '', refreshToken: '' })
}

export function clearRemoteConnection(): void {
  storage.remove(CONNECTION_KEY)
}

function authHeaders(connection: RemoteConnection): Record<string, string> {
  return connection.accessToken ? { Authorization: `Bearer ${connection.accessToken}` } : {}
}

function unwrap(body: unknown, what: string): Record<string, unknown> {
  const record = mapOf(body)
  if (record.success === false) {
    const error = record.error
    const message = textOf(mapOf(error).message) || textOf(record.message)
    throw new RemoteMarketError(message || `${what}返回失败：后端未提供原因。`)
  }
  const data = record.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RemoteMarketError(`${what}返回格式异常：缺少 data 对象。修复：确认连接的是 khy-os 后端，或升级后端后重试。`)
  }
  return mapOf(data)
}

function backendMessage(data: unknown): string {
  const envelope = mapOf(data)
  const error = envelope.error
  const fromError = mapOf(error).message
  return typeof fromError === 'string' && fromError ? fromError : textOf(envelope.message)
}

export function remoteErrorMessage(status: number, data: unknown, action: string): string {
  const reading = action === '读取生态市场'
  const detail = backendMessage(data)
  if (status === 401) {
    const suffix = detail ? `（${detail}）` : ''
    return `认证失败 (401)：未登录或登录态已失效${suffix}。修复：在本页用 khy-os 账号登录后重试。`
  }
  if (status === 403) {
    return `权限不足 (403)：当前账号无权${action}。修复：换用管理员账号，或联系后端维护者分配权限。`
  }
  if (status === 404) {
    const endpoint = reading ? '/api/eco-markets' : '/api/skills/install 与 /api/skills/uninstall'
    return `接口不存在 (404)：后端没有 ${endpoint}。修复：确认连的是 khy-os 后端（不是 /admin/ 管理页），并把后端升级到包含统一市场接口的版本。`
  }
  if (status === 503) {
    return `服务暂不可用 (503)：${detail || '服务暂不可用'}。修复：稍后${reading ? '再点刷新重试' : '再重试'}；仍失败请查看后端日志。`
  }
  const code = status ? ` (HTTP ${status})` : ''
  const reason = detail || '后端未提供原因'
  return `${action}失败${code}：${reason}。修复：按上述原因处理后${reading ? '再点刷新重试' : '再重试'}；仍失败请查看后端日志。`
}

async function callBackend(
  connection: RemoteConnection,
  path: string,
  options: { method?: string; body?: unknown; timeoutMs?: number; auth?: boolean; action?: string } = {},
): Promise<Record<string, unknown>> {
  const action = options.action ?? '读取生态市场'
  let response: { status: number; data: unknown }
  try {
    response = await requestJson(`${connection.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers: options.auth === false ? {} : authHeaders(connection),
      body: options.body,
      timeoutMs: options.timeoutMs ?? 30000,
    })
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'TIMEOUT') {
      throw new RemoteMarketError(`请求超时：后端在等待时间内未响应（${connection.baseUrl}）。修复：确认电脑上的 khy-os 后端仍在运行、手机与电脑在同一网络，再重试。`)
    }
    throw new RemoteMarketError(`网络连接失败：无法连到后端（${connection.baseUrl}）。修复：检查后端地址与端口，确认手机与电脑在同一局域网；关掉代理/VPN 后重试。`)
  }
  if (response.status >= 400) {
    throw new RemoteMarketError(remoteErrorMessage(response.status, response.data, action), response.status)
  }
  return unwrap(response.data, action)
}

export async function connectRemoteBackend(address: string): Promise<RemoteConnection> {
  const baseUrl = normalizeRemoteBaseUrl(address)
  if (!baseUrl) throw new RemoteMarketError('请先填写 khy-os 后端地址。')
  if (!/^https?:\/\//i.test(baseUrl)) throw new RemoteMarketError('后端地址需以 http:// 或 https:// 开头。')
  const probe = { baseUrl, accessToken: '', refreshToken: '', userLabel: '' }
  let response: { status: number; data: unknown }
  try {
    response = await requestJson(`${baseUrl}/api/health`, { timeoutMs: 15000 })
  } catch (error) {
    if (errorCodeOf(error) === 'TIMEOUT') throw new RemoteMarketError(`连接超时：后端在 15 秒内没有回应（${baseUrl}）。修复：确认电脑上的 khy-os 后端已启动，且手机与电脑在同一局域网。`)
    throw new RemoteMarketError(`网络连接失败：无法连到后端（${baseUrl}）。修复：确认电脑上的 khy-os 后端已启动，且手机与电脑在同一局域网。`)
  }
  if (response.status !== 200) throw new RemoteMarketError(`后端不可达 (HTTP ${response.status})：请确认填写的是 khy-os 后端地址。`)
  const current = loadRemoteConnection()
  const next: RemoteConnection = current.baseUrl === baseUrl ? { ...current, baseUrl } : probe
  saveRemoteConnection(next)
  return next
}

export async function loginRemote(baseUrl: string, username: string, password: string): Promise<RemoteConnection> {
  const connection: RemoteConnection = { ...loadRemoteConnection(), baseUrl: normalizeRemoteBaseUrl(baseUrl) }
  const data = await callBackend(connection, '/api/auth/login', {
    method: 'POST',
    body: { username, password },
    auth: false,
    timeoutMs: 30000,
    action: '登录',
  })
  const access = (textOf(data.accessToken) || textOf(data.token)).trim()
  if (!access) throw new RemoteMarketError('登录成功但后端未返回访问令牌：请升级 khy-os 后端后重试。')
  const user = mapOf(data.user)
  const userLabel = textOf(user.username) || textOf(user.nickname) || textOf(user.name) || username
  const next: RemoteConnection = {
    baseUrl: connection.baseUrl,
    accessToken: access,
    refreshToken: textOf(data.refreshToken).trim(),
    userLabel,
  }
  saveRemoteConnection(next)
  return next
}

export async function refreshRemoteSession(): Promise<boolean> {
  const connection = loadRemoteConnection()
  if (!connection.baseUrl || !connection.refreshToken) return false
  try {
    const response = await requestJson(`${connection.baseUrl}/api/auth/refresh`, {
      method: 'POST',
      body: { refreshToken: connection.refreshToken },
      timeoutMs: 15000,
    })
    if (response.status >= 400) return false
    const data = unwrap(response.data, '刷新登录态')
    const access = textOf(data.accessToken).trim()
    if (!access) return false
    const next: RemoteConnection = {
      ...connection,
      accessToken: access,
      refreshToken: textOf(data.refreshToken).trim() || connection.refreshToken,
    }
    saveRemoteConnection(next)
    return true
  } catch {
    return false
  }
}

function parseSource(raw: unknown): RemoteSource {
  const item = mapOf(raw)
  return {
    id: textOf(item.id),
    title: textOf(item.title),
    kind: textOf(item.kind),
    status: textOf(item.status),
    eco: textOf(item.eco),
    entries: numOf(item.entries),
    blocked: numOf(item.blocked),
    fetchedAt: textOf(item.fetchedAt),
    message: textOf(item.message),
  }
}

function parseEco(raw: unknown): RemoteEco | null {
  const item = mapOf(raw)
  const eco = textOf(item.eco)
  if (!eco) return null
  const entries = listOf(item.entries)
    .map(mapOf)
    .filter((entry) => Object.keys(entry).length > 0)
  return {
    eco,
    title: textOf(item.title) || eco,
    live: item.live === true,
    surveyedAt: textOf(item.surveyedAt),
    entries,
    blockedCount: listOf(item.blocked).length,
  }
}

function parseTotals(raw: unknown, ecosystems: RemoteEco[]): RemoteTotals {
  const given = mapOf(raw)
  if (Object.keys(given).length > 0) {
    return {
      ecosystems: numOf(given.ecosystems),
      entries: numOf(given.entries),
      blocked: numOf(given.blocked),
      installed: numOf(given.installed),
      live: numOf(given.live),
    }
  }
  let entries = 0
  let blocked = 0
  let installed = 0
  let live = 0
  for (const eco of ecosystems) {
    entries += eco.entries.length
    blocked += eco.blockedCount
    installed += eco.entries.filter((entry) => entry.installed === true).length
    if (eco.live) live += 1
  }
  return { ecosystems: ecosystems.length, entries, blocked, installed, live }
}

function parsePayload(data: Record<string, unknown>): RemoteMarketPayload {
  const ecosystems = listOf(data.ecosystems)
    .map(parseEco)
    .filter((item): item is RemoteEco => item !== null)
  return {
    ecosystems,
    sources: listOf(data.sources)
      .map(mapOf)
      .filter((item) => Object.keys(item).length > 0)
      .map(parseSource),
    totals: parseTotals(data.totals, ecosystems),
    warnings: listOf(data.warnings).filter((item): item is string => typeof item === 'string' && !!item),
    rules: listOf(data.rules).filter((item): item is string => typeof item === 'string' && !!item),
    licenseGate: textOf(data.licenseGate),
    degraded: textOf(data.degraded),
    fetchedAt: textOf(data.fetchedAt),
    refreshing: data.refreshing === true,
    refreshError: textOf(data.refreshError),
  }
}

async function withSessionRetry(path: string, options: { method?: string; body?: unknown; force?: boolean; action: string }): Promise<Record<string, unknown>> {
  let connection = loadRemoteConnection()
  if (!connection.baseUrl) throw new RemoteMarketError('尚未连接 khy-os 后端：请先填写后端地址并连接。')
  try {
    return await callBackend(connection, path, options)
  } catch (error) {
    if (error instanceof RemoteMarketError && error.status === 401) {
      const refreshed = await refreshRemoteSession()
      if (refreshed) {
        connection = loadRemoteConnection()
        return await callBackend(connection, path, options)
      }
    }
    throw error
  }
}

export async function loadRemoteMarket(force = false): Promise<RemoteMarketPayload> {
  const data = await withSessionRetry(`/api/eco-markets${force ? '?refresh=1' : ''}`, { action: '读取生态市场' })
  return parsePayload(data)
}

export function remoteEntryName(entry: Record<string, unknown>): string {
  const name = textOf(entry.name).trim()
  return name || '未命名条目'
}

export function remoteEntryHaystack(entry: Record<string, unknown>): string {
  const keys = ['name', 'what', 'compatNote', 'reason', 'type', 'license', 'author', 'command', 'khyCommand']
  return keys
    .map((key) => textOf(entry[key]))
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

export function remoteEntryWhat(entry: Record<string, unknown>): string {
  return textOf(entry.what).trim() || textOf(entry.compatNote).trim() || textOf(entry.reason).trim()
}

export function remoteEntryMeta(entry: Record<string, unknown>): string[] {
  const parts: string[] = []
  const author = textOf(entry.author).trim()
  if (author) parts.push(author)
  const category = textOf(entry.categoryLabel).trim()
  if (category) parts.push(category)
  const version = textOf(entry.version).trim()
  if (version) parts.push(`v${version}`)
  const license = textOf(entry.license).trim()
  if (license) parts.push(license)
  return parts
}

export function remoteEntryInstallMode(entry: Record<string, unknown>): 'skill' | 'mcp' | null {
  const spec = mapOf(entry.installSpec)
  const mode = textOf(spec.mode)
  const compat = textOf(entry.compat)
  if (compat === 'blocked' || compat === 'covered') return null
  if (mode === 'skill' || mode === 'mcp') return mode
  if (mode === 'plugin' && entry.direct === true) return 'mcp'
  return null
}

export function remoteEntryCompatLabel(entry: Record<string, unknown>): string {
  const compat = textOf(entry.compat)
  if (compat === 'blocked') return '不可用'
  if (compat === 'covered') return '已覆盖'
  if (compat === 'direct') return '可直连'
  const kind = textOf(entry.khyosMarket)
  if (kind === 'skill') return '技能'
  if (kind === 'extension') return '扩展'
  if (kind === 'mcp') return 'MCP'
  return compat || '条目'
}

export function remoteSourceStatusLabel(source: RemoteSource): string {
  if (source.kind === 'static') return source.status === 'error' ? '读取失败' : '已载入'
  if (source.status === 'ok') return '实时'
  if (source.status === 'stale') return '缓存'
  if (source.status === 'error') return '失败'
  if (source.status === 'pending') return '拉取中'
  if (source.status === 'off') return '已关闭'
  return source.status || '未知'
}

function parseInstallResult(data: Record<string, unknown>): RemoteInstallResult {
  const installed = listOf(data.installed)
    .map(mapOf)
    .map((item) => textOf(item.name).trim())
    .filter(Boolean)
  const removed = listOf(data.removed)
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
  return {
    ok: data.ok === true,
    mode: textOf(data.mode),
    partial: data.partial === true,
    message: textOf(data.message),
    artifacts: Array.from(new Set([...installed, ...removed])),
  }
}

export async function installRemoteEntry(entry: Record<string, unknown>): Promise<RemoteInstallResult> {
  const data = await withSessionRetry('/api/skills/install', {
    method: 'POST',
    body: { entry, values: { env: {}, headers: {} } },
    action: '安装',
  })
  return parseInstallResult(data)
}

export async function uninstallRemoteEntry(entry: Record<string, unknown>): Promise<RemoteInstallResult> {
  const data = await withSessionRetry('/api/skills/uninstall', {
    method: 'POST',
    body: { entry },
    action: '卸载',
  })
  return parseInstallResult(data)
}
