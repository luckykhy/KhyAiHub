// ApiTestsPage.tsx — API 测试记录（独立管理面）。
//
// 设计约束（任务书 §三 / §五 / §六 / §九）：
//   · 测试记录与会话物理分离（records.json），本页只读/写测试数据。
//   · 普通聊天默认永不进入本页；只有用户显式「标记为测试」的历史会话会出现在
//     「已标记的测试会话」里，且可一键恢复。
//   · 「疑似测试对话」只是建议：逐条勾选 + 二次确认后才标记，绝不自动处理。
//   · 删除/清理前都给出数量预览与确认；归档 ≠ 删除。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Icon } from '../ui/Icon'
import { useModelCatalog } from '../../utils/useModelCatalog'

type ApiTestRecord = {
  id: string
  kind: 'api_test'
  createdAt: number
  finishedAt: number
  durationMs: number
  provider: string
  providerLabel: string
  model: string
  testType: 'text' | 'stream' | 'tool'
  ok: boolean
  httpStatus: number | null
  latencyMs: number | null
  verdict: string
  error: string
  detail: string
  important: boolean
  archived: boolean
}

type SessionRow = {
  sessionId: string
  title: string
  model: string
  messageCount: number
  createdAt: number
  updatedAt: number
  cwd: string
  firstUserMessage: string
  suspectReason?: string
}

type Bridge = {
  apiTestList?: (filter?: Record<string, unknown>) => Promise<{ ok: boolean; records?: ApiTestRecord[]; error?: string }>
  apiTestRun?: (input: {
    provider: string
    model: string
    testType?: string
    timeoutMs?: number
    providerLabel?: string
  }) => Promise<{ ok: boolean; record?: ApiTestRecord; result?: Record<string, unknown>; error?: string }>
  apiTestDelete?: (ids: string[]) => Promise<{ ok: boolean; deleted?: number; missing?: number; error?: string }>
  apiTestSetImportant?: (id: string, important: boolean) => Promise<{ ok: boolean; error?: string }>
  apiTestSetArchived?: (id: string, archived: boolean) => Promise<{ ok: boolean; error?: string }>
  apiTestPreviewCleanup?: (olderThanMs?: number) => Promise<{
    ok: boolean
    preview?: { count: number; ids: string[]; oldest: number | null; newest: number | null }
    error?: string
  }>
  apiTestCleanup?: (input?: { olderThanMs?: number }) => Promise<{
    ok: boolean
    deleted?: number
    skipped?: boolean
    reason?: string
    error?: string
  }>
  apiTestSuspects?: () => Promise<{
    ok: boolean
    candidates?: SessionRow[]
    marked?: SessionRow[]
    error?: string
  }>
  apiTestSummary?: () => Promise<{
    ok: boolean
    summary?: {
      total: number
      ok: number
      failed: number
      archived: number
      important: number
      lastAt: number
      lastCleanup?: { at: number; deleted: number; olderThanMs: number } | null
    }
    total?: number
    markedCount?: number
    error?: string
  }>
  apiTestMarkSession?: (sessionId: string, mark: boolean) => Promise<{ ok: boolean; error?: string }>
  apiTestDeleteSessions?: (ids: string[]) => Promise<{
    ok: boolean
    deleted?: number
    skipped?: string[]
    error?: string
  }>
  getSettings?: () => Promise<Record<string, unknown>>
  setSetting?: (key: string, value: unknown) => Promise<void>
  onApiTestsChanged?: (cb: () => void) => () => void
}

const RETENTION_OPTIONS = [
  { value: 'off', label: '永久保留（不自动清理）' },
  { value: '1d', label: '保留 1 天' },
  { value: '3d', label: '保留 3 天' },
  { value: '7d', label: '保留 7 天（默认）' },
  { value: '30d', label: '保留 30 天' },
]

const RETENTION_MS: Record<string, number> = {
  '1d': 24 * 60 * 60 * 1000,
  '3d': 3 * 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
}

const TEST_TYPE_LABEL: Record<string, string> = {
  text: '文本请求',
  stream: '流式响应',
  tool: '工具调用',
}

function bridge(): Bridge {
  return ((window as unknown as { __KHYOS__?: Bridge }).__KHYOS__ || {}) as Bridge
}

function fmtTime(ts: number): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function fmtMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`
}

export function ApiTestsPage() {
  const catalog = useModelCatalog()
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [testType, setTestType] = useState<'text' | 'stream' | 'tool'>('text')
  const [running, setRunning] = useState(false)
  const [lastResult, setLastResult] = useState<ApiTestRecord | null>(null)
  const [runError, setRunError] = useState('')

  const [records, setRecords] = useState<ApiTestRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'ok' | 'failed'>('all')
  const [archiveFilter, setArchiveFilter] = useState<'active' | 'archived' | 'all'>('active')
  const [timeFilter, setTimeFilter] = useState<'all' | 'today' | '7d' | '30d'>('all')
  const [providerFilter, setProviderFilter] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const [retention, setRetention] = useState('7d')
  const [autoCleanup, setAutoCleanup] = useState(true)
  const [previewCount, setPreviewCount] = useState<number | null>(null)
  const [cleanupMsg, setCleanupMsg] = useState('')
  const [lastCleanup, setLastCleanup] = useState<{ at: number; deleted: number; olderThanMs: number } | null>(null)

  const [candidates, setCandidates] = useState<SessionRow[]>([])
  const [marked, setMarked] = useState<SessionRow[]>([])
  const [organizerError, setOrganizerError] = useState('')
  const [candidateSel, setCandidateSel] = useState<Set<string>>(new Set())
  const [markedSel, setMarkedSel] = useState<Set<string>>(new Set())

  // ── provider / model 选项（终端同源采集叶；只保留能钉到 adapter+model 的行）──
  const providerOptions = useMemo(() => {
    const m = new Map<string, string>()
    for (const o of catalog.options) {
      if (!o.adapter || o.disabled) continue
      if (!m.has(o.adapter)) m.set(o.adapter, o.group || o.adapter)
    }
    return [...m.entries()].map(([id, label]) => ({ id, label }))
  }, [catalog.options])

  const modelOptions = useMemo(() => {
    return catalog.options
      .filter((o) => o.adapter === provider && !!o.model && !o.disabled)
      .map((o) => ({ id: String(o.model), label: o.label || String(o.model) }))
  }, [catalog.options, provider])

  useEffect(() => {
    if (!provider && providerOptions.length > 0) setProvider(providerOptions[0].id)
  }, [provider, providerOptions])

  useEffect(() => {
    if (modelOptions.length === 0) {
      if (model) setModel('')
      return
    }
    if (!modelOptions.some((m) => m.id === model)) setModel(modelOptions[0].id)
  }, [modelOptions, model])

  // ── 数据加载 ────────────────────────────────────────────────────────────
  const loadRecords = useCallback(async () => {
    const api = bridge()
    if (!api.apiTestList) {
      setListError('API 测试记录不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    setLoading(true)
    try {
      const res = await api.apiTestList({})
      if (!res.ok) {
        setListError(res.error || '读取测试记录失败')
        return
      }
      setRecords(res.records || [])
      setListError('')
      // 最近一次清理的审计信息（自动/手动都会写）。读不到就保持旧值。
      const sres = api.apiTestSummary ? await api.apiTestSummary().catch(() => null) : null
      if (sres?.ok) setLastCleanup(sres.summary?.lastCleanup || null)
    } catch (e) {
      setListError(`读取测试记录失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  const loadOrganizer = useCallback(async () => {
    const api = bridge()
    if (!api.apiTestSuspects) return
    try {
      const res = await api.apiTestSuspects()
      if (!res.ok) {
        setOrganizerError(res.error || '读取历史会话失败')
        return
      }
      setCandidates(res.candidates || [])
      setMarked(res.marked || [])
      setOrganizerError('')
    } catch (e) {
      setOrganizerError(`读取历史会话失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [])

  const loadSettings = useCallback(async () => {
    const api = bridge()
    if (!api.getSettings) return
    try {
      const s = await api.getSettings()
      setRetention(typeof s.apiTestRetention === 'string' ? s.apiTestRetention : '7d')
      setAutoCleanup(s.apiTestAutoCleanup !== false)
    } catch {
      /* 读不到就用默认值，不阻塞页面 */
    }
  }, [])

  useEffect(() => {
    void loadRecords()
    void loadOrganizer()
    void loadSettings()
    const api = bridge()
    const offApi = api.onApiTestsChanged?.(() => {
      void loadRecords()
      void loadOrganizer()
    })
    const onSessions = () => void loadOrganizer()
    window.addEventListener('khy:sessions-changed', onSessions)
    return () => {
      offApi?.()
      window.removeEventListener('khy:sessions-changed', onSessions)
    }
  }, [loadRecords, loadOrganizer, loadSettings])

  // ── 过滤（纯前端；记录量级 = 测试次数）────────────────────────────────
  const providerFilterOptions = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of records) {
      if (r.provider && !m.has(r.provider)) m.set(r.provider, r.providerLabel || r.provider)
    }
    return [...m.entries()].map(([id, label]) => ({ id, label }))
  }, [records])

  const modelFilterOptions = useMemo(() => {
    const m = new Set<string>()
    for (const r of records) {
      if (r.model && (!providerFilter || r.provider === providerFilter)) m.add(r.model)
    }
    return [...m]
  }, [records, providerFilter])

  useEffect(() => {
    if (modelFilter && !modelFilterOptions.includes(modelFilter)) setModelFilter('')
  }, [modelFilterOptions, modelFilter])

  const visible = useMemo(() => {
    const now = Date.now()
    const since =
      timeFilter === 'today'
        ? new Date(new Date().setHours(0, 0, 0, 0)).getTime()
        : timeFilter === '7d'
          ? now - 7 * 24 * 60 * 60 * 1000
          : timeFilter === '30d'
            ? now - 30 * 24 * 60 * 60 * 1000
            : 0
    const q = search.trim().toLowerCase()
    return records.filter((r) => {
      if (statusFilter === 'ok' && !r.ok) return false
      if (statusFilter === 'failed' && r.ok) return false
      if (archiveFilter === 'active' && r.archived) return false
      if (archiveFilter === 'archived' && !r.archived) return false
      if (providerFilter && r.provider !== providerFilter) return false
      if (modelFilter && r.model !== modelFilter) return false
      if (since > 0 && r.createdAt < since) return false
      if (q) {
        const hay = [r.provider, r.providerLabel, r.model, r.error, r.verdict, r.testType]
          .join(' ')
          .toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [records, statusFilter, archiveFilter, timeFilter, providerFilter, modelFilter, search])

  const toggleSel = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // ── 运行测试 ────────────────────────────────────────────────────────────
  const runTest = async () => {
    const api = bridge()
    if (!api.apiTestRun) {
      setRunError('API 测试不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    if (!provider || !model) {
      setRunError('请先选择供应商与模型')
      return
    }
    setRunning(true)
    setRunError('')
    setLastResult(null)
    try {
      const label = providerOptions.find((p) => p.id === provider)?.label || provider
      const res = await api.apiTestRun({ provider, model, testType, providerLabel: label })
      if (res.record) setLastResult(res.record)
      if (!res.ok) setRunError(res.error || '测试失败')
      await loadRecords()
    } catch (e) {
      setRunError(`测试失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setRunning(false)
    }
  }

  // ── 记录操作 ────────────────────────────────────────────────────────────
  const deleteSelected = async () => {
    const api = bridge()
    if (!api.apiTestDelete || selected.size === 0) return
    const ids = [...selected]
    // 删除前预览：至少让人看见「删的是哪几条」，而不是只给一个数字。
    const preview = records
      .filter((r) => selected.has(r.id))
      .slice(0, 5)
      .map((r) => `· ${r.providerLabel || r.provider} · ${r.model} · ${TEST_TYPE_LABEL[r.testType] || r.testType} · ${fmtTime(r.createdAt)}`)
      .join('\n')
    const more = ids.length > 5 ? `\n… 另有 ${ids.length - 5} 条` : ''
    if (!window.confirm(`将删除 ${ids.length} 条测试记录（不可恢复）：\n\n${preview}${more}\n\n确定继续？`)) return
    const res = await api.apiTestDelete(ids)
    if (!res.ok) {
      window.alert(res.error || '删除失败')
      return
    }
    setSelected(new Set())
    await loadRecords()
  }

  const toggleImportant = async (r: ApiTestRecord) => {
    const api = bridge()
    if (!api.apiTestSetImportant) return
    const res = await api.apiTestSetImportant(r.id, !r.important)
    if (!res.ok) window.alert(res.error || '更新失败')
    await loadRecords()
  }

  const toggleArchived = async (r: ApiTestRecord) => {
    const api = bridge()
    if (!api.apiTestSetArchived) return
    const res = await api.apiTestSetArchived(r.id, !r.archived)
    if (!res.ok) window.alert(res.error || '更新失败')
    await loadRecords()
  }

  const deleteOne = async (r: ApiTestRecord) => {
    const api = bridge()
    if (!api.apiTestDelete) return
    if (!window.confirm(`删除这条测试记录？\n${r.providerLabel || r.provider} · ${r.model} · ${TEST_TYPE_LABEL[r.testType] || r.testType}`)) return
    const res = await api.apiTestDelete([r.id])
    if (!res.ok) window.alert(res.error || '删除失败')
    await loadRecords()
  }

  // ── 保留策略 / 清理 ─────────────────────────────────────────────────────
  const saveRetention = async (value: string) => {
    setRetention(value)
    setPreviewCount(null)
    const api = bridge()
    try {
      await api.setSetting?.('apiTestRetention', value)
    } catch {
      window.alert('保留策略保存失败：设置未能落盘')
    }
  }

  const saveAutoCleanup = async (value: boolean) => {
    setAutoCleanup(value)
    setPreviewCount(null)
    const api = bridge()
    try {
      await api.setSetting?.('apiTestAutoCleanup', value)
    } catch {
      window.alert('自动清理开关保存失败：设置未能落盘')
    }
  }

  const previewCleanup = async () => {
    const api = bridge()
    if (!api.apiTestPreviewCleanup) return
    const ms = RETENTION_MS[retention] || 0
    if (!ms) {
      setCleanupMsg('当前为「永久保留」：没有可自动清理的记录')
      setPreviewCount(0)
      return
    }
    const res = await api.apiTestPreviewCleanup(ms)
    if (!res.ok) {
      setCleanupMsg(res.error || '统计失败')
      return
    }
    const n = res.preview?.count ?? 0
    setPreviewCount(n)
    setCleanupMsg(n > 0 ? `按当前策略将清理 ${n} 条测试记录（重要记录已排除）` : '没有到期的测试记录')
  }

  const runCleanup = async () => {
    const api = bridge()
    if (!api.apiTestCleanup) return
    const ms = RETENTION_MS[retention] || 0
    if (!ms) {
      setCleanupMsg('当前为「永久保留」：不执行清理')
      return
    }
    // 先预览再确认：数量必须让用户看见。
    const prev = await api.apiTestPreviewCleanup?.(ms)
    const n = prev?.preview?.count ?? 0
    if (n === 0) {
      setCleanupMsg('没有到期的测试记录')
      setPreviewCount(0)
      return
    }
    if (!window.confirm(`将清理 ${n} 条测试记录（重要记录已排除，普通聊天不受影响）。确定继续？`)) return
    const res = await api.apiTestCleanup({ olderThanMs: ms })
    if (!res.ok) {
      setCleanupMsg(res.error || res.reason || '清理失败：原始记录已保留')
      return
    }
    setCleanupMsg(res.skipped ? `清理已在别处执行：${res.reason || ''}` : `已清理 ${res.deleted ?? 0} 条测试记录`)
    setPreviewCount(null)
    await loadRecords()
  }

  // ── 历史会话整理 ────────────────────────────────────────────────────────
  const markCandidates = async () => {
    const api = bridge()
    if (!api.apiTestMarkSession || candidateSel.size === 0) return
    const ids = [...candidateSel]
    if (!window.confirm(`将把 ${ids.length} 条历史会话标记为 API 测试（从普通列表移入测试管理面，可随时恢复）。确定继续？`)) return
    let failed = 0
    for (const id of ids) {
      const res = await api.apiTestMarkSession(id, true)
      if (!res.ok) failed += 1
    }
    setCandidateSel(new Set())
    if (failed > 0) window.alert(`${failed} 条标记失败：请刷新后重试`)
    await loadOrganizer()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  const restoreMarked = async (id: string) => {
    const api = bridge()
    if (!api.apiTestMarkSession) return
    const res = await api.apiTestMarkSession(id, false)
    if (!res.ok) window.alert(res.error || '恢复失败')
    await loadOrganizer()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  const deleteMarked = async () => {
    const api = bridge()
    if (!api.apiTestDeleteSessions || markedSel.size === 0) return
    const ids = [...markedSel]
    const preview = marked
      .filter((m) => markedSel.has(m.sessionId))
      .slice(0, 5)
      .map((m) => `· ${m.title || '(无标题)'} · ${m.messageCount} 条消息`)
      .join('\n')
    const more = ids.length > 5 ? `\n… 另有 ${ids.length - 5} 条` : ''
    if (!window.confirm(
      `将永久删除 ${ids.length} 条已标记为 API 测试的历史会话（含其消息记录，不可恢复）：\n\n` +
      `${preview}${more}\n\n普通聊天不会被删除。确定继续？`
    )) return
    const res = await api.apiTestDeleteSessions(ids)
    if (!res.ok) {
      window.alert(res.error || '删除失败')
      return
    }
    const skipped = res.skipped?.length || 0
    if (skipped > 0) window.alert(`${skipped} 条未删除（未标记为 API 测试或已不存在）`)
    setMarkedSel(new Set())
    await loadOrganizer()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  const allVisibleSelected = visible.length > 0 && visible.every((r) => selected.has(r.id))

  return (
    <div className="h-full overflow-auto bg-panel text-foreground">
      <div className="khy-content-col py-6">
        {/* 顶栏 */}
        <div className="flex items-center gap-3 mb-5">
          <button
            type="button"
            onClick={() => { window.location.hash = '' }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-sm text-foreground/70 hover:text-foreground hover:bg-surface-hover transition-colors"
            title="返回工作区"
          >
            <Icon name="chevron-left" size={14} />
            返回工作区
          </button>
          <div className="flex-1" />
          <span className="text-xs text-foreground-muted">
            测试记录独立存储，不会出现在左侧聊天列表
          </span>
        </div>

        <h1 className="text-xl font-bold mb-1">API 测试记录</h1>
        <p className="text-sm text-foreground-muted mb-6 leading-relaxed">
          用于确认模型 API 是否恢复。测试经现有 Provider / 模型路由 / API 网关发出，
          结果单独归档；普通聊天默认永不被识别、移动或删除。
        </p>

        {/* 运行测试 */}
        <section className="rounded-xl border border-border bg-surface p-4 mb-6">
          <div className="text-sm font-medium mb-3">运行一次连通性测试</div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-foreground-muted">供应商</span>
              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm text-foreground"
              >
                {providerOptions.length === 0 && <option value="">（未采集到可用供应商）</option>}
                {providerOptions.map((p) => (
                  <option key={p.id} value={p.id}>{p.label}（{p.id}）</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-foreground-muted">模型</span>
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm text-foreground"
              >
                {modelOptions.length === 0 && <option value="">（该供应商没有可选模型）</option>}
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-foreground-muted">测试方式</span>
              <select
                value={testType}
                onChange={(e) => setTestType(e.target.value as 'text' | 'stream' | 'tool')}
                className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm text-foreground"
              >
                <option value="text">简单文本请求</option>
                <option value="stream">流式响应测试</option>
                <option value="tool">工具调用测试</option>
              </select>
            </label>
            <div className="flex items-end">
              <button
                type="button"
                onClick={() => void runTest()}
                disabled={running || !provider || !model}
                className="w-full px-3 py-2 rounded-md text-sm font-medium bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
              >
                {running ? '测试中…' : '开始测试'}
              </button>
            </div>
          </div>
          <div className="mt-2 text-[11px] text-foreground-muted leading-relaxed">
            三种方式分别判定：文本成功不代表流式可用，流式成功也不代表支持工具调用。
            API 配置沿用当前 Provider 的密钥池与端点（由网关解析，测试不读取、不展示任何 API Key）。
          </div>
          {runError && (
            <div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {runError}
            </div>
          )}
          {lastResult && (
            <div className={`mt-3 rounded-lg border px-3 py-2 text-xs ${lastResult.ok ? 'border-success/40 bg-success/10' : 'border-destructive/40 bg-destructive/10'}`}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="font-medium">{lastResult.ok ? '通过' : '失败'}</span>
                <span>{lastResult.providerLabel || lastResult.provider}</span>
                <span>{lastResult.model}</span>
                <span>{TEST_TYPE_LABEL[lastResult.testType] || lastResult.testType}</span>
                <span>HTTP {lastResult.httpStatus ?? '—'}</span>
                <span>耗时 {fmtMs(lastResult.latencyMs)}</span>
                <span>{fmtTime(lastResult.createdAt)}</span>
              </div>
              {(lastResult.error || lastResult.detail) && (
                <div className="mt-1 text-foreground-muted break-words">
                  {lastResult.error || lastResult.detail}
                </div>
              )}
            </div>
          )}
        </section>

        {/* 过滤 + 列表 */}
        <section className="rounded-xl border border-border bg-surface p-4 mb-6">
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <span className="text-sm font-medium mr-1">测试记录</span>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as 'all' | 'ok' | 'failed')} className="khy-select bg-input border border-input-border rounded-md px-2 py-1 text-xs">
              <option value="all">全部结果</option>
              <option value="ok">仅成功</option>
              <option value="failed">仅失败</option>
            </select>
            <select value={archiveFilter} onChange={(e) => setArchiveFilter(e.target.value as 'active' | 'archived' | 'all')} className="khy-select bg-input border border-input-border rounded-md px-2 py-1 text-xs">
              <option value="active">未归档</option>
              <option value="archived">已归档</option>
              <option value="all">全部归档状态</option>
            </select>
            <select value={timeFilter} onChange={(e) => setTimeFilter(e.target.value as 'all' | 'today' | '7d' | '30d')} className="khy-select bg-input border border-input-border rounded-md px-2 py-1 text-xs">
              <option value="all">全部时间</option>
              <option value="today">今天</option>
              <option value="7d">近 7 天</option>
              <option value="30d">近 30 天</option>
            </select>
            <select
              value={providerFilter}
              onChange={(e) => { setProviderFilter(e.target.value); setModelFilter('') }}
              className="khy-select bg-input border border-input-border rounded-md px-2 py-1 text-xs"
            >
              <option value="">全部供应商</option>
              {providerFilterOptions.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
            <select
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              className="khy-select bg-input border border-input-border rounded-md px-2 py-1 text-xs"
            >
              <option value="">全部模型</option>
              {modelFilterOptions.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索供应商 / 模型 / 错误…"
              className="flex-1 min-w-[180px] bg-input border border-input-border rounded-md px-2 py-1 text-xs text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
            />
            <button
              type="button"
              onClick={() => void loadRecords()}
              className="px-2.5 py-1 rounded-md text-xs border border-border text-foreground/70 hover:bg-surface-hover"
            >
              刷新
            </button>
            <button
              type="button"
              onClick={() => void deleteSelected()}
              disabled={selected.size === 0}
              className="px-2.5 py-1 rounded-md text-xs border border-destructive/40 text-destructive hover:bg-destructive/10 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              删除所选（{selected.size}）
            </button>
          </div>

          {listError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive mb-2">{listError}</div>
          )}
          {loading && records.length === 0 ? (
            <div className="py-10 text-center text-sm text-foreground-muted">正在读取测试记录…</div>
          ) : visible.length === 0 ? (
            <div className="py-10 text-center text-sm text-foreground-muted">
              {records.length === 0 ? '还没有测试记录：点上方「开始测试」跑一次' : '没有符合筛选条件的测试记录'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-foreground-muted border-b border-border">
                    <th className="py-2 pr-2 w-8">
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={() => {
                          setSelected((prev) => {
                            const next = new Set(prev)
                            if (allVisibleSelected) visible.forEach((r) => next.delete(r.id))
                            else visible.forEach((r) => next.add(r.id))
                            return next
                          })
                        }}
                        aria-label="全选当前列表"
                      />
                    </th>
                    <th className="py-2 pr-3">结果</th>
                    <th className="py-2 pr-3">供应商 / 模型</th>
                    <th className="py-2 pr-3">方式</th>
                    <th className="py-2 pr-3">HTTP</th>
                    <th className="py-2 pr-3">耗时</th>
                    <th className="py-2 pr-3">时间</th>
                    <th className="py-2 pr-3">说明</th>
                    <th className="py-2 pr-2 text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((r) => (
                    <tr key={r.id} className="border-b border-border/60 align-top">
                      <td className="py-2 pr-2">
                        <input
                          type="checkbox"
                          checked={selected.has(r.id)}
                          onChange={() => toggleSel(r.id)}
                          aria-label={`选择记录 ${r.id}`}
                        />
                      </td>
                      <td className="py-2 pr-3 whitespace-nowrap">
                        <span className={`inline-flex items-center gap-1 ${r.ok ? 'text-success-text' : 'text-destructive'}`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${r.ok ? 'bg-success' : 'bg-destructive'}`} />
                          {r.ok ? '成功' : '失败'}
                        </span>
                        {r.important && <span className="ml-1 text-[10px] px-1 rounded bg-brand/15 text-brand">重要</span>}
                        {r.archived && <span className="ml-1 text-[10px] px-1 rounded bg-foreground/10 text-foreground-muted">已归档</span>}
                      </td>
                      <td className="py-2 pr-3">
                        <div className="text-foreground">{r.providerLabel || r.provider}</div>
                        <div className="text-foreground-muted break-all">{r.model}</div>
                      </td>
                      <td className="py-2 pr-3 whitespace-nowrap">{TEST_TYPE_LABEL[r.testType] || r.testType}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">{r.httpStatus ?? '—'}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">{fmtMs(r.latencyMs)}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">{fmtTime(r.createdAt)}</td>
                      <td className="py-2 pr-3 max-w-[280px]">
                        <div className="text-foreground-muted break-words line-clamp-3" title={r.error || r.detail || r.verdict}>
                          {r.error || r.detail || r.verdict || '—'}
                        </div>
                      </td>
                      <td className="py-2 pr-2 whitespace-nowrap text-right">
                        <button type="button" onClick={() => void toggleImportant(r)} className="px-1.5 py-0.5 rounded hover:bg-surface-hover text-foreground-muted hover:text-foreground" title={r.important ? '取消重要（恢复可自动清理）' : '标记重要（排除自动清理）'}>
                          {r.important ? '取消重要' : '标记重要'}
                        </button>
                        <button type="button" onClick={() => void toggleArchived(r)} className="ml-1 px-1.5 py-0.5 rounded hover:bg-surface-hover text-foreground-muted hover:text-foreground">
                          {r.archived ? '取消归档' : '归档'}
                        </button>
                        <button type="button" onClick={() => void deleteOne(r)} className="ml-1 px-1.5 py-0.5 rounded text-destructive hover:bg-destructive/10">
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* 保留策略 */}
        <section className="rounded-xl border border-border bg-surface p-4 mb-6">
          <div className="text-sm font-medium mb-2">自动清理</div>
          <p className="text-xs text-foreground-muted mb-3 leading-relaxed">
            只清理明确标记为 API 测试的记录；普通聊天不在本存储内，物理上不会被清理。
            标记为「重要」的记录永远排除在自动清理之外。清理前可先预览数量。
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <select
              value={retention}
              onChange={(e) => void saveRetention(e.target.value)}
              disabled={!autoCleanup}
              className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm disabled:opacity-60"
            >
              {RETENTION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
            <label className="inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={autoCleanup} onChange={(e) => void saveAutoCleanup(e.target.checked)} />
              启用自动清理（应用启动后与每 6 小时执行）
            </label>
            <button type="button" onClick={() => void previewCleanup()} className="px-2.5 py-1.5 rounded-md text-xs border border-border hover:bg-surface-hover">
              预览待清理数量
            </button>
            <button type="button" onClick={() => void runCleanup()} className="px-2.5 py-1.5 rounded-md text-xs border border-destructive/40 text-destructive hover:bg-destructive/10">
              立即清理
            </button>
            {previewCount != null && (
              <span className="text-xs text-foreground-muted">待清理：{previewCount} 条</span>
            )}
          </div>
          {cleanupMsg && <div className="mt-2 text-xs text-foreground-muted">{cleanupMsg}</div>}
          {lastCleanup && (
            <div className="mt-1 text-[11px] text-foreground-muted">
              最近一次清理：{lastCleanup.deleted} 条 · {fmtTime(lastCleanup.at)}
              （保留期 {Math.round(lastCleanup.olderThanMs / 86400000)} 天）
            </div>
          )}
        </section>

        {/* 历史会话整理 */}
        <section className="rounded-xl border border-border bg-surface p-4">
          <div className="text-sm font-medium mb-2">历史会话整理</div>
          <p className="text-xs text-foreground-muted mb-3 leading-relaxed">
            下面是「疑似测试对话」的建议列表：首条消息是一句典型连通性测试用语，且会话不超过 2 条消息。
            这只是建议，<strong className="text-foreground/80">不会自动标记或删除</strong>；
            请逐条确认后手动标记。普通聊天默认永远不会被归入测试类别。
          </p>
          {organizerError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive mb-2">{organizerError}</div>
          )}

          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-medium">疑似测试对话（{candidates.length}）</span>
            <button
              type="button"
              onClick={() => void markCandidates()}
              disabled={candidateSel.size === 0}
              className="px-2 py-1 rounded-md text-xs border border-brand/40 text-brand hover:bg-brand/10 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              标记为 API 测试（{candidateSel.size}）
            </button>
          </div>
          {candidates.length === 0 ? (
            <div className="text-xs text-foreground-muted py-3">没有发现疑似测试对话。</div>
          ) : (
            <div className="space-y-1 max-h-64 overflow-auto mb-4">
              {candidates.map((c) => (
                <label key={c.sessionId} className="flex items-start gap-2 px-2 py-1.5 rounded-md hover:bg-surface-hover cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={candidateSel.has(c.sessionId)}
                    onChange={() => {
                      setCandidateSel((prev) => {
                        const next = new Set(prev)
                        if (next.has(c.sessionId)) next.delete(c.sessionId)
                        else next.add(c.sessionId)
                        return next
                      })
                    }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs text-foreground truncate" title={c.title}>{c.title || '(无标题)'}</span>
                    <span className="block text-[11px] text-foreground-muted truncate" title={c.suspectReason}>{c.suspectReason}</span>
                  </span>
                  <span className="text-[11px] text-foreground-muted shrink-0">{fmtTime(c.updatedAt)}</span>
                </label>
              ))}
            </div>
          )}

          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-medium">已标记的测试会话（{marked.length}）</span>
            <button
              type="button"
              onClick={() => void deleteMarked()}
              disabled={markedSel.size === 0}
              className="px-2 py-1 rounded-md text-xs border border-destructive/40 text-destructive hover:bg-destructive/10 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              删除所选（{markedSel.size}）
            </button>
          </div>
          {marked.length === 0 ? (
            <div className="text-xs text-foreground-muted py-3">还没有被标记的历史会话。</div>
          ) : (
            <div className="space-y-1 max-h-64 overflow-auto">
              {marked.map((m) => (
                <div key={m.sessionId} className="flex items-start gap-2 px-2 py-1.5 rounded-md hover:bg-surface-hover">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={markedSel.has(m.sessionId)}
                    onChange={() => {
                      setMarkedSel((prev) => {
                        const next = new Set(prev)
                        if (next.has(m.sessionId)) next.delete(m.sessionId)
                        else next.add(m.sessionId)
                        return next
                      })
                    }}
                    aria-label={`选择已标记会话 ${m.sessionId}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs text-foreground truncate" title={m.title}>{m.title || '(无标题)'}</span>
                    <span className="block text-[11px] text-foreground-muted truncate">{m.messageCount} 条消息 · {fmtTime(m.updatedAt)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void restoreMarked(m.sessionId)}
                    className="text-[11px] px-1.5 py-0.5 rounded border border-border text-foreground/70 hover:bg-surface-hover shrink-0"
                  >
                    恢复为普通聊天
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
