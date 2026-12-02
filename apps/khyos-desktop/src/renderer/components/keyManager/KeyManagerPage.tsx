// khy-canary: Khy-20261102-285-PFNN80J9
// KeyManagerPage — 密钥与端点中心管理 (DESIGN-ARCH-091 §5.2, P1).
//
// Four tabs: T1 Provider 与密钥 / T2 端点预设 / T3 Agent 应用矩阵（Mode B
// 一键激活）/ T4 健康与审计。Works full-screen in the standalone
// key-manager window (#/key-manager hash) and embedded in the settings
// page providers group.

import { useCallback, useEffect, useState } from 'react'
import {
  khyosApi,
  type Card,
  type MatrixRow,
  type Preset,
  type ProviderView,
  type ProxyState,
  type UpstreamStatus,
  type UpstreamTarget,
  type HealthResult,
  type AuditEntry,
  type EnvOverlayView
} from '../../keyManager/api'
import { Icon, type IconName } from '../ui/Icon'
import { APP_BRAND_NAME } from '../../../shared/brand'
import { invalidateModelCatalog } from '../../utils/useModelCatalog'

type Tab = 'providers' | 'endpoints' | 'agents' | 'health'

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'providers', label: 'Provider 与密钥', icon: 'plugins' },
  { id: 'endpoints', label: '端点预设', icon: 'browser' },
  { id: 'agents', label: 'Agent 应用', icon: 'chat' },
  { id: 'health', label: '健康与审计', icon: 'check' }
]

const P1_APPS: { id: string; label: string }[] = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'qodercli', label: 'Qoder CLI' }
]

const PROTOCOLS = ['openai', 'anthropic', 'openai_responses', 'gemini']

export function KeyManagerPage({
  standalone = false,
  embedded = false
}: {
  standalone?: boolean
  embedded?: boolean
}) {
  const api = khyosApi()
  const [tab, setTab] = useState<Tab>('providers')
  const [reloadTick, setReloadTick] = useState(0)
  // T1 动线状态条跳 T2 时携带的端点预填（DESIGN-ARCH-150 §3.3）
  const [t2Prefill, setT2Prefill] = useState('')
  // 每次成功变更都走 bump（三个 tab 的 onChange 全指向它，调用点都在成功分支之后）。
  // 除了抬 reloadTick 重拉密钥表，还要**失效模型目录**：
  // catalogOptions 是 useModelCatalog 的模块级单例，跨组件重挂也活着——所以在
  // Key Manager 里加了 key、删了 key、停用 key，或改了下游端点之后，聊天页 Composer
  // 的模型下拉毫无变化：新 provider 的模型永远不出现，已下架的仍可被选中（选中后
  // 请求才失败），直到把整个桌面端退出重开。
  //
  // 为什么不改 invalidate 的位置：11 个成功点逐个调 invalidate 太碎，漏一个就复发；
  // 而 bump 是它们唯一的公共出口，且语义正是「密钥集合变了」。代价是 brower 只看不改
  // 也会抬一次 tick——那本来就会重拉密钥表，不增加新的请求。
  const bump = () => {
    setReloadTick((t) => t + 1)
    invalidateModelCatalog()
  }

  if (!api) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-foreground-muted bg-panel">
        密钥管理模块不可用：preload 未就绪，请重启 {APP_BRAND_NAME} 桌面端
      </div>
    )
  }

  return (
    <div className={`flex flex-col bg-panel text-foreground ${standalone ? 'h-full' : 'min-h-0'}`}>
      {standalone && (
        <div className="flex items-center justify-between px-4 h-11 border-b border-border flex-shrink-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold">
            <Icon name="settings" size={14} className="text-foreground-muted" />
            {APP_BRAND_NAME} 密钥与端点管理
          </div>
          <button
            onClick={() => api.closeWindow()}
            className="text-foreground-muted hover:text-foreground leading-none px-2"
            aria-label="关闭窗口"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      <div className="flex flex-1 min-h-0">
        {/* 左侧 Tab 导航 — 仅 standalone 窗口；嵌入态改顶部横向 segmented（DESIGN-ARCH-150 §3.1） */}
        {!embedded && (
          <div className="w-52 border-r border-border py-3 flex-shrink-0 overflow-auto">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`w-full px-4 py-2.5 text-sm text-left flex items-center gap-3 transition-colors ${
                  tab === t.id ? 'bg-selected text-brand font-medium' : 'text-foreground/70 hover:bg-surface-hover'
                }`}
              >
                <Icon name={t.icon} size={13} />
                <span>{t.label}</span>
              </button>
            ))}
          </div>
        )}
        {/* 右侧内容 */}
        <div className="flex-1 overflow-auto p-6">
          {embedded && (
            <div className="flex gap-1 mb-5 bg-input rounded-lg p-1 w-fit">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`px-3 py-1.5 text-xs rounded-md transition-colors ${
                    tab === t.id
                      ? 'bg-card border border-card-border text-brand font-medium'
                      : 'text-foreground/70 hover:text-foreground'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          )}
          {tab === 'providers' && (
            <T1Providers
              api={api}
              tick={reloadTick}
              onChange={bump}
              embedded={embedded}
              onNavigate={(endpointPrefill) => {
                setT2Prefill(endpointPrefill)
                setTab('endpoints')
              }}
            />
          )}
          {tab === 'endpoints' && <T2Endpoints api={api} tick={reloadTick} onChange={bump} embedded={embedded} prefillEndpoint={t2Prefill} />}
          {tab === 'agents' && <T3Agents api={api} tick={reloadTick} onChange={bump} embedded={embedded} />}
          {tab === 'health' && <T4Health api={api} tick={reloadTick} embedded={embedded} />}
        </div>
      </div>
    </div>
  )
}

// ── shared bits ──────────────────────────────────────────────────────────────

function Notice({ kind, children }: { kind: 'ok' | 'err' | 'info'; children: React.ReactNode }) {
  const cls =
    kind === 'ok'
      ? 'border-success/40 text-success bg-success/10'
      : kind === 'err'
        ? 'border-destructive/40 text-destructive bg-destructive/10'
        : 'border-card-border text-foreground/70 bg-input'
  return <div className={`text-xs rounded-lg border px-3 py-2 my-2 ${cls}`}>{children}</div>
}

// ── Upstream service card ────────────────────────────────────────────────────

function UpstreamServiceCard({
  api,
  tick,
  onChange
}: {
  api: NonNullable<ReturnType<typeof khyosApi>>
  tick: number
  onChange: () => void
}) {
  const [status, setStatus] = useState<UpstreamStatus | null>(null)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const load = useCallback(async () => {
    const r = await api.upstreamStatus()
    if (r.ok && r.data) setStatus(r.data)
    else setMsg({ kind: 'err', text: r.error || '上游状态读取失败' })
  }, [api])

  useEffect(() => {
    void load()
  }, [tick, load])

  async function run(action: 'start' | 'stop', target: UpstreamTarget) {
    setBusy(`${action}:${target}`)
    setMsg(null)
    const r = action === 'start'
      ? await api.upstreamStart({ target })
      : await api.upstreamStop({ target })
    setBusy('')
    if (!r.ok) {
      setMsg({ kind: 'err', text: r.error || `${action} ${target} failed` })
      return
    }
    setStatus(r.data?.status || null)
    setMsg({ kind: 'ok', text: action === 'start' ? '上游启动操作完成' : '上游停止操作完成' })
    onChange()
  }

  async function diagnose() {
    setBusy('diagnose')
    setMsg(null)
    const r = await api.upstreamDiagnose()
    setBusy('')
    if (!r.ok || !r.data) {
      setMsg({ kind: 'err', text: r.error || '诊断失败' })
      return
    }
    setStatus(r.data)
    const openClaw = r.data.openClawUpstream as { reachable?: boolean; detail?: string } | undefined
    setMsg({
      kind: r.data.modelUpstream.reachable ? 'ok' : 'err',
      text: `Amoo 原生上游：${r.data.modelUpstream.detail}；OpenClaw 上游：${openClaw?.detail || '未探测'}`
    })
  }

  const rows: { key: UpstreamTarget; label: string; running: boolean; detail: string }[] = status ? [
    { key: 'local', label: '本机 Amoo 入口', running: status.localProxy.running && status.localProxy.forwardHealthy, detail: status.localProxy.detail },
    { key: 'phone', label: '手机 Khy OS Bridge', running: status.phoneBridge.running, detail: status.phoneBridge.detail },
    { key: 'gateway', label: 'StepClaw OpenClaw 网关', running: status.gateway.running, detail: status.gateway.detail },
  ] : []

  return (
    <div className="rounded-xl border border-card-border bg-card px-4 py-3 mb-4">
      <div className="flex items-center gap-3 mb-2">
        <div className="flex-1">
          <div className="text-sm font-medium">上游服务 / Amoo</div>
          <div className="text-xs text-foreground-muted mt-0.5">
            本机 ADB 入口、手机桥接与 OpenClaw 网关的统一状态和启动入口
          </div>
        </div>
        <button onClick={() => void load()} className="px-2 py-1 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover">
          刷新
        </button>
        <button onClick={() => void diagnose()} disabled={!!busy} className="px-2 py-1 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50">
          {busy === 'diagnose' ? '诊断中…' : '诊断'}
        </button>
        <button onClick={() => void run('start', 'all')} disabled={!!busy} className="px-2 py-1 text-xs rounded-lg bg-primary text-primary-foreground disabled:opacity-50">
          {busy === 'start:all' ? '启动中…' : '启动全部'}
        </button>
        <button onClick={() => void run('stop', 'all')} disabled={!!busy} className="px-2 py-1 text-xs rounded-lg border border-destructive/40 text-destructive hover:bg-destructive/10 disabled:opacity-50">
          {busy === 'stop:all' ? '停止中…' : '停止全部'}
        </button>
      </div>
      {rows.map((row) => (
        <div key={row.key} className="flex items-center gap-3 py-2 border-t border-card-border">
          <span className={`w-2 h-2 rounded-full ${row.running ? 'bg-success' : 'bg-warning'}`} />
          <div className="flex-1 min-w-0">
            <div className="text-xs font-medium text-foreground">{row.label}</div>
            <div className="text-[11px] text-foreground-muted truncate">{row.detail}</div>
          </div>
          <span className={`text-[11px] ${row.running ? 'text-success' : 'text-warning'}`}>{row.running ? '运行中' : '未运行'}</span>
          {!row.running && (
            <button onClick={() => void run('start', row.key)} disabled={!!busy} className="px-2 py-1 text-[11px] rounded border border-card-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50">
              启动
            </button>
          )}
          {row.running && (
            <button onClick={() => void run('stop', row.key)} disabled={!!busy} className="px-2 py-1 text-[11px] rounded border border-card-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50">
              停止
            </button>
          )}
        </div>
      ))}
      {status && (
        <div className="flex items-center gap-2 pt-2 border-t border-card-border text-[11px]">
          <span className={status.modelUpstream.reachable ? 'text-success' : 'text-destructive'}>模型上游：{status.modelUpstream.detail}</span>
          {status.modelUpstream.models?.length ? <span className="text-foreground-muted">· {status.modelUpstream.models.join(', ')}</span> : null}
        </div>
      )}
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
    </div>
  )
}

// ── T1 Provider 与密钥 ───────────────────────────────────────────────────────

function T1Providers({
  api,
  tick,
  onChange,
  embedded = false,
  onNavigate
}: {
  api: NonNullable<ReturnType<typeof khyosApi>>
  tick: number
  onChange: () => void
  embedded?: boolean
  onNavigate?: (endpointPrefill: string) => void
}) {
  const [providers, setProviders] = useState<ProviderView[]>([])
  const [envOverlay, setEnvOverlay] = useState<EnvOverlayView[]>([])
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [zenTest, setZenTest] = useState<string | null>(null)
  // add-key form（DESIGN-ARCH-150 §3.2：常驻表单收成「添加密钥」展开式纵向单列）
  const [showAdd, setShowAdd] = useState(false)
  const [fProvider, setFProvider] = useState('')
  const [fEndpoint, setFEndpoint] = useState('')
  const [fKey, setFKey] = useState('')
  const [fLabel, setFLabel] = useState('')
  // edit-key form（接线既有 keys:update，DESIGN-ARCH-150 §1.2）
  const [editKey, setEditKey] = useState<{ keyId: string; label: string; endpoint: string } | null>(null)
  const [eLabel, setELabel] = useState('')
  const [eEndpoint, setEEndpoint] = useState('')
  const [eKeySecret, setEKeySecret] = useState('')
  // 动线状态条数据源（cardsList 一次拿到卡片 + 激活态，不新拉接口）
  const [cards, setCards] = useState<Card[]>([])
  const [agentActivated, setAgentActivated] = useState(false)
  // models auto-fetch result for a freshly saved custom endpoint
  const [fetchedModels, setFetchedModels] = useState<{ verified: boolean; models: string[]; error?: string } | null>(null)
  // read-only aggregated catalog (union of /models over enabled pool keys)
  const [catalog, setCatalog] = useState<string[]>([])

  const load = useCallback(async () => {
    const r = await api.keysList()
    if (r.ok && r.data) {
      setProviders(r.data.providers)
      setEnvOverlay(r.data.envOverlay)
      if (!selected && r.data.providers.length) setSelected(r.data.providers[0].id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])

  useEffect(() => {
    void load()
  }, [tick, load])

  // 动线数据：卡片列表 + 是否已有 Agent 激活（DESIGN-ARCH-150 §3.3）
  useEffect(() => {
    void api.cardsList().then((r) => {
      if (r.ok && r.data) {
        setCards(r.data.cards)
        setAgentActivated(Object.keys(r.data.agentMode || {}).length > 0)
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  // aggregated catalog: fetch /models for enabled openai-endpoint keys (deduped)
  useEffect(() => {
    let cancelled = false
    async function buildCatalog() {
      const seen = new Set<string>()
      const union: string[] = []
      for (const p of providers) {
        for (const k of p.keys) {
          if (!k.enabled || !k.endpoint) continue
          const r = await api.modelsFetch({ endpoint: k.endpoint, protocol: 'openai' })
          if (r.ok && r.data && r.data.verified) {
            for (const m of r.data.models) {
              const ref = `${p.id}/${m}`
              if (!seen.has(ref)) {
                seen.add(ref)
                union.push(ref)
              }
            }
          }
        }
      }
      if (!cancelled) setCatalog(union)
    }
    void buildCatalog()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  const sel = providers.find((p) => p.id === selected)
  const zenProvider = providers.find((p) => p.id === 'opencode-zen')
  const zenKey = zenProvider?.keys.find((k) => k.enabled)
  const zenBound = Boolean(zenKey)

  // 动线状态条（DESIGN-ARCH-150 §3.3）：数据全部来自已加载的 providers/cards/agentMode
  const nextStep: { text: string; goto?: 'endpoints' | 'agents'; done?: boolean; prefill?: string } | null = (() => {
    if (!sel) return null
    if (sel.keys.length === 0) return { text: `第 1 步：为 ${sel.id} 添加密钥（点上方「添加密钥」）` }
    if (cards.length === 0) return { text: '下一步：创建端点卡片 →', goto: 'endpoints', prefill: sel.keys[0]?.endpoint || '' }
    if (!agentActivated) return { text: '下一步：激活 Agent 应用 →', goto: 'agents' }
    return { text: '配置就绪：卡片已激活，可在聊天中选择使用', done: true }
  })()

  async function doAdd() {
    if (!fProvider.trim()) {
      setMsg({ kind: 'err', text: 'provider 必填' })
      return
    }
    setBusy('add')
    setMsg(null)
    const r = await api.keysAdd({ provider: fProvider.trim(), endpoint: fEndpoint.trim(), key: fKey, label: fLabel.trim(), priority: 0 })
    setBusy('')
    if (!r.ok) {
      setMsg({ kind: 'err', text: r.error || '添加失败' })
      return
    }
    // auto-fetch models for the new endpoint (spec §8b.2: 成功填充 / 失败不阻塞)
    const mr = await api.modelsFetch({ endpoint: fEndpoint.trim(), protocol: 'openai', key: fKey })
    setFetchedModels(mr.ok && mr.data ? { verified: mr.data.verified, models: mr.data.models, error: mr.data.error } : null)
    setMsg({ kind: 'ok', text: `密钥已入库：${fProvider}（${r.data?.keyId || ''}）` })
    setFKey('')
    setSelected(fProvider.trim())
    onChange()
  }

  // 编辑保存 — patch 只带真正改动的字段；key 留空 = 不改（DESIGN-ARCH-150 §3.2）
  async function doUpdateKey() {
    if (!sel || !editKey) return
    const patch: Record<string, unknown> = {}
    if (eLabel !== editKey.label) patch.label = eLabel
    if (eEndpoint !== editKey.endpoint) patch.endpoint = eEndpoint
    if (eKeySecret.trim()) patch.key = eKeySecret.trim()
    if (Object.keys(patch).length === 0) {
      setEditKey(null)
      return
    }
    setBusy('edit')
    setMsg(null)
    const r = await api.keysUpdate(sel.id, editKey.keyId, patch)
    setBusy('')
    if (!r.ok) {
      setMsg({ kind: 'err', text: r.error || '保存失败' })
      return
    }
    setMsg({
      kind: 'ok',
      text: `已保存${r.data && r.data.reattachedCards > 0 ? `（${r.data.reattachedCards} 张卡片引用已同步更新）` : ''}`
    })
    setEditKey(null)
    onChange()
  }

  return (
    <div>
      {!embedded && (
        <>
          <h2 className="text-lg font-bold mb-1">Provider 与密钥</h2>
          <p className="text-xs text-foreground-muted mb-4">
            一处配置 → 全 Agent 跟随。密钥默认脱敏展示，reveal 为一次性操作（60s 冷却 + 审计）。
          </p>
        </>
      )}

      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      {/* OpenCode Zen 账号额度：复用 T1 密钥 CRUD，不新建存储。 */}
      <div className={`mb-4 rounded-xl border p-4 ${zenBound ? 'border-success/40 bg-success/10' : 'border-warning/40 bg-warning/10'}`}>
        <div className="flex items-start gap-3">
          <Icon name={zenBound ? 'check' : 'key'} size={16} />
          <div className="flex-1 min-w-0">
            <div className={`text-sm font-medium ${zenBound ? 'text-success' : 'text-warning'}`}>
              OpenCode Zen · {zenBound ? '已绑定账号 Key' : '匿名免费档'}
            </div>
            <div className="mt-1 text-xs text-foreground-muted">
              {zenBound
                ? `${zenKey?.mask || ''} · 请求走账号额度；清除密钥后恢复匿名档。`
                : '当前使用公网出口的共享匿名额度。绑定自己的账号 Key 可隔离额度，避免被其它设备用完。'}
            </div>
            <div className="mt-1 text-xs text-foreground-muted">
              官网登录后只勾免费模型生成 Key；每台设备保存自己的 Key，不云同步。
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                onClick={() => {
                  void api.openExternal('https://opencode.ai/auth').then((r) => {
                    if (!r.ok) setMsg({ kind: 'err', text: r.error || '无法打开浏览器' })
                  })
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded-lg border border-brand/40 text-brand hover:bg-brand/10"
              >
                <Icon name="external-link" size={12} />
                打开 Console
              </button>
              <button
                onClick={async () => {
                  const r = await api.endpointsPresets()
                  const preset = r.data?.find((p) => p.id === 'opencode-zen' || p.label.includes('OpenCode Zen'))
                  if (!preset) {
                    setMsg({ kind: 'err', text: '未找到 OpenCode Zen 端点预设' })
                    return
                  }
                  setFProvider('opencode-zen')
                  setFEndpoint(preset.baseUrl)
                  setSelected('opencode-zen')
                  setShowAdd(true)
                }}
                className="px-3 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover"
              >
                {zenBound ? '更新 Key' : '绑定 Key'}
              </button>
              {zenBound && (
                <button
                  onClick={async () => {
                    if (!zenKey) return
                    const r = await api.endpointsValidate({
                      endpoint: zenKey.endpoint,
                      protocol: 'openai',
                      keyId: zenKey.keyId,
                    })
                    setZenTest(
                      r.ok && r.data?.reachable
                        ? '连接成功'
                        : `连接失败：${r.data?.error || r.error || '未知错误'}`,
                    )
                  }}
                  className="px-3 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover"
                >
                  测试连接
                </button>
              )}
            </div>
            {zenTest && <div className="mt-2 text-xs text-foreground-muted">{zenTest}</div>}
          </div>
        </div>
      </div>

      {/* 动线状态条：点击跳转对应 tab（DESIGN-ARCH-150 §3.3） */}
      {nextStep && (
        <div
          onClick={nextStep.goto ? () => onNavigate?.(nextStep.prefill || '') : undefined}
          className={`text-xs rounded-lg border px-3 py-2 mb-3 flex items-center gap-1.5 ${
            nextStep.done
              ? 'border-success/40 text-success bg-success/10'
              : 'border-brand/30 text-brand bg-brand/10'
          } ${nextStep.goto ? 'cursor-pointer hover:bg-brand/20' : ''}`}
        >
          {nextStep.done && <Icon name="check" size={12} />}
          <span>{nextStep.text}</span>
        </div>
      )}

      <div className="flex gap-2 mb-4">
        <button
          onClick={() => setShowAdd((v) => !v)}
          className={`inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded-lg border transition-colors ${
            showAdd ? 'border-brand/60 bg-brand/10 text-brand' : 'border-brand/30 text-brand hover:bg-brand/10'
          }`}
        >
          <Icon name="plus" size={12} />
          添加密钥
        </button>
        <button
          onClick={async () => {
            const r = await api.keysImport()
            if (r.ok && r.data) {
              setMsg({ kind: 'ok', text: `导入完成：${r.data.added} 条入库，${r.data.skipped.length} 条跳过` })
              onChange()
            } else {
              setMsg({ kind: 'err', text: r.error || '导入失败' })
            }
          }}
          className="px-3 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover transition-colors"
        >
          从 docs/opencode-provider-keys.md 一键导入
        </button>
      </div>

      <div className="flex gap-4 min-h-[420px]">
        {/* 左：provider 列表 */}
        <div className="w-56 flex-shrink-0 space-y-2">
          {providers.map((p) => (
            <button
              key={p.id}
              onClick={() => setSelected(p.id)}
              className={`w-full px-3 py-2 rounded-lg text-sm text-left border transition-colors ${
                selected === p.id ? 'border-brand/40 bg-brand/10 text-brand' : 'border-card-border bg-card hover:bg-surface-hover'
              }`}
            >
              <div className="font-medium">{p.id}</div>
              <div className="text-xs text-foreground-muted">{p.keys.length} 条密钥</div>
            </button>
          ))}
          {envOverlay.filter((e) => e.set).length > 0 && (
            <div className="pt-2">
              <div className="text-xs text-foreground px-1 mb-1">env 叠加层（仅展示）</div>
              {envOverlay
                .filter((e) => e.set)
                .map((e) => (
                  <div key={e.provider} className="text-xs px-2 py-1.5 rounded bg-input border border-card-border">
                    {e.provider} · <span className="text-success">env:{e.envName}</span>
                  </div>
                ))}
            </div>
          )}
        </div>

        {/* 右：当前 provider 的密钥（添加/编辑表单在列表上方，纵向单列） */}
        <div className="flex-1 space-y-4">
          {showAdd && (
            <div className="bg-card border border-card-border rounded-xl p-4 space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-medium text-foreground-muted">添加密钥</div>
                <button onClick={() => setShowAdd(false)} className="text-xs text-foreground-muted hover:text-foreground">
                  收起
                </button>
              </div>
              <input
                value={fProvider}
                onChange={(e) => setFProvider(e.target.value)}
                placeholder="provider（如 agnes / deepseek）"
                className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused"
              />
              <input
                value={fEndpoint}
                onChange={(e) => setFEndpoint(e.target.value)}
                placeholder="端点 Base URL（如 https://…/v1）"
                className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused"
              />
              <input
                value={fKey}
                onChange={(e) => setFKey(e.target.value)}
                placeholder="API Key"
                type="password"
                className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused"
              />
              <div className="flex gap-2">
                <input
                  value={fLabel}
                  onChange={(e) => setFLabel(e.target.value)}
                  placeholder="标签（可选）"
                  className="flex-1 bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-input-border-focused"
                />
                <button
                  onClick={() => void doAdd()}
                  disabled={busy === 'add'}
                  className="px-4 py-1.5 text-sm rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
                >
                  {busy === 'add' ? '入库中…' : '入库'}
                </button>
              </div>
              {fetchedModels && (
                <div className="text-xs text-foreground-muted">
                  {fetchedModels.verified ? (
                    <span>
                      模型目录已拉取（{fetchedModels.models.length} 个）：{fetchedModels.models.slice(0, 8).join(', ')}
                      {fetchedModels.models.length > 8 ? ' …' : ''}
                    </span>
                  ) : (
                    <span>未验证：{fetchedModels.error || '端点不可达'}（不阻塞入库，可稍后在健康页探测）</span>
                  )}
                </div>
              )}
            </div>
          )}

          {sel && editKey && (
            <div className="bg-card border border-brand/40 rounded-xl p-4 space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-medium text-foreground-muted">
                  编辑密钥 — {sel.id} · {editKey.keyId.slice(0, 8)}
                </div>
                <button onClick={() => setEditKey(null)} className="text-xs text-foreground-muted hover:text-foreground">
                  取消
                </button>
              </div>
              <input
                value={eLabel}
                onChange={(e) => setELabel(e.target.value)}
                placeholder="标签"
                className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused"
              />
              <input
                value={eEndpoint}
                onChange={(e) => setEEndpoint(e.target.value)}
                placeholder="端点 Base URL"
                className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused"
              />
              <input
                value={eKeySecret}
                onChange={(e) => setEKeySecret(e.target.value)}
                placeholder="新密钥（留空 = 不修改）"
                type="password"
                className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused"
              />
              <div className="flex justify-end">
                <button
                  onClick={() => void doUpdateKey()}
                  disabled={busy === 'edit'}
                  className="px-4 py-1.5 text-sm rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
                >
                  {busy === 'edit' ? '保存中…' : '保存修改'}
                </button>
              </div>
            </div>
          )}

          {sel && (
            <div className="bg-card border border-card-border rounded-xl divide-y divide-card-border">
              {sel.keys.map((k) => (
                <div key={k.keyId} className="flex items-center gap-3 px-4 py-3">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium flex items-center gap-2">
                      {k.label || k.fingerprint}
                      <span className="text-xs text-foreground-muted font-mono">{k.mask}</span>
                      {!k.enabled && <span className="text-xs px-1.5 rounded bg-destructive/20 text-destructive">已停用</span>}
                      {k.source === 'env' && <span className="text-xs px-1.5 rounded bg-brand/20 text-brand">env</span>}
                    </div>
                    <div className="text-xs text-foreground-muted mt-0.5 truncate">{k.endpoint || '(未设端点)'}</div>
                  </div>
                  {k.source !== 'env' && (
                    <button
                      onClick={() => {
                        setEditKey({ keyId: k.keyId, label: k.label || '', endpoint: k.endpoint || '' })
                        setELabel(k.label || '')
                        setEEndpoint(k.endpoint || '')
                        setEKeySecret('')
                      }}
                      className="text-xs px-2 py-1 rounded border border-brand/40 text-brand hover:bg-brand/10"
                    >
                      编辑
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      const r = await api.keysToggle(sel.id, k.keyId, !k.enabled)
                      if (r.ok) onChange()
                      else setMsg({ kind: 'err', text: r.error || '切换失败' })
                    }}
                    className="text-xs px-2 py-1 rounded border border-card-border hover:bg-surface-hover"
                  >
                    {k.enabled ? '停用' : '启用'}
                  </button>
                  <button
                    onClick={async () => {
                      if (!window.confirm(`一次性显示 ${sel.id} 的完整密钥？（60s 冷却，已审计）`)) return
                      const r = await api.keysReveal(sel.id, k.keyId)
                      if (r.ok && r.data) {
                        try {
                          await navigator.clipboard.writeText(r.data.key)
                        } catch {
                          /* clipboard unavailable */
                        }
                        setMsg({ kind: 'ok', text: '密钥已显示并复制到剪贴板（10s 后请手动清除剪贴板）' })
                      } else {
                        setMsg({ kind: 'err', text: r.error || 'reveal 失败' })
                      }
                    }}
                    className="text-xs px-2 py-1 rounded border border-card-border hover:bg-surface-hover"
                  >
                    显示
                  </button>
                  <button
                    onClick={async () => {
                      if (!window.confirm(`删除 ${sel.id} 的密钥 ${k.mask}？`)) return
                      const r = await api.keysRemove(sel.id, k.keyId)
                      if (!r.ok) {
                        setMsg({ kind: 'err', text: r.error || '删除失败' })
                        return
                      }
                      setMsg({ kind: 'ok', text: '已删除' })
                      onChange()
                    }}
                    className="text-xs px-2 py-1 rounded border border-destructive/40 text-destructive hover:bg-destructive/10"
                  >
                    删除
                  </button>
                </div>
              ))}
              {sel.keys.length === 0 && <div className="px-4 py-6 text-xs text-foreground-muted text-center">该 provider 暂无密钥</div>}
            </div>
          )}

          {/* 只读：网关聚合模型目录（默认折叠，DESIGN-ARCH-150 §3.3） */}
          {catalog.length > 0 && (
            <details className="bg-card border border-card-border rounded-xl p-4">
              <summary className="text-xs font-medium text-foreground-muted cursor-pointer select-none">
                网关聚合模型目录（只读 · {catalog.length} 个）
              </summary>
              <div className="flex flex-wrap gap-1.5 mt-3">
                {catalog.map((m) => (
                  <span key={m} className="text-xs px-2 py-0.5 rounded bg-input border border-card-border text-foreground/70">
                    {m}
                  </span>
                ))}
              </div>
            </details>
          )}
        </div>
      </div>
    </div>
  )
}

// ── T2 端点预设（卡片） ──────────────────────────────────────────────────────

function T2Endpoints({
  api,
  tick,
  onChange,
  embedded = false,
  prefillEndpoint = ''
}: {
  api: NonNullable<ReturnType<typeof khyosApi>>
  tick: number
  onChange: () => void
  embedded?: boolean
  prefillEndpoint?: string
}) {
  const [cards, setCards] = useState<Card[]>([])
  const [presets, setPresets] = useState<Preset[]>([])
  const [providers, setProviders] = useState<ProviderView[]>([])
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [fName, setFName] = useState('')
  const [fPreset, setFPreset] = useState('')
  const [fEndpoint, setFEndpoint] = useState('')
  const [fProtocol, setFProtocol] = useState('openai')
  const [fKeyId, setFKeyId] = useState('')
  const [fModel, setFModel] = useState('')
  // 编辑模式（接线既有 cards:update，DESIGN-ARCH-150 §3.2）
  const [editingCard, setEditingCard] = useState<Card | null>(null)
  const [validateState, setValidateState] = useState<{ reachable: boolean; status?: number; latencyMs: number; error?: string } | null>(null)

  useEffect(() => {
    async function load() {
      const cr = await api.cardsList()
      if (cr.ok && cr.data) setCards(cr.data.cards)
      const pr = await api.endpointsPresets()
      if (pr.ok && pr.data) setPresets(pr.data)
      const kl = await api.keysList()
      if (kl.ok && kl.data) setProviders(kl.data.providers)
    }
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  // T1 动线状态条跳转预填（DESIGN-ARCH-150 §3.3）
  useEffect(() => {
    if (!prefillEndpoint || editingCard) return
    setFPreset('')
    setFEndpoint(prefillEndpoint)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillEndpoint])

  function startEditCard(c: Card) {
    setEditingCard(c)
    setFName(c.name)
    setFPreset('')
    setFEndpoint(c.baseUrl)
    setFProtocol(c.protocol)
    setFKeyId(c.keyId || '')
    setFModel(c.defaultModel || '')
    setMsg(null)
  }

  function cancelEditCard() {
    setEditingCard(null)
    setFName('')
    setFPreset('')
    setFEndpoint('')
    setFProtocol('openai')
    setFKeyId('')
    setFModel('')
  }

  const preset = presets.find((p) => p.id === fPreset)

  async function doSave() {
    const baseUrl = preset ? preset.baseUrl : fEndpoint
    if (!fName.trim() || !baseUrl) {
      setMsg({ kind: 'err', text: '卡片名称与端点必填（预设或自定义端点二选一）' })
      return
    }
    const protocol = preset ? preset.apiFormat : fProtocol
    const defaultModel = fModel || preset?.defaultModel || ''
    if (editingCard) {
      const r = await api.cardsUpdate(editingCard.id, {
        name: fName.trim(),
        baseUrl,
        keyId: fKeyId,
        protocol,
        defaultModel
      })
      if (r.ok) {
        setMsg({ kind: 'ok', text: `卡片已更新：${fName} → ${baseUrl}` })
        cancelEditCard()
        onChange()
      } else {
        setMsg({ kind: 'err', text: r.error || '更新失败' })
      }
      return
    }
    const r = await api.cardsAdd({
      name: fName.trim(),
      baseUrl,
      keyId: fKeyId,
      protocol,
      defaultModel,
      models: fModel ? [fModel] : [],
      apps: P1_APPS.map((a) => a.id)
    })
    if (r.ok) {
      setMsg({ kind: 'ok', text: `卡片已创建：${fName} → ${baseUrl}` })
      setFName('')
      setFEndpoint('')
      setFKeyId('')
      setFModel('')
      onChange()
    } else {
      setMsg({ kind: 'err', text: r.error || '创建失败' })
    }
  }

  const allKeys = providers.flatMap((p) => p.keys.map((k) => ({ ...k, provider: p.id })))

  return (
    <div>
      {!embedded && (
        <>
          <h2 className="text-lg font-bold mb-1">端点预设</h2>
          <p className="text-xs text-foreground-muted mb-4">
            卡片 = 端点 + 协议 + 池内 key 引用（无凭据设计：卡片本身不存密钥）。预设目录{' '}
            {presets.length > 0 && presets[0].source === 'builtin-fallback' ? '（内置回退源，backend 未解析）' : '（backend 真源）'}。
          </p>
        </>
      )}

      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      <div className="flex gap-4">
        <div className="flex-1 space-y-2">
          {cards.map((c) => (
            <div key={c.id} className="flex items-center gap-3 bg-card border border-card-border rounded-xl px-4 py-3">
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium">
                  {c.name} <span className="text-xs text-foreground-muted">[{c.protocol}]</span>
                </div>
                <div className="text-xs text-foreground-muted truncate">{c.baseUrl} · 模型 {c.defaultModel || '(未设)'} · key {c.keyId ? c.keyId.slice(0, 8) : '(未绑定)'}</div>
              </div>
              {!c.enabled && <span className="text-xs px-1.5 rounded bg-destructive/20 text-destructive">停用</span>}
              <button
                onClick={() => startEditCard(c)}
                className="text-xs px-2 py-1 rounded border border-brand/40 text-brand hover:bg-brand/10"
              >
                编辑
              </button>
              <button
                onClick={async () => {
                  const r = await api.cardsRemove(c.id)
                  if (r.ok) onChange()
                  else setMsg({ kind: 'err', text: r.error || '删除失败' })
                }}
                className="text-xs px-2 py-1 rounded border border-destructive/40 text-destructive hover:bg-destructive/10"
              >
                删除
              </button>
            </div>
          ))}
          {cards.length === 0 && <div className="text-xs text-foreground-muted py-8 text-center bg-card border border-card-border rounded-xl">暂无卡片，在右侧创建</div>}
        </div>

        <div className="w-80 flex-shrink-0 space-y-2">
          <div className="bg-card border border-card-border rounded-xl p-4 space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-xs font-medium text-foreground-muted">
                {editingCard ? `编辑卡片 — ${editingCard.name}` : '新建卡片'}
              </div>
              {editingCard && (
                <button onClick={cancelEditCard} className="text-xs text-foreground-muted hover:text-foreground">
                  取消
                </button>
              )}
            </div>
            <input value={fName} onChange={(e) => setFName(e.target.value)} placeholder="名称（如 SupXH）" className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused" />
            <select
              value={fPreset}
              onChange={(e) => {
                setFPreset(e.target.value)
                const p = presets.find((x) => x.id === e.target.value)
                if (p) setFModel(p.defaultModel || '')
              }}
              className="khy-select bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none"
            >
              <option value="">自定义端点…</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} ({p.apiFormat})
                </option>
              ))}
            </select>
            {!preset && (
              <>
                <input value={fEndpoint} onChange={(e) => setFEndpoint(e.target.value)} placeholder="端点 Base URL" className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused" />
                <select value={fProtocol} onChange={(e) => setFProtocol(e.target.value)} className="khy-select bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none">
                  {PROTOCOLS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </>
            )}
            <select value={fKeyId} onChange={(e) => setFKeyId(e.target.value)} className="khy-select bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none">
              <option value="">不绑定密钥（端点直连无鉴权场景）</option>
              {allKeys.map((k) => (
                <option key={k.keyId} value={k.keyId}>
                  {k.provider} · {k.label || k.fingerprint} · {k.mask}
                </option>
              ))}
            </select>
            <input value={fModel} onChange={(e) => setFModel(e.target.value)} placeholder="默认模型（可留空）" className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm w-full focus:outline-none focus:border-input-border-focused" />
            <div className="flex gap-2">
              <button
                onClick={async () => {
                  const url = preset ? preset.baseUrl : fEndpoint
                  if (!url) {
                    setValidateState({ reachable: false, latencyMs: 0, error: '先选择预设或填写端点' })
                    return
                  }
                  const r = await api.endpointsValidate({
                    endpoint: url,
                    protocol: preset ? preset.apiFormat : fProtocol,
                    keyId: fKeyId || undefined
                  })
                  if (r.ok && r.data) setValidateState(r.data)
                  else setValidateState({ reachable: false, latencyMs: 0, error: r.error || '端点验证失败' })
                }}
                className="flex-1 text-xs px-2 py-1.5 rounded-lg border border-card-border hover:bg-surface-hover"
              >
                验证端点
              </button>
              <button onClick={() => void doSave()} className="flex-1 text-xs px-2 py-1.5 rounded-lg bg-primary text-primary-foreground">
                {editingCard ? '保存修改' : '保存卡片'}
              </button>
            </div>
            {validateState && (
              <div className={`text-xs ${validateState.error ? 'text-destructive' : 'text-foreground-muted'}`}>
                {validateState.error
                  ? validateState.error
                  : validateState.reachable
                    ? `端点与模型目录可达 (HTTP ${validateState.status}，${validateState.latencyMs}ms)${fKeyId ? '' : '；未验证鉴权'}`
                    : '端点不可达：网络错误'}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ── T3 Agent 应用矩阵（Mode B 一键激活） ─────────────────────────────────────

function T3Agents({
  api,
  tick,
  onChange,
  embedded = false
}: {
  api: NonNullable<ReturnType<typeof khyosApi>>
  tick: number
  onChange: () => void
  embedded?: boolean
}) {
  const [rows, setRows] = useState<MatrixRow[]>([])
  const [cards, setCards] = useState<Card[]>([])
  const [proxy, setProxy] = useState<ProxyState | null>(null)
  const [pick, setPick] = useState<Record<string, string>>({})
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [applying, setApplying] = useState('')

  useEffect(() => {
    async function load() {
      const mr = await api.agentsMatrix()
      if (mr.ok && mr.data) setRows(mr.data)
      const cr = await api.cardsList()
      if (cr.ok && cr.data) {
        setCards(cr.data.cards)
        const am = cr.data.agentMode || {}
        setPick(Object.fromEntries(Object.entries(am).map(([app, m]) => [app, m.cardId])))
      }
      const ps = await api.proxyStatus()
      if (ps.ok && ps.data) setProxy(ps.data)
    }
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  async function doActivate(app: string, mode: 'proxy' | 'direct') {
    const cardId = pick[app]
    if (!cardId) {
      setMsg({ kind: 'err', text: `${app}：请先在端点预设页创建并选择一张卡片` })
      return
    }
    setApplying(app)
    setMsg(null)
    const r = await api.agentsApply({ app, cardId, mode })
    setApplying('')
    if (r.ok) {
      const card = cards.find((c) => c.id === cardId)
      const model = card?.defaultModel || '(卡片默认)'
      setMsg({
        kind: 'ok',
        text:
          mode === 'proxy'
            ? `已激活 ${app} → khy 聚合 (${(proxy?.endpoint || '本地网关').replace(/^https?:\/\//, '')}, 模型 ${model}）。重启 Agent 生效（仅 claude-code 支持热切换）。此后换模型/换 key 均为纯 khy 侧操作，Agent 零改动。`
            : `已激活 ${app} → 直连 ${card?.baseUrl || ''}（模型 ${model}）。重启 Agent 生效。`
      })
      onChange()
    } else {
      setMsg({ kind: 'err', text: `激活失败 ${app}：${r.error || '未知错误'}` })
    }
  }

  const cardName = (id: string) => cards.find((c) => c.id === id)?.name || id

  return (
    <div>
      {!embedded && (
        <>
          <h2 className="text-lg font-bold mb-1">Agent 应用</h2>
          <p className="text-xs text-foreground-muted mb-4">
            推荐「khy 聚合」模式：Agent 只指向 khy 本地网关（凭据为本地 relay token，真实 key 不出池）。
          </p>
        </>
      )}

      {/* proxy 状态横幅 */}
      {proxy && (
        <div
          className={`rounded-xl border px-4 py-3 mb-4 flex items-center gap-3 ${
            proxy.running ? 'border-success/40 bg-success/10' : 'border-warning/40 bg-warning/10'
          }`}
        >
          <div className="flex-1">
            <div className={`text-sm font-medium ${proxy.running ? 'text-success' : 'text-warning'}`}>
              {proxy.running ? `khy 本地网关运行中：${proxy.endpoint}` : proxy.detail}
            </div>
            <div className="text-xs text-foreground-muted mt-0.5">
              {proxy.running ? '聚合模式可用：换模型/换 key 纯 khy 侧操作' : '聚合模式暂不可用（直连模式仍可用）'}
            </div>
          </div>
          {!proxy.running && (
            <button
              onClick={async () => {
                const r = await api.proxyStart()
                if (r.ok) {
                  setMsg({ kind: 'ok', text: `本地网关已启动：${r.data?.detail || ''}` })
                  onChange()
                } else {
                  setMsg({ kind: 'err', text: `启动失败：${r.error || 'backend 服务不可用，请改用 khy CLI 启动网关'}` })
                }
              }}
              className="px-3 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground"
            >
              启动网关
            </button>
          )}
        </div>
      )}

      <UpstreamServiceCard api={api} tick={tick} onChange={onChange} />

      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      <div className="space-y-3">
        {P1_APPS.map((app) => {
          const row = rows.find((r) => r.app === app.id)
          const qoderOnlyProxy = app.id === 'qodercli'
          return (
            <div key={app.id} className="bg-card border border-card-border rounded-xl px-4 py-3">
              <div className="flex items-center gap-3">
                <div className="flex-1">
                  <div className="text-sm font-medium">
                    {app.label}
                    {row?.mode === 'none' && <span className="text-xs text-foreground-muted ml-2">未激活</span>}
                    {row?.mode === 'proxy' && <span className="text-xs text-success ml-2">khy 聚合中</span>}
                    {row?.mode === 'direct' && <span className="text-xs text-warning ml-2">直连中</span>}
                  </div>
                  <div className="text-xs text-foreground-muted truncate mt-0.5">
                    {row?.targetPath || '(目标路径未解析)'}{row?.lastApplied ? ` · 上次激活 ${new Date(row.lastApplied).toLocaleString()}` : ''}
                  </div>
                </div>
                <select
                  value={pick[app.id] || ''}
                  onChange={(e) => setPick((prev) => ({ ...prev, [app.id]: e.target.value }))}
                  className="khy-select bg-input border border-input-border rounded-lg px-3 py-1.5 text-xs min-w-[160px] focus:outline-none"
                >
                  <option value="">选择卡片…</option>
                  {cards.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} [{c.protocol}]
                    </option>
                  ))}
                </select>
                {!qoderOnlyProxy && (
                  <button
                    onClick={() => void doActivate(app.id, 'proxy')}
                    disabled={applying === app.id}
                    className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${
                      pick[app.id] ? 'text-brand border-brand/40 hover:bg-brand/10' : 'text-foreground-muted border-card-border'
                    } disabled:opacity-50`}
                  >
                    激活（khy 聚合）
                  </button>
                )}
                <button
                  onClick={() => void doActivate(app.id, qoderOnlyProxy ? 'proxy' : 'direct')}
                  disabled={applying === app.id}
                  className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${
                    qoderOnlyProxy ? 'text-brand border-brand/40 hover:bg-brand/10' : pick[app.id] ? 'text-foreground/70 border-card-border hover:bg-surface-hover' : 'text-foreground-muted border-card-border'
                  } disabled:opacity-50`}
                >
                  {qoderOnlyProxy ? '激活（qoder-proxy 门控）' : '激活（直连）'}
                </button>
                {row?.mode !== 'none' && (
                  <button
                    onClick={async () => {
                      const r = await api.agentsRevert(app.id)
                      if (r.ok) {
                        setMsg({ kind: 'ok', text: `已撤销 ${app.label}：${r.data?.detail || ''}` })
                        onChange()
                      } else {
                        setMsg({ kind: 'err', text: r.error || '撤销失败' })
                      }
                    }}
                    className="px-3 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover"
                  >
                    撤销
                  </button>
                )}
              </div>
              {qoderOnlyProxy && (
                <div className="text-xs text-foreground-muted mt-1.5">
                  Qoder CLI 走 qoder-proxy 门控（KHY_QODER_PROXY）：激活后网关池出现 qoder 哨兵条目，模型经 khy 代理路由。
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ── T4 健康与审计 ────────────────────────────────────────────────────────────

function T4Health({ api, tick, embedded = false }: { api: NonNullable<ReturnType<typeof khyosApi>>; tick: number; embedded?: boolean }) {
  const [results, setResults] = useState<HealthResult[]>([])
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [probing, setProbing] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)

  useEffect(() => {
    void api.healthAuditList(100).then((r) => {
      if (r.ok && r.data) setAudit(r.data)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  const statusCls = (s: string) =>
    s === 'ok' || s === 'reachable'
      ? 'text-success'
      : s === 'auth'
        ? 'text-destructive'
        : s === 'rate'
          ? 'text-warning'
          : 'text-foreground-muted'

  return (
    <div>
      {!embedded && (
        <>
          <h2 className="text-lg font-bold mb-1">健康与审计</h2>
          <p className="text-xs text-foreground-muted mb-4">单条探测 10s 短超时（并发上限 4，单条卡死不阻塞批次）。</p>
        </>
      )}

      <button
        onClick={async () => {
          setProbing(true)
          setMsg(null)
          const r = await api.healthProbe()
          setProbing(false)
          if (r.ok && r.data) {
            setResults(r.data.results)
            setMsg(`探测完成：${r.data.results.length} 条密钥（10s/条 短超时，并发 4）`)
          } else {
            setMsg(r.error || '探测失败')
          }
        }}
        disabled={probing}
        className="px-3 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground disabled:opacity-50 mb-3"
      >
        {probing ? '探测中…' : '全量探测'}
      </button>

      {msg && <Notice kind={msg.startsWith('探测') ? 'ok' : 'err'}>{msg}</Notice>}

      {results.length > 0 && (
        <div className="bg-card border border-card-border rounded-xl divide-y divide-card-border mb-6">
          {results.map((r) => (
            <div key={r.keyId} className="flex items-center gap-3 px-4 py-2.5">
              <div className={`w-20 text-xs font-medium ${statusCls(r.status)}`}>{r.status}</div>
              <div className="text-xs flex-1 truncate">
                {r.provider} <span className="text-foreground-muted">({r.endpoint || '无端点'})</span>
              </div>
              <div className="text-xs text-foreground-muted">{r.detail}</div>
              <div className="text-xs text-foreground-muted w-16 text-right">{r.latencyMs}ms</div>
            </div>
          ))}
        </div>
      )}

      <div className="text-xs font-medium text-foreground-muted mb-2">审计流水（只读）</div>
      <div className="bg-card border border-card-border rounded-xl divide-y divide-card-border max-h-72 overflow-auto">
        {audit.length === 0 && <div className="px-4 py-6 text-xs text-foreground-muted text-center">暂无审计记录</div>}
        {audit
          .slice()
          .reverse()
          .map((a, i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-2 text-xs">
              <span className="text-foreground-muted w-36">{new Date(a.ts).toLocaleString()}</span>
              <span className="w-24 text-brand">{a.op}</span>
              <span className="flex-1 truncate text-foreground/70">
                {a.target || ''} {a.detail ? `· ${a.detail}` : ''} {a.fingerprint ? `· fp:${a.fingerprint}` : ''}
              </span>
            </div>
          ))}
      </div>
    </div>
  )
}
