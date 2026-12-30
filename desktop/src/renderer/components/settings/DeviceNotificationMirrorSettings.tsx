// 「通知镜像」设置页（F-06）：手机通知同步到电脑的内存列表 + 已读/清除。
//
// 数据真源是后端 deviceNotificationMirrorService（内存 200 条环形队列），经
// loopback admin 的 /notifications* 暴露；主进程读 runtime 的 adminToken 转发，
// 渲染层只经 preload 方法拿脱敏结果（adminToken 永远不进渲染层）。
// 本轮不做远程回复：页面只有已读/清除，没有输入框与发送动作。
import { useCallback, useEffect, useRef, useState } from 'react'
import { useDispatch } from 'react-redux'
import { addToast } from '../../state/toastSlice'
import { SettingSection, GHOST_BUTTON, PRIMARY_BUTTON, DANGER_BUTTON } from './fields'
import { errText } from '../../utils/errText'

type MirrorItemStatus = 'unread' | 'read' | 'dismissed'

type MirrorNotificationItem = {
  id: string
  key?: string
  deviceId?: string
  packageName?: string
  appName?: string
  title?: string
  body?: string
  timestamp?: number
  status?: MirrorItemStatus
  truncated?: boolean
  receivedAt?: number
}

type MirrorControlAck = {
  ok?: boolean
  matched?: boolean
  action?: string
  keys?: number | null
  at?: number
}

type MirrorSnapshot = {
  ok?: boolean
  status?: string
  notice?: string
  enabled?: boolean
  reported?: boolean
  authorized?: boolean | null
  listenerConnected?: boolean | null
  whitelistCount?: number | null
  blockSensitive?: boolean | null
  blockedCount?: number | null
  seq?: number | null
  replaying?: boolean
  replayNote?: string
  featureEnabled?: boolean
  count?: number
  unread?: number
  notifications?: MirrorNotificationItem[]
  control?: {
    pending?: number
    lastAck?: MirrorControlAck | null
    msgId?: string
    deviceId?: string
    keys?: number
    sent?: boolean
  } | null
  stats?: Record<string, number>
  error?: string
  code?: string
}

type MirrorActionResult = MirrorSnapshot & {
  updated?: number
}

type NotificationMirrorApi = {
  deviceLinkNotifications: (query?: { limit?: number; unread?: boolean }) => Promise<MirrorSnapshot>
  deviceLinkRead: (input?: { id?: string; ids?: string[]; all?: boolean }) => Promise<MirrorActionResult>
  deviceLinkDismiss: (input?: { id?: string; ids?: string[]; all?: boolean }) => Promise<MirrorActionResult>
}

function api(): NotificationMirrorApi | null {
  return ((window as unknown) as { __KHYOS__?: NotificationMirrorApi }).__KHYOS__ || null
}

function statusTag(status: string | undefined): { text: string; cls: string } {
  switch (status) {
    case 'unauthorized':
      return { text: '未授权', cls: 'bg-warning/10 text-warning-text' }
    case 'disabled':
      return { text: '已关闭', cls: 'bg-surface-hover text-foreground-muted' }
    case 'listener_disconnected':
      return { text: '监听未连接', cls: 'bg-warning/10 text-warning-text' }
    case 'replaying':
      return { text: '补发中（延迟可能>1s）', cls: 'bg-warning/10 text-warning-text' }
    case 'empty':
      return { text: '无通知', cls: 'bg-surface-hover text-foreground-muted' }
    case 'ok':
      return { text: '正常', cls: 'bg-success/10 text-success-text' }
    case 'feature_disabled':
      return { text: '电脑端未启用', cls: 'bg-warning/10 text-warning-text' }
    case 'unknown':
      return { text: '未上报', cls: 'bg-surface-hover text-foreground-muted' }
    default:
      return { text: status || '未上报', cls: 'bg-surface-hover text-foreground-muted' }
  }
}

function itemStatusLabel(status: string | undefined): string {
  if (status === 'read') return '已读'
  if (status === 'dismissed') return '已清除'
  return '未读'
}

function formatTime(ts: number | undefined): string {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return '时间未上报'
  try {
    return new Date(n).toLocaleString()
  } catch {
    return '时间未上报'
  }
}

function boolLabel(value: boolean | null | undefined, yes: string, no: string): string {
  if (value === true) return yes
  if (value === false) return no
  return '未上报'
}

export function DeviceNotificationMirrorSettings() {
  const dispatch = useDispatch()
  const [snapshot, setSnapshot] = useState<MirrorSnapshot>({})
  const [busy, setBusy] = useState('')
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const notify = useCallback(
    (title: string, type: 'info' | 'success' | 'error' = 'info') => dispatch(addToast({ type, title })),
    [dispatch],
  )

  const pull = useCallback(async () => {
    const a = api()
    if (!a) {
      if (alive.current) {
        setSnapshot({ ok: false, code: 'preload_unavailable', error: 'preload 未注入 __KHYOS__：请重启应用后重试' })
      }
      return
    }
    try {
      const next = await a.deviceLinkNotifications({ limit: 200 })
      if (alive.current) setSnapshot(next || { ok: false })
    } catch (err) {
      if (alive.current) {
        setSnapshot({ ok: false, code: 'notifications_pull_failed', error: `读取通知镜像失败：${errText(err)}，请重启应用后重试` })
      }
    }
  }, [])

  useEffect(() => {
    void pull()
    // 新通知到达后 1s 内刷新面板；真正的推送路径是手机 → 出向链路 → 内存队列。
    const timer = window.setInterval(() => {
      void pull()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [pull])

  const doAction = useCallback(
    async (key: string, action: 'read' | 'dismiss', input: { id?: string; ids?: string[]; all?: boolean }, okText: string) => {
      const a = api()
      if (!a) return
      setBusy(key)
      try {
        const r = action === 'read' ? await a.deviceLinkRead(input) : await a.deviceLinkDismiss(input)
        if (r && r.ok) {
          const updated = Number(r.updated) || 0
          notify(action === 'dismiss' && r.control && r.control.sent === false
            ? `已清除 ${updated} 条本机记录；手机端取消通知未确认，请检查手机是否在线`
            : `${okText}（${updated} 条）`, 'success')
        } else {
          notify(r?.error || `${okText}失败：请确认电脑端设备链路服务已启动后重试`, 'error')
        }
        await pull()
      } catch (err) {
        notify(`${okText}失败：${errText(err)}`, 'error')
      } finally {
        if (alive.current) setBusy('')
      }
    },
    [notify, pull],
  )

  const status = typeof snapshot.status === 'string' ? snapshot.status : ''
  const tag = statusTag(status)
  const items = Array.isArray(snapshot.notifications) ? snapshot.notifications : []
  const unread = Number.isFinite(Number(snapshot.unread)) ? Number(snapshot.unread) : items.filter((n) => n.status === 'unread').length
  const total = Number.isFinite(Number(snapshot.count)) ? Number(snapshot.count) : items.length
  const loadedOnce = snapshot.ok !== undefined || snapshot.status !== undefined
  const unauthorized = status === 'unauthorized' || snapshot.authorized === false

  return (
    <div className="space-y-5">
      <SettingSection title="通知镜像">
        <div className="flex items-center justify-between py-4 gap-4">
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-foreground">手机通知同步到电脑</div>
            <div className="text-xs text-foreground-muted mt-1 leading-relaxed">
              经电脑端出向链路的 loopback 管理口（127.0.0.1）读取手机镜像来的通知；默认关闭，需在手机端开启「通知镜像」并授予通知使用权。手机上仍保留原通知，电脑端只做只读镜像与已读/清除。
            </div>
          </div>
          <span className={`px-2.5 py-1 rounded-lg text-xs font-medium flex-shrink-0 ${tag.cls}`}>{tag.text}</span>
        </div>

        <div className="py-4 space-y-2.5">
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">手机端镜像开关</span>
            <span className={snapshot.reported !== false && snapshot.enabled === false ? 'text-warning-text' : 'text-foreground/80'}>
              {snapshot.reported === false
                ? '未上报'
                : boolLabel(snapshot.enabled, '已开启', '已关闭')}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">通知使用权</span>
            <span className={snapshot.authorized === false ? 'text-warning-text' : 'text-foreground/80'}>
              {boolLabel(snapshot.authorized, '已授权', '未授权')}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">通知监听服务</span>
            <span className={snapshot.listenerConnected === false ? 'text-warning-text' : 'text-foreground/80'}>
              {boolLabel(snapshot.listenerConnected, '已连接', '未连接')}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">敏感通知屏蔽（验证码/银行）</span>
            <span className="text-foreground/80">
              {boolLabel(snapshot.blockSensitive, '已开启', '未开启')}
              {Number.isFinite(Number(snapshot.blockedCount)) ? ` · 已拦截 ${Number(snapshot.blockedCount)} 条` : ''}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">白名单包名</span>
            <span className="text-foreground/80">
              {Number.isFinite(Number(snapshot.whitelistCount))
                ? `${Number(snapshot.whitelistCount)} 个${Number(snapshot.whitelistCount) === 0 ? '（空 = 不限制）' : ''}`
                : '未上报'}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">已接收 / 未读</span>
            <span className="text-foreground/80 font-mono text-xs">{total} 条 / {unread} 条未读</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 py-4">
          <button onClick={() => void pull()} disabled={!!busy} className={GHOST_BUTTON}>
            刷新通知镜像
          </button>
          <button
            onClick={() => void doAction('read:all', 'read', { all: true }, '已全部标记已读')}
            disabled={!!busy || unread === 0}
            className={PRIMARY_BUTTON}
          >
            全部标记已读
          </button>
          <button
            onClick={() => void doAction('dismiss:all', 'dismiss', { all: true }, '已全部清除')}
            disabled={!!busy || total === 0}
            className={DANGER_BUTTON}
          >
            全部清除
          </button>
        </div>
      </SettingSection>

      {!snapshot.ok && snapshot.error && (
        <div className="bg-card border border-destructive/30 rounded-xl p-4">
          <p className="text-sm text-destructive">{snapshot.error}</p>
          <p className="text-xs text-foreground-muted mt-1">
            下一步：运行 khy server start 启动电脑端设备链路服务（默认自启），确认手机已连接后点「刷新通知镜像」。
          </p>
        </div>
      )}

      {snapshot.notice && status !== 'ok' && (
        <div className={`rounded-xl border p-4 text-sm ${unauthorized ? 'border-warning/30 bg-warning/5 text-warning-text' : 'border-card-border bg-card text-foreground/80'}`}>
          {snapshot.notice}
        </div>
      )}

      <SettingSection title={`最近通知${items.length > 0 ? `（${items.length}）` : ''}`}>
        {items.length === 0 ? (
          <div className="py-6 text-sm text-foreground-muted leading-relaxed">
            {!loadedOnce
              ? '读取通知镜像状态…'
              : status === 'unauthorized'
                ? '未授权：手机端尚未授予通知使用权。请在手机「设置 → 通知使用权」中允许 Khy OS 读取通知，再开启「通知镜像」开关。'
                : status === 'disabled'
                  ? '通知镜像已关闭：在手机端打开「通知镜像」开关后新通知才会镜像到电脑。'
                  : status === 'listener_disconnected'
                    ? '通知监听未连接：请重新打开手机端应用，或检查系统「通知使用权」是否仍授予 Khy OS。'
                    : status === 'empty'
                      ? '已授权且镜像开启，当前没有通知。'
                      : status === 'unknown'
                        ? '尚未收到手机端状态：请确认手机已连接并打开手机端「通知镜像」开关。'
                        : status === 'feature_disabled'
                          ? '电脑端未启用通知镜像：请设置 KHY_DEVICE_LINK_NOTIFICATIONS=1 并重启电脑端服务。'
                          : '当前没有可显示的通知。'}
          </div>
        ) : (
          <div className="divide-y divide-card-border">
            {items.map((item) => {
              const isUnread = item.status !== 'read' && item.status !== 'dismissed'
              const shortId = String(item.id || '').slice(0, 12) || '未知'
              const readBusy = busy === `read:${item.id}`
              const dismissBusy = busy === `dismiss:${item.id}`
              return (
                <div key={`${item.deviceId || ''}:${item.id}`} className="py-4 space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-foreground truncate" title={item.title || item.id}>
                        {item.title || '（无标题）'}
                      </div>
                      <div className="text-xs text-foreground-muted mt-0.5">
                        {item.appName || item.packageName || '未知应用'}
                        {item.packageName && item.appName ? ` · ${item.packageName}` : ''}
                        {' · '}
                        {formatTime(item.timestamp)}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded text-[11px] font-medium flex-shrink-0 ${isUnread ? 'bg-brand/10 text-brand' : 'bg-surface-hover text-foreground-muted'}`}>
                      {itemStatusLabel(item.status)}
                    </span>
                  </div>
                  {item.body && (
                    <p className="text-xs text-foreground/80 leading-relaxed whitespace-pre-wrap break-words">
                      {item.body}
                      {item.truncated ? ' …（已按上限裁剪）' : ''}
                    </p>
                  )}
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => void doAction(`read:${item.id}`, 'read', { id: item.id }, '已标记已读')}
                      disabled={!!busy || !isUnread}
                      className={GHOST_BUTTON}
                    >
                      {readBusy ? '标记已读…' : '标记已读'}
                    </button>
                    <button
                      onClick={() => void doAction(`dismiss:${item.id}`, 'dismiss', { id: item.id }, '已清除通知')}
                      disabled={!!busy || item.status === 'dismissed'}
                      className={DANGER_BUTTON}
                    >
                      {dismissBusy ? '清除通知…' : '清除（同步手机）'}
                    </button>
                    <span className="text-[11px] text-foreground-muted font-mono truncate">{shortId}</span>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </SettingSection>

      {snapshot.replaying && snapshot.replayNote && (
        <p className="text-xs text-warning-text leading-relaxed px-1">{snapshot.replayNote}</p>
      )}
    </div>
  )
}
