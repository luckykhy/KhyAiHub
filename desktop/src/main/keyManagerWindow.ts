// khy-canary: Khy-20261102-268-D4R7AWQG
// keyManagerWindow — the standalone Key/Endpoint Manager window
// (DESIGN-ARCH-091 §5.1 入口③: `--key-manager` 独立启动 + 菜单入口).
//
// 1080×720 (min 880×560), frameless like the main window, same preload.
// The renderer loads #/key-manager and renders the full-screen manager view.

import { BrowserWindow, app, shell } from 'electron'
import path from 'path'
import { pathToFileURL } from 'url'
import { APP_BRAND_NAME } from '../shared/brand.ts'

// Loopback-only http hosts for the external-link whitelist — same policy as
// main/index.ts (URL#hostname keeps brackets for IPv6).
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export interface KeyManagerWindowOptions {
  standalone?: boolean
}

export function openKeyManagerWindow(opts: KeyManagerWindowOptions = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 880,
    minHeight: 560,
    frame: false,
    show: false,
    title: `${APP_BRAND_NAME} 密钥与端点管理`,
    webPreferences: {
      // Preload built as CJS — see src/main/index.ts / electron.vite.config.ts (P0-6)
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  // dev-server URL from env (electron-vite injects VITE_DEV_SERVER_URL); the
  // port falls back to a variable (zero-hardcoding exemption class)
  const devPort = process.env.VITE_DEV_PORT || '5173'
  const devServerUrl = process.env.VITE_DEV_SERVER_URL || `http://localhost:${devPort}/`
  const useDev = Boolean(process.env.VITE_DEV_SERVER_URL) || process.env.NODE_ENV === 'development'

  // ── Navigation boundary, bound before loadURL/loadFile so the first
  // document load is already constrained. will-navigate admits only the app's
  // own page (dev: the vite server origin; packaged: the file:// product page,
  // compared by protocol+hostname+pathname — hash/query excluded, hostname
  // must be empty: file://evil.com/D:/…/index.html has a byte-identical
  // pathname and would otherwise be admitted). Renderer routing is hash-
  // based, which never triggers this event; any cross-origin document
  // navigation is blocked. window.open / target=_blank is denied by default:
  // http(s) links that pass the external whitelist (https always, http
  // loopback only) are handed to the system browser, every other scheme
  // (file:/javascript:/vbscript:…) is rejected outright.
  const parseUrl = (raw: string): URL | null => {
    try {
      return new URL(raw)
    } catch {
      return null
    }
  }
  // Empty selfDocOrigin (dev mode with an unparseable devServerUrl) falls back
  // to the packaged rule — deny-unknown instead of admitting unknown origins.
  const selfDocOrigin = useDev ? parseUrl(devServerUrl)?.origin ?? '' : ''
  const selfPagePathname = pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).pathname
  win.webContents.on('will-navigate', (e, url) => {
    const target = parseUrl(url)
    const isSelfPage =
      target !== null &&
      (selfDocOrigin !== ''
        ? target.origin === selfDocOrigin
        : target.protocol === 'file:' && target.hostname === '' && target.pathname === selfPagePathname)
    if (!isSelfPage) e.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    const target = parseUrl(url)
    const openable =
      target !== null &&
      (target.protocol === 'https:' || (target.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(target.hostname)))
    if (openable) shell.openExternal(url).catch(() => {})
    return { action: 'deny' }
  })

  if (useDev) {
    win.loadURL(`${devServerUrl}#/key-manager`)
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'))
    // packaged build: force the manager hash once the renderer is up
    win.webContents.once('did-stop-loading', () => {
      win.webContents.executeJavaScript(`location.hash = 'key-manager'`).catch(() => {})
    })
  }

  win.once('ready-to-show', () => win.show())

  if (opts.standalone) {
    // standalone entry: single-window app; closing the manager quits
    win.on('closed', () => {
      if (BrowserWindow.getAllWindows().length === 0) app.quit()
    })
  }
  return win
}
