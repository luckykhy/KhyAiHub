// 会话目录直读通道 —— 侧栏「永远加载不出来」的根治点。
//
// 为什么不再只走 host：会话列表是一次**本地磁盘读**。同一进程内第二次起只要
// 1ms（sessionPersistence 自带 (mtime,size) 解析缓存），却要绕道一个会被 Windows
// 整段换出的子进程。2026-12-09 实测该 host：工作集 16KB、页面文件 137MB、闲置
// 45 分钟只用 7.6s CPU —— 它没死也没忙，只是被换出去了；唤醒要调页，十几秒。
// 侧栏每一次请求都在赌它是不是醒着。
//
// 现在的分层：
//   · 快路径（本文件）：主进程直接 require 同一个 sessionPersistence.js。同一份
//     代码、同一份真源、同一份整形（shared/sessionRow），只是不经过子进程。
//   · 慢路径（仍是 host）：本文件抛错（模块加载失败 / 数据目录不可读）时才回落
//     到 session.list 转发。CH-2 的通路没删，只是不再挡在首屏前面。
//
// 不在这里加缓存：sessionPersistence 自己就按 (mtime,size) 缓存解析结果，重复
// 调用 0–1ms。再叠一层只会让「刚聊完的会话」晚一步出现。

import { createRequire } from 'node:module'
import { mkdirSync, readdirSync, watch as fsWatch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import path from 'node:path'

import { shapeSessionRow } from '../shared/sessionRow.ts'

const nodeRequire = createRequire(import.meta.url)

type PersistedSessionRow = { sessionId?: string; title?: string; firstUserMessage?: string }
type SessionPersistenceModule = {
  listPersistedSessions: (opts?: { limit?: number }) => PersistedSessionRow[]
  renameSession?: (sessionId: string, newTitle: string) => boolean
  deleteSession?: (sessionId: string) => boolean
  sessionsDir?: () => string
}

export type DirectSessionListResult = {
  ok: boolean
  sessions?: unknown[]
  error?: string
}

export type DirectSessionOpResult = {
  ok: boolean
  sessionId?: string
  title?: string
  error?: string
}

export type SessionWatcherEvent = {
  sessionIds: string[]
  at: number
}

let loadedModule: SessionPersistenceModule | null = null
/** 最近一次直读失败的真实原因。慢路径报错时拼进文案，别让人对着「无响应」猜。 */
let lastLoadError = ''

export function lastSessionCatalogError(): string {
  return lastLoadError
}

/** 测试用：丢掉已加载的模块句柄，模拟「换一份 KHY_OS_DIR」或首次加载。 */
export function resetSessionCatalogCache(): void {
  loadedModule = null
  lastLoadError = ''
}

function loadSessionPersistence(repoRoot: string): SessionPersistenceModule {
  if (loadedModule) return loadedModule
  // 与 host/index.ts 的 loadSessionPersistence 指向同一个文件：换实现不能换真源。
  const spPath = path.join(
    repoRoot,
    'runtime',
    'node',
    'backend',
    'src',
    'services',
    'sessionPersistence.js',
  )
  loadedModule = nodeRequire(spPath) as SessionPersistenceModule
  return loadedModule
}

/**
 * 读一次会话列表。失败一律如实返回（不重试）—— 重试是真源在渲染层，
 * 这里只负责「能不能读」。
 */
export function listSessionsDirect(repoRoot: string, limit?: number): DirectSessionListResult {
  const safeLimit = typeof limit === 'number' && limit > 0 ? Math.min(limit, 500) : 50
  try {
    const sp = loadSessionPersistence(repoRoot)
    const rows = sp.listPersistedSessions({ limit: safeLimit })
    return { ok: true, sessions: rows.map(shapeSessionRow) }
  } catch (error) {
    lastLoadError = String((error as Error)?.message || error)
    return {
      ok: false,
      error: `直读会话目录失败：${lastLoadError}（数据目录或 sessionPersistence 不可用）`,
    }
  }
}

/**
 * 启动预热：把首次全量 stat + 解析的成本从用户的第一次请求里挪走。
 *
 * 主进程启动阶段本来就慢，这几百毫秒放在这里没人感知；放在侧栏请求里就是
 * 「点了应用先白一屏」。失败不抛——慢路径会接手。
 */
export function warmSessionCatalog(repoRoot: string): void {
  try {
    const sp = loadSessionPersistence(repoRoot)
    const rows = sp.listPersistedSessions({ limit: 50 })
    console.log('[session] 会话目录已预热:', rows.length, '条')
  } catch (error) {
    lastLoadError = String((error as Error)?.message || error)
    console.log('[session] 会话目录预热失败（将回落 host 转发）:', lastLoadError)
  }
}

/**
 * 会话真源根目录（与 CLI / host 同源，由 sessionPersistence.sessionsDir 解析）。
 * 返回 null 表示模块不可用；调用方应把它当成「不能监听」而不是空目录。
 */
export function sessionsDirDirect(repoRoot: string): string | null {
  try {
    const sp = loadSessionPersistence(repoRoot)
    if (typeof sp.sessionsDir === 'function') {
      const dir = sp.sessionsDir()
      return typeof dir === 'string' && dir ? dir : null
    }
    lastLoadError = 'sessionPersistence 未导出 sessionsDir'
    return null
  } catch (error) {
    lastLoadError = String((error as Error)?.message || error)
    return null
  }
}

/**
 * 直接重命名会话（与 `khy session rename` 调同一个 renameSession）。
 * 只改快照标题，不重写 JSONL；成功/失败都如实返回原因。
 */
export function renameSessionDirect(
  repoRoot: string,
  sessionId: string,
  title: string,
): DirectSessionOpResult {
  const id = String(sessionId || '').trim()
  const nextTitle = String(title || '').trim().slice(0, 200)
  if (!id) {
    return { ok: false, error: '会话 ID 为空：请先选择要重命名的会话' }
  }
  if (!nextTitle) {
    return { ok: false, error: '标题不能为空：请输入新的会话标题' }
  }
  try {
    const sp = loadSessionPersistence(repoRoot)
    if (typeof sp.renameSession !== 'function') {
      return { ok: false, error: '会话重命名不可用：持久化模块缺少 renameSession' }
    }
    const ok = sp.renameSession(id, nextTitle)
    if (!ok) {
      return { ok: false, error: '重命名失败：会话不存在或存档无法写入' }
    }
    return { ok: true, sessionId: id, title: nextTitle }
  } catch (error) {
    lastLoadError = String((error as Error)?.message || error)
    return { ok: false, error: `重命名会话失败：${lastLoadError}` }
  }
}

/**
 * 直接删除会话（与 `khy session delete` 调同一个 deleteSession：快照 + JSONL +
 * checkpoint 一并清掉，并移出搜索索引）。
 */
export function deleteSessionDirect(repoRoot: string, sessionId: string): DirectSessionOpResult {
  const id = String(sessionId || '').trim()
  if (!id) {
    return { ok: false, error: '会话 ID 为空：请先选择要删除的会话' }
  }
  try {
    const sp = loadSessionPersistence(repoRoot)
    if (typeof sp.deleteSession !== 'function') {
      return { ok: false, error: '会话删除不可用：持久化模块缺少 deleteSession' }
    }
    const ok = sp.deleteSession(id)
    if (!ok) {
      return { ok: false, error: '删除失败：未找到会话存档（可能已在另一处删除）' }
    }
    return { ok: true, sessionId: id }
  } catch (error) {
    lastLoadError = String((error as Error)?.message || error)
    return { ok: false, error: `删除会话失败：${lastLoadError}` }
  }
}

function _sessionIdFromFilename(filename: string): string | null {
  const name = String(filename || '')
  if (!name) return null
  if (name === '.project.json' || name.endsWith('.trace-chain.json')) return null
  const base = name.replace(/\.checkpoint\.json$/i, '').replace(/\.(jsonl|json)$/i, '')
  if (!base || base === name) return null
  return base
}

/**
 * 监听会话真源目录（含各项目桶）：CLI / 其他进程新建、续写、改名、删除会话后
 * 以去抖事件回调，主进程据此刷新桌面侧栏与当前打开会话。
 *
 * - 只在需要时 attach，不持有进程（定时器 unref）；同步读目录失败不抛。
 * - 返回 stop()，退出时关闭所有 watcher。
 */
export function startSessionWatcher(
  repoRoot: string,
  onChange: (event: SessionWatcherEvent) => void,
): () => void {
  const root = sessionsDirDirect(repoRoot)
  if (!root) return () => {}
  const rootDir: string = root
  try {
    mkdirSync(rootDir, { recursive: true })
  } catch {
    return () => {}
  }

  const watchers = new Map<string, FSWatcher>()
  const pendingIds = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const flush = (): void => {
    timer = null
    if (stopped) return
    const ids = [...pendingIds]
    pendingIds.clear()
    try {
      onChange({ sessionIds: ids, at: Date.now() })
    } catch {
      /* 监听回调失败不能拖垮主进程 */
    }
  }

  const schedule = (filename: string): void => {
    if (stopped) return
    if (filename) {
      const id = _sessionIdFromFilename(filename)
      if (id === null) return // 旁路文件 / 目录项，忽略
      pendingIds.add(id)
    } else {
      // 目录级事件（新桶出现 / 桶被删）：重新同步监听并触发一次列表刷新
      syncWatchers()
    }
    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, 250)
    timer.unref?.()
  }

  const attach = (dir: string): void => {
    if (stopped || watchers.has(dir)) return
    try {
      const watcher = fsWatch(dir, { persistent: false }, (_event, filename) => {
        schedule(String(filename || ''))
      })
      watcher.on('error', () => {
        try {
          watcher.close()
        } catch {
          /* ignore */
        }
        watchers.delete(dir)
      })
      watchers.set(dir, watcher)
    } catch {
      /* 目录被删/无权限：下次目录事件再试 */
    }
  }

  function syncWatchers(): void {
    attach(rootDir)
    try {
      const entries = readdirSync(rootDir, { withFileTypes: true })
      for (const ent of entries) {
        if (ent.isDirectory()) attach(path.join(rootDir, ent.name))
      }
    } catch {
      /* 根目录不可读：保留已有 watcher */
    }
  }

  syncWatchers()

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
    pendingIds.clear()
    for (const watcher of watchers.values()) {
      try {
        watcher.close()
      } catch {
        /* ignore */
      }
    }
    watchers.clear()
  }
}
