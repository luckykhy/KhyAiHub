// 配对二维码弹窗（Electron 主进程）：只渲染本进程生成的 data URL 图像/文本，
// 不给渲染层 node 权限，也不从网络加载任何资源。
import { BrowserWindow } from 'electron'
import { renderPairingQrHtml, type PairingQrResult } from './pairingQrPopup'

let qrWindow: BrowserWindow | null = null

export function showPairingQrWindow(result: PairingQrResult): void {
  const html = renderPairingQrHtml(result)
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
  const existing = qrWindow && !qrWindow.isDestroyed() ? qrWindow : null
  if (existing) {
    void existing.loadURL(dataUrl).catch(() => {})
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }
  const win = new BrowserWindow({
    width: 420,
    height: 600,
    minWidth: 420,
    minHeight: 520,
    resizable: false,
    maximizable: false,
    title: 'Khy OS · 扫码配对电脑',
    backgroundColor: '#101218',
    show: false,
    alwaysOnTop: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  qrWindow = win
  try {
    win.setMenuBarVisibility(false)
  } catch {
    /* menu bar is optional on some platforms */
  }
  win.on('closed', () => {
    if (qrWindow === win) qrWindow = null
  })
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return
    win.show()
    win.focus()
  })
  void win.loadURL(dataUrl).catch(() => {})
}

export function closePairingQrWindow(): void {
  const win = qrWindow
  qrWindow = null
  if (win && !win.isDestroyed()) {
    try {
      win.destroy()
    } catch {
      /* already closed */
    }
  }
}

export function isPairingQrWindowOpen(): boolean {
  return Boolean(qrWindow && !qrWindow.isDestroyed())
}
