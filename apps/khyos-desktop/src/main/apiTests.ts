// apiTests.ts — API 测试记录的主进程门面。
//
// 分工（刻意如此）：
//   · 记录存储 / 清理 / 汇总：主进程直读后端 `services/apiTest/apiTestStore.js`
//     （与 sessionCatalog 直读 sessionPersistence 同一条思路：本地文件读，不赌
//     host 子进程醒着）。
//   · 真正发请求：必须经 host 的既有 AI Gateway（`apiTest.run`）—— 主进程没有
//     网关实例，也不允许在这里另起一套 HTTP 请求系统。
//
// 所有写操作都经后端 store 的原子写；失败如实返回 ok:false，不假装成功。

import { ipcMain } from 'electron'
import { createRequire } from 'node:module'
import path from 'node:path'
import { retentionToMs, shouldAutoCleanup } from './apiTestRetention'

const nodeRequire = createRequire(import.meta.url)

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

type ApiTestStore = {
  addRecord: (input: Record<string, unknown>) => ApiTestRecord
  listRecords: (filter?: Record<string, unknown>) => ApiTestRecord[]
  deleteRecords: (ids: string[]) => { deleted: number; missing: number }
  setImportant: (id: string, important: boolean) => boolean
  setArchived: (id: string, archived: boolean) => boolean
  previewCleanup: (opts?: { olderThanMs?: number; now?: number }) => {
    count: number
    ids: string[]
    oldest: number | null
    newest: number | null
  }
  cleanup: (opts?: { olderThanMs?: number; now?: number }) => {
    ok: boolean
    deleted: number
    skipped?: boolean
    reason?: string
  }
  summary: () => {
    total: number
    ok: number
    failed: number
    archived: number
    important: number
    lastAt: number
    lastCleanup?: { at: number; deleted: number; olderThanMs: number } | null
  }
  storeFilePath: () => string
}

type SessionMeta = {
  sessionId?: string
  title?: string
  messageCount?: number
  updatedAt?: number
  createdAt?: number
  firstUserMessage?: string
  cwd?: string
  metadata?: Record<string, unknown>
}

type SessionPersistence = {
  listPersistedSessions: (opts?: { limit?: number; includeApiTests?: boolean }) => SessionMeta[]
  listApiTestSessions: (limit?: number) => SessionMeta[]
  loadSessionMeta: (sessionId: string) => SessionMeta | null
  markSessionAsApiTest: (sessionId: string, extra?: Record<string, unknown>) => boolean
  unmarkSessionAsApiTest: (sessionId: string) => boolean
  deleteSession: (sessionId: string) => boolean
}

type SuspectsModule = {
  findSuspects: (rows: SessionMeta[], opts?: { limit?: number }) => Array<SessionMeta & { suspectReason: string }>
}

type Loaded = {
  root: string
  store: ApiTestStore
  sessions: SessionPersistence
  suspects: SuspectsModule
}

let loaded: Loaded | null = null

function loadBackend(root: string): Loaded {
  if (loaded && loaded.root === root) return loaded
  const base = path.join(root, 'runtime', 'node', 'backend', 'src', 'services')
  loaded = {
    root,
    store: nodeRequire(path.join(base, 'apiTest', 'apiTestStore.js')) as ApiTestStore,
    sessions: nodeRequire(path.join(base, 'sessionPersistence.js')) as SessionPersistence,
    suspects: nodeRequire(path.join(base, 'apiTest', 'apiTestSuspects.js')) as SuspectsModule,
  }
  return loaded
}

/** 测试用：丢掉已加载的后端句柄（换 repoRoot / 换数据家）。 */
export function resetApiTestBackendCache(): void {
  loaded = null
}

// ── 保留策略 ────────────────────────────────────────────────────────────────
// 纯决策在 ./apiTestRetention（可单测）；这里只把设置值喂进去。
export { retentionToMs } from './apiTestRetention'

export type ApiTestDeps = {
  repoRoot: () => string
  /** 经 host 的既有 AI Gateway 跑一次测试（不在这里造请求系统）。 */
  runOnHost: (
    payload: { provider: string; model: string; testType: string; timeoutMs: number },
    timeoutMs: number,
  ) => Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }>
  getSettings: () => Promise<Record<string, unknown>>
  setSetting: (key: string, value: unknown) => Promise<void>
  /** 记录变化后通知所有窗口刷新（侧栏计数 / 页面列表）。 */
  broadcastChanged?: () => void
}

function ok<T extends Record<string, unknown>>(data: T): { ok: true } & T {
  return { ok: true, ...data }
}

function err(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 注册 API 测试记录相关的 IPC。只调用一次。
 */
export function registerApiTestHandlers(deps: ApiTestDeps): void {
  const backend = () => loadBackend(deps.repoRoot())

  ipcMain.handle('apiTest:list', async (_e, filter?: Record<string, unknown>) => {
    try {
      const store = backend().store
      return ok({ records: store.listRecords(filter || {}) })
    } catch (e) {
      return err(`读取 API 测试记录失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('apiTest:summary', async () => {
    try {
      const { store, sessions } = backend()
      const summary = store.summary()
      const marked = sessions.listApiTestSessions(1000)
      return ok({
        summary,
        markedCount: marked.length,
        /** 侧栏徽标：测试记录 + 被标记的历史会话。 */
        total: summary.total + marked.length,
      })
    } catch (e) {
      return err(`读取 API 测试统计失败：${errorText(e)}`)
    }
  })

  ipcMain.handle(
    'apiTest:run',
    async (
      _e,
      input?: { provider?: string; model?: string; testType?: string; timeoutMs?: number; providerLabel?: string },
    ) => {
      const provider = String(input?.provider || '').trim()
      const model = String(input?.model || '').trim()
      const rawType = input?.testType
      const testType = rawType === 'stream' || rawType === 'tool' ? rawType : 'text'
      const timeoutMs = Math.min(120_000, Math.max(4_000, Number(input?.timeoutMs) || 20_000))
      if (!provider || !model) return err('请先选择供应商与模型')

      const startedAt = Date.now()
      let result: Record<string, unknown>
      try {
        const res = await deps.runOnHost({ provider, model, testType, timeoutMs }, timeoutMs + 30_000)
        if (res && res.result && typeof res.result === 'object') {
          result = res.result
        } else {
          // 传输层失败也要落一条记录：用户需要看到「这次测试为什么没跑起来」。
          result = {
            ok: false,
            provider,
            model,
            testType,
            verdict: 'transport',
            error: (res && res.error) || '测试请求未能送达 AI 网关',
          }
        }
      } catch (e) {
        result = {
          ok: false,
          provider,
          model,
          testType,
          verdict: 'transport',
          error: errorText(e),
        }
      }

      const finishedAt = Date.now()
      const recordInput: Record<string, unknown> = {
        ...result,
        provider,
        model,
        testType,
        providerLabel: String(input?.providerLabel || provider),
        createdAt: startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
      }
      try {
        const record = backend().store.addRecord(recordInput)
        deps.broadcastChanged?.()
        return ok({ record })
      } catch (e) {
        return {
          ok: false,
          error: `测试已完成，但记录保存失败：${errorText(e)}`,
          result: recordInput,
        }
      }
    },
  )

  ipcMain.handle('apiTest:delete', async (_e, ids?: unknown) => {
    try {
      const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : []
      if (list.length === 0) return err('没有选择要删除的测试记录')
      const r = backend().store.deleteRecords(list)
      deps.broadcastChanged?.()
      return ok(r)
    } catch (e) {
      return err(`删除测试记录失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('apiTest:setImportant', async (_e, id?: string, important?: boolean) => {
    try {
      const hit = backend().store.setImportant(String(id || ''), important === true)
      if (!hit) return err('记录不存在：可能已被删除，请刷新后重试')
      deps.broadcastChanged?.()
      return ok({})
    } catch (e) {
      return err(`更新重要标记失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('apiTest:setArchived', async (_e, id?: string, archived?: boolean) => {
    try {
      const hit = backend().store.setArchived(String(id || ''), archived === true)
      if (!hit) return err('记录不存在：可能已被删除，请刷新后重试')
      deps.broadcastChanged?.()
      return ok({})
    } catch (e) {
      return err(`更新归档状态失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('apiTest:previewCleanup', async (_e, olderThanMs?: number) => {
    try {
      const ms = Number(olderThanMs) > 0 ? Number(olderThanMs) : retentionToMs('7d')
      return ok({ preview: backend().store.previewCleanup({ olderThanMs: ms }) })
    } catch (e) {
      return err(`统计待清理记录失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('apiTest:cleanup', async (_e, input?: { olderThanMs?: number }) => {
    try {
      const rawMs = Number(input?.olderThanMs)
      const ms = rawMs > 0 ? rawMs : retentionToMs('7d')
      const r = backend().store.cleanup({ olderThanMs: ms })
      if (!r.ok) return err(r.reason || '清理失败：原始记录已保留')
      if (r.deleted > 0) deps.broadcastChanged?.()
      return ok({ deleted: r.deleted, skipped: r.skipped === true, reason: r.reason || '' })
    } catch (e) {
      return err(`清理测试记录失败：${errorText(e)}`)
    }
  })

  // ── 历史会话整理（只建议，不自动处理）────────────────────────────────
  ipcMain.handle('apiTest:suspects', async () => {
    try {
      const { sessions, suspects } = backend()
      // 默认列表已排除 api_test 标记的会话；候选只从普通聊天里找。
      const rows = sessions.listPersistedSessions({ limit: 500 })
      const candidates = suspects.findSuspects(rows, { limit: 100 })
      const marked = sessions.listApiTestSessions(500)
      return ok({ candidates, marked })
    } catch (e) {
      return err(`读取疑似测试会话失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('apiTest:markSession', async (_e, sessionId?: string, mark?: boolean) => {
    try {
      const id = String(sessionId || '').trim()
      if (!id) return err('会话 ID 为空')
      const { sessions } = backend()
      const meta = sessions.loadSessionMeta(id)
      if (!meta) return err('会话不存在：请刷新列表后重试')
      const done = mark === true
        ? sessions.markSessionAsApiTest(id, { markedBy: 'user' })
        : sessions.unmarkSessionAsApiTest(id)
      if (!done) return err('更新会话标记失败：会话快照不可写')
      deps.broadcastChanged?.()
      return ok({})
    } catch (e) {
      return err(`更新会话标记失败：${errorText(e)}`)
    }
  })

  ipcMain.handle('apiTest:deleteSessions', async (_e, ids?: unknown) => {
    try {
      const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : []
      if (list.length === 0) return err('没有选择要删除的会话')
      const { sessions } = backend()
      let deleted = 0
      const skipped: string[] = []
      for (const id of list) {
        // fail-closed：只删**显式标记为 api_test** 的会话。普通聊天一律跳过，
        // 即使调用方传了它的 id —— 这是「不得误删普通聊天」的最后一道闸。
        const meta = sessions.loadSessionMeta(id)
        const type = meta && meta.metadata && typeof meta.metadata === 'object'
          ? String((meta.metadata as Record<string, unknown>).sessionType || '')
          : ''
        if (!meta || type !== 'api_test') {
          skipped.push(id)
          continue
        }
        if (sessions.deleteSession(id)) deleted += 1;
        else skipped.push(id)
      }
      deps.broadcastChanged?.()
      return ok({ deleted, skipped })
    } catch (e) {
      return err(`删除测试会话失败：${errorText(e)}`)
    }
  })
}

/**
 * 启动自动清理：启动后延迟执行一次，之后每 6 小时一次。
 * 关闭条件（任一）：settings.apiTestAutoCleanup === false；保留档位为 'off'。
 * 跨进程互斥由 store 的清理锁保证；这里只负责「什么时候试」。
 *
 * @returns 停止函数（窗口全关 / 应用退出时调用）
 */
export function startApiTestAutoCleanup(deps: {
  repoRoot: () => string
  getSettings: () => Promise<Record<string, unknown>>
  onCleaned?: (deleted: number) => void
}): () => void {
  let stopped = false
  const tick = async () => {
    if (stopped) return
    try {
      const settings = await deps.getSettings()
      if (!shouldAutoCleanup(settings)) return
      const ms = retentionToMs(settings.apiTestRetention)
      if (ms <= 0) return
      const store = loadBackend(deps.repoRoot()).store
      const r = store.cleanup({ olderThanMs: ms })
      if (r.ok && r.deleted > 0) deps.onCleaned?.(r.deleted)
    } catch {
      // 自动清理失败绝不弹窗打扰：下一轮会重试，原始记录保持不动。
    }
  }
  const first = setTimeout(() => void tick(), 5_000)
  first.unref?.()
  const interval = setInterval(() => void tick(), 6 * 60 * 60 * 1000)
  interval.unref?.()
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(interval)
  }
}
