import { invokeKhyHost, isKhyClientAvailable } from '@/app/trust-ring/khyClientBridge'

export interface HostCapabilities {
  shell: boolean
  permissions: boolean
  sensitiveData: boolean
  deviceLink: boolean
  fileTransfer: boolean
  clipboardSync: boolean
  notificationMirror: boolean
  screenStream: boolean
  desktopMirror: boolean
  localModel: boolean
  systemPet: boolean
  pcRemote: boolean
}

export interface HostPermissionStatus {
  allFiles: boolean
  a11yGranted: boolean
  accessibilityDisconnected: boolean
  overlay: boolean
  notifications: boolean
  notificationListener: boolean
  captureReady: boolean
  batteryIgnoring: boolean
  elevationAvailable: boolean
  elevationMessage: string
}

export interface HostShellResult {
  ok: boolean
  stdout: string
  stderr: string
  exitCode: number
  needsShell: boolean
  elevationRequired: boolean
  message: string
  durationMs: number
}

export interface HostSensitiveKindState {
  enabled: boolean
  permissionGranted: boolean
}

export type SensitiveKind = 'sms' | 'contacts' | 'calls' | 'calendar'

export interface HostDeviceLinkStatus {
  connected: boolean
  authenticated: boolean
  link: string
  auth: string
  lastPongAt: number
  deviceId: string
  detail: string
  error: string
}

export interface HostLinkControlState {
  available: boolean
  enabled: boolean
  running: boolean
  detail: string
}

export interface HostLocalModelState {
  phase: 'checking' | 'needDownload' | 'downloading' | 'ready' | 'running' | 'failed' | 'unsupported'
  running: boolean
  port: number
  url: string
  model: string
  progress: number
  message: string
  downloadedBytes: number
  totalBytes: number
}

export interface HostActionResult {
  ok: boolean
  message: string
}

export const EMPTY_CAPABILITIES: HostCapabilities = {
  shell: false,
  permissions: false,
  sensitiveData: false,
  deviceLink: false,
  fileTransfer: false,
  clipboardSync: false,
  notificationMirror: false,
  screenStream: false,
  desktopMirror: false,
  localModel: false,
  systemPet: false,
  pcRemote: false,
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function boolOf(value: unknown): boolean {
  return value === true
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

async function callHost(method: string, params?: unknown, timeoutMs = 8000): Promise<Record<string, unknown>> {
  return asRecord(await invokeKhyHost(method, params ?? {}, timeoutMs))
}

export function hostBridgeAvailable(): boolean {
  return isKhyClientAvailable()
}

export async function getHostCapabilities(): Promise<HostCapabilities> {
  if (!isKhyClientAvailable()) return EMPTY_CAPABILITIES
  try {
    const raw = await callHost('getCapabilities', {}, 4000)
    const next = { ...EMPTY_CAPABILITIES }
    for (const key of Object.keys(EMPTY_CAPABILITIES) as Array<keyof HostCapabilities>) {
      next[key] = boolOf(raw[key])
    }
    return next
  } catch {
    return EMPTY_CAPABILITIES
  }
}

export async function getHostPermissionStatus(): Promise<HostPermissionStatus | null> {
  if (!isKhyClientAvailable()) return null
  try {
    const raw = await callHost('getPermissionStatus', {}, 7000)
    return {
      allFiles: boolOf(raw.allFiles),
      a11yGranted: boolOf(raw.a11yGranted),
      accessibilityDisconnected: boolOf(raw.accessibilityDisconnected),
      overlay: boolOf(raw.overlay),
      notifications: boolOf(raw.notifications),
      notificationListener: boolOf(raw.notificationListener),
      captureReady: boolOf(raw.captureReady),
      batteryIgnoring: boolOf(raw.batteryIgnoring),
      elevationAvailable: boolOf(raw.elevationAvailable),
      elevationMessage: textOf(raw.elevationMessage),
    }
  } catch {
    return null
  }
}

export async function requestHostPermission(kind: string): Promise<HostActionResult> {
  if (!isKhyClientAvailable()) return { ok: false, message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost('requestPermission', { kind }, 12000)
    return { ok: raw.ok !== false, message: textOf(raw.message) || (raw.ok === false ? '授权未完成' : '已处理') }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '宿主未实现该授权动作' }
  }
}

export async function execHostShell(command: string, options: { cwd?: string; timeoutSeconds?: number } = {}): Promise<HostShellResult> {
  const empty: HostShellResult = {
    ok: false,
    stdout: '',
    stderr: '',
    exitCode: -1,
    needsShell: false,
    elevationRequired: false,
    message: 'Khy 客户端宿主未连接或不支持 Shell',
    durationMs: 0,
  }
  if (!isKhyClientAvailable()) return empty
  try {
    const timeoutSeconds = Math.min(120, Math.max(1, options.timeoutSeconds ?? 30))
    const raw = await callHost(
      'execShell',
      { command, cwd: options.cwd ?? '', timeout: timeoutSeconds },
      timeoutSeconds * 1000 + 5000,
    )
    return {
      ok: raw.ok === true || raw.success === true,
      stdout: textOf(raw.stdout),
      stderr: textOf(raw.stderr),
      exitCode: numOf(raw.exitCode) || (raw.ok === true || raw.success === true ? 0 : -1),
      needsShell: boolOf(raw.needsShell),
      elevationRequired: boolOf(raw.elevationRequired),
      message: textOf(raw.message) || textOf(raw.error),
      durationMs: numOf(raw.durationMs),
    }
  } catch (error) {
    return { ...empty, message: error instanceof Error ? error.message : 'Shell 调用失败' }
  }
}

export async function getHostSensitiveDataState(): Promise<Record<SensitiveKind, HostSensitiveKindState> | null> {
  if (!isKhyClientAvailable()) return null
  try {
    const raw = await callHost('getSensitiveDataState', {}, 7000)
    const parse = (value: unknown): HostSensitiveKindState => {
      const item = asRecord(value)
      return { enabled: boolOf(item.enabled), permissionGranted: boolOf(item.permissionGranted) }
    }
    return {
      sms: parse(raw.sms),
      contacts: parse(raw.contacts),
      calls: parse(raw.calls),
      calendar: parse(raw.calendar),
    }
  } catch {
    return null
  }
}

export async function setHostSensitiveData(kind: SensitiveKind, enabled: boolean): Promise<HostActionResult> {
  if (!isKhyClientAvailable()) return { ok: false, message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost('setSensitiveData', { kind, enabled }, 10000)
    return { ok: raw.ok === true, message: textOf(raw.message) || (raw.ok === true ? '已更新' : '设置失败') }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '宿主未实现敏感数据开关' }
  }
}

export async function queryHostSensitiveData(kind: SensitiveKind, limit = 5): Promise<{ ok: boolean; items: Array<Record<string, unknown>>; message: string }> {
  if (!isKhyClientAvailable()) return { ok: false, items: [], message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost('querySensitiveData', { kind, limit }, 10000)
    const items = Array.isArray(raw.items) ? raw.items.map(asRecord).filter((item) => Object.keys(item).length > 0) : []
    return { ok: raw.ok === true, items, message: textOf(raw.message) }
  } catch (error) {
    return { ok: false, items: [], message: error instanceof Error ? error.message : '读取失败' }
  }
}

export async function clearHostSensitiveCache(): Promise<HostActionResult> {
  if (!isKhyClientAvailable()) return { ok: false, message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost('clearSensitiveCache', {}, 6000)
    return { ok: raw.ok !== false, message: textOf(raw.message) || '已清除' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '清除失败' }
  }
}

export async function getHostDeviceLinkStatus(): Promise<HostDeviceLinkStatus | null> {
  if (!isKhyClientAvailable()) return null
  try {
    const raw = await callHost('getDeviceLinkStatus', {}, 6000)
    return {
      connected: boolOf(raw.connected),
      authenticated: boolOf(raw.authenticated),
      link: textOf(raw.link),
      auth: textOf(raw.auth),
      lastPongAt: numOf(raw.lastPongAt),
      deviceId: textOf(raw.deviceId),
      detail: textOf(raw.detail),
      error: textOf(raw.error),
    }
  } catch {
    return null
  }
}

export async function configureHostDeviceLink(payload: Record<string, unknown>): Promise<HostActionResult> {
  if (!isKhyClientAvailable()) return { ok: false, message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost('configureDeviceLink', payload, 10000)
    return { ok: raw.ok !== false, message: textOf(raw.message) || '已保存到 Khy 客户端' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '配置失败' }
  }
}

export async function setHostDeviceLinkEnabled(enabled: boolean): Promise<HostActionResult> {
  if (!isKhyClientAvailable()) return { ok: false, message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost('setDeviceLinkEnabled', { enabled }, 10000)
    return { ok: raw.ok === true, message: textOf(raw.message) || (raw.ok === true ? '已处理' : '操作失败') }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '操作失败' }
  }
}

export async function openHostPcRemote(link: string): Promise<HostActionResult> {
  if (!isKhyClientAvailable()) return { ok: false, message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost('openPcRemote', { link }, 10000)
    return { ok: raw.ok !== false, message: textOf(raw.message) || '已打开电脑远控' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '宿主未实现电脑远控' }
  }
}

async function getLinkState(method: string): Promise<HostLinkControlState> {
  const empty: HostLinkControlState = { available: false, enabled: false, running: false, detail: '' }
  if (!isKhyClientAvailable()) return empty
  try {
    const raw = await callHost(method, {}, 6000)
    return {
      available: boolOf(raw.available) || raw.available === undefined,
      enabled: boolOf(raw.enabled),
      running: boolOf(raw.running),
      detail: textOf(raw.detail) || textOf(raw.message),
    }
  } catch {
    return empty
  }
}

export const getHostClipboardSync = () => getLinkState('getClipboardSyncState')
export const getHostNotificationMirror = () => getLinkState('getNotificationMirrorState')
export const getHostScreenStream = () => getLinkState('getScreenStreamState')
export const getHostDesktopMirror = () => getLinkState('getDesktopMirrorState')

export async function setHostClipboardSync(enabled: boolean): Promise<HostActionResult> {
  return callToggle('setClipboardSync', { enabled })
}

export async function setHostNotificationMirror(enabled: boolean): Promise<HostActionResult> {
  return callToggle('setNotificationMirror', { enabled })
}

export async function startHostScreenStream(): Promise<HostActionResult> {
  return callToggle('startScreenStream', { fps: 10, maxWidth: 720 })
}

export async function stopHostScreenStream(): Promise<HostActionResult> {
  return callToggle('stopScreenStream', {})
}

export async function startHostDesktopMirror(allowControl: boolean): Promise<HostActionResult> {
  return callToggle('startDesktopMirror', { allowControl })
}

export async function stopHostDesktopMirror(): Promise<HostActionResult> {
  return callToggle('stopDesktopMirror', {})
}

async function callToggle(method: string, params: Record<string, unknown>): Promise<HostActionResult> {
  if (!isKhyClientAvailable()) return { ok: false, message: 'Khy 客户端宿主未连接' }
  try {
    const raw = await callHost(method, params, 12000)
    return { ok: raw.ok !== false, message: textOf(raw.message) || (raw.ok === false ? '操作未完成' : '已处理') }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '宿主未实现该操作' }
  }
}

export async function transferHostFileToPc(): Promise<HostActionResult> {
  return callToggle('sendFileToPc', {})
}

export async function getHostLocalModelState(): Promise<HostLocalModelState | null> {
  if (!isKhyClientAvailable()) return null
  try {
    const raw = await callHost('getLocalModelState', {}, 6000)
    const phase = textOf(raw.phase)
    const allowed: HostLocalModelState['phase'][] = ['checking', 'needDownload', 'downloading', 'ready', 'running', 'failed', 'unsupported']
    return {
      phase: allowed.includes(phase as HostLocalModelState['phase']) ? (phase as HostLocalModelState['phase']) : 'checking',
      running: boolOf(raw.running),
      port: numOf(raw.port),
      url: textOf(raw.url),
      model: textOf(raw.model),
      progress: numOf(raw.progress),
      message: textOf(raw.message),
      downloadedBytes: numOf(raw.downloadedBytes),
      totalBytes: numOf(raw.totalBytes),
    }
  } catch {
    return null
  }
}

export async function startHostLocalModel(): Promise<HostActionResult> {
  return callToggle('startLocalModel', {})
}

export async function stopHostLocalModel(): Promise<HostActionResult> {
  return callToggle('stopLocalModel', {})
}

export async function downloadHostLocalModel(useCnMirror: boolean): Promise<HostActionResult> {
  return callToggle('downloadLocalModel', { useCnMirror })
}

export async function deleteHostLocalModel(): Promise<HostActionResult> {
  return callToggle('deleteLocalModel', {})
}

export async function getHostSystemPetState(): Promise<HostLinkControlState> {
  return getLinkState('getSystemPetState')
}

export async function setHostSystemPet(enabled: boolean): Promise<HostActionResult> {
  return callToggle('setSystemPet', { enabled })
}
