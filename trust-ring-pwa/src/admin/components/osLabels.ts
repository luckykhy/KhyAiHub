const OS_LABELS: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  chromeos: 'ChromeOS',
  android: 'Android',
  ios: 'iOS',
  ipados: 'iPadOS',
  harmonyos: 'HarmonyOS',
}

export function osLabel(os?: string | null): string {
  if (!os) return ''
  return OS_LABELS[os] ?? ''
}
