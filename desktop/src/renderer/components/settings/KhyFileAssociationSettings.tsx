// 「KhyOS Desktop 文件关联」设置页：.json/.yaml/.yml/.toml 的本机「打开方式」注册状态 + 注册/注销。
import { useCallback, useEffect, useRef, useState } from 'react'
import { useDispatch } from 'react-redux'
import { addToast } from '../../state/toastSlice'
import { SettingSection, GHOST_BUTTON, PRIMARY_BUTTON, DANGER_BUTTON } from './fields'
import { errText } from '../../utils/errText'
import { APP_BRAND_NAME } from '../../../shared/brand'

type Status = { exts?: string[]; registered?: boolean; defaultFor?: Record<string, boolean>; platform?: string; reason?: string }
type Snapshot = { ok: boolean; status?: Status; error?: string }
type ActionResult = Snapshot & { reason?: string; output?: string }

type Api = {
  khyFileAssocStatus: () => Promise<Snapshot>
  khyFileAssocRegister: () => Promise<ActionResult>
  khyFileAssocUnregister: () => Promise<ActionResult>
}

function api(): Api | null {
  return ((window as unknown) as { __KHYOS__?: Api }).__KHYOS__ || null
}

export function KhyFileAssociationSettings() {
  const dispatch = useDispatch()
  const [snapshot, setSnapshot] = useState<Snapshot>({ ok: false })
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  const notify = useCallback((msg: string, type: 'info' | 'success' | 'error' = 'info') => dispatch(addToast({ type, title: msg })), [dispatch])

  const pull = useCallback(async () => {
    const a = api()
    if (!a) { if (alive.current) setSnapshot({ ok: false, error: 'preload 未注入 __KHYOS__' }); return }
    try { const s = await a.khyFileAssocStatus(); if (alive.current) setSnapshot(s) }
    catch (err) { if (alive.current) setSnapshot({ ok: false, error: `状态读取失败：${errText(err)}` }) }
  }, [])

  useEffect(() => { void pull() }, [pull])

  async function apply(action: 'register' | 'unregister') {
    const a = api()
    if (!a) return
    setBusy(true)
    try {
      const r = action === 'register' ? await a.khyFileAssocRegister() : await a.khyFileAssocUnregister()
      if (r.ok) {
        notify(action === 'register' ? '已注册，右键文件即可用 KhyOS 打开' : '关联已移除')
        if (r.status) setSnapshot({ ok: true, status: r.status })
        else await pull()
      } else {
        notify(r.error || `${action === 'register' ? '注册' : '注销'}失败`)
        await pull()
      }
    } catch (err) {
      notify(`${action === 'register' ? '注册' : '注销'}失败：${errText(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const st = snapshot.ok ? snapshot.status : undefined
  const registered = !!st?.registered
  const actionLabel = busy ? `${registered ? '注销' : '注册'}中…` : registered ? '注销' : '注册'

  return (
    <div className="space-y-5">
      <SettingSection title="KhyOS 文件关联">
        <div className="flex items-center justify-between py-4 gap-4">
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-foreground">.json / .yaml / .yml / .toml 打开方式</div>
            <div className="text-xs text-foreground-muted mt-1 leading-relaxed">
              控制本机资源管理器「打开方式」里的 KhyOS Desktop；注册后双击这些文件将用 KhyOS 打开。
            </div>
          </div>
          <span className={`px-2.5 py-1 rounded-lg text-xs font-medium flex-shrink-0 ${registered ? 'bg-success/10 text-success-text' : 'bg-surface-hover text-foreground-muted'}`}>
            {registered ? '已注册' : '未注册'}
          </span>
        </div>
        <div className="py-4 space-y-2.5">
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">覆盖扩展名</span>
            <span className="text-foreground/80 font-mono text-xs">{st?.exts?.join('  ') || '.json .yaml .yml .toml'}</span>
          </div>
        </div>
        <div className="flex items-center gap-3 py-4">
          <button onClick={() => void apply(registered ? 'unregister' : 'register')} disabled={busy} className={registered ? DANGER_BUTTON : PRIMARY_BUTTON}>
            {actionLabel}
          </button>
          <button onClick={() => void pull()} disabled={busy} className={GHOST_BUTTON}>刷新状态</button>
        </div>
      </SettingSection>
      {!snapshot.ok && snapshot.error && <p className="text-xs text-destructive leading-relaxed">{snapshot.error}</p>}
      {st?.reason && <p className="text-xs text-warning-text leading-relaxed">{st.reason}</p>}
    </div>
  )
}
