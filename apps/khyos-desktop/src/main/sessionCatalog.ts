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
import path from 'node:path'

import { shapeSessionRow } from '../shared/sessionRow.ts'

const nodeRequire = createRequire(import.meta.url)

type PersistedSessionRow = { sessionId?: string; title?: string; firstUserMessage?: string }
type SessionPersistenceModule = {
  listPersistedSessions: (opts?: { limit?: number }) => PersistedSessionRow[]
}

export type DirectSessionListResult = {
  ok: boolean
  sessions?: unknown[]
  error?: string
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
