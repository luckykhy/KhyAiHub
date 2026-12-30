import path from 'node:path'
import { createRequire } from 'node:module'
import { resolveBackendServicesRoot } from './agentWriters.ts'

export type UpstreamTarget = 'local' | 'phone' | 'gateway' | 'all'

export interface UpstreamStatus {
  ok: boolean
  checkedAt: string
  localProxy: {
    running: boolean
    forwardHealthy: boolean
    port: number
    baseUrl: string
    detail: string
  }
  phoneBridge: {
    running: boolean
    port: number
    serial?: string
    backend?: string | null
    forwardError?: string | null
    lastError?: string | null
    lastSuccessAt?: number
    lastModel?: string | null
    detail: string
  }
  gateway: {
    running: boolean
    port: number
    detail: string
  }
  modelUpstream: {
    configuredUrl: string | null
    reachable: boolean
    httpStatus?: number
    models?: string[]
    detail: string
  }
}

export interface UpstreamActionResult {
  ok: boolean
  target: UpstreamTarget
  actions: Record<string, unknown>
  status: UpstreamStatus
}

type UpstreamService = {
  status(): Promise<UpstreamStatus>
  start(target: UpstreamTarget): Promise<UpstreamActionResult>
  stop(target: UpstreamTarget): Promise<UpstreamActionResult>
  diagnose(): Promise<UpstreamStatus & { openClawUpstream?: unknown }>
}

let service: UpstreamService | null = null

function loadService(): UpstreamService {
  if (service) return service
  const root = resolveBackendServicesRoot()
  if (!root) {
    throw new Error('未找到 Khyaihub backend 服务，请设置 KHY_BACKEND_SERVICES 或在便携/仓库环境运行')
  }
  const req = createRequire(path.join(root, 'noop.js'))
  const module = req(path.join(root, 'upstreamService.js'))
  const loaded = module.createUpstreamService() as UpstreamService
  service = loaded
  return loaded
}

export async function upstreamStatus(): Promise<UpstreamStatus> {
  return loadService().status()
}

export async function startUpstream(target: UpstreamTarget = 'all'): Promise<UpstreamActionResult> {
  return loadService().start(target)
}

export async function stopUpstream(target: UpstreamTarget = 'all'): Promise<UpstreamActionResult> {
  return loadService().stop(target)
}

export async function diagnoseUpstream(): Promise<UpstreamStatus & { openClawUpstream?: unknown }> {
  return loadService().diagnose()
}
