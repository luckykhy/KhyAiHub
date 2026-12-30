export type AiRequestSettlement = {
  ok: boolean
  code?: string
  error?: string
  [key: string]: unknown
}

export type AiRequestEntry<TWindow> = {
  readonly id: string
  readonly window: TWindow
}

export type AiRequestBeginOptions<TWindow> = {
  id: string
  window: TWindow
  timeoutMs: number
  abort: (id: string) => void
  timeoutResult?: AiRequestSettlement
  /**
   * Optional hard ceiling for the whole request, regardless of activity.
   * When the desktop enables activity-based timeouts, `timeoutMs` only counts
   * idle time; this keeps a pathological "always emitting" run from living
   * forever. Omit it for the legacy wall-clock behaviour.
   */
  absoluteMs?: number
}

export type AiRequestBeginResult<TWindow> =
  | { ok: true; promise: Promise<AiRequestSettlement> }
  | { ok: false; code: 'request_busy' }

type PendingEntry<TWindow> = AiRequestEntry<TWindow> & {
  resolve: (result: AiRequestSettlement) => void
  timer: ReturnType<typeof setTimeout> | null
  absoluteTimer: ReturnType<typeof setTimeout> | null
  /** True while a human decision is pending: the activity clock is stopped. */
  held: boolean
  /** Restart the activity window from now (captures the original timeout). */
  rearm: () => void
}

/**
 * Main-process ownership for desktop AI requests.
 *
 * Registration is synchronous, so a window cannot start a second request while
 * the first is still resolving workspace/settings. Every terminal path goes
 * through settle(); ownership is removed only when it still points at this
 * request, which makes late host results harmless.
 */
export class AiRequestLifecycle<TWindow> {
  private readonly pending = new Map<string, PendingEntry<TWindow>>()
  private readonly windowOwners = new Map<TWindow, string>()

  begin(options: AiRequestBeginOptions<TWindow>): AiRequestBeginResult<TWindow> {
    if (this.windowOwners.has(options.window)) {
      return { ok: false, code: 'request_busy' }
    }

    let resolveRequest!: (result: AiRequestSettlement) => void
    const promise = new Promise<AiRequestSettlement>((resolve) => {
      resolveRequest = resolve
    })
    const entry: PendingEntry<TWindow> = {
      id: options.id,
      window: options.window,
      resolve: resolveRequest,
      timer: null,
      absoluteTimer: null,
      held: false,
      rearm: () => {},
    }
    const expire = (): void => {
      // Activity and absolute timers can land on the same tick; the first
      // settlement wins and the second must not abort a finished request.
      if (!this.has(options.id)) return
      // The host must receive abort before the renderer is told the request
      // timed out; otherwise the UI unlocks while the model loop keeps running.
      try {
        options.abort(options.id)
      } catch {
        /* local settlement must still happen if the transport is gone */
      } finally {
        this.settle(options.id, options.timeoutResult || {
          ok: false,
          code: 'timeout',
          error: 'AI 请求超时：已请求中断，请稍后重试',
        })
      }
    }
    entry.rearm = () => {
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = setTimeout(expire, options.timeoutMs)
    }
    entry.rearm()
    const absoluteMs = Number(options.absoluteMs)
    if (Number.isFinite(absoluteMs) && absoluteMs > 0) {
      entry.absoluteTimer = setTimeout(expire, absoluteMs)
    }
    this.pending.set(options.id, entry)
    this.windowOwners.set(options.window, options.id)
    return { ok: true, promise }
  }

  get(id: string): AiRequestEntry<TWindow> | undefined {
    const entry = this.pending.get(id)
    return entry ? { id: entry.id, window: entry.window } : undefined
  }

  has(id: string): boolean {
    return this.pending.has(id)
  }

  /** Active request id owned by a window, if any (used by mid-turn interject). */
  activeIdForWindow(window: TWindow): string | null {
    return this.windowOwners.get(window) ?? null
  }

  /** Stop counting idle time (a human decision is pending). */
  hold(id: string): boolean {
    const entry = this.pending.get(id)
    if (!entry) return false
    entry.held = true
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    return true
  }

  /** Activity observed: restart the idle window. No-op while held. */
  renew(id: string): boolean {
    const entry = this.pending.get(id)
    if (!entry || entry.held) return false
    entry.rearm()
    return true
  }

  /** Action resolved: resume counting with a fresh full idle window. */
  resume(id: string): boolean {
    const entry = this.pending.get(id)
    if (!entry) return false
    entry.held = false
    entry.rearm()
    return true
  }

  settle(id: string, result: AiRequestSettlement): boolean {
    const entry = this.pending.get(id)
    if (!entry) return false
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.absoluteTimer) clearTimeout(entry.absoluteTimer)
    this.pending.delete(id)
    if (this.windowOwners.get(entry.window) === id) {
      this.windowOwners.delete(entry.window)
    }
    entry.resolve(result)
    return true
  }

  abortWindow(window: TWindow, abort: (id: string) => void, result: AiRequestSettlement): number {
    const owned = Array.from(this.pending.values()).filter((entry) => entry.window === window)
    for (const entry of owned) {
      try {
        abort(entry.id)
      } catch {
        /* local settlement must still happen if the transport is gone */
      } finally {
        this.settle(entry.id, result)
      }
    }
    return owned.length
  }

  failAll(result: AiRequestSettlement): number {
    const ids = Array.from(this.pending.keys())
    for (const id of ids) this.settle(id, result)
    return ids.length
  }
}

export function createAiRequestLifecycle<TWindow>(): AiRequestLifecycle<TWindow> {
  return new AiRequestLifecycle<TWindow>()
}
