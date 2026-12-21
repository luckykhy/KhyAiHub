// chatOrganizer.ts — 智能整理中心的主进程门面（IPC + 后台扫描作业）。
//
// 分工：
//   · 纯规则（词典 / 指纹 / 评分 / 重复分组 / 保护策略）在后端
//     `runtime/node/backend/src/services/chatOrganizer/`，可单测、零网络；
//   · 本文件只做：读设置 → 读会话元数据 → 分页读消息 → 汇总建议 → 校验后应用。
//
// 硬约束（任务书）：
//   · 扫描**不修改任何数据**；应用操作必须由用户在预览后确认；
//   · 默认归档，不永久删除；永久删除只允许「已归档 / 已显式标记测试」的会话；
//   · 收藏 / 置顶 / 重要 / 带附件 一律保护，服务端二次校验（前端禁用不算数）；
//   · 零 AI、零 embedding、零外部请求 —— 本文件不引用任何网络模块。

import { ipcMain } from 'electron'
import { createRequire } from 'node:module'
import path from 'node:path'

const nodeRequire = createRequire(import.meta.url)

type AnyRecord = Record<string, unknown>

type SessionMeta = {
  sessionId?: string
  title?: string
  messageCount?: number
  createdAt?: number
  updatedAt?: number
  cwd?: string
  projectDir?: string
  firstUserMessage?: string
  archivedAt?: number
  starred?: boolean
  pinned?: boolean
  important?: boolean
  metadata?: AnyRecord
}

type SessionPersistence = {
  listPersistedSessions: (opts?: {
    limit?: number
    includeApiTests?: boolean
    includeArchived?: boolean
  }) => SessionMeta[]
  listArchivedSessions: (limit?: number) => SessionMeta[]
  loadSessionMeta: (sessionId: string) => SessionMeta | null
  markSessionAsApiTest: (sessionId: string, extra?: AnyRecord) => boolean
  unmarkSessionAsApiTest: (sessionId: string) => boolean
  archiveSession: (sessionId: string, extra?: AnyRecord) => boolean
  unarchiveSession: (sessionId: string) => boolean
  updateSessionMetadata: (
    sessionId: string,
    patch: AnyRecord,
    opts?: { touchUpdatedAt?: boolean },
  ) => boolean
  deleteSession: (sessionId: string) => boolean
  readSessionForScan: (
    sessionId: string,
    opts?: { maxMessages?: number },
  ) => { messages: AnyRecord[]; totalLines: number; truncated: boolean; source: string }
}

type ConfigModule = {
  normalizeConfig: (input?: AnyRecord) => { weights: AnyRecord; thresholds: AnyRecord }
  DEFAULT_WEIGHTS: AnyRecord
  DEFAULT_THRESHOLDS: AnyRecord
  CATEGORY_LABEL: Record<string, string>
  ACTION_LABEL: Record<string, string>
}

type ScanModule = {
  scanSessions: (opts: {
    rows: SessionMeta[]
    readMessages: (sessionId: string) => Promise<AnyRecord[]>
    config?: AnyRecord
    onProgress?: (p: { phase: string; processed: number; total: number; found: number }) => void
    shouldCancel?: () => boolean
    batchSize?: number
    cache?: Record<string, AnyRecord>
  }) => Promise<{
    items: AnyRecord[]
    summary: AnyRecord
    cancelled: boolean
    scannedAt: number
    durationMs: number
  }>
}

type StoreModule = {
  readFingerprintCache: () => Record<string, AnyRecord>
  writeFingerprintCache: (entries: Record<string, AnyRecord>) => boolean
  readLastScan: () => { at: number; summary: AnyRecord; scope?: string; auto?: boolean } | null
  writeLastScan: (value: AnyRecord) => boolean
  appendJournalEntry: (input: AnyRecord) => { ok: boolean; entry?: AnyRecord; error?: string }
  findJournalEntry: (id?: string) => AnyRecord | null
  latestJournalEntry: () => AnyRecord | null
  markJournalUndone: (id: string) => boolean
}

type PolicyResult = { ok: boolean; reason?: string }

type PolicyModule = {
  sessionProtection: (metadata?: AnyRecord) => string
  canArchive: (metadata?: AnyRecord) => PolicyResult
  canMarkApiTest: (metadata?: AnyRecord) => PolicyResult
  canPermanentlyDelete: (metadata?: AnyRecord) => PolicyResult
}

type Loaded = {
  root: string
  sessions: SessionPersistence
  config: ConfigModule
  scan: ScanModule
  store: StoreModule
  policy: PolicyModule
}

let loaded: Loaded | null = null

function loadBackend(root: string): Loaded {
  if (loaded && loaded.root === root) return loaded
  const base = path.join(root, 'runtime', 'node', 'backend', 'src', 'services')
  const organizer = path.join(base, 'chatOrganizer')
  loaded = {
    root,
    sessions: nodeRequire(path.join(base, 'sessionPersistence.js')) as SessionPersistence,
    config: nodeRequire(path.join(organizer, 'classifySession.js')) as ConfigModule,
    scan: nodeRequire(path.join(organizer, 'scanSessions.js')) as ScanModule,
    store: nodeRequire(path.join(organizer, 'organizerStore.js')) as StoreModule,
    policy: nodeRequire(path.join(organizer, 'organizerPolicy.js')) as PolicyModule,
  }
  return loaded
}

/** 测试用：丢掉已加载的后端句柄（换 repoRoot / 换数据家）。 */
export function resetChatOrganizerBackendCache(): void {
  loaded = null
}

export type ChatOrganizerDeps = {
  repoRoot: () => string
  getSettings: () => Promise<Record<string, unknown>>
  setSetting: (key: string, value: unknown) => Promise<void>
  /** 广播事件到所有窗口（进度 / 变更 / 自动扫描完成）。 */
  broadcast: (channel: string, payload: unknown) => void
  /** 会话状态变化后通知渲染层刷新侧栏与列表。 */
  broadcastChanged: () => void
}

type ScanJob = {
  id: string
  cancelled: boolean
  startedAt: number
  scope: 'all' | 'project'
  projectDir: string
  auto: boolean
  /** 当前正在使用的会话（渲染层传入）：扫描时直接排除，应用时服务端再兜底拒绝。 */
  excludeSessionId: string
}

const MAX_APPLY_IDS = 2000
const RESULT_KEEP = 5
let activeJob: ScanJob | null = null
const resultsByScan = new Map<
  string,
  { items: AnyRecord[]; summary: AnyRecord; finishedAt: number; scope: string }
>()

function err(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function ok<T extends AnyRecord>(data: T): { ok: true } & T {
  return { ok: true, ...data }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function numberOr(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function uniqueIds(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : []
  return [...new Set(raw.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, MAX_APPLY_IDS)
}

function filterRows(rows: SessionMeta[], job: ScanJob): SessionMeta[] {
  let out = rows
  if (job.excludeSessionId) {
    out = out.filter((r) => String(r.sessionId || '') !== job.excludeSessionId)
  }
  if (job.scope !== 'project' || !job.projectDir) return out
  const want = job.projectDir
  return out.filter(
    (r) => String(r.cwd || '') === want || String(r.projectDir || '') === want,
  )
}

/**
 * 跑一次扫描作业（手动 / 自动共用）。
 * 不写任何会话元数据；只写指纹缓存与 last-scan.json。
 */
async function runScanJob(deps: ChatOrganizerDeps, job: ScanJob): Promise<void> {
  const backend = loadBackend(deps.repoRoot())
  const settings = await deps.getSettings().catch(() => ({}) as Record<string, unknown>)
  const config = backend.config.normalizeConfig(
    (settings.organizerConfig as AnyRecord | undefined) || undefined,
  )
  const cache = backend.store.readFingerprintCache()

  let rows: SessionMeta[] = []
  try {
    rows = filterRows(backend.sessions.listPersistedSessions({ limit: 5000 }), job)
  } catch (e) {
    deps.broadcast('khy:organizer-progress', {
      scanId: job.id,
      phase: 'error',
      error: `读取会话目录失败：${errorText(e)}`,
      processed: 0,
      total: 0,
      found: 0,
    })
    return
  }

  deps.broadcast('khy:organizer-progress', {
    scanId: job.id,
    phase: 'scanning',
    processed: 0,
    total: rows.length,
    found: 0,
  })

  let result
  try {
    result = await backend.scan.scanSessions({
      rows,
      config,
      cache,
      batchSize: 20,
      shouldCancel: () => job.cancelled,
      readMessages: async (sessionId: string) => {
        const r = backend.sessions.readSessionForScan(sessionId, { maxMessages: 200 })
        return r.messages
      },
      onProgress: (p) => {
        deps.broadcast('khy:organizer-progress', {
          scanId: job.id,
          ...p,
          elapsedMs: Date.now() - job.startedAt,
        })
      },
    })
  } catch (e) {
    deps.broadcast('khy:organizer-progress', {
      scanId: job.id,
      phase: 'error',
      error: `扫描失败：${errorText(e)}`,
      processed: 0,
      total: rows.length,
      found: 0,
    })
    return
  }

  try {
    backend.store.writeFingerprintCache(cache)
  } catch {
    /* 缓存写失败不影响本次结果 */
  }

  if (!result.cancelled) {
    resultsByScan.set(job.id, {
      items: result.items,
      summary: result.summary,
      finishedAt: result.scannedAt,
      scope: job.scope,
    })
    while (resultsByScan.size > RESULT_KEEP) {
      const oldest = resultsByScan.keys().next().value
      if (oldest) resultsByScan.delete(oldest)
      else break
    }
    try {
      backend.store.writeLastScan({
        at: result.scannedAt,
        summary: result.summary,
        scope: job.scope,
        auto: job.auto,
      })
    } catch {
      /* best-effort */
    }
  }

  deps.broadcast('khy:organizer-progress', {
    scanId: job.id,
    phase: result.cancelled ? 'cancelled' : 'done',
    processed: result.cancelled ? 0 : rows.length,
    total: rows.length,
    found: Number((result.summary || {}).actionable) || 0,
    cacheHits: Number((result.summary || {}).cacheHits) || 0,
    cacheMisses: Number((result.summary || {}).cacheMisses) || 0,
    durationMs: result.durationMs,
    cancelled: result.cancelled,
  })
  deps.broadcast('khy:organizer-results-changed', { scanId: job.id })
  if (job.auto && !result.cancelled) {
    deps.broadcast('khy:organizer-scan-available', { scanId: job.id, summary: result.summary })
  }
}

function startScan(
  deps: ChatOrganizerDeps,
  input?: AnyRecord,
): { ok: boolean; scanId?: string; error?: string } {
  if (activeJob) {
    return err('已有扫描在进行：请先等待完成或取消')
  }
  const scope = input && input.scope === 'project' ? 'project' : 'all'
  const projectDir = String((input && input.projectDir) || '')
  if (scope === 'project' && !projectDir) {
    return err('请选择要扫描的项目')
  }
  const job: ScanJob = {
    id: `scan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    cancelled: false,
    startedAt: Date.now(),
    scope,
    projectDir,
    auto: false,
    excludeSessionId: String((input && input.excludeSessionId) || ''),
  }
  activeJob = job
  // 先让 IPC 响应回到渲染层（渲染层拿到 scanId 后才能对上进度事件）；
  // 扫描本体在下一个 tick 开始，避免「进度先到、scanId 还没设」导致丢事件。
  setImmediate(() => {
    void runScanJob(deps, job)
      .catch(() => {
        /* runScanJob 已通过事件上报错误 */
      })
      .finally(() => {
        if (activeJob === job) activeJob = null
      })
  })
  return { ok: true, scanId: job.id }
}

function matchesExpect(md: AnyRecord, expect: AnyRecord | undefined): boolean {
  if (!expect || typeof expect !== 'object') return true
  for (const key of Object.keys(expect)) {
    const want = expect[key]
    const got = md[key]
    if (typeof want === 'object' && want !== null) {
      if (JSON.stringify(want) !== JSON.stringify(got)) return false
    } else if (want !== got) {
      return false
    }
  }
  return true
}

function applyActions(deps: ChatOrganizerDeps, input?: AnyRecord): AnyRecord {
  const backend = loadBackend(deps.repoRoot())
  const op =
    input && input.op === 'mark_api_test'
      ? 'mark_api_test'
      : input && input.op === 'archive'
        ? 'archive'
        : ''
  if (!op) return err('未知操作：只支持归档或标记为 API 测试')
  const ids = uniqueIds(input && input.ids)
  if (ids.length === 0) return err('没有选择要整理的会话')
  const activeId = String((input && input.currentSessionId) || '')

  const skipped: Array<{ sessionId: string; reason: string }> = []
  const undoPatches: AnyRecord[] = []
  let applied = 0

  for (const sessionId of ids) {
    if (activeId && sessionId === activeId) {
      skipped.push({ sessionId, reason: '会话正在使用中，跳过' })
      continue
    }
    const meta = backend.sessions.loadSessionMeta(sessionId)
    if (!meta) {
      skipped.push({ sessionId, reason: '会话不存在（可能已被删除）' })
      continue
    }
    const md = (meta.metadata || {}) as AnyRecord
    // 保护策略是后端纯函数（organizerPolicy.js）：收藏/置顶/重要/已是测试/已归档。
    const gate = op === 'archive' ? backend.policy.canArchive(md) : backend.policy.canMarkApiTest(md)
    if (!gate.ok) {
      skipped.push({ sessionId, reason: gate.reason || '受保护，跳过' })
      continue
    }

    if (op === 'archive') {
      const prev = {
        archived: md.archived === true,
        archivedAt: numberOr(md.archivedAt, 0),
        archivedBy: md.archivedBy && typeof md.archivedBy === 'object' ? md.archivedBy : {},
      }
      if (!backend.sessions.archiveSession(sessionId, { by: 'organizer' })) {
        skipped.push({ sessionId, reason: '写入归档状态失败（快照不可写）' })
        continue
      }
      const after = backend.sessions.loadSessionMeta(sessionId)
      const afterMd = (after && after.metadata) || {}
      undoPatches.push({
        sessionId,
        patch: prev,
        expect: { archived: true, archivedAt: numberOr(afterMd.archivedAt, 0) },
      })
      applied += 1
    } else {
      const prev = {
        sessionType: typeof md.sessionType === 'string' ? md.sessionType : '',
        apiTestMarkedAt: numberOr(md.apiTestMarkedAt, 0),
        apiTest: md.apiTest && typeof md.apiTest === 'object' ? md.apiTest : {},
      }
      if (!backend.sessions.markSessionAsApiTest(sessionId, { markedBy: 'organizer' })) {
        skipped.push({ sessionId, reason: '写入测试标记失败（快照不可写）' })
        continue
      }
      const after = backend.sessions.loadSessionMeta(sessionId)
      const afterMd = (after && after.metadata) || {}
      undoPatches.push({
        sessionId,
        patch: prev,
        expect: { sessionType: 'api_test', apiTestMarkedAt: numberOr(afterMd.apiTestMarkedAt, 0) },
      })
      applied += 1
    }
  }

  let journalId = ''
  let undoWarning = ''
  if (undoPatches.length > 0) {
    const j = backend.store.appendJournalEntry({
      op,
      sessionIds: undoPatches.map((p) => String(p.sessionId)),
      undoPatches,
    })
    if (j.ok && j.entry) journalId = String(j.entry.id)
    else undoWarning = j.error || '撤销日志写入失败'
  }
  if (applied > 0) deps.broadcastChanged()
  return ok({ applied, skipped, journalId, undoWarning })
}

function undoLast(deps: ChatOrganizerDeps, journalId?: unknown): AnyRecord {
  const backend = loadBackend(deps.repoRoot())
  const entry = backend.store.findJournalEntry(journalId ? String(journalId) : undefined)
  if (!entry) return err('没有可撤销的整理记录')
  if (entry.undone === true) return err('这次整理已经撤销过了')
  const patches = Array.isArray(entry.undoPatches) ? (entry.undoPatches as AnyRecord[]) : []
  const skipped: Array<{ sessionId: string; reason: string }> = []
  let restored = 0
  for (const item of patches) {
    const sessionId = String(item.sessionId || '')
    if (!sessionId) continue
    const meta = backend.sessions.loadSessionMeta(sessionId)
    if (!meta) {
      skipped.push({ sessionId, reason: '会话不存在' })
      continue
    }
    const md = (meta.metadata || {}) as AnyRecord
    // 状态已被用户改过 → 不覆盖，避免「撤销」反而抹掉后续手动操作。
    if (!matchesExpect(md, item.expect as AnyRecord | undefined)) {
      skipped.push({ sessionId, reason: '状态已变化，跳过以免覆盖后续操作' })
      continue
    }
    if (!backend.sessions.updateSessionMetadata(
      sessionId,
      (item.patch as AnyRecord) || {},
      { touchUpdatedAt: false },
    )) {
      skipped.push({ sessionId, reason: '恢复写入失败（快照不可写）' })
      continue
    }
    restored += 1
  }
  backend.store.markJournalUndone(String(entry.id))
  if (restored > 0) deps.broadcastChanged()
  return ok({ restored, skipped, journalId: String(entry.id), op: String(entry.op || '') })
}

function restoreArchived(deps: ChatOrganizerDeps, input?: AnyRecord): AnyRecord {
  const backend = loadBackend(deps.repoRoot())
  const ids = uniqueIds(input && input.ids)
  if (ids.length === 0) return err('没有选择要恢复的会话')
  const skipped: Array<{ sessionId: string; reason: string }> = []
  const undoPatches: AnyRecord[] = []
  let restored = 0
  for (const sessionId of ids) {
    const meta = backend.sessions.loadSessionMeta(sessionId)
    if (!meta) {
      skipped.push({ sessionId, reason: '会话不存在' })
      continue
    }
    const md = (meta.metadata || {}) as AnyRecord
    if (md.archived !== true) {
      skipped.push({ sessionId, reason: '未归档，无需恢复' })
      continue
    }
    const prev = {
      archived: true,
      archivedAt: numberOr(md.archivedAt, 0),
      archivedBy: md.archivedBy && typeof md.archivedBy === 'object' ? md.archivedBy : {},
    }
    if (!backend.sessions.unarchiveSession(sessionId)) {
      skipped.push({ sessionId, reason: '恢复写入失败（快照不可写）' })
      continue
    }
    undoPatches.push({ sessionId, patch: prev, expect: { archived: false } })
    restored += 1
  }
  let journalId = ''
  if (undoPatches.length > 0) {
    const j = backend.store.appendJournalEntry({ op: 'restore', sessionIds: ids, undoPatches })
    if (j.ok && j.entry) journalId = String(j.entry.id)
  }
  if (restored > 0) deps.broadcastChanged()
  return ok({ restored, skipped, journalId })
}

function deleteArchivedSessions(deps: ChatOrganizerDeps, input?: AnyRecord): AnyRecord {
  const backend = loadBackend(deps.repoRoot())
  const ids = uniqueIds(input && input.ids)
  if (ids.length === 0) return err('没有选择要删除的会话')
  const skipped: Array<{ sessionId: string; reason: string }> = []
  const activeId = String((input && input.currentSessionId) || '')
  let deleted = 0
  for (const sessionId of ids) {
    if (activeId && sessionId === activeId) {
      skipped.push({ sessionId, reason: '会话正在使用中，跳过' })
      continue
    }
    const meta = backend.sessions.loadSessionMeta(sessionId)
    if (!meta) {
      skipped.push({ sessionId, reason: '会话不存在' })
      continue
    }
    const md = (meta.metadata || {}) as AnyRecord
    // fail-closed：永久删除只允许「已归档」或「已显式标记 API 测试」的会话。
    const gate = backend.policy.canPermanentlyDelete(md)
    if (!gate.ok) {
      skipped.push({ sessionId, reason: gate.reason || '普通聊天受保护' })
      continue
    }
    if (backend.sessions.deleteSession(sessionId)) deleted += 1
    else skipped.push({ sessionId, reason: '删除失败：文件可能已被移动或占用' })
  }
  if (deleted > 0) deps.broadcastChanged()
  return ok({ deleted, skipped })
}

function previewSession(deps: ChatOrganizerDeps, sessionId?: unknown): AnyRecord {
  const backend = loadBackend(deps.repoRoot())
  const id = String(sessionId || '').trim()
  if (!id) return err('会话 ID 为空')
  const meta = backend.sessions.loadSessionMeta(id)
  if (!meta) return err('会话不存在')
  const r = backend.sessions.readSessionForScan(id, { maxMessages: 40 })
  const messages: Array<{ role: string; text: string; at: number }> = []
  for (const m of r.messages) {
    if (messages.length >= 8) break
    const role = String(m.role || '')
    if (role !== 'user' && role !== 'assistant') continue
    let text = ''
    const content = m.content
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      text = content
        .map((p) => (p && typeof p === 'object' ? String((p as AnyRecord).text || '') : String(p || '')))
        .join(' ')
    }
    text = text.replace(/\s+/g, ' ').trim()
    if (!text) continue
    messages.push({ role, text: text.slice(0, 400), at: Number(m.timestamp) || 0 })
  }
  return ok({
    sessionId: id,
    title: String(meta.title || ''),
    messageCount: numberOr(meta.messageCount, 0),
    totalLines: r.totalLines,
    truncated: r.truncated,
    messages,
  })
}

function archivedRows(deps: ChatOrganizerDeps): AnyRecord {
  const backend = loadBackend(deps.repoRoot())
  const rows = backend.sessions.listArchivedSessions(1000)
  return ok({
    sessions: rows.map((r) => ({
      sessionId: String(r.sessionId || ''),
      title: String(r.title || ''),
      firstUserMessage: String(r.firstUserMessage || '').slice(0, 120),
      messageCount: numberOr(r.messageCount, 0),
      createdAt: numberOr(r.createdAt, 0),
      updatedAt: numberOr(r.updatedAt, 0),
      archivedAt: numberOr(r.archivedAt, 0),
      cwd: String(r.cwd || ''),
      projectDir: String(r.projectDir || ''),
      sessionType: String((r as AnyRecord).sessionType || ''),
      starred: (r as AnyRecord).starred === true,
      pinned: (r as AnyRecord).pinned === true,
      important: (r as AnyRecord).important === true,
    })),
  })
}

async function getOrganizerConfig(deps: ChatOrganizerDeps): Promise<AnyRecord> {
  const backend = loadBackend(deps.repoRoot())
  const settings = await deps.getSettings().catch(() => ({}) as Record<string, unknown>)
  const config = backend.config.normalizeConfig(
    (settings.organizerConfig as AnyRecord | undefined) || undefined,
  )
  return ok({
    config,
    defaults: {
      weights: backend.config.DEFAULT_WEIGHTS,
      thresholds: backend.config.DEFAULT_THRESHOLDS,
    },
    autoScan: typeof settings.organizerAutoScan === 'string' ? settings.organizerAutoScan : 'off',
    lastScan: backend.store.readLastScan(),
    latestJournal: backend.store.latestJournalEntry(),
  })
}

/**
 * 注册智能整理相关 IPC。只调用一次。
 */
export function registerChatOrganizerHandlers(deps: ChatOrganizerDeps): void {
  ipcMain.handle('organizer:scan', async (_e, input?: AnyRecord) => {
    try {
      return startScan(deps, input)
    } catch (e) {
      return err(`启动扫描失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:cancel-scan', async (_e, scanId?: string) => {
    if (!activeJob || (scanId && activeJob.id !== String(scanId))) {
      return err('没有正在进行的扫描')
    }
    activeJob.cancelled = true
    return ok({ cancelled: true })
  })

  ipcMain.handle('organizer:results', async (_e, scanId?: string) => {
    const id = String(scanId || '')
    const hit = resultsByScan.get(id)
    if (!hit) return err('扫描结果不存在或已过期：请重新扫描')
    return ok({
      items: hit.items,
      summary: hit.summary,
      finishedAt: hit.finishedAt,
      scope: hit.scope,
    })
  })

  ipcMain.handle('organizer:preview', async (_e, sessionId?: string) => {
    try {
      return previewSession(deps, sessionId)
    } catch (e) {
      return err(`读取会话预览失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:apply', async (_e, input?: AnyRecord) => {
    try {
      return applyActions(deps, input)
    } catch (e) {
      return err(`整理失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:undo', async (_e, journalId?: string) => {
    try {
      return undoLast(deps, journalId)
    } catch (e) {
      return err(`撤销失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:list-archived', async () => {
    try {
      return archivedRows(deps)
    } catch (e) {
      return err(`读取归档列表失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:restore', async (_e, input?: AnyRecord) => {
    try {
      return restoreArchived(deps, input)
    } catch (e) {
      return err(`恢复失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:delete-archived', async (_e, input?: AnyRecord) => {
    try {
      return deleteArchivedSessions(deps, input)
    } catch (e) {
      return err(`删除失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:get-config', async () => {
    try {
      return await getOrganizerConfig(deps)
    } catch (e) {
      return err(`读取整理设置失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('organizer:set-config', async (_e, input?: AnyRecord) => {
    try {
      const backend = loadBackend(deps.repoRoot())
      const normalized = backend.config.normalizeConfig(
        (input && input.config) as AnyRecord | undefined,
      )
      await deps.setSetting('organizerConfig', normalized)
      if (input && typeof input.autoScan === 'string') {
        const mode = ['off', 'daily', 'weekly'].includes(input.autoScan) ? input.autoScan : 'off'
        await deps.setSetting('organizerAutoScan', mode)
      }
      return ok({ config: normalized })
    } catch (e) {
      return err(`保存整理设置失败：${errorText(e)}`)
    }
  })
}

/**
 * 自动扫描调度：仅仅是**扫描**，绝不自动归档/标记/删除。
 *
 * - off   ：不扫描；
 * - daily ：距上次扫描 ≥ 24h 才跑；
 * - weekly：距上次扫描 ≥ 7d 才跑。
 *
 * 失败静默（下一轮重试），不弹窗、不改任何会话数据。
 *
 * @returns 停止函数（应用退出时调用）
 */
export function startChatOrganizerAutoScan(deps: ChatOrganizerDeps): () => void {
  let stopped = false
  const tick = async (): Promise<void> => {
    if (stopped || activeJob) return
    let settings: Record<string, unknown> = {}
    try {
      settings = await deps.getSettings()
    } catch {
      return
    }
    const mode = typeof settings.organizerAutoScan === 'string' ? settings.organizerAutoScan : 'off'
    if (mode !== 'daily' && mode !== 'weekly') return
    try {
      const backend = loadBackend(deps.repoRoot())
      const last = backend.store.readLastScan()
      const interval = mode === 'daily' ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000
      if (last && Date.now() - last.at < interval) return
    } catch {
      return
    }
    const job: ScanJob = {
      id: `auto-${Date.now().toString(36)}`,
      cancelled: false,
      startedAt: Date.now(),
      scope: 'all',
      projectDir: '',
      auto: true,
      excludeSessionId: '',
    }
    activeJob = job
    try {
      await runScanJob(deps, job)
    } catch {
      /* runScanJob 已上报错误事件 */
    } finally {
      if (activeJob === job) activeJob = null
    }
  }
  const first = setTimeout(() => void tick(), 60_000)
  first.unref?.()
  const interval = setInterval(() => void tick(), 30 * 60 * 1000)
  interval.unref?.()
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(interval)
  }
}
