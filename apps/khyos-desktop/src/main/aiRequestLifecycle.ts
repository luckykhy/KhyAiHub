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
}

export type AiRequestBeginResult<TWindow> =
  | { ok: true; promise: Promise<AiRequestSettlement> }
  | { ok: false; code: 'request_busy' }

type PendingEntry<TWindow> = AiRequestEntry<TWindow> & {
  resolve: (result: AiRequestSettlement) => void
  timer: ReturnType<typeof setTimeout>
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
      timer: setTimeout(() => {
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
      }, options.timeoutMs),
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

  settle(id: string, result: AiRequestSettlement): boolean {
    const entry = this.pending.get(id)
    if (!entry) return false
    clearTimeout(entry.timer)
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
