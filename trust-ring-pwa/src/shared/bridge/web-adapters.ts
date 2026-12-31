/**
 * 可移植能力（PWA 的浏览器侧实现）
 *
 * 只收录**浏览器有可靠等价物**的壳能力：同一个能力名在 PWA 里走这里，
 * 在壳（APK）里走原生 bridge。`browser.ts` 的分发顺序是：
 * 本表 → 原有内置实现（request/定位/剪贴板/存储/选图）→ unsupported。
 *
 * 明确不在本表里的能力：扫码、联系人、蓝牙/BLE、传感器、权限五件套、
 * 隐私协议等——浏览器没有等价物或覆盖极差，写进 `requiredCapabilities`
 * 会被构建期拦下（宁可构建失败，也不要线上点一下就报错）。
 *
 * 单表驱动：能力名、可用探测、调用实现都在 `PORTABLE` 里。
 * `browser-capabilities.json` 的 supported 必须等于 `browser.ts` 的 BUILTIN_NAMES ∪ 本文件 PORTABLE_NAMES。
 * `scripts/pwa-context.mjs` 的 `checkPwaCapabilities` 校验双向差集、两表不重名，
 * 不一致直接让构建失败。
 *
 * 语义约定：能力契约以 `library/capsule-native-api/references/api/` 为唯一权威。
 * 参数不合法 / 未实现 / 用户取消统一抛 `BridgeError`（`invalid` 语义走 not-found），
 * 业务失败按契约 resolve，不 reject。
 */
import {
  BridgeError,
  type NativeAppBaseInfo,
  type NativeSafeAreaInfo,
  type NativeSystemInfo,
  type PwaRuntime,
} from './types'

export type PortableClass = 'web' | 'degradable'

export interface WebEnv {
  readonly window: Window & typeof globalThis
  readonly document: Document
  readonly navigator: Navigator
  /** 工程存储前缀（与 browser.ts / lib/storage.ts / SW 清理一致）；运行期配置缺失时为空串 */
  readonly scope: string
}

type Params = Record<string, unknown>
type Result = Record<string, unknown>

export interface PortableAdapter {
  /** web = 与壳语义基本等价；degradable = 有降级（自绘 UI / 字段留空 / 能力受限） */
  readonly class: PortableClass
  /** 当前浏览器是否具备实现条件（缺条件时 `canIUse` 返回 false，调用抛 unsupported） */
  readonly available: (env: WebEnv) => boolean
  readonly invoke: (params: Params, env: WebEnv) => Promise<Result> | Result
}

/* ---------------------------------- 环境 ---------------------------------- */

const RUNTIME = (): PwaRuntime | undefined => import.meta.env.VITE_PWA_RUNTIME as PwaRuntime | undefined

/** 与 browser.ts:storageKey / lib/storage.ts 同一套前缀：pwa:<env>:<publicAppId>:<uiScope>: */
function runtimeScope(document: Document): string {
  const runtime = RUNTIME()
  if (!runtime?.environment || !runtime.publicAppId) return ''
  const uiScope = document.querySelector('meta[name="ui-scope"]')?.getAttribute('content') === 'admin' ? 'admin' : 'app'
  return `pwa:${encodeURIComponent(runtime.environment)}:${encodeURIComponent(runtime.publicAppId)}:${uiScope}:`
}

export function createWebEnv(): WebEnv {
  return { window, document, navigator, scope: runtimeScope(document) }
}

function requireScope(env: WebEnv, api: string): string {
  if (!env.scope) throw new BridgeError('unknown', api, '应用配置不可用')
  return env.scope
}

/* --------------------------------- 小工具 --------------------------------- */

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function bytes(value: string): number {
  return new TextEncoder().encode(value).length
}

function uniqueId(): string {
  const source = globalThis.crypto
  if (source && typeof source.randomUUID === 'function') return source.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/* ------------------------------ 覆盖层（DOM） ------------------------------ */

const OVERLAY_ATTR = 'data-portable-overlay'
const CARD_STYLE =
  'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;'
const BACKDROP = 'position:absolute;inset:0;background:rgb(var(--overlay) / .42)'
const PANEL =
  'position:relative;max-width:min(22rem,calc(100vw - 3rem));margin:0 1.25rem;padding:1rem 1.25rem;' +
  'border-radius:1rem;background:rgb(var(--surface));color:rgb(var(--surface-foreground));' +
  'box-shadow:0 12px 32px rgb(var(--overlay) / .28);font-size:.9375rem;line-height:1.45'
const BTN =
  'border:0;border-radius:.75rem;background:rgb(var(--muted));color:rgb(var(--foreground));' +
  'padding:.5rem .75rem;font-size:.9375rem;line-height:1.4;cursor:pointer'

/** 打开中的交互型浮层：重开同名浮层时先把旧实例按「取消」收尾，避免旧 Promise 永久挂起 */
const pending = new Map<string, (error: BridgeError) => void>()

function overlay(env: WebEnv, name: string, css: string): HTMLElement {
  removeOverlay(env, name)
  const el = env.document.createElement('div')
  el.setAttribute(OVERLAY_ATTR, name)
  el.style.cssText = css
  env.document.body.appendChild(el)
  return el
}

function removeOverlay(env: WebEnv, name: string): void {
  env.document.querySelectorAll(`[${OVERLAY_ATTR}="${name}"]`).forEach((el) => el.remove())
}

function cancelPending(name: string, api: string): void {
  const cancel = pending.get(name)
  if (!cancel) return
  pending.delete(name)
  cancel(new BridgeError('cancelled', api, '用户取消'))
}

function panel(env: WebEnv, name: string, content: string): HTMLElement {
  const root = overlay(env, name, CARD_STYLE)
  const mask = env.document.createElement('div')
  mask.style.cssText = BACKDROP
  const box = env.document.createElement('div')
  box.style.cssText = PANEL
  box.innerHTML = content
  root.append(mask, box)
  return box
}

/** 径向探针读 `env(safe-area-inset-*)`（PWA 里没有壳给的 dp 值） */
function readSafeArea(env: WebEnv): NativeSafeAreaInfo {
  const probe = env.document.createElement('div')
  probe.style.cssText =
    'position:fixed;top:0;right:0;bottom:0;left:0;pointer-events:none;visibility:hidden;' +
    'padding-top:env(safe-area-inset-top);padding-right:env(safe-area-inset-right);' +
    'padding-bottom:env(safe-area-inset-bottom);padding-left:env(safe-area-inset-left)'
  env.document.body.appendChild(probe)
  const style = env.window.getComputedStyle(probe)
  const inset = {
    top: parseFloat(style.paddingTop) || 0,
    right: parseFloat(style.paddingRight) || 0,
    bottom: parseFloat(style.paddingBottom) || 0,
    left: parseFloat(style.paddingLeft) || 0,
  }
  probe.remove()
  return { ...inset, width: env.window.innerWidth, height: env.window.innerHeight, density: env.window.devicePixelRatio }
}

/* ------------------------------ 系统信息类 ------------------------------ */

/**
 * `getSystemInfo().safeArea` 是**矩形口径**（契约 api/01-system-info.md）：
 * left/right/top/bottom 是安全区边界，width/height 是安全区尺寸；
 * 与 `getSafeArea` 的 inset 口径（top/bottom/left/right 是内边距）不是同一套值。
 */
function safeAreaRect(env: WebEnv): { left: number; right: number; top: number; bottom: number; width: number; height: number } {
  const inset = readSafeArea(env)
  return {
    left: inset.left,
    right: env.window.innerWidth - inset.right,
    top: inset.top,
    bottom: env.window.innerHeight - inset.bottom,
    width: env.window.innerWidth - inset.left - inset.right,
    height: env.window.innerHeight - inset.top - inset.bottom,
  }
}

function systemInfo(env: WebEnv): NativeSystemInfo {
  const inset = readSafeArea(env)
  const screen = env.window.screen
  const orientation = screen.orientation?.type?.startsWith('landscape') ? 'landscape' : 'portrait'
  const runtime = RUNTIME()
  return {
    pixelRatio: env.window.devicePixelRatio,
    screenWidth: screen.width,
    screenHeight: screen.height,
    windowWidth: env.window.innerWidth,
    windowHeight: env.window.innerHeight,
    statusBarHeight: inset.top,
    screenTop: inset.top,
    safeArea: safeAreaRect(env),
    brand: '',
    model: '',
    manufacturer: '',
    device: '',
    abi: '',
    benchmarkLevel: 0,
    platform: 'web',
    system: '',
    release: '',
    sdkInt: 0,
    deviceOrientation: orientation,
    language: env.navigator.language ?? '',
    version: '',
    SDKVersion: '',
    applicationId: runtime?.publicAppId ?? '',
    enableDebug: !import.meta.env.PROD,
  }
}

function appBaseInfo(env: WebEnv): NativeAppBaseInfo {
  return {
    SDKVersion: '',
    enableDebug: !import.meta.env.PROD,
    host: { applicationId: RUNTIME()?.publicAppId ?? '' },
    language: env.navigator.language ?? '',
    version: '',
    // 模板页面只有一套浅色主题；系统深色偏好不等于本应用已切换主题（G10）。
    theme: 'light',
    fontSizeScaleFactor: 1,
    fontSizeSetting: 16,
  }
}

/* -------------------------------- 界面类 -------------------------------- */

function showToast(params: Params, env: WebEnv): Result {
  const text = str(params.title) || str(params.message)
  // 契约 §showToast：title / message 都空 → fail title required；icon=long 或 duration>1500 用较长 Toast
  if (!text) throw new BridgeError('not-found', 'showToast', 'title required')
  const el = overlay(
    env,
    'toast',
    'position:fixed;left:50%;bottom:calc(5rem + env(safe-area-inset-bottom));transform:translateX(-50%);' +
      'z-index:2147483001;max-width:calc(100vw - 3rem);padding:.5rem .875rem;border-radius:.75rem;' +
      'background:rgb(var(--foreground) / .86);color:rgb(var(--background));font-size:.875rem;' +
      'text-align:center;line-height:1.4;word-break:break-word',
  )
  el.textContent = text
  const declared = Number(params.duration)
  const longToast = params.icon === 'long' || (Number.isFinite(declared) && declared > 1500)
  const duration = longToast ? 2000 : 1500
  env.window.setTimeout(() => el.remove(), duration)
  return {}
}

function showLoading(params: Params, env: WebEnv): Result {
  const box = panel(
    env,
    'loading',
    `<div style="display:flex;flex-direction:column;align-items:center;gap:.625rem">` +
      `<div style="width:1.5rem;height:1.5rem;border-radius:9999px;border:2px solid rgb(var(--border));` +
      `border-top-color:rgb(var(--primary));animation:portable-spin .8s linear infinite"></div>` +
      `<div>${escapeHtml(str(params.title) || '加载中')}</div></div>` +
      `<style>@keyframes portable-spin{to{transform:rotate(360deg)}}</style>`,
  )
  box.style.textAlign = 'center'
  return {}
}

/** showModal：点确定 / 取消 / 关闭都成功返回（契约 §showModal 明确不 fail cancel） */
function showModal(params: Params, env: WebEnv): Promise<Result> {
  cancelPending('modal', 'showModal')
  return new Promise((resolve) => {
    const showCancel = params.showCancel !== false
    const box = panel(
      env,
      'modal',
      `<div style="font-weight:600;margin-bottom:.5rem">${escapeHtml(str(params.title) || '提示')}</div>` +
        `<div style="margin-bottom:.75rem">${escapeHtml(str(params.content))}</div>` +
        `<div style="display:flex;gap:.5rem">` +
        (showCancel ? `<button data-cancel style="${BTN}flex:1">${escapeHtml(str(params.cancelText) || '取消')}</button>` : '') +
        `<button data-confirm style="${BTN}flex:1;background:rgb(var(--primary));color:rgb(var(--primary-foreground))">` +
        `${escapeHtml(str(params.confirmText) || '确定')}</button></div>`,
    )
    const close = (result: Result) => {
      pending.delete('modal')
      removeOverlay(env, 'modal')
      resolve(result)
    }
    pending.set('modal', (error) => {
      removeOverlay(env, 'modal')
      // 重入时旧实例按「取消」结果收尾：showModal 的取消也是成功返回
      void error
      resolve({ confirm: false, cancel: true })
    })
    box.addEventListener('click', (event) => {
      const target = event.target as HTMLElement
      if (target.hasAttribute('data-confirm')) return close({ confirm: true, cancel: false })
      if (target.hasAttribute('data-cancel')) return close({ confirm: false, cancel: true })
    })
  })
}

/** showActionSheet：点取消 / 点遮罩 / 返回键都 fail cancel（契约 §showActionSheet） */
function showActionSheet(params: Params, env: WebEnv): Promise<Result> {
  const items = Array.isArray(params.itemList)
    ? params.itemList.map((item, index) => ({ label: str(item), index })).filter((item) => item.label)
    : []
  if (!items.length) {
    throw new BridgeError('not-found', 'showActionSheet', 'itemList required')
  }
  cancelPending('actionSheet', 'showActionSheet')
  return new Promise((resolve, reject) => {
    const body = items
      .map((item) => `<button data-index="${item.index}" style="${BTN}width:100%;margin-top:.5rem">${escapeHtml(item.label)}</button>`)
      .join('')
    const box = panel(
      env,
      'actionSheet',
      `<div style="font-weight:600;margin-bottom:.25rem">${escapeHtml(str(params.title))}</div>` +
        body +
        `<button data-cancel style="${BTN}width:100%;margin-top:.75rem">取消</button>`,
    )
    const close = (result: Result) => {
      pending.delete('actionSheet')
      removeOverlay(env, 'actionSheet')
      resolve(result)
    }
    const fail = (error: BridgeError) => {
      pending.delete('actionSheet')
      removeOverlay(env, 'actionSheet')
      reject(error)
    }
    pending.set('actionSheet', fail)
    box.previousElementSibling?.addEventListener('click', () => fail(new BridgeError('cancelled', 'showActionSheet', '用户取消')))
    box.addEventListener('click', (event) => {
      const target = event.target as HTMLElement
      if (target.hasAttribute('data-cancel')) return fail(new BridgeError('cancelled', 'showActionSheet', '用户取消'))
      const index = target.getAttribute('data-index')
      if (index !== null && items.some((item) => item.index === Number(index))) return close({ tapIndex: Number(index) })
    })
  })
}

/** PWA 仅自绘单图与点击关闭，不提供原生预览手势。 */
function previewImage(params: Params, env: WebEnv): Result {
  const urls = Array.isArray(params.urls) ? params.urls : []
  const current = str(params.current) || str(urls[0])
  if (!current) throw new BridgeError('not-found', 'previewImage', 'invalid url')
  const root = overlay(env, 'preview', `${CARD_STYLE}background:rgb(var(--overlay) / .92)`)
  const img = env.document.createElement('img')
  img.src = current
  img.style.cssText = 'max-width:100vw;max-height:100vh;object-fit:contain'
  root.appendChild(img)
  root.addEventListener('click', () => removeOverlay(env, 'preview'))
  return {}
}

/* ------------------------------ 媒体 / 外链类 ------------------------------ */

/** PWA 不写系统相册：成功只表示浏览器分享/下载流程已交接，不能据此提示「已保存到相册」。 */
async function saveImage(params: Params, env: WebEnv): Promise<Result> {
  const dataUrl = str(params.dataUrl)
  const source = str(params.filePath) || (dataUrl.startsWith('data:image') ? dataUrl : '')
  if (!source) throw new BridgeError('not-found', 'saveImageToPhotosAlbum', 'filePath required')
  const send = env.window.fetch?.bind(env.window) ?? fetch
  let blob: Blob
  try {
    const response = await send(source)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    blob = await response.blob()
  } catch (error) {
    throw new BridgeError('unknown', 'saveImageToPhotosAlbum', `图片读取失败：${(error as Error).message}`)
  }
  const name = `image-${Date.now()}.${(blob.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg')}`
  // 分享面板必须在用户激活有效期内调用；能力/激活不可用时回落下载，用户取消不再触发副作用。
  if (typeof env.navigator.share === 'function' && typeof env.navigator.canShare === 'function') {
    try {
      const file = new File([blob], name, { type: blob.type })
      if (env.navigator.canShare({ files: [file] })) {
        await env.navigator.share({ files: [file] })
        return {}
      }
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'AbortError') {
        throw new BridgeError('cancelled', 'saveImageToPhotosAlbum', '用户取消', error)
      }
      // 分享能力/激活不可用：走下载兜底，不把这次降级当作相册写入完成。
    }
  }
  const url = URL.createObjectURL(blob)
  const link = env.document.createElement('a')
  link.href = url
  link.download = name
  link.style.cssText = 'display:none'
  try {
    env.document.body.appendChild(link)
    link.click()
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  } finally {
    link.remove()
  }
  env.window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return {}
}

/** openUrl：只放行 http(s)；带 noopener 时 window.open 必返回 null，不能拿返回值判成败 */
async function openExternal(env: WebEnv, value: unknown, api = 'openUrl'): Promise<Result> {
  const raw = str(value).trim()
  if (!raw) throw new BridgeError('not-found', api, 'invalid url')
  let url: URL
  try {
    url = new URL(raw, env.window.location.href)
  } catch {
    throw new BridgeError('not-found', api, 'invalid url')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BridgeError('not-found', api, 'invalid url')
  env.window.open(url.href, '_blank', 'noopener,noreferrer')
  return {}
}

/**
 * openLocation：经纬度可选。契约 §openLocation——只要传了 latitude（含 0）就按经纬度打开；
 * 否则按 name / address / query 依次取第一个非空值搜索，都空则搜「附近」。
 */
async function openLocation(params: Params, env: WebEnv): Promise<Result> {
  const latitude = typeof params.latitude === 'number' ? params.latitude : Number.NaN
  const longitude = typeof params.longitude === 'number' && Number.isFinite(params.longitude) ? params.longitude : 0
  const hasPosition = Number.isFinite(latitude)
  const query = new URLSearchParams({ callnative: '1' })
  let path = 'search'
  if (hasPosition) {
    path = 'marker'
    query.set('position', `${longitude},${latitude}`)
  } else {
    query.set('keyword', str(params.name) || str(params.address) || str(params.query) || '附近')
  }
  const name = str(params.name) || str(params.address)
  if (name) query.set('name', name)
  await openExternal(env, `https://uri.amap.com/${path}?${query.toString()}`, 'openLocation')
  return {}
}

function makePhoneCall(params: Params, env: WebEnv): Result {
  const phoneNumber = (str(params.phoneNumber) || str(params.number)).replace(/[^\d+*#,]/g, '')
  if (!phoneNumber) throw new BridgeError('not-found', 'makePhoneCall', 'phoneNumber required')
  env.window.location.assign(`tel:${phoneNumber}`)
  return {}
}

/* -------------------------------- 设备类 -------------------------------- */

function vibrate(env: WebEnv, ms: number): void {
  if (typeof env.navigator.vibrate === 'function') env.navigator.vibrate(ms)
}

// 短振动以时长近似强度；haptic 独立按原生契约的档位时长执行，不共用近似表。
const SHORT_VIBRATION_MS: Record<string, number> = { light: 15, medium: 25, heavy: 40 }
const HAPTIC_MS: Record<string, number> = { light: 12, medium: 20, heavy: 32 }

function vibrationDuration(table: Record<string, number>, type: unknown, fallback: string): number {
  const key = str(type)
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : table[fallback]
}

let screenLock: WakeLockSentinel | null = null
/** 用户最后一次的意图：回前台时据此重新申请常亮 */
let keepScreenIntent = false
let wakeLockBound = false

/** 浏览器在页面隐藏时会自动释放 Wake Lock；回前台按用户意图重新申请 */
function bindWakeLockVisibility(env: WebEnv): void {
  if (wakeLockBound) return
  wakeLockBound = true
  env.document.addEventListener('visibilitychange', () => {
    if (!keepScreenIntent || env.document.visibilityState !== 'visible') return
    if (typeof env.navigator.wakeLock?.request !== 'function') return
    screenLock = null
    env.navigator.wakeLock.request('screen').then(
      (lock) => { screenLock = lock },
      () => undefined,
    )
  })
}

async function setKeepScreenOn(params: Params, env: WebEnv): Promise<Result> {
  const keep = params.keepScreenOn ?? params.on
  const enabled = keep !== false
  if (!enabled) {
    keepScreenIntent = false
    await screenLock?.release().catch(() => undefined)
    screenLock = null
    return {}
  }
  if (typeof env.navigator.wakeLock?.request !== 'function') {
    throw new BridgeError('unsupported', 'setKeepScreenOn', '当前浏览器不支持屏幕常亮')
  }
  keepScreenIntent = true
  bindWakeLockVisibility(env)
  await screenLock?.release().catch(() => undefined)
  screenLock = await env.navigator.wakeLock.request('screen')
  return {}
}

/** adjustPosition：契约的 bottom 单位是 dp（≈ CSS px，容器已按 density 换算），PWA 直接落到 body 的 padding-bottom */
function adjustPosition(params: Params, env: WebEnv): Result {
  const raw = Number(params.bottom)
  const bottom = Number.isFinite(raw) && raw > 0 ? raw : 0
  const px = Math.round(bottom)
  env.document.body.style.paddingBottom = px > 0 ? `${px}px` : ''
  return {}
}

/** getStorageInfo：键名去前缀、字节为单位（契约 §getStorageInfo） */
async function storageInfo(env: WebEnv): Promise<Result> {
  const scope = requireScope(env, 'getStorageInfo')
  // 契约：limitSize 是配额字节，默认 5242880（壳里固定）；不要拿 origin 真实配额冒充
  const limitSize = 5 * 1024 * 1024
  const keys: string[] = []
  let currentSize = 0
  try {
    for (let index = 0; index < env.window.localStorage.length; index += 1) {
      const full = env.window.localStorage.key(index)
      if (!full?.startsWith(scope)) continue
      const key = full.slice(scope.length)
      // 应用函数存储（appfn:）与页面存储不是同一份，不在 getStorageInfo 里混报
      if (key.startsWith('appfn:')) continue
      keys.push(key)
      currentSize += bytes(full) + bytes(env.window.localStorage.getItem(full) ?? '')
    }
  } catch {
    // localStorage 被禁用（隐私模式等）时只回能力估算值
  }
  return { keys, currentSize, limitSize }
}

/* ---------------------------- 应用函数（原子能力） ---------------------------- */

interface FieldSpec {
  name: string
  type: string
  required?: boolean
  nullable?: boolean
}

interface FunctionSpec {
  hostCapabilities: string[]
  allowedHosts: string[]
  timeoutMs: number
  parameters: FieldSpec[]
}

interface NamedType {
  properties?: FieldSpec[]
}

interface AppFunctionRuntime {
  supported: boolean
  methods: Record<string, string>
  handlers: Record<string, (args: unknown, ctx: unknown) => unknown>
  specs: Record<string, FunctionSpec>
  types: Record<string, NamedType>
}

const EMPTY_SPEC: FunctionSpec = { hostCapabilities: [], allowedHosts: [], timeoutMs: 8000, parameters: [] }

let appFunctionsModule: Promise<AppFunctionRuntime> | null = null

/** 工程是否声明了 appFunctions：vite 插件在构建期用 define 注入，供 canIUse 同步判定 */
const HAS_APP_FUNCTIONS = typeof __PORTABLE_APP_FUNCTIONS__ === 'boolean' ? __PORTABLE_APP_FUNCTIONS__ : false

/**
 * 工程是否声明了 appFunctions（构建期注入）。
 * 注意：`canIUse('functions.invoke')` 用它回答「这个工程现在能不能真调」，接口是否存在另算（available 恒 true）。
 */
export function hasAppFunctions(): boolean {
  return HAS_APP_FUNCTIONS
}

function loadAppFunctions(): Promise<AppFunctionRuntime> {
  appFunctionsModule ??= import('virtual:app-functions').then((mod) => ({
    supported: mod.supported === true,
    methods: (mod.methods ?? {}) as Record<string, string>,
    handlers: (mod.handlers ?? {}) as Record<string, (args: unknown, ctx: unknown) => unknown>,
    specs: (mod.specs ?? {}) as Record<string, FunctionSpec>,
    types: (mod.types ?? {}) as Record<string, NamedType>,
  }))
  return appFunctionsModule
}

/** ctx.fail：以业务错误结束本次调用（壳里是抛出，不会返回） */
class AppFunctionFailure {
  constructor(
    readonly code: number,
    readonly message: string,
  ) {}
}

/** 按契约 §4 校验入参：必填 / 类型 / 未知字段 / 嵌套层数 / 数组上限，不合规返回 -2 */
function validateValue(value: unknown, type: string, types: Record<string, NamedType>, depth: number): string | null {
  if (type.endsWith('[]')) {
    if (!Array.isArray(value)) return `类型应为 ${type}`
    if (value.length > 1000) return '数组最多 1000 项'
    for (const item of value) {
      const error = validateValue(item, type.slice(0, -2), types, depth)
      if (error) return error
    }
    return null
  }
  if (type === 'string') return typeof value === 'string' ? null : '类型应为 string'
  if (type === 'boolean') return typeof value === 'boolean' ? null : '类型应为 boolean'
  if (type === 'int' || type === 'long') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return `类型应为 ${type}`
    if (type === 'int' && (value < -2147483648 || value > 2147483647)) return '超出 int 范围'
    if (type === 'long' && Math.abs(value) > Number.MAX_SAFE_INTEGER) return '超出 long 范围'
    return null
  }
  if (type === 'double') return typeof value === 'number' && Number.isFinite(value) ? null : '类型应为 double'
  const named = types[type]
  if (!named) return `未知类型：${type}`
  return validateObject(value, named.properties ?? [], types, depth + 1)
}

function validateObject(value: unknown, fields: FieldSpec[], types: Record<string, NamedType>, depth: number): string | null {
  if (depth > 6) return '参数嵌套超过 6 层'
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '应为对象'
  const record = value as Record<string, unknown>
  const known = new Set(fields.map((field) => field.name))
  for (const key of Object.keys(record)) {
    if (!known.has(key)) return `未知字段：${key}`
  }
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(record, field.name)) {
      if (field.required !== false) return `${field.name} 必填`
      continue
    }
    const raw = record[field.name]
    if (raw === null) {
      if (field.nullable === true) continue
      return `${field.name} 不能为 null`
    }
    const error = validateValue(raw, field.type, types, depth)
    if (error) return `${field.name} ${error}`
  }
  return null
}

/** 同 App 调用串行（契约 §4）：模块级 Promise 链，避免并发读改写丢更新 */
let appFunctionQueue: Promise<unknown> = Promise.resolve()

function enqueueAppFunction(task: () => Promise<Result>): Promise<Result> {
  const run = appFunctionQueue.then(task, task)
  appFunctionQueue = run.then(() => undefined, () => undefined)
  return run
}

/** 配额（契约 §4）：最多 1024 键、单值 ≤256 KiB（set 时校验）、总量 ≤5 MiB */
const APP_FUNCTION_QUOTA = { keys: 1024, total: 5 * 1024 * 1024 }

function quotaError(storage: Storage, prefix: string, staged: Map<string, string | null>): string | null {
  let keys = 0
  let total = 0
  for (let index = 0; index < storage.length; index += 1) {
    const full = storage.key(index)
    if (!full?.startsWith(prefix)) continue
    keys += 1
    total += bytes(full) + bytes(storage.getItem(full) ?? '')
  }
  for (const [key, raw] of staged) {
    const full = prefix + key
    const current = storage.getItem(full)
    if (raw === null) {
      if (current !== null) {
        keys -= 1
        total -= bytes(full) + bytes(current)
      }
    } else if (current === null) {
      keys += 1
      total += bytes(full) + bytes(raw)
    } else {
      total += bytes(raw) - bytes(current)
    }
  }
  if (keys > APP_FUNCTION_QUOTA.keys) return '存储键超过 1024 上限'
  if (total > APP_FUNCTION_QUOTA.total) return '存储总量超过 5 MiB'
  return null
}

function assertHostCapability(spec: FunctionSpec, capability: string): void {
  if (!spec.hostCapabilities.includes(capability)) {
    throw new Error(`函数未声明宿主能力 ${capability}`)
  }
}

/** ctx.fetch：https + 域名白名单 + 方法/请求体限制（契约 §5） */
function assertAllowedUrl(url: URL, spec: FunctionSpec): void {
  if (url.protocol !== 'https:') throw new Error('ctx.fetch 只允许 https')
  if (url.username || url.password) throw new Error('ctx.fetch 不能带用户名密码')
  const allowed = spec.allowedHosts
  if (allowed.length && !allowed.some((host) => url.hostname === host || (host.startsWith('*.') && url.hostname.endsWith(host.slice(1))))) {
    throw new Error(`域名不在白名单：${url.hostname}`)
  }
}

function buildFetch(env: WebEnv, spec: FunctionSpec): (input: string, init?: Record<string, unknown>) => Promise<Result> {
  let count = 0
  return async (input, init = {}) => {
    assertHostCapability(spec, 'net.fetch')
    count += 1
    if (count > 16) throw new Error('单次调用最多 16 个请求')
    let url: URL
    try {
      url = new URL(String(input), env.window.location.href)
    } catch {
      throw new Error('invalid url')
    }
    assertAllowedUrl(url, spec)
    const method = String(init.method ?? 'GET').toUpperCase()
    if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(method)) throw new Error(`不支持的方法：${method}`)
    const headers: Record<string, string> = { ...((init.headers as Record<string, string>) ?? {}) }
    let body = init.body
    if (body && typeof body === 'object') {
      body = JSON.stringify(body)
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'
    }
    if ((method === 'GET' || method === 'HEAD') && body != null) throw new Error(`${method} 不能带请求体`)
    const send = env.window.fetch?.bind(env.window) ?? fetch
    // 浏览器里 redirect:'manual' 返回 opaqueredirect（status 0、Location 读不到），无法逐跳复检。
    // 与其假装跟随，不如明确拒绝：PWA 侧不跟随任何重定向，业务请直接请求最终地址。
    const response = await send(url.href, {
      method,
      headers,
      body: body as BodyInit | undefined,
      credentials: 'omit',
      redirect: 'manual',
    })
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new Error('PWA 侧不跟随重定向（无法校验跳转目标），请直接请求最终地址')
    }
    const text = await response.text()
    if (bytes(text) > 256 * 1024) throw new Error('响应体超过 256 KiB')
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      url: response.url || url.href,
      headers: Object.fromEntries(response.headers.entries()),
      text: async () => text,
      json: async () => JSON.parse(text),
    }
  }
}

/**
 * 页面内执行 handlers.js：与壳同一份业务脚本，但 ctx 是**降级实现**——
 * 有 storage（事务式）/ fetch（https + 白名单）/ fail / requestId，没有壳的隐私协议与权限模型。
 * 返回码对齐契约：0 成功（message 'OK'）、-2 参数不合法、-3 超时、20003 执行失败、
 * 20004 函数不存在或 App 未声明原子能力；业务错误码由 ctx.fail 决定。
 */
async function invokeAppFunction(params: Params, env: WebEnv): Promise<Result> {
  const startedAt = performance.now()
  const functionId = str(params.functionId).trim()
  const args = params.arguments
  if (!functionId || !args || typeof args !== 'object' || Array.isArray(args)) {
    throw new BridgeError('unknown', 'functions.invoke', '参数不合法：functionId 与 arguments 必填')
  }
  if (!HAS_APP_FUNCTIONS) {
    return { success: false, code: 20004, message: '应用未声明原子能力', data: null }
  }
  let deadline = startedAt + EMPTY_SPEC.timeoutMs
  let active = true
  let timer: number | undefined
  const timeoutError = () => new BridgeError('timeout', 'functions.invoke', '执行超时')
  const assertActive = () => {
    if (!active || performance.now() >= deadline) throw timeoutError()
  }
  let rejectTimeout!: (error: BridgeError) => void
  const timeout = new Promise<never>((_, reject) => { rejectTimeout = reject })
  const armTimeout = () => {
    if (timer !== undefined) env.window.clearTimeout(timer)
    assertActive()
    timer = env.window.setTimeout(() => {
      active = false
      rejectTimeout(timeoutError())
    }, deadline - performance.now())
  }
  try {
    // 懒加载也受默认上限约束；拿到契约后仍从调用入口起算，不重新给一份时限。
    armTimeout()
    const runtime = await Promise.race([loadAppFunctions().catch(() => null), timeout])
    if (!runtime?.supported) {
      return { success: false, code: 20004, message: '应用未声明原子能力', data: null }
    }
    const handler = runtime.handlers[runtime.methods[functionId] ?? functionId]
    if (typeof handler !== 'function') {
      return { success: false, code: 20004, message: `函数不存在：${functionId}`, data: null }
    }
    const spec = runtime.specs[functionId] ?? EMPTY_SPEC
    deadline = startedAt + Math.min(Math.max(spec.timeoutMs || 8000, 100), 8000)
    armTimeout()
    // 契约 §4：入参严格校验（必填 / 类型 / 未知字段 / 嵌套层数），不合规返回 -2 且不进 handler
    const invalid = validateObject(args, spec.parameters, runtime.types, 0)
    if (invalid) return { success: false, code: -2, message: `参数不合法：${invalid}`, data: null }
    if (bytes(JSON.stringify(args)) > APP_FUNCTION_PAYLOAD_LIMIT) {
      return { success: false, code: -2, message: '参数不合法：入参超过 256 KiB', data: null }
    }
    // 执行 + 提交仍串行；排队时也按总时限返回 -3，过期队列项不得再进 handler。
    const run = enqueueAppFunction(() => Promise.race([
      runAppFunction(args, env, handler, spec, assertActive), timeout,
    ]))
    return await Promise.race([run, timeout])
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'timeout') {
      return { success: false, code: -3, message: error.message, data: null }
    }
    throw error
  } finally {
    active = false
    if (timer !== undefined) env.window.clearTimeout(timer)
  }
}

const APP_FUNCTION_PAYLOAD_LIMIT = 256 * 1024

async function runAppFunction(
  args: unknown, env: WebEnv, handler: (args: unknown, ctx: unknown) => unknown,
  spec: FunctionSpec, assertActive: () => void,
): Promise<Result> {
  const prefix = `${requireScope(env, 'functions.invoke')}appfn:`
  const storage = env.window.localStorage
  // 事务：本调用内的写入先暂存，成功才整体提交；失败 / 超时 / ctx.fail 全部撤销
  const staged = new Map<string, string | null>()
  const read = (key: string): unknown => {
    const raw = staged.has(key) ? staged.get(key) : storage.getItem(prefix + key)
    return raw == null ? null : JSON.parse(raw)
  }
  const assertKey = (key: unknown): string => {
    const name = str(key)
    if (!name || name.length > 128) throw new Error('存储键需为 1–128 字符')
    return name
  }
  const ctx = {
    requestId: uniqueId(),
    storage: {
      get: async (key: unknown) => {
        assertActive()
        assertHostCapability(spec, 'storage.read')
        return read(assertKey(key))
      },
      set: async (key: unknown, value: unknown) => {
        assertActive()
        assertHostCapability(spec, 'storage.write')
        const raw = JSON.stringify(value)
        if (typeof raw !== 'string') throw new Error('存储值必须可 JSON 序列化')
        if (bytes(raw) > 256 * 1024) throw new Error('单个存储值不能超过 256 KiB')
        staged.set(assertKey(key), raw)
      },
      remove: async (key: unknown) => {
        assertActive()
        assertHostCapability(spec, 'storage.write')
        staged.set(assertKey(key), null)
      },
    },
    fetch: buildFetch(env, spec),
    fail: (code: number, message: string): never => {
      throw new AppFunctionFailure(Number(code) || -1, String(message ?? '操作失败'))
    },
  }
  try {
    assertActive()
    const data = await handler(args, ctx)
    assertActive()
    if (data === undefined) {
      return { success: false, code: 20003, message: '函数未返回结果（返回值不能是 undefined）', data: null }
    }
    // 出参 schema 校验由壳做；PWA 侧只做「可 JSON 序列化 + ≤256 KiB」这一层，再整体提交
    const payload = JSON.parse(JSON.stringify(data ?? null))
    if (bytes(JSON.stringify(payload)) > APP_FUNCTION_PAYLOAD_LIMIT) {
      return { success: false, code: 20003, message: '出参超过 256 KiB', data: null }
    }
    const overQuota = quotaError(storage, prefix, staged)
    if (overQuota) return { success: false, code: 20003, message: overQuota, data: null }
    // 提交要原子：先记原值，中途失败（配额/隐私模式/中断）回滚已写键，避免半套写入
    const before = new Map<string, string | null>()
    for (const key of staged.keys()) before.set(key, storage.getItem(prefix + key))
    try {
      for (const [key, raw] of staged) {
        assertActive()
        if (raw === null) storage.removeItem(prefix + key)
        else storage.setItem(prefix + key, raw)
      }
      assertActive()
    } catch (error) {
      for (const [key, raw] of before) {
        try {
          if (raw === null) storage.removeItem(prefix + key)
          else storage.setItem(prefix + key, raw)
        } catch {
          // 回滚本身失败时保持原始错误，已在可观测范围内
        }
      }
      throw error
    }
    return { success: true, code: 0, message: 'OK', data: payload }
  } catch (error) {
    if (error instanceof BridgeError) {
      if (error.code !== 'timeout') throw error
      return { success: false, code: -3, message: error.message, data: null }
    }
    if (error instanceof AppFunctionFailure) return { success: false, code: error.code, message: error.message, data: null }
    return { success: false, code: 20003, message: error instanceof Error ? error.message : '函数执行失败', data: null }
  }
}

/* --------------------------------- 能力表 --------------------------------- */

/**
 * 可移植能力名（权威列表，`PORTABLE` 的键由它约束）：
 * `browser-capabilities.json` 的 supported 必须等于 `browser.ts` 的 BUILTIN_NAMES ∪ 本文件 PORTABLE_NAMES。
 * 构建期 `checkPwaCapabilities` 校验双向差集、两表不重名，不一致直接失败。
 * 新增一项能力 = 本数组加名字 + PORTABLE 加实现 + supported 加同名键（门禁会校验三者一致）。
 */
export const PORTABLE_NAMES = [
  'functions.invoke',
  'getSystemInfo',
  'getAppBaseInfo',
  'getSafeArea',
  'showToast',
  'hideToast',
  'showLoading',
  'hideLoading',
  'showModal',
  'showActionSheet',
  'vibrateShort',
  'vibrateLong',
  'haptic',
  'setKeepScreenOn',
  'adjustPosition',
  'getStorageInfo',
  'previewImage',
  'saveImageToPhotosAlbum',
  'openLocation',
  'openUrl',
  'makePhoneCall',
] as const

type PortableName = (typeof PORTABLE_NAMES)[number]

export const PORTABLE: Record<PortableName, PortableAdapter> = {
  'functions.invoke': {
    // 接口本身存在：available 恒 true；工程未声明 appFunctions 时由 invoke 回 code 20004
    class: 'degradable',
    available: () => true,
    invoke: (params, env) => invokeAppFunction(params, env),
  },
  getSystemInfo: { class: 'degradable', available: () => true, invoke: (_params, env) => ({ ...systemInfo(env) }) },
  getAppBaseInfo: { class: 'degradable', available: () => true, invoke: (_params, env) => ({ ...appBaseInfo(env) }) },
  getSafeArea: { class: 'web', available: () => true, invoke: (_params, env) => ({ ...readSafeArea(env) }) },
  showToast: { class: 'degradable', available: () => true, invoke: (params, env) => showToast(params, env) },
  hideToast: {
    class: 'degradable',
    available: () => true,
    invoke: (_params, env) => {
      removeOverlay(env, 'toast')
      return {}
    },
  },
  showLoading: { class: 'degradable', available: () => true, invoke: (params, env) => showLoading(params, env) },
  hideLoading: {
    class: 'degradable',
    available: () => true,
    invoke: (_params, env) => {
      removeOverlay(env, 'loading')
      return {}
    },
  },
  showModal: { class: 'degradable', available: () => true, invoke: (params, env) => showModal(params, env) },
  showActionSheet: { class: 'degradable', available: () => true, invoke: (params, env) => showActionSheet(params, env) },
  vibrateShort: {
    class: 'web',
    available: (env) => typeof env.navigator.vibrate === 'function',
    invoke: (params, env) => {
      vibrate(env, vibrationDuration(SHORT_VIBRATION_MS, params.type, 'medium'))
      return {}
    },
  },
  vibrateLong: {
    class: 'web',
    available: (env) => typeof env.navigator.vibrate === 'function',
    invoke: (_params, env) => {
      vibrate(env, 400)
      return {}
    },
  },
  haptic: {
    class: 'web',
    available: (env) => typeof env.navigator.vibrate === 'function',
    invoke: (params, env) => {
      vibrate(env, vibrationDuration(HAPTIC_MS, params.type, 'light'))
      return {}
    },
  },
  setKeepScreenOn: {
    // 关灯是本地行为，不依赖 Wake Lock：available 恒真，不支持时在 invoke 里报 unsupported
    class: 'degradable',
    available: () => true,
    invoke: (params, env) => setKeepScreenOn(params, env),
  },
  adjustPosition: { class: 'degradable', available: () => true, invoke: (params, env) => adjustPosition(params, env) },
  getStorageInfo: { class: 'web', available: () => true, invoke: (_params, env) => storageInfo(env) },
  previewImage: { class: 'degradable', available: () => true, invoke: (params, env) => previewImage(params, env) },
  saveImageToPhotosAlbum: {
    class: 'degradable',
    available: (env) => typeof env.window.fetch === 'function',
    invoke: (params, env) => saveImage(params, env),
  },
  openLocation: {
    class: 'degradable',
    available: () => true,
    invoke: (params, env) => openLocation(params, env),
  },
  openUrl: {
    class: 'web',
    available: () => true,
    invoke: (params, env) => openExternal(env, params.url),
  },
  makePhoneCall: {
    class: 'web',
    available: () => true,
    invoke: (params, env) => makePhoneCall(params, env),
  },
}

export function portableAdapter(api: string): PortableAdapter | undefined {
  return (PORTABLE as Record<string, PortableAdapter>)[api]
}
