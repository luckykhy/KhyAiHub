// 「文件关联」设置页：.md 的本机「打开方式」注册状态 + 注册/注销。
//
// 三段式同 WebRemoteControlPanel：api() 取通道 / pull() 回拉状态 / toggle() 做动作后
// 再 pull。状态真源是本机注册表（后端实读），不读 settings——settings 里存一份就是
// 第二个真源，会和注册表打架。
//
// 「已注册但双击打不开」必须可见：KhyosMarkdown.exe 找不到 node 时是静默失败
// （异常只写 %TEMP%\KhyosMarkdown.log），这里把 nodeReady 单独一行给出路。
import { useCallback, useEffect, useRef, useState } from 'react'
import { useDispatch } from 'react-redux'
import { addToast } from '../../state/toastSlice'
import { SettingSection, GHOST_BUTTON, PRIMARY_BUTTON, DANGER_BUTTON } from './fields'
import { errText } from '../../utils/errText'
import { APP_BRAND_NAME } from '../../../shared/brand'

// 形状与 src/shared/fileAssociation.ts（main/preload 契约）及后端 getStatus() 对应。
// 渲染层不跨进程 import 那份契约——本目录的既有约定是组件内自带结构类型
// （同 WebRemoteControlPanel 的 RemoteStatus），值真源在后端。
type MdAssociationStatus = {
  platform: string
  supported: boolean
  gate?: boolean
  progId?: string
  exts?: string[]
  toolsDir?: string | null
  registered?: boolean
  defaultFor?: Record<string, boolean>
  nodeReady?: boolean
  reason?: string
}

type MdAssociationSnapshot = { ok: boolean; status?: MdAssociationStatus; error?: string }
type MdAssociationActionResult = MdAssociationSnapshot & { reason?: string; output?: string }

type FileAssociationApi = {
  mdAssocStatus: () => Promise<MdAssociationSnapshot>
  mdAssocRegister: () => Promise<MdAssociationActionResult>
  mdAssocUnregister: () => Promise<MdAssociationActionResult>
}

function api(): FileAssociationApi | null {
  return ((window as unknown) as { __KHYOS__?: FileAssociationApi }).__KHYOS__ || null
}

function statusTag(st: MdAssociationStatus | undefined): { text: string; cls: string } {
  if (!st) return { text: '读取中', cls: 'bg-surface-hover text-foreground-muted' }
  if (!st.supported) return { text: '当前平台不支持', cls: 'bg-warning/10 text-warning-text' }
  if (st.reason) return { text: '不可用', cls: 'bg-warning/10 text-warning-text' }
  return st.registered
    ? { text: '已注册', cls: 'bg-success/10 text-success-text' }
    : { text: '未注册', cls: 'bg-surface-hover text-foreground-muted' }
}

export function FileAssociationSettings() {
  const dispatch = useDispatch()
  const [snapshot, setSnapshot] = useState<MdAssociationSnapshot>({ ok: false })
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const notify = useCallback(
    (msg: string, type: 'info' | 'success' | 'error' = 'info') => dispatch(addToast({ type, title: msg })),
    [dispatch],
  )

  const pull = useCallback(async () => {
    const a = api()
    if (!a) {
      if (alive.current) setSnapshot({ ok: false, error: 'preload 未注入 __KHYOS__，请重启应用' })
      return
    }
    try {
      const s = await a.mdAssocStatus()
      if (alive.current) setSnapshot(s)
    } catch (err) {
      if (alive.current) setSnapshot({ ok: false, error: `状态读取失败：${errText(err)}` })
    }
  }, [])

  useEffect(() => {
    void pull()
  }, [pull])

  async function apply(action: 'register' | 'unregister') {
    const a = api()
    if (!a) return
    setBusy(true)
    try {
      const r = action === 'register' ? await a.mdAssocRegister() : await a.mdAssocUnregister()
      if (r.ok) {
        notify(action === 'register' ? '已注册到系统「打开方式」，右键 .md 即可选择' : '关联已移除')
        if (r.status) setSnapshot({ ok: true, status: r.status })
        else await pull()
      } else {
        // 服务层的消息已含「问题 + 识别码 + 修复」，直接透传，不在这里改写成第二种措辞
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
  const tag = statusTag(st)
  const actionable = !!st?.supported && !!st?.toolsDir
  const extLabels = st?.exts?.length ? st.exts.join('  ') : '—'
  // 忙碌文案跟着当前动作走，不写「处理中…」——规则 2 禁含糊状态词。
  const registered = !!st?.registered
  const actionLabel = busy ? `${registered ? '注销' : '注册'}中…` : registered ? '注销' : '注册'

  return (
    <div className="space-y-5">
      <SettingSection title="文件关联">
        <div className="flex items-center justify-between py-4 gap-4">
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-foreground">.md 打开方式</div>
            <div className="text-xs text-foreground-muted mt-1 leading-relaxed">
              控制本机资源管理器「打开方式」里的 khyosMarkdown；与终端 khy md register、网页设置页读写同一份注册表。
            </div>
          </div>
          <span className={`px-2.5 py-1 rounded-lg text-xs font-medium flex-shrink-0 ${tag.cls}`}>{tag.text}</span>
        </div>

        <div className="py-4 space-y-2.5">
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">覆盖扩展名</span>
            <span className="text-foreground/80 font-mono text-xs">{extLabels}</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">.md 默认打开方式</span>
            <span className="text-foreground/80">
              {st?.defaultFor?.['.md'] ? `${APP_BRAND_NAME} Markdown` : '未指向'}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">双击启动器 node</span>
            <span className={st?.nodeReady === false ? 'text-warning-text' : 'text-foreground/80'}>
              {st?.nodeReady === true ? '可发现' : st?.nodeReady === false ? '未找到' : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-foreground-muted">平台</span>
            <span className="text-foreground/80">{st?.platform || '—'}</span>
          </div>
          <div className="flex items-start justify-between text-sm gap-4">
            <span className="text-foreground-muted flex-shrink-0">拓展目录</span>
            <span className="text-foreground/80 font-mono text-xs break-all text-right">{st?.toolsDir || '—'}</span>
          </div>
        </div>

        <div className="flex items-center gap-3 py-4">
          <button
            onClick={() => void apply(registered ? 'unregister' : 'register')}
            disabled={busy || !actionable}
            className={registered ? DANGER_BUTTON : PRIMARY_BUTTON}
          >
            {actionLabel}
          </button>
          <button onClick={() => void pull()} disabled={busy} className={GHOST_BUTTON}>
            刷新状态
          </button>
        </div>
      </SettingSection>

      {!snapshot.ok && snapshot.error && (
        <p className="text-xs text-destructive leading-relaxed">{snapshot.error}</p>
      )}

      {st?.reason && <p className="text-xs text-warning-text leading-relaxed">{st.reason}</p>}

      {st?.registered && st.nodeReady === false && (
        <div className="bg-card border border-card-border rounded-xl p-4 space-y-2">
          <p className="text-sm text-warning-text">双击 .md 暂时打不开：启动器找不到 node</p>
          <p className="text-xs text-foreground-muted leading-relaxed">
            KhyosMarkdown.exe 只在 fnm 别名目录、Program Files nodejs 和 PATH 三处找 node。
            把 node 目录加进用户 PATH 后重开资源管理器即可；终端里也可用 khy md 文件名 直接打开。
          </p>
        </div>
      )}
    </div>
  )
}
