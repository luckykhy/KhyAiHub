import { getBridgeMode, invokeNative } from '@/shared/bridge'
import { storage } from '@/shared/lib/storage'

import { sanitizeCatalog } from './apps'
import { clientHttpRequest } from './khyClientBridge'
import type { CatalogApp } from './types'

export const KHY_HOST_ID = 'khy_host'
export const KHY_HOST_STORAGE_KEY = 'khy-ring.khy-host'
export const KHY_TASKS_STORAGE_KEY = 'khy-ring.khy-tasks'
export const DEFAULT_KHY_HOST_URL = 'http://127.0.0.1:13000'

const MAX_TASKS = 20
const TERMINAL_STATES = new Set(['completed', 'failed', 'canceled', 'cancelled', 'rejected', 'input-required'])

export type KhyHostStatus =
  | 'idle'
  | 'probing'
  | 'online'
  | 'degraded'
  | 'offline'
  | 'needs-key'
  | 'restricted'
  | 'incompatible'

export interface KhyHostConfig {
  baseUrl: string
  name: string
  apiKey: string
  autoProbe: boolean
}

export interface KhyAgentSkill {
  id: string
  name: string
  description: string
  tags: string[]
}

export interface KhyAgentCard {
  name: string
  description: string
  url: string
  version: string
  protocolVersion: string
  skills: KhyAgentSkill[]
}

export interface KhyHostChecks {
  alive: boolean
  ready: boolean
  agentCard: boolean
  auth?: boolean
}

export interface KhyHostInfo {
  status: KhyHostStatus
  detail: string
  latencyMs?: number
  readyState?: string
  agentCard?: KhyAgentCard
  checks?: KhyHostChecks
  checkedAt: number
}

export interface KhyTaskRecord {
  id: string
  prompt: string
  state: string
  result: string
  contextId?: string
  createdAt: number
  updatedAt: number
}

export type KhyHostErrorCode = 'offline' | 'needs-key' | 'restricted' | 'http' | 'invalid'

export class KhyHostError extends Error {
  readonly code: KhyHostErrorCode

  constructor(code: KhyHostErrorCode, message: string) {
    super(message)
    this.name = 'KhyHostError'
    this.code = code
  }
}

interface HostResponse {
  status: number
  data: unknown
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function normalizeKhyHostUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new KhyHostError('invalid', '请填写 Khy-OS 主机地址')
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new KhyHostError('invalid', '主机地址格式不正确，例如 http://192.168.1.10:13000')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new KhyHostError('invalid', '主机地址只支持 http:// 或 https://')
  }
  if (!parsed.hostname) throw new KhyHostError('invalid', '主机地址缺少主机名')
  parsed.hash = ''
  parsed.search = ''
  const path = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')
  return `${parsed.protocol}//${parsed.host}${path}`
}

export function loadKhyHostConfig(): KhyHostConfig | null {
  const value = storage.get<KhyHostConfig | null>(KHY_HOST_STORAGE_KEY, null)
  if (!value || typeof value.baseUrl !== 'string' || !value.baseUrl) return null
  try {
    return {
      baseUrl: normalizeKhyHostUrl(value.baseUrl),
      name: typeof value.name === 'string' && value.name.trim() ? value.name.trim().slice(0, 24) : 'Khy-OS 主机',
      apiKey: typeof value.apiKey === 'string' ? value.apiKey : '',
      autoProbe: value.autoProbe !== false,
    }
  } catch {
    return null
  }
}

export function saveKhyHostConfig(config: KhyHostConfig): void {
  storage.set(KHY_HOST_STORAGE_KEY, config)
}

export function clearKhyHostConfig(): void {
  storage.remove(KHY_HOST_STORAGE_KEY)
}

export function loadKhyTasks(): KhyTaskRecord[] {
  const value = storage.get<KhyTaskRecord[]>(KHY_TASKS_STORAGE_KEY, [])
  if (!Array.isArray(value)) return []
  return value.filter(
    (item): item is KhyTaskRecord =>
      !!item && typeof item.id === 'string' && typeof item.prompt === 'string' && typeof item.state === 'string',
  )
}

export function saveKhyTasks(tasks: KhyTaskRecord[]): void {
  storage.set(KHY_TASKS_STORAGE_KEY, tasks.slice(0, MAX_TASKS))
}

export function clearKhyTasks(): void {
  storage.remove(KHY_TASKS_STORAGE_KEY)
}

export function isKhyTaskTerminal(state: string): boolean {
  return TERMINAL_STATES.has(state.toLowerCase())
}

export function khyTaskStateLabel(state: string): string {
  switch (state.toLowerCase()) {
    case 'submitted':
      return '已提交'
    case 'working':
      return '执行中'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'canceled':
    case 'cancelled':
      return '已取消'
    case 'rejected':
      return '已拒绝'
    case 'input-required':
      return '待补充'
    default:
      return state || '未知状态'
  }
}

function partsText(parts: unknown): string {
  if (!Array.isArray(parts)) return ''
  return parts
    .map((part) => asRecord(part))
    .filter((part): part is Record<string, unknown> => !!part && part.kind === 'text' && typeof part.text === 'string')
    .map((part) => String(part.text))
    .join(' ')
    .trim()
}

function extractResultText(task: Record<string, unknown>): string {
  const status = asRecord(task.status)
  const fromStatus = status ? partsText(asRecord(status.message)?.parts) : ''
  if (fromStatus) return fromStatus
  if (Array.isArray(task.artifacts)) {
    const artifactTexts = task.artifacts
      .map((artifact) => partsText(asRecord(artifact)?.parts))
      .filter((text) => text.length > 0)
    if (artifactTexts.length > 0) return artifactTexts.join('\n')
  }
  if (Array.isArray(task.history)) {
    const agentMessages = task.history
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => !!item && item.role === 'agent')
    for (let i = agentMessages.length - 1; i >= 0; i -= 1) {
      const text = partsText(agentMessages[i].parts)
      if (text) return text
    }
  }
  return ''
}

function extractTaskRecord(task: unknown, prompt: string, fallbackId: string, previous?: KhyTaskRecord): KhyTaskRecord {
  const record = asRecord(task) ?? {}
  const status = asRecord(record.status)
  const id = asString(record.id) || fallbackId
  const state = asString(status?.state) || asString(record.state) || previous?.state || 'submitted'
  const result = extractResultText(record)
  const now = Date.now()
  return {
    id,
    prompt: previous?.prompt ?? prompt,
    state,
    result: result || previous?.result || '',
    contextId: asString(record.contextId) || previous?.contextId,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  }
}

function errorMessageFrom(data: unknown): string {
  const record = asRecord(data)
  if (!record) return typeof data === 'string' ? data.trim().slice(0, 160) : ''
  return asString(record.error) || asString(record.message) || ''
}

function networkError(error: unknown): KhyHostError {
  if (error instanceof KhyHostError) return error
  const message = error instanceof Error ? error.message : ''
  if (/only https|https is allowed/i.test(message)) {
    return new KhyHostError('restricted', '真机壳内只允许 HTTPS 请求；请用电脑端信任环窗口接入局域网 Khy-OS，或为 Khy-OS 配置 HTTPS 地址')
  }
  return new KhyHostError('offline', '连不上 Khy-OS 主机，请确认主机已启动、地址端口正确；浏览器访问需在 Khy-OS 设置 CORS_ALLOWED_ORIGINS')
}

async function hostRequest(
  config: KhyHostConfig,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<HostResponse> {
  const url = `${config.baseUrl}${path}`
  const method = init.method ?? 'GET'
  const timeoutMs = init.timeoutMs ?? 5000
  const header: Record<string, string> = { 'Content-Type': 'application/json' }
  const apiKey = config.apiKey.trim()
  if (apiKey) header.Authorization = `Bearer ${apiKey}`

  // Khy 客户端内嵌模式：由原生侧代发，绕过 WebView CORS 与明文 HTTP 限制
  const proxied = await clientHttpRequest({ url, method, headers: header, body: init.body, timeoutMs })
  if (proxied) {
    let data: unknown = null
    if (proxied.body) {
      try {
        data = JSON.parse(proxied.body) as unknown
      } catch {
        data = proxied.body
      }
    }
    return { status: proxied.statusCode, data }
  }

  if (getBridgeMode() === 'native') {
    if (url.startsWith('http://')) {
      throw new KhyHostError(
        'restricted',
        '真机壳内只允许 HTTPS 请求；请在同一 Wi-Fi 的电脑端信任环窗口接入 http://127.0.0.1:13000 的 Khy-OS 主机，或为 Khy-OS 配置 HTTPS 地址',
      )
    }
    try {
      const res = await invokeNative('request', {
        url,
        method,
        data: init.body,
        header,
        dataType: 'json',
        timeout: timeoutMs,
      })
      return { status: res.statusCode, data: res.data }
    } catch (error) {
      throw networkError(error)
    }
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : 0
  try {
    const response = await fetch(url, {
      method,
      headers: header,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller?.signal,
    })
    const text = await response.text()
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text) as unknown
      } catch {
        data = text
      }
    }
    return { status: response.status, data }
  } catch {
    throw new KhyHostError(
      'offline',
      '连不上 Khy-OS 主机，请确认主机已启动、地址端口正确；浏览器访问需在 Khy-OS 设置 CORS_ALLOWED_ORIGINS',
    )
  } finally {
    if (timer) window.clearTimeout(timer)
  }
}

function parseAgentCard(value: unknown): KhyAgentCard | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  if (typeof record.name !== 'string' && typeof record.url !== 'string') return undefined
  const skills = Array.isArray(record.skills)
    ? record.skills
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => !!item)
        .map((item, index) => ({
          id: asString(item.id) || `skill_${index}`,
          name: asString(item.name) || '未命名技能',
          description: asString(item.description),
          tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === 'string') : [],
        }))
    : []
  return {
    name: asString(record.name) || 'khy-os',
    description: asString(record.description),
    url: asString(record.url),
    version: asString(record.version),
    protocolVersion: asString(record.protocolVersion),
    skills,
  }
}

/**
 * 探测 Khy-OS 主机：
 * 1. GET /healthz（秒级探活，200 {status:'alive'}）
 * 2. GET /api/ready（ready / initializing，503 表示初始化中）
 * 3. GET /.well-known/agent-card.json（标准 A2A v0.3.0 Agent Card）
 */
export async function probeKhyHost(config: KhyHostConfig): Promise<KhyHostInfo> {
  const startedAt = Date.now()
  const checks: KhyHostChecks = { alive: false, ready: false, agentCard: false }
  const finish = (info: Omit<KhyHostInfo, 'checks' | 'checkedAt'>): KhyHostInfo => ({
    ...info,
    checks: { ...checks },
    checkedAt: startedAt,
  })

  let aliveOk = false
  let degraded = false
  let readyState: string | undefined

  try {
    const alive = await hostRequest(config, '/healthz', { timeoutMs: 4000 })
    if (alive.status === 401 || alive.status === 403) {
      return finish({ status: 'needs-key', detail: 'Khy-OS 要求鉴权：请填写正确的 A2A API Key' })
    }
    if (alive.status === 200) {
      aliveOk = true
      checks.alive = true
    } else if (alive.status === 404) {
      const fallback = await hostRequest(config, '/health', { timeoutMs: 4000 })
      if (fallback.status === 401 || fallback.status === 403) {
        return finish({ status: 'needs-key', detail: 'Khy-OS 要求鉴权：请填写正确的 A2A API Key' })
      }
      if (fallback.status === 200) {
        aliveOk = true
        checks.alive = true
      } else if (fallback.status === 503) {
        aliveOk = true
        checks.alive = true
        degraded = true
      }
    }
    if (!aliveOk) {
      return finish({
        status: 'offline',
        detail: `Khy-OS 未正常响应（HTTP ${alive.status}），请检查主机地址与端口`,
      })
    }

    try {
      const ready = await hostRequest(config, '/api/ready', { timeoutMs: 4000 })
      const readyRecord = asRecord(ready.data)
      readyState = asString(readyRecord?.status) || undefined
      if (ready.status === 200 && (!readyState || readyState === 'ready')) checks.ready = true
      if (ready.status === 503 || (readyState && readyState !== 'ready')) degraded = true
    } catch {
      // /api/ready 不存在或超时不影响在线判定
    }

    const cardRes = await hostRequest(config, '/.well-known/agent-card.json', { timeoutMs: 4000 })
    if (cardRes.status === 401 || cardRes.status === 403) {
      return finish({ status: 'needs-key', detail: 'Khy-OS 要求鉴权：请填写正确的 A2A API Key 或 API Key' })
    }
    if (cardRes.status === 404) {
      return finish({
        status: 'incompatible',
        detail: 'Khy-OS 主机在线，但 A2A 服务面未启用（请在 Khy-OS 设置 KHY_A2A_ENABLED=1 后重启）',
        readyState,
        latencyMs: Date.now() - startedAt,
      })
    }
    if (cardRes.status >= 400) {
      return finish({
        status: 'offline',
        detail: `读取 Agent Card 失败（HTTP ${cardRes.status}）`,
        readyState,
        latencyMs: Date.now() - startedAt,
      })
    }

    const agentCard = parseAgentCard(cardRes.data)
    if (!agentCard) {
      return finish({
        status: 'incompatible',
        detail: '主机响应不是标准的 A2A Agent Card，请确认是 Khy-OS 后端端口',
        readyState,
        latencyMs: Date.now() - startedAt,
      })
    }
    checks.agentCard = true

    if (config.apiKey.trim()) {
      const authRes = await hostRequest(config, '/v1/tasks/__ring_probe__', { timeoutMs: 4000 })
      if (authRes.status === 401 || authRes.status === 403) {
        checks.auth = false
        return finish({
          status: 'needs-key',
          detail: 'A2A API Key 不正确：请与 Khy-OS 的 KHY_A2A_API_KEY 保持一致',
          readyState,
          latencyMs: Date.now() - startedAt,
          agentCard,
        })
      }
      checks.auth = true
    }

    return finish({
      status: degraded ? 'degraded' : 'online',
      detail: degraded
        ? 'Khy-OS 已启动，正在初始化（数据库/缓存未就绪），稍后再试'
        : `Khy-OS 在线 · ${agentCard.name} ${agentCard.version}`.trim(),
      latencyMs: Date.now() - startedAt,
      readyState,
      agentCard,
    })
  } catch (error) {
    if (error instanceof KhyHostError) {
      if (error.code === 'restricted') return finish({ status: 'restricted', detail: error.message })
      if (error.code === 'needs-key') return finish({ status: 'needs-key', detail: error.message })
      return finish({ status: 'offline', detail: error.message })
    }
    return finish({ status: 'offline', detail: '探测 Khy-OS 主机失败，请检查地址后重试' })
  }
}

export interface KhyHostAppsResult {
  status: 'ok' | 'unsupported' | 'error'
  apps: CatalogApp[]
  detail: string
}

/** 主动向 Khy-OS 主机拉取应用清单：GET /api/apps（主机未实现时返回 unsupported，不报错） */
export async function fetchKhyHostApps(config: KhyHostConfig): Promise<KhyHostAppsResult> {
  try {
    const res = await hostRequest(config, '/api/apps', { timeoutMs: 4000 })
    if (res.status === 404) {
      return { status: 'unsupported', apps: [], detail: 'Khy-OS 未提供 /api/apps 应用清单接口' }
    }
    if (res.status === 401 || res.status === 403) {
      return { status: 'error', apps: [], detail: '读取主机应用需要有效的 A2A API Key' }
    }
    if (res.status >= 400) {
      return { status: 'error', apps: [], detail: `读取主机应用失败（HTTP ${res.status}）` }
    }
    const record = asRecord(res.data)
    const raw = Array.isArray(res.data) ? res.data : record?.apps
    const apps = sanitizeCatalog(raw)
    return {
      status: 'ok',
      apps,
      detail: apps.length > 0 ? `主机提供 ${apps.length} 个应用` : '主机应用清单为空',
    }
  } catch (error) {
    return {
      status: 'error',
      apps: [],
      detail: error instanceof KhyHostError ? error.message : '读取主机应用失败',
    }
  }
}

export interface PushKhyHostAppsResult {
  status: 'ok' | 'unsupported' | 'error'
  detail: string
}

/** 主动把信任环本机应用清单推给 Khy-OS：POST /api/apps（主机未实现时返回 unsupported） */
export async function pushKhyHostApps(
  config: KhyHostConfig,
  payload: { deviceId: string; deviceName: string; apps: CatalogApp[] },
): Promise<PushKhyHostAppsResult> {
  try {
    const res = await hostRequest(config, '/api/apps', {
      method: 'POST',
      body: { source: 'trust-ring', ...payload },
      timeoutMs: 4000,
    })
    if (res.status === 404) return { status: 'unsupported', detail: 'Khy-OS 未提供 POST /api/apps 接口' }
    if (res.status === 401 || res.status === 403) {
      return { status: 'error', detail: '推送本机应用需要有效的 A2A API Key' }
    }
    if (res.status >= 400) return { status: 'error', detail: `推送本机应用失败（HTTP ${res.status}）` }
    return { status: 'ok', detail: '已把本机应用清单推送到 Khy-OS' }
  } catch (error) {
    return {
      status: 'error',
      detail: error instanceof KhyHostError ? error.message : '推送本机应用失败',
    }
  }
}

async function pollKhyTask(
  config: KhyHostConfig,
  seed: KhyTaskRecord,
  waitMs = 60_000,
): Promise<KhyTaskRecord> {
  let current = seed
  const deadline = Date.now() + waitMs
  while (!isKhyTaskTerminal(current.state) && Date.now() < deadline) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 1500))
    try {
      const res = await hostRequest(config, `/v1/tasks/${encodeURIComponent(current.id)}`, { timeoutMs: 8000 })
      if (res.status >= 400) break
      current = extractTaskRecord(res.data, current.prompt, current.id, current)
    } catch {
      break
    }
  }
  return current
}

/**
 * 经标准 A2A 任务面派发一条任务：
 * POST /v1/message/send { message: { kind:'message', role:'user', messageId, parts:[{kind:'text',text}] } }
 */
export async function sendKhyTask(config: KhyHostConfig, prompt: string): Promise<KhyTaskRecord> {
  const text = prompt.trim()
  if (!text) throw new KhyHostError('invalid', '请先填写任务内容')
  const messageId = `ring_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const res = await hostRequest(config, '/v1/message/send', {
    method: 'POST',
    body: {
      message: {
        kind: 'message',
        role: 'user',
        messageId,
        parts: [{ kind: 'text', text }],
      },
    },
    timeoutMs: 30_000,
  })
  if (res.status === 401 || res.status === 403) {
    throw new KhyHostError('needs-key', 'Khy-OS 需要 A2A API Key，请在主机设置中填写后重试')
  }
  if (res.status === 404) {
    throw new KhyHostError('http', 'Khy-OS 未开启 A2A 任务面（KHY_A2A_ENABLED=0）')
  }
  if (res.status >= 400) {
    throw new KhyHostError('http', errorMessageFrom(res.data) || `任务派发失败（HTTP ${res.status}）`)
  }
  const seed = extractTaskRecord(res.data, text, messageId)
  return pollKhyTask(config, seed)
}

export async function fetchKhyTask(config: KhyHostConfig, task: KhyTaskRecord): Promise<KhyTaskRecord> {
  const res = await hostRequest(config, `/v1/tasks/${encodeURIComponent(task.id)}`, { timeoutMs: 8000 })
  if (res.status === 404) throw new KhyHostError('http', '任务不存在或主机已重启')
  if (res.status >= 400) throw new KhyHostError('http', errorMessageFrom(res.data) || `查询任务失败（HTTP ${res.status}）`)
  return extractTaskRecord(res.data, task.prompt, task.id, task)
}

export async function cancelKhyTask(config: KhyHostConfig, task: KhyTaskRecord): Promise<KhyTaskRecord> {
  const res = await hostRequest(config, `/v1/tasks/${encodeURIComponent(task.id)}/cancel`, {
    method: 'POST',
    body: {},
    timeoutMs: 8000,
  })
  if (res.status >= 400) {
    throw new KhyHostError('http', errorMessageFrom(res.data) || `取消任务失败（HTTP ${res.status}）`)
  }
  return extractTaskRecord(res.data, task.prompt, task.id, task)
}

export function khyHostStatusLabel(status: KhyHostStatus): string {
  switch (status) {
    case 'idle':
      return '未连接'
    case 'probing':
      return '探测中'
    case 'online':
      return '在线'
    case 'degraded':
      return '初始化中'
    case 'offline':
      return '离线'
    case 'needs-key':
      return '需密钥'
    case 'restricted':
      return '需 HTTPS'
    case 'incompatible':
      return 'A2A 未启用'
  }
}

export function khyHostIsReachable(status: KhyHostStatus): boolean {
  return status === 'online' || status === 'degraded'
}
