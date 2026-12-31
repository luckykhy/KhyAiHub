import type { DeviceOS, DeviceType } from './types'

export const OS_LABELS: Record<DeviceOS, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  chromeos: 'ChromeOS',
  android: 'Android',
  ios: 'iOS',
  ipados: 'iPadOS',
  harmonyos: 'HarmonyOS',
  unknown: '',
}

export function osLabel(os?: string | null): string {
  if (!os) return ''
  return OS_LABELS[os as DeviceOS] ?? ''
}

/** 从 UA / platform / 触摸点数识别当前设备的操作系统 */
export function detectDeviceOS(uaInput?: string, platformInput?: string, touchPoints?: number): DeviceOS {
  const ua = uaInput ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  const platform = platformInput ?? (typeof navigator !== 'undefined' ? navigator.platform ?? '' : '')
  const touch = touchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0)
  if (/HarmonyOS|OpenHarmony/i.test(ua)) return 'harmonyos'
  if (/iPad/i.test(ua) || (platform === 'MacIntel' && touch > 1)) return 'ipados'
  if (/iPhone|iPod/i.test(ua)) return 'ios'
  if (/Android/i.test(ua)) return 'android'
  if (/CrOS/i.test(ua)) return 'chromeos'
  if (/Windows NT|Win64|Win32|Windows/i.test(ua)) return 'windows'
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macos'
  if (/Linux|X11/i.test(ua)) return 'linux'
  return 'unknown'
}

/** 壳内 getSystemInfo 的 system/platform/brand 字符串 → 系统标识 */
export function osFromNativeSystem(
  info: { system?: string; platform?: string; brand?: string } | null | undefined,
): DeviceOS {
  const text = `${info?.system ?? ''} ${info?.platform ?? ''} ${info?.brand ?? ''}`.toLowerCase()
  if (/harmony|鸿蒙/.test(text)) return 'harmonyos'
  if (/ipad/.test(text)) return 'ipados'
  if (/android/.test(text)) return 'android'
  if (/ios|iphone/.test(text)) return 'ios'
  if (/windows/.test(text)) return 'windows'
  if (/mac|darwin/.test(text)) return 'macos'
  if (/linux/.test(text)) return 'linux'
  return 'unknown'
}

/** 按系统推断设备类型；无法判断时返回 null */
export function deviceTypeForOS(os: DeviceOS, ua = ''): DeviceType | null {
  if (os === 'ios') return 'phone'
  if (os === 'ipados') return 'tablet'
  if (os === 'android' || os === 'harmonyos') return /Mobile/i.test(ua) ? 'phone' : 'tablet'
  if (os === 'windows' || os === 'macos' || os === 'linux' || os === 'chromeos') return 'pc'
  return null
}
