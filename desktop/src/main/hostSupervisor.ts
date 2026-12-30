// Host cold-start supervisor (P1-4).
//
// The desktop main process forks exactly one host child (the agent runtime).
// When that child dies the app must not keep running headless forever, but it
// also must not hot-loop restarts. This module owns that policy and is
// transport-agnostic: it never forks by itself — it calls the injected
// `spawn()` and the caller reports the child exit through `noteExit()`.
//
// Ordering contract with the caller: in-flight requests are failed honestly
// (aiRequests.failAll) BEFORE noteExit() is called, so every restart attempt
// happens only after request settlement. That ordering lives in main/index.ts.
//
// Policy:
//   · retry curve 1s → 2s → 4s → 8s → 16s → 30s (cap);
//   · after 5 consecutive failed starts the supervisor parks — only an
//     explicit user action (unpark()) resumes it;
//   · a host that stays alive for 60s resets the consecutive-failure counter;
//   · stop() freezes the supervisor for app teardown;
//   · canRestart() is consulted before every scheduled restart (app quitting /
//     all windows closed must not cold-start a new host).
//
// Every lifecycle event emits exactly one structured JSON line through `log`
// (event names + counters only, never request payloads or secrets).

export const HOST_SUPERVISOR_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000, 30000]
export const HOST_SUPERVISOR_MAX_CONSECUTIVE_FAILURES = 5
export const HOST_SUPERVISOR_ALIVE_RESET_MS = 60_000

export type HostSupervisorTimers = {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

export type HostSupervisorGiveUpInfo = {
  attempts: number
  consecutiveFailures: number
}

export type HostSupervisorOptions = {
  /** Starts one host child. Throwing synchronously counts as a failed start. */
  spawn: () => void
  /** Clock for the alive-60s accounting (injectable in tests). */
  now?: () => number
  timers?: HostSupervisorTimers
  onGiveUp?: (info: HostSupervisorGiveUpInfo) => void
  /** One structured line per lifecycle event. */
  log?: (line: string) => void
  /** Consulted before every scheduled restart; false keeps the host down. */
  canRestart?: () => boolean
  backoffMs?: readonly number[]
  maxConsecutiveFailures?: number
  aliveResetMs?: number
}

export type HostSupervisorState = {
  attempts: number
  consecutiveFailures: number
  parked: boolean
  stopped: boolean
  running: boolean
}

export type HostSupervisor = {
  start: (reason?: string) => void
  noteExit: (code?: number | null) => void
  unpark: () => void
  stop: () => void
  isParked: () => boolean
  getState: () => HostSupervisorState
}

const DEFAULT_TIMERS: HostSupervisorTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function createHostSupervisor(options: HostSupervisorOptions): HostSupervisor {
  const now = options.now ?? Date.now
  const timers = options.timers ?? DEFAULT_TIMERS
  const log = options.log ?? ((line: string) => console.log(line))
  const canRestart = options.canRestart ?? (() => true)
  const backoffMs =
    options.backoffMs && options.backoffMs.length > 0 ? options.backoffMs : HOST_SUPERVISOR_BACKOFF_MS
  const maxConsecutiveFailures = Math.max(
    1,
    options.maxConsecutiveFailures ?? HOST_SUPERVISOR_MAX_CONSECUTIVE_FAILURES,
  )
  const aliveResetMs = options.aliveResetMs ?? HOST_SUPERVISOR_ALIVE_RESET_MS

  let attempts = 0
  let consecutiveFailures = 0
  let parked = false
  let stopped = false
  let running = false
  let startedAt = 0
  let restartTimer: unknown = null
  let aliveTimer: unknown = null

  function write(event: string, fields: Record<string, unknown> = {}): void {
    log(`[host-supervisor] ${JSON.stringify({ event, ts: now(), ...fields })}`)
  }

  function clearRestartTimer(): void {
    if (restartTimer !== null) {
      timers.clearTimeout(restartTimer)
      restartTimer = null
    }
  }

  function clearAliveTimer(): void {
    if (aliveTimer !== null) {
      timers.clearTimeout(aliveTimer)
      aliveTimer = null
    }
  }

  function scheduleRestart(): void {
    if (stopped) return
    if (consecutiveFailures >= maxConsecutiveFailures) {
      parked = true
      write('host.park', { attempts, consecutiveFailures, maxConsecutiveFailures })
      options.onGiveUp?.({ attempts, consecutiveFailures })
      return
    }
    if (!canRestart()) {
      write('host.restart_blocked', { attempts, consecutiveFailures, reason: 'quit-or-no-window' })
      return
    }
    const index = Math.min(consecutiveFailures - 1, backoffMs.length - 1)
    const delayMs =
      backoffMs[index] ?? backoffMs[backoffMs.length - 1] ?? HOST_SUPERVISOR_BACKOFF_MS[HOST_SUPERVISOR_BACKOFF_MS.length - 1] ?? 30_000
    write('host.restart_scheduled', { attempts, consecutiveFailures, delayMs })
    clearRestartTimer()
    restartTimer = timers.setTimeout(() => {
      restartTimer = null
      // The app may have quit or lost its last window during the backoff wait —
      // re-check the gate at fire time, not only when the restart was scheduled.
      if (stopped || parked || running) return
      if (!canRestart()) {
        write('host.restart_blocked', {
          attempts,
          consecutiveFailures,
          reason: 'quit-or-no-window',
        })
        return
      }
      spawnAttempt('restart')
    }, delayMs)
  }

  function handleFailure(code: number | null, aliveMs: number): void {
    running = false
    clearAliveTimer()
    // A host that lasted past the alive window is not part of a failure streak.
    if (aliveMs >= aliveResetMs) consecutiveFailures = 0
    consecutiveFailures += 1
    write('host.exit', { attempt: attempts, code, aliveMs, consecutiveFailures })
    if (stopped) return
    scheduleRestart()
  }

  function spawnAttempt(reason: string): void {
    if (stopped || parked || running) return
    clearRestartTimer()
    attempts += 1
    running = true
    startedAt = now()
    write('host.start', { attempt: attempts, reason, consecutiveFailures })
    try {
      options.spawn()
    } catch (error) {
      // A synchronous fork failure is a failed start like any other exit.
      write('host.spawn_error', {
        attempt: attempts,
        error: error instanceof Error ? error.message : String(error),
      })
      handleFailure(null, 0)
      return
    }
    aliveTimer = timers.setTimeout(() => {
      aliveTimer = null
      if (!running) return
      consecutiveFailures = 0
      write('host.alive', { attempt: attempts, aliveMs: now() - startedAt })
    }, aliveResetMs)
  }

  function start(reason = 'start'): void {
    if (stopped) {
      write('host.start_blocked', { reason, why: 'stopped' })
      return
    }
    if (parked) {
      write('host.start_blocked', { reason, why: 'parked' })
      return
    }
    if (running) return
    spawnAttempt(reason)
  }

  function noteExit(code: number | null = null): void {
    const aliveMs = attempts > 0 ? now() - startedAt : 0
    handleFailure(code, aliveMs)
  }

  function unpark(): void {
    if (stopped) {
      write('host.unpark_blocked', { why: 'stopped' })
      return
    }
    if (!parked) return
    parked = false
    consecutiveFailures = 0
    write('host.unpark', { attempts })
    // The explicit user action buys exactly one fresh attempt.
    if (!running) spawnAttempt('unpark')
  }

  function stop(): void {
    if (stopped) return
    stopped = true
    clearRestartTimer()
    clearAliveTimer()
    write('host.stop', { attempts, consecutiveFailures })
  }

  function getState(): HostSupervisorState {
    return { attempts, consecutiveFailures, parked, stopped, running }
  }

  return {
    start,
    noteExit,
    unpark,
    stop,
    isParked: () => parked,
    getState,
  }
}
