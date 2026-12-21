// ChatOrganizerPage.tsx — 智能整理中心（本地规则，零 AI / 零 Token）。
//
// 任务书 §五 / §六 / §七：
//   · 本地扫描（不调用任何模型）、进度、可取消、按项目/分组筛选；
//   · 按分类查看、查看识别原因与评分、对话预览；
//   · 批量归档 / 批量恢复 / 批量删除（仅限已归档或已标记测试的会话）；
//   · 一键整理先展示预览与数量，用户确认后才执行；
//   · 默认归档，不永久删除；提供撤销最近一次整理。
//
// 数据真源在主进程 chatOrganizer.ts；本页不缓存第二份，也不在渲染层做分类。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../ui/Icon'
import { useAppSelector } from '../../state/store'

type Category =
  | 'high_confidence_test'
  | 'duplicate'
  | 'temporary_debug'
  | 'normal'
  | 'important'
  | 'uncertain'

type OrgItem = {
  sessionId: string
  title: string
  firstUserMessage: string
  model: string
  cwd: string
  projectDir: string
  messageCount: number
  createdAt: number
  updatedAt: number
  hasCode: boolean
  hasAttachment: boolean
  userTurns: number
  totalChars: number
  recentlyActive: boolean
  protected: boolean
  phraseLevel: 'none' | 'weak' | 'strong'
  phrase: string
  duplicateGroup: number
  duplicateSize: number
  duplicateOf: string
  isDuplicatePrimary: boolean
  burst: boolean
  category: Category
  categoryLabel: string
  score: number
  confidence: number
  reasons: string[]
  recommendedAction: 'mark_api_test' | 'archive' | 'review' | 'keep'
  recommendationLabel: string
  protectionReason: string
}

type ScanSummary = {
  total: number
  scanned: number
  cancelled: boolean
  actionable: number
  protected: number
  counts: Record<string, number>
  /** 断点续扫：命中持久指纹缓存、无需重读消息的会话数 */
  cacheHits?: number
  cacheMisses?: number
}

type ArchivedRow = {
  sessionId: string
  title: string
  firstUserMessage: string
  messageCount: number
  createdAt: number
  updatedAt: number
  archivedAt: number
  cwd: string
  projectDir: string
  sessionType: string
  starred: boolean
  pinned: boolean
  important: boolean
}

type PreviewPayload = {
  sessionId: string
  title: string
  messageCount: number
  totalLines: number
  truncated: boolean
  messages: Array<{ role: string; text: string; at: number }>
}

type OrganizerConfig = {
  weights: Record<string, number>
  thresholds: Record<string, number>
}

type Bridge = {
  organizerScan?: (input?: {
    scope?: 'all' | 'project'
    projectDir?: string
    excludeSessionId?: string
  }) => Promise<{
    ok: boolean
    scanId?: string
    error?: string
  }>
  organizerCancelScan?: (scanId?: string) => Promise<{ ok: boolean; error?: string }>
  organizerResults?: (scanId: string) => Promise<{
    ok: boolean
    items?: OrgItem[]
    summary?: ScanSummary
    finishedAt?: number
    error?: string
  }>
  organizerPreview?: (sessionId: string) => Promise<{ ok: boolean; preview?: PreviewPayload; error?: string }>
  organizerApply?: (input: {
    op: 'archive' | 'mark_api_test'
    ids: string[]
    origin?: string
    currentSessionId?: string
  }) => Promise<{
    ok: boolean
    applied?: number
    skipped?: Array<{ sessionId: string; reason: string }>
    journalId?: string
    undoWarning?: string
    error?: string
  }>
  organizerUndo?: (journalId?: string) => Promise<{
    ok: boolean
    restored?: number
    skipped?: Array<{ sessionId: string; reason: string }>
    error?: string
  }>
  organizerListArchived?: () => Promise<{ ok: boolean; sessions?: ArchivedRow[]; error?: string }>
  organizerRestore?: (input: { ids: string[] }) => Promise<{ ok: boolean; restored?: number; error?: string }>
  organizerDeleteArchived?: (input: { ids: string[]; currentSessionId?: string }) => Promise<{
    ok: boolean
    deleted?: number
    skipped?: Array<{ sessionId: string; reason: string }>
    error?: string
  }>
  organizerGetConfig?: () => Promise<{
    ok: boolean
    config?: OrganizerConfig
    defaults?: OrganizerConfig
    autoScan?: string
    lastScan?: { at: number; summary: ScanSummary; auto?: boolean } | null
    latestJournal?: { id: string; op: string; at: number } | null
    error?: string
  }>
  organizerSetConfig?: (input: { config?: OrganizerConfig; autoScan?: string }) => Promise<{
    ok: boolean
    error?: string
  }>
  onOrganizerProgress?: (cb: (payload: Record<string, unknown>) => void) => () => void
  onOrganizerScanAvailable?: (cb: (payload: Record<string, unknown>) => void) => () => void
  listSessions?: (limit?: number) => Promise<{ ok: boolean; sessions?: Array<{ cwd?: string; projectDir?: string }> }>
  listSessionGroups?: (limit?: number) => Promise<{
    ok: boolean
    result?: {
      groups?: Array<{ id: string; title: string; color?: string }>
      assignment?: Record<string, string>
    }
    error?: string
  }>
}

function bridge(): Bridge {
  return ((window as unknown as { __KHYOS__?: Bridge }).__KHYOS__ || {}) as Bridge
}

const CATEGORY_ORDER: Category[] = [
  'high_confidence_test',
  'duplicate',
  'temporary_debug',
  'uncertain',
  'normal',
  'important',
]

const CATEGORY_TONE: Record<Category, string> = {
  high_confidence_test: 'bg-destructive/10 text-destructive border-destructive/30',
  duplicate: 'bg-warning/10 text-warning-text border-warning/30',
  temporary_debug: 'bg-brand/10 text-brand border-brand/30',
  uncertain: 'bg-foreground/5 text-foreground-muted border-border',
  normal: 'bg-success/10 text-success-text border-success/30',
  important: 'bg-primary/10 text-primary border-primary/30',
}

function fmtTime(ts: number): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function projectLabel(item: { cwd?: string; projectDir?: string }): string {
  const raw = String(item.cwd || item.projectDir || '')
  if (!raw) return '（无项目）'
  const parts = raw.split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : raw
}

const WEIGHT_FIELDS: Array<{ key: string; label: string }> = [
  { key: 'testPhrase', label: '整句测试用语' },
  { key: 'weakPhrase', label: '短句含测试词' },
  { key: 'duplicate', label: '高度重复' },
  { key: 'singleTurn', label: '只有一轮交互' },
  { key: 'burst', label: '连续创建' },
  { key: 'hasCode', label: '包含代码' },
  { key: 'hasAttachment', label: '包含附件' },
  { key: 'multiTurn', label: '多轮有效讨论' },
]

const THRESHOLD_FIELDS: Array<{ key: string; label: string }> = [
  { key: 'highTest', label: '高置信度阈值' },
  { key: 'debugMin', label: '临时调试阈值' },
  { key: 'uncertainMin', label: '不确定阈值' },
]

export function ChatOrganizerPage() {
  const api = bridge()
  // 当前正在使用的会话：扫描时排除、应用时服务端再兜底拒绝（§八.9）。
  const currentSessionId = useAppSelector((s) => s.message.currentSessionId || '')
  const [scopeMode, setScopeMode] = useState<'all' | 'project'>('all')
  const [projectDir, setProjectDir] = useState('')
  const [projectOptions, setProjectOptions] = useState<string[]>([])
  const [groupOptions, setGroupOptions] = useState<Array<{ id: string; title: string }>>([])
  const [groupAssignment, setGroupAssignment] = useState<Record<string, string>>({})
  const [groupFilter, setGroupFilter] = useState('')

  const [scanning, setScanning] = useState(false)
  const [scanId, setScanId] = useState('')
  const scanIdRef = useRef('')
  const [progress, setProgress] = useState<{ processed: number; total: number; found: number; phase: string }>({
    processed: 0,
    total: 0,
    found: 0,
    phase: 'idle',
  })
  const [scanError, setScanError] = useState('')
  const [items, setItems] = useState<OrgItem[]>([])
  const [summary, setSummary] = useState<ScanSummary | null>(null)
  const [finishedAt, setFinishedAt] = useState(0)
  const [categoryFilter, setCategoryFilter] = useState<'all' | Category>('all')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [appliedIds, setAppliedIds] = useState<Set<string>>(new Set())
  const [visibleLimit, setVisibleLimit] = useState(120)

  const [preview, setPreview] = useState<PreviewPayload | null>(null)
  const [previewError, setPreviewError] = useState('')

  const [archived, setArchived] = useState<ArchivedRow[]>([])
  const [archivedSel, setArchivedSel] = useState<Set<string>>(new Set())
  const [archivedError, setArchivedError] = useState('')

  const [config, setConfig] = useState<OrganizerConfig | null>(null)
  const [defaults, setDefaults] = useState<OrganizerConfig | null>(null)
  const [autoScan, setAutoScan] = useState('off')
  const [lastScan, setLastScan] = useState<{ at: number; summary: ScanSummary; auto?: boolean } | null>(null)
  const [hasJournal, setHasJournal] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [notice, setNotice] = useState('')

  const loadArchived = useCallback(async () => {
    if (!api.organizerListArchived) return
    try {
      const res = await api.organizerListArchived()
      if (!res.ok) {
        setArchivedError(res.error || '读取归档列表失败')
        return
      }
      setArchived(res.sessions || [])
      setArchivedError('')
    } catch (e) {
      setArchivedError(`读取归档列表失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [api])

  const loadConfig = useCallback(async () => {
    if (!api.organizerGetConfig) return
    try {
      const res = await api.organizerGetConfig()
      if (!res.ok) return
      if (res.config) setConfig(res.config)
      if (res.defaults) setDefaults(res.defaults)
      setAutoScan(res.autoScan || 'off')
      setLastScan(res.lastScan || null)
      setHasJournal(Boolean(res.latestJournal))
    } catch {
      /* 设置读不到不阻塞扫描 */
    }
  }, [api])

  // 项目 / 分组选项：只用于「扫描范围」与客户端筛选，不是数据真源。
  useEffect(() => {
    void api.listSessions?.(500).then((res) => {
      if (!res?.ok) return
      const set = new Set<string>()
      for (const row of res.sessions || []) {
        const p = String(row.cwd || row.projectDir || '')
        if (p) set.add(p)
      }
      setProjectOptions([...set])
    }).catch(() => {})
    void api.listSessionGroups?.(50).then((res) => {
      if (!res?.ok) return
      setGroupOptions((res.result?.groups || []).map((g) => ({ id: g.id, title: g.title })))
      setGroupAssignment(res.result?.assignment || {})
    }).catch(() => {})
  }, [api])

  useEffect(() => {
    void loadConfig()
    void loadArchived()
  }, [loadConfig, loadArchived])

  const loadResults = useCallback(async (id: string) => {
    if (!api.organizerResults || !id) return
    try {
      const res = await api.organizerResults(id)
      if (!res.ok) {
        setScanError(res.error || '读取扫描结果失败')
        return
      }
      setItems(res.items || [])
      setSummary(res.summary || null)
      setFinishedAt(res.finishedAt || 0)
      setScanError('')
      setSelected(new Set())
      setAppliedIds(new Set())
      setVisibleLimit(120)
      void loadArchived()
    } catch (e) {
      setScanError(`读取扫描结果失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setScanning(false)
    }
  }, [api, loadArchived])

  // 订阅扫描进度与自动扫描完成事件。
  useEffect(() => {
    const offProgress = api.onOrganizerProgress?.((payload) => {
      const id = String(payload.scanId || '')
      if (!id || id !== scanIdRef.current) return
      const phase = String(payload.phase || '')
      if (typeof payload.error === 'string' && payload.error) {
        setScanError(payload.error)
        setScanning(false)
        return
      }
      setProgress({
        processed: Number(payload.processed) || 0,
        total: Number(payload.total) || 0,
        found: Number(payload.found) || 0,
        phase,
      })
      if (phase === 'done') {
        void loadResults(id)
      } else if (phase === 'cancelled') {
        // 取消的扫描不保存结果（也不产出任何建议）；直接回到可再次扫描的状态。
        setScanning(false)
      }
    })
    const offAvailable = api.onOrganizerScanAvailable?.(() => {
      void loadConfig()
    })
    return () => {
      offProgress?.()
      offAvailable?.()
    }
  }, [api, loadResults, loadConfig])

  const startScan = async () => {
    if (!api.organizerScan) {
      setScanError('智能整理不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    setScanError('')
    setNotice('')
    setScanning(true)
    setProgress({ processed: 0, total: 0, found: 0, phase: 'starting' })
    try {
      const res = await api.organizerScan({
        scope: scopeMode,
        projectDir: scopeMode === 'project' ? projectDir : '',
        excludeSessionId: currentSessionId,
      })
      if (!res.ok || !res.scanId) {
        setScanning(false)
        setScanError(res.error || '启动扫描失败')
        return
      }
      scanIdRef.current = res.scanId
      setScanId(res.scanId)
    } catch (e) {
      setScanning(false)
      setScanError(`启动扫描失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const cancelScan = async () => {
    if (!api.organizerCancelScan) return
    const res = await api.organizerCancelScan(scanIdRef.current)
    if (!res.ok) setScanError(res.error || '取消失败')
  }

  const openPreview = async (sessionId: string) => {
    if (!api.organizerPreview) return
    setPreviewError('')
    try {
      const res = await api.organizerPreview(sessionId)
      if (!res.ok || !res.preview) {
        setPreviewError(res.error || '读取预览失败')
        return
      }
      setPreview(res.preview)
    } catch (e) {
      setPreviewError(`读取预览失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const applySelected = async (op: 'archive' | 'mark_api_test') => {
    if (!api.organizerApply || selected.size === 0) return
    const ids = [...selected]
    const label = op === 'archive' ? '归档' : '标记为 API 测试'
    if (!window.confirm(
      `将${label} ${ids.length} 条会话：\n\n` +
      '· 归档：从普通列表移入「已归档」，消息原样保留，可随时恢复。\n' +
      '· 标记为 API 测试：移入「API 测试记录」，可随时恢复为普通聊天。\n\n' +
      '不会永久删除任何消息。确定继续？'
    )) return
    const res = await api.organizerApply({ op, ids, origin: 'manual', currentSessionId })
    if (!res.ok) {
      setScanError(res.error || `${label}失败`)
      return
    }
    setAppliedIds((prev) => new Set([...prev, ...ids]))
    setSelected(new Set())
    const skipped = res.skipped?.length || 0
    setNotice(
      `已${label} ${res.applied ?? 0} 条` +
      (skipped > 0 ? `；${skipped} 条被跳过（受保护或状态已变化）` : '') +
      (res.undoWarning ? `。注意：${res.undoWarning}` : '。可在下方撤销最近一次整理。')
    )
    setHasJournal(Boolean(res.journalId))
    void loadArchived()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  // 一键整理：只处理「高置信度测试」与「重复/临时调试」；不确定/正常/重要一律不动。
  const oneClickPlan = useMemo(() => {
    const mark: OrgItem[] = []
    const archive: OrgItem[] = []
    for (const item of items) {
      if (item.protected || appliedIds.has(item.sessionId)) continue
      if (item.category === 'high_confidence_test') mark.push(item)
      else if (item.category === 'duplicate' || item.category === 'temporary_debug') archive.push(item)
    }
    return { mark, archive }
  }, [items, appliedIds])

  const runOneClick = async () => {
    if (!api.organizerApply) return
    const markIds = oneClickPlan.mark.map((i) => i.sessionId)
    const archiveIds = oneClickPlan.archive.map((i) => i.sessionId)
    if (markIds.length === 0 && archiveIds.length === 0) {
      setNotice('没有可一键整理的会话：不确定任务与正常/重要任务不会被自动处理。')
      return
    }
    const sample = [...oneClickPlan.mark, ...oneClickPlan.archive]
      .slice(0, 5)
      .map((i) => `· ${i.title || i.firstUserMessage || '(无标题)'}（${i.categoryLabel}，${i.score} 分）`)
      .join('\n')
    const more = markIds.length + archiveIds.length > 5 ? '\n…' : ''
    if (!window.confirm(
      '一键整理预览（执行前请确认）：\n\n' +
      `· 移入 API 测试记录：${markIds.length} 条（高置信度测试任务）\n` +
      `· 归档：${archiveIds.length} 条（疑似重复 / 临时调试）\n` +
      `· 不确定任务：${summary?.counts?.uncertain ?? 0} 条（交人工判断，不动）\n\n` +
      `示例：\n${sample}${more}\n\n` +
      '不会永久删除任何消息；执行后可在本页撤销最近一次整理。确定继续？'
    )) return

    let applied = 0
    const skipped = { count: 0 }
    if (markIds.length > 0) {
      const res = await api.organizerApply({
        op: 'mark_api_test',
        ids: markIds,
        origin: 'one_click',
        currentSessionId,
      })
      if (!res.ok) {
        setScanError(res.error || '一键整理失败（标记测试）')
        return
      }
      applied += res.applied ?? 0
      skipped.count += res.skipped?.length || 0
      setHasJournal(Boolean(res.journalId))
      setAppliedIds((prev) => new Set([...prev, ...markIds]))
    }
    if (archiveIds.length > 0) {
      const res = await api.organizerApply({
        op: 'archive',
        ids: archiveIds,
        origin: 'one_click',
        currentSessionId,
      })
      if (!res.ok) {
        setScanError(res.error || '一键整理失败（归档）')
        return
      }
      applied += res.applied ?? 0
      skipped.count += res.skipped?.length || 0
      setHasJournal(Boolean(res.journalId))
      setAppliedIds((prev) => new Set([...prev, ...archiveIds]))
    }
    setSelected(new Set())
    setNotice(
      `一键整理完成：处理 ${applied} 条` +
      (skipped.count > 0 ? `；${skipped.count} 条被跳过（受保护或状态已变化）` : '') +
      '。未删除任何会话。'
    )
    void loadArchived()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  const undoLast = async () => {
    if (!api.organizerUndo) return
    if (!window.confirm('撤销最近一次整理？\n\n被归档的会话会恢复为普通聊天，被标记为 API 测试的会话会恢复普通聊天（受保护/状态已变化的会跳过）。')) return
    const res = await api.organizerUndo()
    if (!res.ok) {
      setNotice(res.error || '撤销失败')
      return
    }
    setHasJournal(false)
    setAppliedIds(new Set())
    setNotice(
      `已撤销 ${res.restored ?? 0} 条` +
      (res.skipped?.length ? `；${res.skipped.length} 条跳过：${res.skipped[0].reason}` : '')
    )
    void loadArchived()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  const restoreSelected = async () => {
    if (!api.organizerRestore || archivedSel.size === 0) return
    const ids = [...archivedSel]
    if (!window.confirm(`恢复 ${ids.length} 条归档会话为普通聊天？（消息原样保留）`)) return
    const res = await api.organizerRestore({ ids })
    if (!res.ok) {
      setArchivedError(res.error || '恢复失败')
      return
    }
    setArchivedSel(new Set())
    setNotice(`已恢复 ${res.restored ?? 0} 条会话`)
    void loadArchived()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  const deleteArchived = async () => {
    if (!api.organizerDeleteArchived || archivedSel.size === 0) return
    const ids = [...archivedSel]
    const previewRows = archived
      .filter((a) => archivedSel.has(a.sessionId))
      .slice(0, 5)
      .map((a) => `· ${a.title || a.firstUserMessage || '(无标题)'} · ${a.messageCount} 条消息`)
      .join('\n')
    const more = ids.length > 5 ? `\n… 另有 ${ids.length - 5} 条` : ''
    if (!window.confirm(
      `将永久删除 ${ids.length} 条已归档会话（含消息，不可恢复）：\n\n${previewRows}${more}\n\n` +
      '只允许删除已归档 / 已标记测试的会话，普通聊天不会出现在这里。建议优先用「恢复」。继续？'
    )) return
    if (!window.confirm('再次确认：永久删除不可撤销。确定删除？')) return
    const res = await api.organizerDeleteArchived({ ids, currentSessionId })
    if (!res.ok) {
      setArchivedError(res.error || '删除失败')
      return
    }
    setArchivedSel(new Set())
    setNotice(
      `已永久删除 ${res.deleted ?? 0} 条` +
      (res.skipped?.length ? `；${res.skipped.length} 条跳过（未归档或受保护）` : '')
    )
    void loadArchived()
    window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
  }

  const saveConfig = async () => {
    if (!api.organizerSetConfig || !config) return
    const res = await api.organizerSetConfig({ config })
    if (!res.ok) {
      setNotice(res.error || '保存设置失败')
      return
    }
    setNotice('评分权重与阈值已保存（仅影响本机建议，不会自动执行任何操作）')
  }

  const changeAutoScan = async (mode: string) => {
    setAutoScan(mode)
    if (!api.organizerSetConfig) return
    const res = await api.organizerSetConfig({ autoScan: mode })
    if (!res.ok) setNotice(res.error || '保存自动扫描设置失败')
    else setNotice(mode === 'off' ? '自动扫描已关闭' : `自动扫描已设为${mode === 'daily' ? '每天' : '每周'}一次（只扫描，不自动整理）`)
  }

  const filtered = useMemo(() => {
    return items.filter((item) => {
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false
      if (groupFilter && groupAssignment[item.sessionId] !== groupFilter) return false
      return true
    })
  }, [items, categoryFilter, groupFilter, groupAssignment])

  const counts = summary?.counts || {}
  const selectedVisible = filtered.slice(0, visibleLimit)
  const allVisibleSelected =
    selectedVisible.length > 0 && selectedVisible.every((i) => selected.has(i.sessionId))
  const percent = progress.total > 0 ? Math.min(100, Math.round((progress.processed / progress.total) * 100)) : 0

  return (
    <div className="h-full overflow-auto bg-panel text-foreground">
      <div className="khy-content-col py-6">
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
            全程本地规则，不调用任何 AI、不消耗 Token
          </span>
        </div>

        <h1 className="text-xl font-bold mb-1">智能整理中心</h1>
        <p className="text-sm text-foreground-muted mb-6 leading-relaxed">
          扫描历史对话，找出测试废话、重复任务与临时调试对话。默认只给建议：
          归档可恢复，永久删除仅限已归档会话；收藏 / 置顶 / 有附件 / 有代码的任务受保护。
        </p>

        {/* 扫描 */}
        <section className="rounded-xl border border-border bg-surface p-4 mb-6">
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-foreground-muted">扫描范围</span>
              <select
                value={scopeMode}
                onChange={(e) => setScopeMode(e.target.value as 'all' | 'project')}
                className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm"
                disabled={scanning}
              >
                <option value="all">全部普通聊天</option>
                <option value="project">指定项目</option>
              </select>
            </label>
            {scopeMode === 'project' && (
              <label className="flex flex-col gap-1 min-w-[260px]">
                <span className="text-xs text-foreground-muted">项目（按会话 cwd）</span>
                <select
                  value={projectDir}
                  onChange={(e) => setProjectDir(e.target.value)}
                  className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm"
                  disabled={scanning}
                >
                  <option value="">（选择项目）</option>
                  {projectOptions.map((p) => (
                    <option key={p} value={p}>{projectName(p)}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="flex flex-col gap-1">
              <span className="text-xs text-foreground-muted">按分组筛选结果</span>
              <select
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
                className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm"
                disabled={scanning}
              >
                <option value="">全部分组</option>
                {groupOptions.map((g) => (
                  <option key={g.id} value={g.id}>{g.title}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => void startScan()}
              disabled={scanning || (scopeMode === 'project' && !projectDir)}
              className="px-3 py-2 rounded-md text-sm font-medium bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
            >
              {scanning ? '扫描中…' : '开始扫描'}
            </button>
            {scanning && (
              <button
                type="button"
                onClick={() => void cancelScan()}
                className="px-3 py-2 rounded-md text-sm border border-border text-foreground/70 hover:bg-surface-hover"
              >
                取消扫描
              </button>
            )}
            <div className="flex-1" />
            <label className="flex flex-col gap-1">
              <span className="text-xs text-foreground-muted">自动扫描（只扫描，不整理）</span>
              <select
                value={autoScan}
                onChange={(e) => void changeAutoScan(e.target.value)}
                className="khy-select bg-input border border-input-border rounded-md px-2 py-1.5 text-sm"
              >
                <option value="off">关闭</option>
                <option value="daily">每天一次</option>
                <option value="weekly">每周一次</option>
              </select>
            </label>
          </div>

          {(scanning || progress.phase !== 'idle') && (
            <div className="mt-4">
              <div className="h-1.5 rounded bg-foreground/10 overflow-hidden">
                <div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} />
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-foreground-muted">
                <span>
                  {progress.phase === 'done'
                    ? '扫描完成'
                    : progress.phase === 'cancelled'
                      ? '扫描已取消：未修改任何会话；已分析指纹已缓存，再次扫描会从断点继续'
                      : `处理中 ${progress.processed}/${progress.total || '?'}`}
                </span>
                <span>疑似可整理：{progress.found}</span>
                {finishedAt > 0 && <span>完成时间：{fmtTime(finishedAt)}</span>}
              </div>
            </div>
          )}
          {lastScan && (
            <div className="mt-2 text-[11px] text-foreground-muted">
              上次{lastScan.auto ? '自动' : '手动'}扫描：{fmtTime(lastScan.at)} · 扫描 {lastScan.summary?.scanned ?? 0} 条 · 建议 {lastScan.summary?.actionable ?? 0} 条
            </div>
          )}
          {scanError && (
            <div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {scanError}
            </div>
          )}
          {notice && (
            <div className="mt-3 rounded-lg border border-brand/40 bg-brand/10 px-3 py-2 text-xs text-brand">
              {notice}
            </div>
          )}
          {previewError && (
            <div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {previewError}
            </div>
          )}
        </section>

        {/* 统计与筛选 */}
        {items.length > 0 && (
          <section className="rounded-xl border border-border bg-surface p-4 mb-6">
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <span className="text-sm font-medium mr-1">扫描结果</span>
              {summary && (summary.cacheHits || 0) > 0 && (
                <span className="text-[11px] text-foreground-muted" title="断点续扫：这些会话直接复用了上次扫描的指纹，未重复读取消息">
                  续扫缓存命中 {summary.cacheHits} 条
                </span>
              )}
              <button
                type="button"
                onClick={() => setCategoryFilter('all')}
                className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                  categoryFilter === 'all' ? 'bg-selected border-border text-foreground' : 'border-border text-foreground-muted hover:bg-surface-hover'
                }`}
              >
                全部 {summary?.scanned ?? items.length}
              </button>
              {CATEGORY_ORDER.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCategoryFilter(c)}
                  className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                    categoryFilter === c ? 'bg-selected border-border text-foreground' : 'border-border text-foreground-muted hover:bg-surface-hover'
                  }`}
                >
                  {CATEGORY_LABELS[c]} {counts[c] ?? 0}
                </button>
              ))}
              <div className="flex-1" />
              <button
                type="button"
                onClick={() => void runOneClick()}
                disabled={oneClickPlan.mark.length + oneClickPlan.archive.length === 0}
                className="px-3 py-1.5 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-50 disabled:cursor-not-allowed"
                title="先展示预览，确认后才执行；只处理高置信度测试与重复/临时调试"
              >
                一键整理（{oneClickPlan.mark.length + oneClickPlan.archive.length}）
              </button>
              <button
                type="button"
                onClick={() => void undoLast()}
                disabled={!hasJournal}
                className="px-3 py-1.5 rounded-md text-xs border border-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed"
              >
                撤销最近一次整理
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
              <button
                type="button"
                onClick={() => setSelected((prev) => {
                  const next = new Set(prev)
                  if (allVisibleSelected) selectedVisible.forEach((i) => next.delete(i.sessionId))
                  else selectedVisible.forEach((i) => next.add(i.sessionId))
                  return next
                })}
                className="px-2 py-1 rounded-md border border-border hover:bg-surface-hover"
              >
                {allVisibleSelected ? '取消全选当前列表' : '全选当前列表'}
              </button>
              <button
                type="button"
                onClick={() => void applySelected('archive')}
                disabled={selected.size === 0}
                className="px-2 py-1 rounded-md border border-border text-foreground/80 hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed"
              >
                归档所选（{selected.size}）
              </button>
              <button
                type="button"
                onClick={() => void applySelected('mark_api_test')}
                disabled={selected.size === 0}
                className="px-2 py-1 rounded-md border border-brand/40 text-brand hover:bg-brand/10 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                标记为 API 测试（{selected.size}）
              </button>
              <span className="text-foreground-muted">
                归档可从下方「已归档」恢复；不会永久删除。
              </span>
            </div>

            {filtered.length === 0 ? (
              <div className="py-10 text-center text-sm text-foreground-muted">
                当前筛选没有结果
              </div>
            ) : (
              <div className="space-y-1.5">
                {filtered.slice(0, visibleLimit).map((item) => {
                  const applied = appliedIds.has(item.sessionId)
                  const disabled = item.protected || applied
                  return (
                    <div
                      key={item.sessionId}
                      className={`flex items-start gap-3 px-3 py-2.5 rounded-lg border border-border/60 ${applied ? 'opacity-60' : ''}`}
                    >
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={selected.has(item.sessionId)}
                        disabled={disabled}
                        onChange={() => toggle(item.sessionId)}
                        aria-label={`选择 ${item.title || item.sessionId}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void openPreview(item.sessionId)}
                            className="text-sm text-foreground truncate max-w-[420px] hover:underline text-left"
                            title="查看对话预览"
                          >
                            {item.title || item.firstUserMessage || '(无标题)'}
                          </button>
                          <span className={`px-1.5 py-0.5 rounded text-[10px] border ${CATEGORY_TONE[item.category]}`}>
                            {item.categoryLabel}
                          </span>
                          <span className="text-[11px] text-foreground-muted">
                            {item.score} 分 · 置信度 {Math.round(item.confidence * 100)}%
                          </span>
                          {item.protected && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-foreground/10 text-foreground-muted">
                              受保护
                            </span>
                          )}
                          {applied && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-success/10 text-success-text">已整理</span>
                          )}
                        </div>
                        <div className="mt-1 text-[11px] text-foreground-muted leading-relaxed break-words">
                          {item.reasons.filter(Boolean).join('；')}
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-foreground-muted">
                          <span>项目：{projectLabel(item)}</span>
                          <span>{item.messageCount} 条消息</span>
                          <span>创建 {fmtTime(item.createdAt)}</span>
                          <span>更新 {fmtTime(item.updatedAt)}</span>
                          <span>推荐：{item.recommendationLabel}</span>
                          {item.hasCode && <span>含代码</span>}
                          {item.hasAttachment && <span>含附件</span>}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
            {filtered.length > visibleLimit && (
              <div className="mt-3 text-center">
                <button
                  type="button"
                  onClick={() => setVisibleLimit((n) => n + 200)}
                  className="px-3 py-1.5 rounded-md text-xs border border-border hover:bg-surface-hover"
                >
                  显示更多（剩余 {filtered.length - visibleLimit} 条）
                </button>
              </div>
            )}
          </section>
        )}

        {/* 已归档 */}
        <section className="rounded-xl border border-border bg-surface p-4 mb-6">
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <span className="text-sm font-medium">已归档会话（{archived.length}）</span>
            <button
              type="button"
              onClick={() => void restoreSelected()}
              disabled={archivedSel.size === 0}
              className="px-2 py-1 rounded-md text-xs border border-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed"
            >
              恢复所选（{archivedSel.size}）
            </button>
            <button
              type="button"
              onClick={() => void deleteArchived()}
              disabled={archivedSel.size === 0}
              className="px-2 py-1 rounded-md text-xs border border-destructive/40 text-destructive hover:bg-destructive/10 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              永久删除所选（{archivedSel.size}）
            </button>
            <div className="flex-1" />
            <button
              type="button"
              onClick={() => void loadArchived()}
              className="px-2 py-1 rounded-md text-xs border border-border text-foreground/70 hover:bg-surface-hover"
            >
              刷新
            </button>
          </div>
          <p className="text-[11px] text-foreground-muted mb-2 leading-relaxed">
            归档只是状态标记：消息与快照原样保留，可随时恢复为普通聊天。永久删除需要二次确认，且仅允许已归档 / 已标记测试的会话。
          </p>
          {archivedError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive mb-2">
              {archivedError}
            </div>
          )}
          {archived.length === 0 ? (
            <div className="text-xs text-foreground-muted py-3">还没有归档的会话。</div>
          ) : (
            <div className="space-y-1 max-h-80 overflow-auto">
              {archived.map((row) => (
                <div key={row.sessionId} className="flex items-start gap-2 px-2 py-1.5 rounded-md hover:bg-surface-hover">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={archivedSel.has(row.sessionId)}
                    onChange={() => {
                      setArchivedSel((prev) => {
                        const next = new Set(prev)
                        if (next.has(row.sessionId)) next.delete(row.sessionId)
                        else next.add(row.sessionId)
                        return next
                      })
                    }}
                    aria-label={`选择归档会话 ${row.title || row.sessionId}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs text-foreground truncate" title={row.title}>
                      {row.title || row.firstUserMessage || '(无标题)'}
                    </span>
                    <span className="block text-[11px] text-foreground-muted truncate">
                      {projectLabel(row)} · {row.messageCount} 条消息 · 归档于 {fmtTime(row.archivedAt || row.updatedAt)}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setArchivedSel(new Set([row.sessionId]))
                      void (async () => {
                        const res = await api.organizerRestore?.({ ids: [row.sessionId] })
                        if (!res?.ok) setArchivedError(res?.error || '恢复失败')
                        else {
                          setNotice('已恢复为普通聊天')
                          setArchivedSel(new Set())
                          void loadArchived()
                          window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
                        }
                      })()
                    }}
                    className="text-[11px] px-1.5 py-0.5 rounded border border-border text-foreground/70 hover:bg-surface-hover shrink-0"
                  >
                    恢复
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 评分规则（可配置） */}
        <section className="rounded-xl border border-border bg-surface p-4">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="flex items-center gap-2 text-sm font-medium"
          >
            <Icon name={advancedOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            评分规则（本地规则，阈值可配置）
          </button>
          <p className="mt-2 text-[11px] text-foreground-muted leading-relaxed">
            默认值：整句测试用语 +35、高度重复 +30、仅一轮交互 +15、连续创建 +20；
            含代码 / 附件各 -40、多轮讨论 -30。收藏、置顶、标记重要、含附件的会话强制保护。
            不确定任务只建议人工确认，永不自动执行。
          </p>
          {advancedOpen && config && (
            <div className="mt-3 space-y-4">
              <div>
                <div className="text-xs font-medium mb-2">权重</div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                  {WEIGHT_FIELDS.map((f) => (
                    <label key={f.key} className="flex flex-col gap-1">
                      <span className="text-[11px] text-foreground-muted">{f.label}</span>
                      <input
                        type="number"
                        value={config.weights[f.key] ?? 0}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          setConfig((prev) => prev
                            ? { ...prev, weights: { ...prev.weights, [f.key]: Number.isFinite(v) ? v : 0 } }
                            : prev)
                        }}
                        className="bg-input border border-input-border rounded-md px-2 py-1 text-xs"
                      />
                    </label>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-medium mb-2">阈值（分数 ≥ 阈值进入对应分类）</div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                  {THRESHOLD_FIELDS.map((f) => (
                    <label key={f.key} className="flex flex-col gap-1">
                      <span className="text-[11px] text-foreground-muted">{f.label}</span>
                      <input
                        type="number"
                        value={config.thresholds[f.key] ?? 0}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          setConfig((prev) => prev
                            ? { ...prev, thresholds: { ...prev.thresholds, [f.key]: Number.isFinite(v) ? v : 0 } }
                            : prev)
                        }}
                        className="bg-input border border-input-border rounded-md px-2 py-1 text-xs"
                      />
                    </label>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void saveConfig()}
                  className="px-3 py-1.5 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  保存评分设置
                </button>
                {defaults && (
                  <button
                    type="button"
                    onClick={() => setConfig(defaults)}
                    className="px-3 py-1.5 rounded-md text-xs border border-border text-foreground/70 hover:bg-surface-hover"
                  >
                    恢复默认值
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* 对话预览 */}
      {preview && (
        <div
          className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-6"
          onClick={() => setPreview(null)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-2xl max-h-[80vh] overflow-auto rounded-xl border border-border bg-panel p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3 mb-3">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium truncate">{preview.title || '(无标题)'}</div>
                <div className="text-[11px] text-foreground-muted">
                  {preview.messageCount} 条消息{preview.truncated ? `（仅显示前 ${preview.messages.length} 条文本）` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="p-1 rounded hover:bg-surface-hover text-foreground-muted"
                aria-label="关闭预览"
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            {preview.messages.length === 0 ? (
              <div className="text-xs text-foreground-muted py-6 text-center">没有可展示的文本消息。</div>
            ) : (
              <div className="space-y-2">
                {preview.messages.map((m, i) => (
                  <div key={i} className="rounded-lg border border-border/60 px-3 py-2">
                    <div className="text-[10px] text-foreground-muted mb-0.5">
                      {m.role === 'user' ? '用户' : '助手'}{m.at ? ` · ${fmtTime(m.at)}` : ''}
                    </div>
                    <div className="text-xs text-foreground whitespace-pre-wrap break-words">{m.text}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

const CATEGORY_LABELS: Record<Category, string> = {
  high_confidence_test: '高置信度测试',
  duplicate: '疑似重复',
  temporary_debug: '临时调试',
  uncertain: '待人工确认',
  normal: '正常任务',
  important: '重要任务',
}

function projectName(pathValue: string): string {
  const parts = String(pathValue || '').split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? `${parts[parts.length - 1]}（${pathValue}）` : pathValue || '（无项目）'
}
