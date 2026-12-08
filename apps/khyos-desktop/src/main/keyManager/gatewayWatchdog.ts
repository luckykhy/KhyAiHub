// khy-canary: Khy-20261208-GW1-8XK2TQVN
// gatewayWatchdog — 桌面端常驻的 khy 网关自愈看护。
//
// 为什么存在：2026-12-08 实证网关进程会被外部周期性全线程挂起（新型待机 DAM +
// 未归因的第二挂起者，单线程最深挂 3 层），且挂起过的进程即使 resume 内部状态
// 已坏（所有生成本地瞬间失败、被代理 catch 吞成 200 空 end_turn）——唯一可靠
// 的修复是杀掉重启。Claude Code 在终端里依赖这个网关，用户不该为此回桌面端手工救。
//
// 策略（与 hostSupervisor 同族的注入式风格；本模块绝不 fork，只调用注入面）：
//   · 每 intervalMs 探测一次 <endpoint>/health（超时 probeTimeoutMs；2xx-4xx
//     都算活着 —— 401 只说明鉴权层在响应，不代表进程死）；
//   · 连续 deadStrikes 次失败才动手：长流式生成期间 /health 仍应秒回，两连败
//     基本排除「忙但活着」的误杀；
//   · 动手 = 杀运行时文件里的旧 PID（挂起中的进程 TerminateProcess 仍有效）→
//     ensureProxyRunning() 脱离式拉起 → 计入 selfHeal；
//   · 连续 maxConsecutiveRecoveries 次自愈仍不见健康 → park parkMs 分钟，
//     不与彻底坏掉的环境死磕；期间到点自动解 park；
//   · 槽位全是直连（无 api: 路由名）时不强制拉起 —— 用户主动切直连不被抢回；
//   · KHY_GATEWAY_WATCHDOG=0/off/false/no 关停（默认开）。
// 每个生命周期事件输出一行结构化 JSON（事件名 + 计数，绝无 payload/密钥）。

import fs from 'node:fs'
import path from 'node:path'
import { ensureProxyRunning, readProxyRuntime } from './proxyStatus.ts'
import { getDataHome } from './keyStore.ts'

export const GATEWAY_WATCHDOG_INTERVAL_MS = 30_000
export const GATEWAY_WATCHDOG_PROBE_TIMEOUT_MS = 5_000
export const GATEWAY_WATCHDOG_DEAD_STRIKES = 2
export const GATEWAY_WATCHDOG_MAX_CONSECUTIVE_RECOVERIES = 3
export const GATEWAY_WATCHDOG_PARK_MS = 10 * 60_000
export const GATEWAY_WATCHDOG_ENV = 'KHY_GATEWAY_WATCHDOG'
export const GATEWAY_WATCHDOG_EVENT_RING = 20

export type GatewayWatchdogDeps = {
  /** true = 网关活着（2xx-4xx）；false/抛错 = 不可用。 */
  probeHealth?: (endpoint: string, timeoutMs: number) => Promise<boolean>
  ensureProxy?: () => Promise<{ ok: boolean; endpoint?: string; detail?: string; error?: string }>
  /** 空串 = 运行时文件缺失（从未拉起/被清）。 */
  readRuntimeEndpoint?: () => string
  readRuntimePid?: () => number | null
  killProcess?: (pid: number) => void
  /** false = 用户已全直连，看护不得拉起网关。 */
  isGatewayNeeded?: () => boolean | Promise<boolean>
  env?: Record<string, string | undefined>
  now?: () => number
  log?: (line: string) => void
  intervalMs?: number
  probeTimeoutMs?: number
  deadStrikes?: number
  maxConsecutiveRecoveries?: number
  parkMs?: number
  timers?: GatewayWatchdogTimers
}

export type GatewayWatchdogEvent = {
  event: string
  ts: number
  fields?: Record<string, unknown>
}

export type GatewayWatchdogState = {
  started: boolean
  stopped: boolean
  disabled: boolean
  parkedUntil: number
  consecutiveDead: number
  consecutiveRecoveries: number
  selfHealCount: number
  lastSelfHeal: string | null
  lastProbeAt: number
  lastProbeAlive: boolean | null
}

export type GatewayWatchdog = {
  start: () => void
  stop: () => void
  /** 单步检查；生产走 setInterval 驱动，测试直接调它。 */
  checkOnce: (reason?: string) => Promise<void>
  snapshot: () => GatewayWatchdogState
}

export type GatewayWatchdogTimers = {
  setInterval: (callback: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
}

const DEFAULT_TIMERS: GatewayWatchdogTimers = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

function watchdogDisabled(env: Record<string, string | undefined>): boolean {
  const raw = String(env[GATEWAY_WATCHDOG_ENV] ?? '').trim().toLowerCase()
  return ['0', 'false', 'off', 'no'].includes(raw)
}

export function createGatewayWatchdog(options: GatewayWatchdogDeps = {}): GatewayWatchdog {
  const now = options.now ?? Date.now
  const timers = options.timers ?? DEFAULT_TIMERS
  const log = options.log ?? ((line: string) => console.log(line))
  const env = options.env ?? process.env
  const intervalMs = options.intervalMs ?? GATEWAY_WATCHDOG_INTERVAL_MS
  const probeTimeoutMs = options.probeTimeoutMs ?? GATEWAY_WATCHDOG_PROBE_TIMEOUT_MS
  const deadStrikes = Math.max(1, options.deadStrikes ?? GATEWAY_WATCHDOG_DEAD_STRIKES)
  const maxConsecutiveRecoveries = Math.max(
    1,
    options.maxConsecutiveRecoveries ?? GATEWAY_WATCHDOG_MAX_CONSECUTIVE_RECOVERIES,
  )
  const parkMs = options.parkMs ?? GATEWAY_WATCHDOG_PARK_MS

  const probeHealth =
    options.probeHealth ??
    (async (endpoint, timeoutMs) => {
      try {
        const res = await fetch(`${endpoint.replace(/\/+$/, '')}/health`, {
          signal: AbortSignal.timeout(timeoutMs),
        })
        return res.status >= 200 && res.status < 500
      } catch {
        return false
      }
    })
  const ensureProxy = options.ensureProxy ?? (async () => ensureProxyRunning())
  const readRuntimeEndpoint =
    options.readRuntimeEndpoint ?? (() => readProxyRuntime().endpoint)
  const readRuntimePid =
    options.readRuntimePid ??
    (() => {
      try {
        const file = path.join(getDataHome(), 'proxy_server_runtime.json')
        const doc = JSON.parse(fs.readFileSync(file, 'utf-8')) as { pid?: unknown }
        const pid = Number(doc?.pid)
        return Number.isFinite(pid) && pid > 0 ? Math.floor(pid) : null
      } catch {
        return null
      }
    })
  const killProcess = options.killProcess ?? ((pid: number) => {
    try {
      process.kill(pid)
    } catch {
      /* 进程已消失 —— 与要达成的效果一致 */
    }
  })
  const isGatewayNeeded = options.isGatewayNeeded ?? (() => true)

  const disabled = watchdogDisabled(env)

  let started = false
  let stopped = false
  let checking = false
  let timer: unknown = null
  let parkedUntil = 0
  let consecutiveDead = 0
  let consecutiveRecoveries = 0
  let selfHealCount = 0
  let lastSelfHeal: string | null = null
  let lastProbeAt = 0
  let lastProbeAlive: boolean | null = null
  const events: GatewayWatchdogEvent[] = []

  function write(event: string, fields: Record<string, unknown> = {}): void {
    const entry: GatewayWatchdogEvent = { event, ts: now(), fields }
    events.push(entry)
    if (events.length > GATEWAY_WATCHDOG_EVENT_RING) events.shift()
    log(`[gateway-watchdog] ${JSON.stringify(entry)}`)
  }

  /** 杀旧 PID（若有）→ 脱离式拉起 → 计数。连救不动先 park，不与坏环境死磕。 */
  async function recover(kind: 'restart' | 'bringup', pid: number | null): Promise<void> {
    if (consecutiveRecoveries >= maxConsecutiveRecoveries) {
      parkedUntil = now() + parkMs
      write('watchdog.park', { kind, parkMs, consecutiveRecoveries: maxConsecutiveRecoveries })
      consecutiveRecoveries = 0
      return
    }
    if (kind === 'restart' && pid !== null && pid > 0) {
      try {
        killProcess(pid)
      } catch {
        /* already gone */
      }
    }
    write('watchdog.recover', { kind, killedPid: pid })
    let result: { ok: boolean; endpoint?: string; error?: string } | null = null
    try {
      result = await ensureProxy()
    } catch (error) {
      write('watchdog.ensure_error', { error: error instanceof Error ? error.message : String(error) })
    }
    consecutiveDead = 0
    consecutiveRecoveries += 1
    selfHealCount += 1
    lastSelfHeal = `${kind}@${new Date(now()).toISOString()}${result?.endpoint ? ` → ${result.endpoint}` : ''}`
    write('watchdog.self_heal', {
      kind,
      ok: Boolean(result?.ok),
      endpoint: result?.endpoint || null,
      error: result?.error || null,
      selfHealCount,
    })
  }

  async function checkOnce(reason = 'tick'): Promise<void> {
    if (stopped || disabled || checking) return
    const t0 = now()
    if (t0 < parkedUntil) return
    checking = true
    try {
      if (!(await isGatewayNeeded())) return
      const endpoint = readRuntimeEndpoint()
      if (!endpoint) {
        // 运行时文件缺失：网关从未被拉起或状态被清 —— 属于自愈范围（用户已
        // 配好路由槽位，闸门在上面过了）。
        await recover('bringup', null)
        return
      }
      const alive = await probeHealth(endpoint, probeTimeoutMs)
      lastProbeAt = now()
      lastProbeAlive = alive
      if (alive) {
        if (consecutiveDead > 0) {
          write('watchdog.alive_again', { endpoint, strikes: consecutiveDead })
        }
        consecutiveDead = 0
        consecutiveRecoveries = 0
        return
      }
      consecutiveDead += 1
      write('watchdog.dead', {
        endpoint,
        strike: consecutiveDead,
        deadStrikes,
        reason,
      })
      if (consecutiveDead < deadStrikes) return
      const pid = readRuntimePid()
      await recover('restart', pid)
    } catch (error) {
      write('watchdog.error', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      checking = false
    }
  }

  function start(): void {
    if (stopped || started) return
    started = true
    if (disabled) {
      write('watchdog.disabled', { env: GATEWAY_WATCHDOG_ENV })
      return
    }
    write('watchdog.start', { intervalMs, probeTimeoutMs, deadStrikes })
    timer = timers.setInterval(() => {
      void checkOnce('tick')
    }, intervalMs)
  }

  function stop(): void {
    if (stopped) return
    stopped = true
    if (timer !== null) {
      timers.clearInterval(timer)
      timer = null
    }
    write('watchdog.stop', { selfHealCount })
  }

  function snapshot(): GatewayWatchdogState {
    return {
      started,
      stopped,
      disabled,
      parkedUntil,
      consecutiveDead,
      consecutiveRecoveries,
      selfHealCount,
      lastSelfHeal,
      lastProbeAt,
      lastProbeAlive,
    }
  }

  return { start, stop, checkOnce, snapshot }
}

// 主进程只跑一个实例（main/index.ts 创建并注册）；payload 组装侧（claudeCodeModels
// 的 ccModelsList）经 gatewayWatchdogSnapshot() 读自愈计数，不与 createGatewayWatchdog
// 的依赖面（proxyStatus.ts）成环。
let activeInstance: GatewayWatchdog | null = null

export function registerGatewayWatchdog(instance: GatewayWatchdog): void {
  activeInstance = instance
}

const ZERO_SNAPSHOT: GatewayWatchdogState = {
  started: false,
  stopped: false,
  disabled: false,
  parkedUntil: 0,
  consecutiveDead: 0,
  consecutiveRecoveries: 0,
  selfHealCount: 0,
  lastSelfHeal: null,
  lastProbeAt: 0,
  lastProbeAlive: null,
}

export function gatewayWatchdogSnapshot(): GatewayWatchdogState {
  return activeInstance?.snapshot() ?? ZERO_SNAPSHOT
}
