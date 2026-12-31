import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process'

export type PersistentInputResult = {
  ok: boolean
  code?: string
  message?: string
  cursor?: { x: number; y: number }
}

export type PersistentInputInjector = {
  inject: (input: Record<string, unknown>) => Promise<PersistentInputResult>
  warmup: () => Promise<void>
  dispose: () => Promise<void>
}

export type PersistentInputInjectorOptions = {
  bootstrapScript: string
  platform?: string
  spawnImpl?: typeof spawn
  now?: () => number
  startupTimeoutMs?: number
  requestTimeoutMs?: number
  idleTimeoutMs?: number
  maxQueue?: number
}

type PendingRequest = {
  id: number
  input: Record<string, unknown>
  resolve: (result: PersistentInputResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function isMove(input: Record<string, unknown>): boolean {
  return String(input.kind || '').toLowerCase() === 'move'
}

export function createPersistentPowerShellInputInjector(
  options: PersistentInputInjectorOptions,
): PersistentInputInjector {
  const platform = options.platform || process.platform
  const spawnImpl = options.spawnImpl || spawn
  const now = options.now || (() => Date.now())
  const startupTimeoutMs = clampInt(options.startupTimeoutMs, 500, 30000, 5000)
  const requestTimeoutMs = clampInt(options.requestTimeoutMs, 100, 10000, 1500)
  const idleTimeoutMs = clampInt(options.idleTimeoutMs, 0, 300000, 60000)
  const maxQueue = clampInt(options.maxQueue, 1, 1024, 256)
  const encodedBootstrap = Buffer.from(options.bootstrapScript, 'utf16le').toString('base64')

  let child: ChildProcessWithoutNullStreams | null = null
  let readyPromise: Promise<void> | null = null
  let readyResolve: (() => void) | null = null
  let readyReject: ((error: Error) => void) | null = null
  let readyTimer: ReturnType<typeof setTimeout> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let nextId = 1
  let disposed = false
  let flushing = false
  let stdoutBuffer = ''
  let stderrTail = ''
  const pending = new Map<number, PendingRequest>()
  const queue: PendingRequest[] = []

  function clearReadyTimer(): void {
    if (readyTimer !== null) {
      clearTimeout(readyTimer)
      readyTimer = null
    }
  }

  function touchIdle(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (idleTimeoutMs > 0 && child && queue.length === 0 && pending.size === 0) {
      idleTimer = setTimeout(() => {
        if (queue.length === 0 && pending.size === 0) void stopChild('idle_timeout')
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }
  }

  function failAll(code: string, message: string): void {
    clearReadyTimer()
    if (readyReject) {
      readyReject(new Error(message))
      readyResolve = null
      readyReject = null
    }
    for (const item of Array.from(pending.values())) {
      if (item.timer !== null) clearTimeout(item.timer)
      item.reject(new Error(`${code}: ${message}`))
    }
    pending.clear()
    for (const item of queue.splice(0)) {
      if (item.timer !== null) clearTimeout(item.timer)
      item.reject(new Error(`${code}: ${message}`))
    }
  }

  function handleStdout(chunk: Buffer): void {
    stdoutBuffer += chunk.toString('utf8')
    while (stdoutBuffer.includes('\n')) {
      const index = stdoutBuffer.indexOf('\n')
      const line = stdoutBuffer.slice(0, index).trim()
      stdoutBuffer = stdoutBuffer.slice(index + 1)
      if (!line) continue
      let message: Record<string, unknown>
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.event === 'ready') {
        clearReadyTimer()
        readyResolve?.()
        readyResolve = null
        readyReject = null
        touchIdle()
        void flush()
        continue
      }
      const id = Number(message.id)
      const item = pending.get(id)
      if (!item) continue
      pending.delete(id)
      if (item.timer !== null) clearTimeout(item.timer)
      const cursorRaw = message.cursor
      const cursor = cursorRaw && typeof cursorRaw === 'object'
        ? {
            x: Number((cursorRaw as Record<string, unknown>).x) || 0,
            y: Number((cursorRaw as Record<string, unknown>).y) || 0,
          }
        : undefined
      item.resolve({
        ok: message.ok !== false,
        ...(message.code ? { code: String(message.code) } : {}),
        ...(message.message ? { message: String(message.message) } : {}),
        ...(cursor ? { cursor } : {}),
      })
      touchIdle()
      void flush()
    }
  }

  function handleStderr(chunk: Buffer): void {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048)
  }

  function handleExit(code: number | null, signal: string | null): void {
    const detail = stderrTail.trim().slice(-300)
    const message = `PowerShell 输入注入器退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）${detail ? `：${detail}` : ''}`
    child = null
    readyPromise = null
    failAll('injector_exited', message)
  }

  async function startChild(): Promise<void> {
    if (disposed) throw new Error('injector_disposed: 输入注入器已释放')
    if (platform !== 'win32') {
      throw new Error(`unsupported_platform: 当前系统（${platform}）不支持桌面键鼠注入`)
    }
    if (child && readyPromise) return readyPromise
    stdoutBuffer = ''
    stderrTail = ''
    readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve
      readyReject = reject
    })
    let spawned: ChildProcessWithoutNullStreams
    try {
      spawned = spawnImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedBootstrap],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] } as SpawnOptions,
      ) as ChildProcessWithoutNullStreams
    } catch (error) {
      const message = `无法启动 PowerShell 输入注入器：${String((error as Error)?.message || error)}`
      readyPromise = null
      clearReadyTimer()
      readyResolve = null
      readyReject = null
      throw new Error(message)
    }
    child = spawned
    spawned.stdout.on('data', (chunk: Buffer) => handleStdout(chunk))
    spawned.stderr.on('data', (chunk: Buffer) => handleStderr(chunk))
    spawned.on('error', (error) => {
      stderrTail = String(error?.message || error)
      handleExit(null, null)
    })
    spawned.on('exit', (code, signal) => handleExit(code, signal))
    spawned.stdin.on('error', () => {
      // The exit/error handler rejects pending requests; never surface raw stdin text.
    })
    readyTimer = setTimeout(() => {
      if (child === spawned) {
        try { spawned.kill() } catch { /* already gone */ }
      }
      failAll('injector_startup_timeout', 'PowerShell 输入注入器启动超时（5s）：请确认桌面会话未锁屏后重试')
    }, startupTimeoutMs)
    readyTimer.unref?.()
    return readyPromise
  }

  async function flush(): Promise<void> {
    if (flushing || disposed || !child) return
    flushing = true
    try {
      while (!disposed && child && queue.length > 0) {
        const first = queue[0]
        if (!first) break
        if (isMove(first.input)) {
          let keep = 0
          while (keep + 1 < queue.length && isMove(queue[keep + 1].input)) keep += 1
          for (let i = 0; i < keep; i += 1) {
            const dropped = queue.shift()
            if (!dropped) continue
            if (dropped.timer !== null) clearTimeout(dropped.timer)
            dropped.resolve({ ok: true, code: 'coalesced' })
          }
        }
        const item = queue.shift()
        if (!item) break
        pending.set(item.id, item)
        item.timer = setTimeout(() => {
          const current = pending.get(item.id)
          if (!current) return
          pending.delete(item.id)
          current.reject(new Error('inject_timeout: 桌面键鼠注入超时（1.5s）：请确认桌面会话未锁屏后重试'))
          touchIdle()
          void flush()
        }, requestTimeoutMs)
        item.timer.unref?.()
        const line = `${JSON.stringify({ id: item.id, ...item.input })}\n`
        const activeChild = child
        const accepted = activeChild.stdin.write(line)
        if (!accepted) {
          await new Promise<void>((resolve) => {
            const onDrain = () => {
              activeChild.stdin.off('error', onError)
              resolve()
            }
            const onError = () => {
              activeChild.stdin.off('drain', onDrain)
              resolve()
            }
            activeChild.stdin.once('drain', onDrain)
            activeChild.stdin.once('error', onError)
          })
        }
      }
    } finally {
      flushing = false
      touchIdle()
    }
  }

  async function stopChild(reason: string): Promise<void> {
    const active = child
    child = null
    readyPromise = null
    clearReadyTimer()
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    failAll('injector_stopped', `PowerShell 输入注入器已停止（${reason}）`)
    if (!active) return
    try { active.stdin.end() } catch { /* already gone */ }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { active.kill() } catch { /* already gone */ }
        resolve()
      }, 500)
      timer.unref?.()
      active.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  return {
    async warmup(): Promise<void> {
      await startChild()
    },
    async inject(input: Record<string, unknown>): Promise<PersistentInputResult> {
      if (disposed) return { ok: false, code: 'injector_disposed', message: '输入注入器已释放：请重新打开投屏页后重试' }
      if (platform !== 'win32') {
        return { ok: false, code: 'unsupported_platform', message: `当前系统（${platform}）不支持桌面键鼠注入` }
      }
      try {
        await startChild()
      } catch (error) {
        return { ok: false, code: 'injector_start_failed', message: String((error as Error)?.message || error) }
      }
      if (queue.length >= maxQueue) {
        const dropIndex = queue.findIndex((item) => isMove(item.input))
        if (dropIndex >= 0) {
          const dropped = queue.splice(dropIndex, 1)[0]
          if (dropped.timer !== null) clearTimeout(dropped.timer)
          dropped.resolve({ ok: true, code: 'coalesced' })
        } else {
          return { ok: false, code: 'inject_busy', message: '桌面输入队列已满：请稍后重试' }
        }
      }
      return new Promise<PersistentInputResult>((resolve, reject) => {
        const id = nextId++
        queue.push({ id, input, resolve, reject, timer: null })
        touchIdle()
        void flush()
      })
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      await stopChild('disposed')
    },
  }
}
