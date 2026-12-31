import { initBridge, invokeNative } from '@/shared/bridge'

export interface SafeAreaInsets {
  top: number
  bottom: number
  left: number
  right: number
}

declare global {
  interface Window {
    __VIBE_SAFE_AREA__?: SafeAreaInsets
  }
}

const edges = ['top', 'bottom', 'left', 'right'] as const
let started = false
let hostInsets = false
let nativeHost = false

function validInsets(value: unknown): value is SafeAreaInsets {
  if (!value || typeof value !== 'object') return false
  return edges.every((edge) => {
    const inset = (value as Record<string, unknown>)[edge]
    return typeof inset === 'number' && Number.isFinite(inset) && inset >= 0
  })
}

function applyInsets(insets: SafeAreaInsets): void {
  for (const edge of edges) {
    document.documentElement.style.setProperty(`--safe-${edge}`, `${insets[edge]}px`)
  }
  window.dispatchEvent(new Event('vibe:safe-area:change'))
}

function applyBrowserInsets(): void {
  const values = {
    '--safe-top': 'env(safe-area-inset-top, 0px)',
    '--safe-bottom': 'env(safe-area-inset-bottom, 0px)',
    '--safe-left': 'env(safe-area-inset-left, 0px)',
    '--safe-right': 'env(safe-area-inset-right, 0px)',
  }
  for (const [name, value] of Object.entries(values)) document.documentElement.style.setProperty(name, value)
}

function applyHostInsets(value: unknown): void {
  if (!validInsets(value)) return
  hostInsets = true
  applyInsets(value)
}

function watchHostInsets(): void {
  applyHostInsets(window.__VIBE_SAFE_AREA__)
  window.addEventListener('vibe:safe-area', () => applyHostInsets(window.__VIBE_SAFE_AREA__))
  if (window.parent === window || !document.referrer) return
  let origin: string
  try {
    const referrer = new URL(document.referrer)
    if (!['http:', 'https:'].includes(referrer.protocol)) return
    origin = referrer.origin
  } catch {
    return
  }
  const documentId = crypto.getRandomValues(new Uint32Array(4)).join('-')
  let pendingConfirmation = 0
  window.addEventListener('pagehide', () => {
    window.clearTimeout(pendingConfirmation)
    window.parent.postMessage({ type: 'vibe:safe-area:leaving', documentId }, origin)
  })
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent || event.origin !== origin) return
    const data = event.data as { type?: unknown; insets?: unknown; requestId?: unknown } | null
    if (data?.type !== 'vibe:safe-area' || !validInsets(data.insets) || typeof data.requestId !== 'string' || !data.requestId) return
    applyHostInsets(data.insets)
    window.clearTimeout(pendingConfirmation)
    // 隐藏的跨域 iframe 可能暂停 rAF；读实际布局后确认，不依赖绘制回调。
    pendingConfirmation = window.setTimeout(() => {
      getSafeAreaInsets()
      window.parent.postMessage({ type: 'vibe:safe-area:applied', requestId: data.requestId, documentId }, origin)
    }, 0)
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.parent.postMessage({ type: 'vibe:safe-area:request', supportsApplied: true, documentId, restored: true }, origin)
  })
  window.parent.postMessage({ type: 'vibe:safe-area:request', supportsApplied: true, documentId }, origin)
}

async function refreshNativeInsets(): Promise<void> {
  if (!nativeHost || hostInsets) return
  try {
    const insets = await invokeNative('getSafeArea')
    // 宿主回复可能先于原生请求完成，显式零值也不能被整机 inset 覆盖。
    if (!hostInsets && validInsets(insets)) applyInsets(insets)
  } catch {
    // 原生读取失败时保留当前值，不中断首屏。
  }
}

function watchNativeInsets(): void {
  let timer = 0
  const onChange = () => {
    window.clearTimeout(timer)
    timer = window.setTimeout(() => void refreshNativeInsets(), 150)
  }
  window.addEventListener('resize', onChange)
  screen.orientation?.addEventListener?.('change', onChange)
}

export async function initSafeArea(): Promise<void> {
  if (started) return
  started = true
  applyBrowserInsets()
  watchHostInsets()
  if (hostInsets || window.parent !== window || import.meta.env.VITE_APP_TARGET === 'pwa') return
  try {
    nativeHost = await initBridge() === 'native'
  } catch {
    return
  }
  if (!nativeHost || hostInsets) return
  const values = {
    '--safe-top': 'var(--sat, env(safe-area-inset-top, 0px))',
    '--safe-bottom': 'var(--sab, env(safe-area-inset-bottom, 0px))',
    '--safe-left': 'var(--sal, env(safe-area-inset-left, 0px))',
    '--safe-right': 'var(--sar, env(safe-area-inset-right, 0px))',
  }
  for (const [name, value] of Object.entries(values)) document.documentElement.style.setProperty(name, value)
  window.dispatchEvent(new Event('vibe:safe-area:change'))
  await refreshNativeInsets()
  watchNativeInsets()
}

export function getSafeAreaInsets(): SafeAreaInsets {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;padding-top:var(--safe-top, env(safe-area-inset-top, 0px));padding-bottom:var(--safe-bottom, env(safe-area-inset-bottom, 0px));padding-left:var(--safe-left, env(safe-area-inset-left, 0px));padding-right:var(--safe-right, env(safe-area-inset-right, 0px))'
  document.documentElement.appendChild(probe)
  try {
    const style = getComputedStyle(probe)
    const px = (value: string) => Math.max(0, Number.parseFloat(value) || 0)
    return {
      top: px(style.paddingTop),
      bottom: px(style.paddingBottom),
      left: px(style.paddingLeft),
      right: px(style.paddingRight),
    }
  } finally {
    probe.remove()
  }
}
