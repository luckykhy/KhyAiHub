import { BrowserWindow, desktopCapturer, ipcMain, screen } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export type DesktopCaptureFrame = {
  buffer: Buffer
  width: number
  height: number
}

export type DesktopCaptureProvider = {
  start: (options: { width: number; height: number; fps: number; quality: number }) => Promise<void>
  grab: (quality: number) => Promise<DesktopCaptureFrame>
  stop: () => Promise<void>
  dispose: () => Promise<void>
}

type PendingGrab = {
  resolve: (frame: DesktopCaptureFrame) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type CaptureProviderOptions = {
  desktopCapturerImpl?: Pick<typeof desktopCapturer, 'getSources'>
  screenImpl?: Pick<typeof screen, 'getPrimaryDisplay'>
  now?: () => number
  grabTimeoutMs?: number
}

export function createDesktopCaptureProvider(options: CaptureProviderOptions = {}): DesktopCaptureProvider {
  const capturer = options.desktopCapturerImpl || desktopCapturer
  const screenApi = options.screenImpl || screen
  const now = options.now || (() => Date.now())
  const grabTimeoutMs = options.grabTimeoutMs || 2500
  let win: BrowserWindow | null = null
  let readyPromise: Promise<void> | null = null
  let sourceId = ''
  let width = 1280
  let height = 720
  let fps = 15
  let quality = 60
  let enabled = false
  let streamReady = false
  let streamReadyPromise: Promise<void> | null = null
  let streamReadyResolve: (() => void) | null = null
  let streamReadyReject: ((error: Error) => void) | null = null
  let streamReadyTimer: ReturnType<typeof setTimeout> | null = null
  let lastConfigKey = ''
  let disposed = false
  let requestSeq = 0
  let lastError = ''
  const pending = new Map<number, PendingGrab>()

  function clearPending(code: string, message: string): void {
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(new Error(`${code}: ${message}`))
    }
    pending.clear()
  }

  function onFrame(event: Electron.IpcMainEvent, metadata: Record<string, unknown>): void {
    if (!win || event.sender.id !== win.webContents.id) return
    const requestId = Number(metadata && metadata.requestId)
    const item = pending.get(requestId)
    if (!item) return
    pending.delete(requestId)
    clearTimeout(item.timer)
    const buffer = Buffer.from(metadata.buffer as ArrayBuffer)
    item.resolve({
      buffer,
      width: Number(metadata.width) || width,
      height: Number(metadata.height) || height,
    })
  }

  function onError(event: Electron.IpcMainEvent, payload: Record<string, unknown>): void {
    if (!win || event.sender.id !== win.webContents.id) return
    const message = String(payload && payload.message || '桌面采集失败')
    lastError = message
    const requestId = Number(payload && payload.requestId)
    const item = pending.get(requestId)
    if (!item) {
      if (!streamReady) {
        streamReadyReject?.(new Error(`${String(payload.code || 'capture_failed')}: ${message}`))
        streamReadyResolve = null
        streamReadyReject = null
        if (streamReadyTimer !== null) {
          clearTimeout(streamReadyTimer)
          streamReadyTimer = null
        }
      }
      return
    }
    pending.delete(requestId)
    clearTimeout(item.timer)
    item.reject(new Error(`${String(payload.code || 'capture_failed')}: ${message}`))
  }

  function onReady(event: Electron.IpcMainEvent): void {
    if (!win || event.sender.id !== win.webContents.id) return
    streamReady = true
    if (streamReadyTimer !== null) {
      clearTimeout(streamReadyTimer)
      streamReadyTimer = null
    }
    streamReadyResolve?.()
    streamReadyResolve = null
    streamReadyReject = null
  }

  async function resolveSourceId(): Promise<string> {
    const display = screenApi.getPrimaryDisplay()
    const displayId = String(display && display.id)
    const sources = await capturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
    const source = sources.find((item) => displayId && String(item.display_id) === displayId)
      || sources.find((item) => item.thumbnail)
      || sources[0]
    if (!source || !source.id) throw new Error('desktopCapturer 未返回可用屏幕源')
    return source.id
  }

  function rendererUrl(): string {
    const dev = process.env.VITE_DEV_SERVER_URL
    if (dev) return `${dev.replace(/\/$/, '')}/desktopCapture.html`
    return pathToFileURL(path.join(__dirname, '..', 'renderer', 'desktopCapture.html')).href
  }

  async function ensureWindow(): Promise<void> {
    if (disposed) throw new Error('capture_disposed: 桌面采集器已释放')
    if (win && readyPromise) return readyPromise
    readyPromise = new Promise<void>((resolve, reject) => {
      const created = new BrowserWindow({
        show: false,
        skipTaskbar: true,
        focusable: false,
        frame: false,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          preload: path.join(__dirname, '..', 'preload', 'desktopCapture.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
          backgroundThrottling: false,
        },
      })
      win = created
      ;(created as BrowserWindow & { _khyUtilityWindow?: string })._khyUtilityWindow = 'desktop-capture'
      created.webContents.session.setPermissionRequestHandler((contents, permission, callback) => {
        callback(contents.id === created.webContents.id && permission === 'media')
      })
      created.webContents.on('will-navigate', (event) => event.preventDefault())
      created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      created.webContents.on('did-finish-load', () => resolve())
      created.webContents.on('render-process-gone', (_event, details) => {
        clearPending('capture_renderer_gone', `采集渲染进程退出（${details.reason}）`)
        reject(new Error(`capture_renderer_gone: 采集渲染进程退出（${details.reason}）`))
      })
      created.on('closed', () => {
        if (win === created) win = null
        readyPromise = null
        clearPending('capture_window_closed', '采集窗口已关闭')
      })
      void created.loadURL(rendererUrl()).catch((error) => {
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
    ipcMain.on('desktop-capture:frame', onFrame)
    ipcMain.on('desktop-capture:error', onError)
    ipcMain.on('desktop-capture:ready', onReady)
    return readyPromise
  }

  function sendConfig(): void {
    if (!win || win.isDestroyed()) return
    win.webContents.send('desktop-capture:configure', {
      enabled,
      sourceId,
      width,
      height,
      fps,
      quality,
    })
  }

  return {
    async start(next): Promise<void> {
      if (disposed) throw new Error('capture_disposed: 桌面采集器已释放')
      if (!sourceId) sourceId = await resolveSourceId()
      width = Math.max(320, Math.round(next.width))
      height = Math.max(180, Math.round(next.height))
      fps = Math.max(1, Math.min(30, Math.round(next.fps)))
      quality = Math.max(30, Math.min(90, Math.round(next.quality)))
      const configKey = `${sourceId}|${width}|${height}|${fps}|${quality}`
      if (enabled && configKey === lastConfigKey && win) return
      enabled = true
      lastConfigKey = configKey
      lastError = ''
      await ensureWindow()
      sendConfig()
      if (!streamReady) {
        streamReadyPromise = new Promise<void>((resolve, reject) => {
          streamReadyResolve = resolve
          streamReadyReject = reject
        })
        streamReadyTimer = setTimeout(() => {
          streamReadyReject?.(new Error('capture_stream_timeout: 桌面采集流 5s 内未就绪'))
          streamReadyResolve = null
          streamReadyReject = null
          streamReadyTimer = null
        }, 5000)
        streamReadyTimer.unref?.()
        await streamReadyPromise
      }
    },
    async grab(nextQuality): Promise<DesktopCaptureFrame> {
      if (!enabled) throw new Error('capture_stopped: 桌面采集已停止')
      if (!streamReady) throw new Error('capture_not_ready: 桌面采集流尚未就绪')
      await ensureWindow()
      if (!win || win.isDestroyed()) throw new Error('capture_window_missing: 采集窗口不可用')
      const requestId = ++requestSeq
      return new Promise<DesktopCaptureFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(new Error(`capture_timeout: 桌面取帧超时（${grabTimeoutMs}ms）${lastError ? `：${lastError}` : ''}`))
        }, grabTimeoutMs)
        timer.unref?.()
        pending.set(requestId, { resolve, reject, timer })
        win!.webContents.send('desktop-capture:grab', requestId, nextQuality)
      })
    },
    async stop(): Promise<void> {
      enabled = false
      streamReady = false
      lastConfigKey = ''
      sendConfig()
      clearPending('capture_stopped', '桌面采集已停止')
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      enabled = false
      clearPending('capture_disposed', '桌面采集器已释放')
      ipcMain.removeListener('desktop-capture:frame', onFrame)
      ipcMain.removeListener('desktop-capture:error', onError)
      ipcMain.removeListener('desktop-capture:ready', onReady)
      const current = win
      win = null
      readyPromise = null
      if (current && !current.isDestroyed()) current.destroy()
    },
  }
}
