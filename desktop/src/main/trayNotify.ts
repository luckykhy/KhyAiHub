// khy-canary: Khy-20261208-TR2-7M4Q9XWK
// trayNotify — 网关看护事件的托盘气泡文案（纯函数，无 electron 依赖，可单测）。
//
// gatewayWatchdog 以 `[gateway-watchdog] {json}` 结构化行记录生命周期。这里只挑
// 用户真正需要知道的两种事件转成气泡：自愈成功（网关曾挂起/死亡并已恢复）与
// 自愈暂停（10 分钟不再尝试，需要人介入）。其余事件不打扰。

export type TrayNotice = { title: string; body: string }

const PREFIX = '[gateway-watchdog] '

export function classifyWatchdogEvent(line: string): TrayNotice | null {
  const text = String(line || '')
  if (!text.startsWith(PREFIX)) return null
  let entry: { event?: unknown; fields?: Record<string, unknown> }
  try {
    entry = JSON.parse(text.slice(PREFIX.length))
  } catch {
    return null
  }
  const event = String(entry?.event || '')
  const fields = entry?.fields || {}
  if (event === 'watchdog.self_heal') {
    const kind = String(fields.kind || '')
    const endpoint = fields.endpoint ? String(fields.endpoint) : ''
    const ok = fields.ok === true
    return {
      title: ok ? 'khy 网关已自动恢复' : 'khy 网关自愈未成功',
      body: ok
        ? `${kind === 'bringup' ? '已重新拉起' : '已重启'}${endpoint ? `（${endpoint}）` : ''}：网关曾无响应，Claude Code 已可继续使用`
        : `尝试${kind === 'bringup' ? '拉起' : '重启'}失败${fields.error ? `：${String(fields.error)}` : ''}，稍后自动重试`,
    }
  }
  if (event === 'watchdog.park') {
    const minutes = Math.round(Number(fields.parkMs || 0) / 60000)
    return {
      title: 'khy 网关自愈已暂停',
      body: `连续自愈仍不可用，暂停 ${minutes || 10} 分钟不再尝试；可点托盘「重启网关」手动恢复`,
    }
  }
  return null
}
