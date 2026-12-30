// khy-canary: Khy-20261102-255-9N6M6NCW
// host 进程：Agent 运行时适配 — 桥接 KhyOS 后端
// 通道选择（AGENTS.md 五通道决策矩阵）：host 与 backend 同为 Node 进程语义，
// 用 CH-2 服务直调（运行时 require aiGateway）；main↔host 用 Electron fork IPC。
//
// 协议（fork IPC，process.send/on('message')）：
//   ← { type: 'ai.generate', id, prompt, options? }
//   → { type: 'ai.chunk',   id, turnId, sessionId?, seq?, chunk } (流式，best effort)
//   → { type: 'ai.result',  id, ok, text?, model?, tokenUsage?, error? }
//   → { type: 'ai.turn',    id, phase, label, iteration?, maxIterations?, toolCalls?, toolResults? }
//     回合阶段广播（[DESIGN-ARCH-225] S1）：phase/label 来自后端单一真源
//     turnPhaseTracker 的 snapshot()，桌面端不重造状态机。快照引用不变则不发。
//   ← { type: 'session.list', id, limit? }
//   → { type: 'session.listResult', id, ok, sessions?, error? }
//   ← { type: 'session.create', id, cwd }
//   → { type: 'session.createResult', id, ok, sessionId?, error? }
//   ← { type: 'session.messages', id, sessionId }
//   → { type: 'session.messagesResult', id, ok, sessionId?, title?, model?, messages?, error? }
//     messages[].tools?: [{ name, input, status, result?, error? }]  存档里的工具过程（按消息归属）
//   ← { type: 'sessionGroup.request', id, op: 'list'|'create'|'update'|'delete'|'move'|'reorder'|'import', ... }
//   → { type: 'sessionGroup.result', id, ok, result?, error? }
//   ← { type: 'token.usage', id }
//   → { type: 'token.usageResult', id, ok, usage?, error? }
//   ← { type: 'usage.history', id, days? }
//   → { type: 'usage.historyResult', id, ok, history?, models?, error? }
//   ← { type: 'context.size', id, contentChars }
//   → { type: 'context.sizeResult', id, ok, estimate?, error? }
//   ← { type: 'models.list', id }
//   → { type: 'models.listResult', id, ok, models?, presets?, diagnostics?, error? }
//     diagnostics?: T-053 诊断回传——本次采集「隐藏了哪些适配器、为什么」（采集叶
//     emitDiagnostics 的同一批文案）+ 投影侧合并的重复 id + 采集失败原因。桌面据此
//     自解释「列表为什么不全」，而不是留一个谜案。
//   ← { type: 'gateway.status', id }
//   → { type: 'gateway.statusResult', id, ok, status?, error? }
//   ← { type: 'desktopGate.set', id, mode?, budget?, allowedApps? }
//   → { type: 'desktopGate.setResult', id, ok, gate?, error? }
//   ← { type: 'desktopGate.get', id }
//   → { type: 'desktopGate.getResult', id, ok, gate?, error? }
//   ← { type: 'background.status', id }
//   → { type: 'background.statusResult', id, ok, status?, error? }
//   ← { type: 'taskMonitor.snapshot', id }
//   → { type: 'taskMonitor.snapshotResult', id, ok, snapshot?, error? }
//     snapshot = { generatedAt, process, counts, runs[], tasks[], tasksError }（只读）
//   ← { type: 'env.catalog', id }
//   → { type: 'env.catalogResult', id, ok, catalog?, error? }
//     catalog = { platform, toolchains[] } —— 后端 dependency 门面 devCatalog 的投影
//   ← { type: 'env.scan', id }
//   → { type: 'env.scanResult', id, ok, inventory?, error? }   + 流事件 env.progress / env.jobDone
//   ← { type: 'env.install', id, depId, version? }
//   → { type: 'env.installResult', id, ok, result?, code?, installHint?, error? }
//     + 流事件 env.progress / env.jobDone
//   ← { type: 'env.importPreview', id, manifestJson }
//   → { type: 'env.importPreviewResult', id, ok, plan?, error? }  （manifestJson 字符串透传，host 校验）
//   ← { type: 'env.importApply', id, manifestJson }
//   → { type: 'env.importApplyResult', id, ok, result?, error? }  + 流事件 env.progress / env.jobDone
//   ← { type: 'env.export', id }
//   → { type: 'env.exportResult', id, ok, manifestJson?, error? } （manifest 由 host 经 buildManifest 生成）
//   流事件（无 id，广播）：{ type: 'env.progress', jobId, progress, items? }
//                        { type: 'env.jobDone', jobId, state, result?, error? }
//   ← { type: 'ping' }  →  { type: 'ready', pid }
//
// backend 发现顺序（零硬编码）：KHY_OS_DIR env → cwd/../../（desktop 相对仓库根）。

import path from 'node:path'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { createAmooSecretary } from './amooSecretary'
import { createAmooSecretaryIpc } from './amooSecretaryIpc'
import { createEditorPendingGate } from './editorPending'
import { collectToolCalls } from './transcriptTools'
import { DesktopTranscriptCollector } from './desktopTranscript'
import {
  createDesktopTurnTranscript,
  desktopTranscriptHiddenIndices,
  isMachineOnlyDesktopMessage,
  reduceDesktopTranscriptEvent,
  sanitizeDesktopTranscriptForDisplay,
} from '../shared/desktopTranscript'
import {
  sanitizeDesktopMessageForDisplay,
  sanitizeDesktopToolInput,
  sanitizeDesktopToolResultText,
  sanitizeSessionTitle,
} from '../shared/desktopDisplaySafety'
import type { DesktopNarrationSource, DesktopTranscriptEvent } from '../shared/desktopTranscript'
import { shapeSessionRow } from '../shared/sessionRow'
import { composePersistState, toContinuationMessages } from './sessionContinuation'
import { createAiSessionRegistry } from './aiSessionRegistry'
import { createStaleBuildGuard } from './staleBuildGuard'
import { createSessionStateMachine, type SessionStateMachine } from './sessionStateMachine'
import { createFamilyVaultService, type FamilyVaultBackend, type FamilyVaultRequest } from './familyVaultService'
import { MAX_DIFF_ROWS, previewContentsFromToolInput, type DiffRow, type ToolDiff } from '../shared/toolDiff'
import { buildDesktopCollaboration, executeDesktopLedgerRequest, type DesktopCollaborationLedgerApi, type DesktopLedgerRequest } from './collaboration'

const nodeRequire = createRequire(import.meta.url)

// Terminal CLI sources moved out of the backend package; their npm deps
// (chalk / inquirer / ora ...) still live under backend/node_modules. The host
// requires terminal/src/cli/* directly, so point NODE_PATH there before any
// such require happens.
try {
  const Module = nodeRequire('module') as { _initPaths?: () => void }
  const depsDir = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'node_modules')
  const cur = process.env.NODE_PATH || ''
  if (!cur.split(path.delimiter).includes(depsDir)) {
    process.env.NODE_PATH = cur ? `${depsDir}${path.delimiter}${cur}` : depsDir
    if (typeof Module._initPaths === 'function') Module._initPaths()
  }
} catch {
  /* fail-soft: missing deps surface through the normal require error */
}

// Same startup self-heal as terminal/bin/khy.js: relink broken workspace
// junctions after a repo move and install layout-aware module resolution.
try {
  const repo = resolveKhyOsDir()
  const bootstrapDir = path.join(repo, 'core', 'runtime', 'node', 'backend', 'src', 'bootstrap')
  nodeRequire(path.join(bootstrapDir, 'workspaceLinkSelfHeal.js')).repairKnownWorkspaceLinks(repo)
  nodeRequire(path.join(bootstrapDir, 'moduleSelfHeal.js')).install()
} catch {
  /* fail-soft: missing modules surface through normal require errors */
}

// Vault operations stay in the host process: it owns the only unlocked backend
// runtime, and AI calls resolve credentials locally without HTTP or IPC echoes.
const familyVault = createFamilyVaultService(() => {
  const loaded = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'familyVaultRuntime.js')) as {
    FamilyVaultRuntime: new () => FamilyVaultBackend
    getDefaultRuntime?: () => FamilyVaultBackend
  }
  return loaded.getDefaultRuntime ? loaded.getDefaultRuntime() : new loaded.FamilyVaultRuntime()
})

function resolveKhyOsDir(): string {
  if (process.env.KHY_OS_DIR) return path.resolve(process.env.KHY_OS_DIR)
  // 2026-12 布局迁移后仓库根不在固定层级：从 cwd / Electron 可执行文件 /
  // resources 逐级上溯，找到 core/runtime/node/backend 即判定为仓库根。
  const starts: string[] = [process.cwd(), path.dirname(process.execPath)]
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resources) starts.push(resources)
  for (const start of starts) {
    let dir = path.resolve(start)
    for (let i = 0; i < 12; i += 1) {
      if (fs.existsSync(path.join(dir, 'core', 'runtime', 'node', 'backend'))) return dir
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return path.resolve(process.cwd(), '..')
}

// 产物指纹：进程启动即锁定基线。重建后未重启时，请求入口 check 会命中并快速失败，
// 而不是让请求在旧模块里空转。fs 只用 statSync，异常按「缺失」处理，不影响启动。
const staleBuildGuard = createStaleBuildGuard({
  appDir: process.cwd(),
  join: path.join.bind(path),
  fs: {
    statMtime(file) {
      try {
        return fs.statSync(file).mtimeMs
      } catch {
        return null
      }
    },
  },
})
staleBuildGuard.snapshot()

// ── T-053：host 进程 PATH 对齐（可迁移解析，零个人路径硬编码）──────────────────
// 病根：模型采集要探 opencode 等外部 CLI 适配器（opencodeBinResolver → 裸命令
// 'opencode' 时靠 PATH `where` 探测）。桌面 host 由 Electron fork 出来，PATH 来自
// 启动它的 shell/快捷方式；与 PowerShell 里跑 khy 的环境不见得一致，适配器探测
// 于是静默失败 → enabledTypes 门把投影行整批滤掉 → 桌面列表比终端短。
//
// 解析策略（换机器不崩）：
//   ① 只从**本进程已知锚点**推导——resolveKhyOsDir() 给出的仓库根。便携布局约定
//      `<portableRoot>/1-code/<repo>` 与 `<portableRoot>/2-tools/agent`，所以
//      portableRoot = 仓库根上溯两级；仓库旁的 Tools/ 与 khy.cmd 同款做候选。
//   ② 每个候选都 fs.statSync 存在性门控：不存在就跳过（非便携安装 / 布局不同 →
//      零注入，行为逐字节回退今天）。
//   ③ 只追加不前置：不抢戏系统命令；已在 PATH 里的不重复加。
//   ④ 显式环境优先：KHY_OPENCODE_BIN / KHY_TOOLS_DIR 由用户或启动器给出时，
//      opencodeBinResolver 自己会认，这里不干预。
function resolvePortableToolDirs(): string[] {
  let repo = ''
  try {
    repo = resolveKhyOsDir()
  } catch {
    return []
  }
  const roots = [
    path.resolve(repo, '..', '..'), // <portableRoot>（布局：<root>/1-code/<repo>）
    path.resolve(repo, '..'), // <portableRoot>/1-code（Tools 约定也可能落在这层）
    repo, // 仓库内 Tools/
  ]
  const dirs: string[] = []
  const push = (p: string) => {
    if (p && !dirs.includes(p)) dirs.push(p)
  }
  for (const root of roots) {
    // opencode.exe 便携落点（opencodeBinResolver 的同款候选，这里补的是 PATH 面）
    push(path.join(root, '2-tools', 'agent', 'opencode'))
    push(path.join(root, '2-tools', 'agent', '_launchers', 'bin'))
    push(path.join(root, 'Tools', 'opencode'))
    push(path.join(root, 'tools', 'opencode-portable', 'node_modules', 'opencode-ai', 'bin'))
  }
  return dirs
}

function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** 把便携工具目录追加进 host 进程 PATH（存在性门控 + 去重）。返回实际注入的目录。 */
function ensurePortableToolPath(): string[] {
  const added: string[] = []
  let current = String(process.env.PATH || '')
  const seen = new Set(
    current
      .split(';')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )
  for (const dir of resolvePortableToolDirs()) {
    if (seen.has(dir.toLowerCase())) continue
    if (!isExistingDir(dir)) continue
    current = current && !current.endsWith(';') ? `${current};${dir}` : `${current}${dir}`
    seen.add(dir.toLowerCase())
    added.push(dir)
  }
  if (added.length > 0) {
    process.env.PATH = current
    console.log('[host] 便携工具 PATH 已注入（T-053，存在性门控）:', added.join(' ; '))
  }
  return added
}

// Pre-load the gateway .env (canonical: core/runtime/node/backend/.env, same file the
// `khy gateway config` CLI writes). The electron-spawned host does not go
// through the khy CLI dotenv loader, so load it here — before aiGateway is
// required — without overriding values already present in the environment.
function loadGatewayEnvFile(): void {
  const envPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', '.env')
  let content = ''
  try {
    content = fs.readFileSync(envPath, 'utf8')
  } catch {
    console.log('[host] 无网关 .env（', envPath, '），AI 通道未配置时将返回引导错误')
    return
  }
  let loaded = 0
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!m) continue
    const key = m[1]
    const value = m[2].replace(/^["']|["']$/g, '')
    if (!(key in process.env)) {
      process.env[key] = value
      loaded++
    }
  }
  console.log('[host] 已加载网关 .env（新注入', loaded, '项，不覆盖已有环境）')
}

type PersistedSession = {
  sessionId: string
  title: string
  model: string
  messageCount: number
  createdAt: number
  updatedAt: number
  projectDir: string
  cwd: string
  firstUserMessage: string
}

// 主进程 → host 的请求信封。sessionId / contentChars 是既有处理分支一直在读的
// 两个字段，此前没在类型里声明（TS2339 全是这一条）。
// depId / version / manifestJson 是 env.* 分支（开发环境页）新读的三个字段。
type HostMsg = { type: string; id?: string; request?: FamilyVaultRequest | DesktopLedgerRequest; prompt?: string; limit?: number; cwd?: string; text?: string; days?: number; mode?: string; budget?: string; allowedApps?: string; options?: Record<string, unknown>; requestId?: string; response?: unknown; sessionId?: string; contentChars?: number; timeoutMs?: number; op?: string; entryId?: string; verified?: boolean; provenance?: string; depId?: string; version?: string; manifestJson?: string; path?: string; mtimeMs?: number; paths?: string[]; accept?: boolean; acceptedHunks?: number[]; vmFallback?: boolean; provider?: string; model?: string; testType?: string }

let gateway: { generate: (prompt: string, options?: Record<string, unknown>) => Promise<{ text?: string; model?: string; tokenUsage?: unknown }> } | null = null

type GatewayModule = { generate: (prompt: string, options?: Record<string, unknown>) => Promise<{ text?: string; model?: string; tokenUsage?: unknown }> }

// ── B2：embedded 核心（[DESIGN-ARCH-219] §10 / [DESIGN-ARCH-220] §12 S3）──────────
// 桌面端此前在这里 nodeRequire 后端 aiGateway.js 直接用；现在改为经 CoreHandle：
// 启动时 obtainCoreNode({mode:'embedded'}) 起锁/server/locator，宿主把 B1 工厂造的
// gateway 实例注入 members，句柄的 gateway 成员直调回来。寻路（异步）与用路（同步）
// 分离——bootCore() 在启动热身上跑一次，之后 loadGateway() 照旧同步返回。
// 独立态下本进程内嵌核心；若数据家已有持锁核心（组合态 daemon），obtainCoreNode 会自动
// 转 attached，桌面连到同一个核心而不是另起一个。
type CoreHandleLike = {
  coreId: string
  epoch: number
  // obtainCoreNode 在 attached 模式下也给一个 handle，但其 gateway 成员是
  // pendingMember 代理（S4/S5 才接线）——见下方 gatewayMemberUsable 的判据。
  mode?: string
  gateway: GatewayModule
  close: () => Promise<void>
}
let coreHandle: CoreHandleLike | null = null
let coreBootError: Error | null = null

// T-053 主因治理（实跑坐实）：数据家里已有活核心时（另一个桌面实例 / daemon 持锁），
// obtainCoreNode 走 attached 分支，handle.gateway 是 pendingMember 代理——任何调用
// （isInitialized/getStatus/init/listModels）都抛 CoreError「成员通道未接线」。
// 采集叶把这一抖当成「无已启用通道」整体判死 → 桌面模型列表塌成一行（实测：
// attached host 回 exactly 1 条 ★Auto，presets 兜底还被 ensureAutoOption 挡住）。
// 判据不能只看 mode 字段：成员通道是否真的能用，以一次最便宜的调用（isInitialized）
// 实测为准；代理对任意属性都返回函数，typeof 探测会被它骗过去。而那个代理的
// notYet 是 **async** 函数——调用不抛同步错，只回一个 rejected promise（真实
// AIGateway.isInitialized 是同步读 this._initialized），所以判据要把 thenable
// 结果也 await 掉，否则死代理会被判成「可用」，然后在采集叶里炸出未处理拒绝。
async function gatewayMemberUsable(gw: unknown): Promise<boolean> {
  const g = gw as { isInitialized?: () => unknown } | null | undefined
  if (!g || typeof g.isInitialized !== 'function') return false
  try {
    const r = g.isInitialized()
    if (r && typeof (r as Promise<unknown>).then === 'function') await r
    return true
  } catch {
    return false
  }
}

async function bootCore(): Promise<void> {
  if (coreHandle || coreBootError) return
  const gwPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'aiGateway.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loaded = nodeRequire(gwPath) as GatewayModule & { createGateway?: (options?: unknown) => GatewayModule }
  // B1 工厂的本地网关实例：注入给 core 当成员；成员通道未接线时（attached）也用它
  // 兜底——宿主进程本就持有同一个 dataHome 与同一份 api_keys.json 池，自建实例的
  // 采集结果与终端同源（T-053 对拍探针实证：361 条 key 级一致）。
  const localGateway = loaded.createGateway ? loaded.createGateway() : loaded
  // 数据家真源仍是后端的 dataHome.js（core 不自己解析路径，宿主下发）。
  const dataHomePath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'utils', 'dataHome.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const dataHomeModule = nodeRequire(dataHomePath) as { getDataHome?: () => string }
  const dataHome = dataHomeModule.getDataHome ? dataHomeModule.getDataHome() : path.join(os.homedir(), '.khyquant')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { obtainCoreNode } = nodeRequire('@khy/core/locator-host') as {
    obtainCoreNode: (options: Record<string, unknown>) => Promise<CoreHandleLike>
  }
  const handle = await obtainCoreNode({
    mode: 'embedded',
    entry: nodeRequire('@khy/core/server'),
    members: { gateway: localGateway },
    paths: { dataHome },
    terminalId: 'desktop',
    clientVersion: '0.1.0',
  })
  coreHandle = handle
  // 成员通道真的能用 → 走 CoreHandle.gateway（网关唯一出口的既有边界）；
  // 不能用（attached 代理）→ 落本地实例，并在日志里说清为什么换路。
  const memberUsable = await gatewayMemberUsable(handle.gateway)
  gateway = memberUsable ? handle.gateway : localGateway
  if (!memberUsable) {
    console.log(
      '[host] core 成员通道未接线（mode=' + String(handle.mode || 'unknown') + '），网关改走宿主本地实例（T-053 attached 兜底）'
    )
  }
  console.log('[host] core embedded 已就绪:', handle.coreId, 'epoch', handle.epoch, 'dataHome', dataHome)
}

// bootCore 的进程内单飞。warmUpHostModules 的 setTimeout 与「等核心就绪再采集」
// （listModelOptions）可能同时触发，两个 obtainCoreNode(embedded) 并发会走进
// attached 分支、拿到死代理成员。失败不缓存（promise 置空可重试），coreBootError
// 由 bootCore 自身的 catch 记录，loadGateway() 随后照旧抛它。
let coreBootPromise: Promise<void> | null = null
function ensureCoreBooted(): Promise<void> {
  if (coreHandle || coreBootError) return Promise.resolve()
  if (!coreBootPromise) {
    coreBootPromise = bootCore().catch((error) => {
      coreBootPromise = null
      throw error
    })
  }
  return coreBootPromise
}

// RUNTIME-002 规则 2.2：boot 失败不能把裸 MODULE_NOT_FOUND 存进 coreBootError ——
// loadGateway() 会把它原样抛给每一次 AI 调用，用户看到的是一段 require stack 噪声，
// 既不说问题也不给修法（loadDependencyStrict 同一先例）。这里在错误收集点归一化
// （问题 + 识别码 + 修复建议），归一化后的错误经 coreBootError → loadGateway() →
// ai.result(ok:false) 这条既有通道到达界面，boot 日志同源。
function toCoreBootError(error: unknown): Error {
  const raw = String((error as Error)?.message || error)
  const missing =
    (error as { code?: string })?.code === 'MODULE_NOT_FOUND' || raw.includes('Cannot find module')
  const firstLine = raw.split('\n')[0]
  if (missing && raw.includes('@khy/core')) {
    return new Error(
      `核心模块 @khy/core 未找到（${firstLine}）：desktop 的 node_modules 缺少该链接（仓库改名或重装后丢失），` +
        '在 desktop 下重新执行 npm install 重建链接后重启应用',
    )
  }
  if (missing) {
    return new Error(`核心启动依赖未找到（${firstLine}）：请确认 KHY_OS_DIR 指向仓库根目录后重启应用`)
  }
  return new Error(`核心启动失败（${raw}）：请运行 khy doctor 查看核心状态`)
}

function loadGateway(): GatewayModule {
  if (gateway) return gateway
  if (coreBootError) throw coreBootError
  // bootCore 尚未完成（启动热身未跑到）：如实报「核心正在启动」，不偷偷走直连老路
  // ——两条加载路径并存会让「网关唯一出口」的边界失去意义。
  throw new Error(
    '核心尚未启动完成（bootCore 未返回）：桌面端现在经 CoreHandle.gateway 取网关，请稍后重试；' +
      '若持续失败，运行 khy doctor 查看核心状态',
  )
}

// ── 智能体工具循环（CH-2 服务直调）──────────────────────────────────
// 桌面端此前只调 aiGateway.generate(prompt)：单轮文本、不跑工具循环，于是
// tool_use 被静默丢弃，用户只看到一条回复——与网页端修复前完全同病（见
// core/runtime/node/backend/src/services/aiManagementChatHttp.js 的 transport 注释）。
// 这里改用与 CLI / 网页端 / AgentTool 同一条 canonical 路径：
//   runToolUseLoop(msg, { chat, chatOpts, onToolCall, onToolResult, ... })
// 由既有循环负责工具派发、截断恢复、权限闸门与去重，host 只做事件适配，
// 不自行实现任何循环逻辑（否则会与 toolUseLoopCore 漂移）。
// 工作区根走 chatOpts.cwd —— toolUseLoopCore 的 effectiveChatOpts.cwd 是其
// 唯一消费点（工具执行根目录 / 路径解析 / 目标存储作用域）。

type AiChatFn = (userMessage: string, opts?: Record<string, unknown>) => Promise<unknown>

type ToolLoopResult = {
  finalResponse?: string
  toolCallLog?: unknown[]
  iterations?: number
  provider?: string
  model?: string
  cancelled?: boolean
  terminalNotice?: string
  conversationMessages?: unknown[]
  taskClosure?: { action?: string; reason?: string; redrives?: number }
}

type ToolLoopFn = (userMessage: string, options?: Record<string, unknown>) => Promise<ToolLoopResult>

let aiChat: AiChatFn | null = null
let toolLoop: { runToolUseLoop: ToolLoopFn } | null = null

type ApprovalBrokerLike = { close: (reason?: string) => void }
type ApprovalBrokerCtor = new (options?: Record<string, unknown>) => ApprovalBrokerLike
type ToolCallingModule = {
  runWithSessionMode: <T>(mode: string, fn: () => T) => T
}
type CollaborationCodec = {
  normalizeLegacyRequest: (request: unknown, context?: Record<string, unknown>) => unknown
  normalizeLegacyResponse: (response: unknown, requestId?: string) => unknown
  encodeLegacyResponse: (response: unknown) => unknown
  upgradeRequestToV2?: (request: unknown, context?: Record<string, unknown>) => unknown
  upgradeResponseToV2?: (response: unknown, request: unknown) => unknown
  validateResponseAgainstRequest?: (request: unknown, response: unknown) => unknown
}
let approvalBrokerCtor: ApprovalBrokerCtor | null = null
let toolCallingModule: ToolCallingModule | null = null
let collaborationCodec: CollaborationCodec | null = null

function loadApprovalBrokerCtor(): ApprovalBrokerCtor {
  if (approvalBrokerCtor) return approvalBrokerCtor
  const loaded = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'tool', 'loop', 'approvalBroker.js')) as { ApprovalBroker: ApprovalBrokerCtor }
  approvalBrokerCtor = loaded.ApprovalBroker
  return approvalBrokerCtor
}

function loadToolCallingModule(): ToolCallingModule {
  if (toolCallingModule) return toolCallingModule
  toolCallingModule = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'tool', 'toolCalling.js')) as ToolCallingModule
  return toolCallingModule
}

function loadCollaborationCodec(): CollaborationCodec {
  if (collaborationCodec) return collaborationCodec
  collaborationCodec = nodeRequire('@khy/core') as CollaborationCodec
  return collaborationCodec
}

function loadCollaborationLedgerApi(): DesktopCollaborationLedgerApi {
  const service = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'collaborationLedgerService.js')) as Record<string, unknown>
  const genesis = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'tool', 'loop', 'collaborationGenesis.js')) as Record<string, unknown>
  return {
    ...service,
    dryRunLegacyCollaboration: genesis.dryRun,
  } as unknown as DesktopCollaborationLedgerApi
}

// cli/ai.js 的模块句柄（chat + 来源标记 setter）。整个模块只 require 一次。
type AiModule = {
  chat: AiChatFn
  cancelActiveRequest?: (reason?: string) => boolean
  setPendingSessionSource?: (source: { type: string; id?: string } | null) => void
  clearPendingSessionSource?: () => void
  scopeSession?: (sessionId: string, opts?: { reload?: boolean }) => unknown
  createSessionId?: () => string
  getLiveSessionId?: () => string | null
  getConversation?: () => unknown[]
  snapshotHistoryTurn?: () => unknown
  reconcileTurnHistory?: (snapshot: unknown, userText: string, assistantText: string, opts?: { compactedMessages?: unknown[] }) => unknown
  attachTurnArtifacts?: (artifacts: unknown) => boolean
}

let aiModule: AiModule | null = null

function loadAiModule(): AiModule {
  if (aiModule) return aiModule
  const chatPath = path.join(resolveKhyOsDir(), 'terminal', 'src', 'cli', 'ai.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  aiModule = nodeRequire(chatPath) as AiModule
  return aiModule
}

function loadAiChat(): AiChatFn {
  if (aiChat) return aiChat
  aiChat = loadAiModule().chat
  return aiChat
}

/**
 * 会话来源标记（[DESIGN-ARCH-183] §4）：定时任务 → automation，其余 → manual。
 *
 * 来源在会话落盘那一刻写进 metadata.source，侧栏「分组」视图据此自动归组，
 * 不再靠标题前缀辨认（「[Scheduled] …」只是显示层提示，不是判据）。
 */
function normalizeSessionSource(raw: unknown): { type: string; id: string } | null {
  if (!raw) return null
  if (typeof raw === 'string') {
    const type = raw.trim()
    return type ? { type, id: '' } : null
  }
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    const type = typeof o.type === 'string' ? o.type.trim() : ''
    if (!type) return null
    const id = o.id === undefined || o.id === null ? '' : String(o.id)
    return { type, id }
  }
  return null
}

function loadToolLoop(): { runToolUseLoop: ToolLoopFn } {
  if (toolLoop) return toolLoop
  const loopPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'toolUseLoop.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  toolLoop = nodeRequire(loopPath) as { runToolUseLoop: ToolLoopFn }
  return toolLoop
}

type TimelineModule = {
  createTimelineStore: (opts: { turnId: string; sessionId?: string; startedAt?: number }) => unknown
  pushTimelineEvent: (store: unknown, evt: unknown) => unknown
  finalizeTimeline: (store: unknown, opts?: { text?: string; at?: number }) => unknown
  publicItems: (store: unknown) => unknown[]
  replayTranscriptEvents: (events: unknown[], opts?: { turnId?: string; startedAt?: number; endedAt?: number }) => unknown
}

let timelineModule: TimelineModule | null | undefined

// Single TimelineStore shared with the TUI (backend service). Fail-soft: a
// missing module degrades to the legacy projection path without breaking turns.
function loadTimelineModule(): TimelineModule | null {
  if (timelineModule !== undefined) return timelineModule
  try {
    const modPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'timeline', 'timelineStore.js')
    timelineModule = nodeRequire(modPath) as TimelineModule
  } catch {
    timelineModule = null
  }
  return timelineModule
}

type SessionPersistenceModule = {
  listPersistedSessions: (opts?: { limit?: number }) => PersistedSession[]
  restoreSession: (sessionId: string, opts?: Record<string, unknown>) => { sessionId?: string; title?: string; model?: string; messages?: unknown[]; createdAt?: number } | null
  persistSession: (sessionId: string | undefined, state: { messages: unknown[]; model?: string; metadata?: { cwd?: string; projectDir?: string; source?: { type: string; id?: string } }; title?: string; createdAt?: number }) => string
}

let sessionPersistence: SessionPersistenceModule | null = null

function loadSessionPersistence(): SessionPersistenceModule {
  if (sessionPersistence) return sessionPersistence
  const spPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'sessionPersistence.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loaded = nodeRequire(spPath) as SessionPersistenceModule
  sessionPersistence = loaded
  console.log('[host] sessionPersistence 已加载:', spPath)
  return loaded
}

// ── 会话分组服务（[DESIGN-ARCH-183]）────────────────────────────────
// 分组的唯一所有者是后端 SQLite；host 只做转发，不缓存第二份真源。
type SessionGroupServiceModule = {
  listSessionsWithGroups: (opts?: { limit?: number }) => {
    ok: boolean
    groups?: Array<{ id: string; title: string; color: string; kind: string; rule: string | null; sortOrder: number }>
    assignment?: Record<string, string>
    counts?: Record<string, number>
    ungrouped?: string[]
    error?: string
  }
  createGroup: (input: { title: string; color?: string }) => { ok: boolean; group?: unknown; error?: string }
  updateGroup: (groupId: string, patch: { title?: string; color?: string }) => { ok: boolean; group?: unknown; error?: string }
  deleteGroup: (groupId: string) => { ok: boolean; error?: string }
  moveSession: (sessionId: string, groupId: string | null, projectKey?: string) => { ok: boolean; error?: string }
  reorderGroups: (order: string[]) => { ok: boolean; error?: string }
  importLegacyGroups: (payload: { groups?: unknown[]; assignments?: Record<string, string> }) => { ok: boolean; error?: string }
}

let sessionGroupService: SessionGroupServiceModule | null = null

function loadSessionGroupService(): SessionGroupServiceModule {
  if (sessionGroupService) return sessionGroupService
  const svcPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'sessionGroupService.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loaded = nodeRequire(svcPath) as SessionGroupServiceModule
  sessionGroupService = loaded
  console.log('[host] sessionGroupService 已加载:', svcPath)
  return loaded
}

type UsageBucket = { inputTokens: number; outputTokens: number; totalTokens: number; requests: number; costUSD: number }

/** 日桶投影（后端 getUsageHistory 的返回形状，8 键）。 */
export interface UsageHistoryDay {
  date: string
  inputTokens: number
  outputTokens: number
  /** 沿用日桶原值 = inputTokens + outputTokens，**不是**含缓存的四桶之和。 */
  totalTokens: number
  requests: number
  costUSD: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface ModelUsageRow {
  model: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  costUSD: number
  percentage: number
  /** 仅本次进程，退出即失（后端 records 不落盘）。 */
  scope?: string
}

/** 计价覆盖率。两个字段的时间轴口径不同，渲染层不得当同一维度相加。 */
export interface UsageCostCoverage {
  /** 日级：跨近 N 天，测「那几天跑过 ccSwitch 扫描」。 */
  byDay: { daysWithRequests: number; pricedDays: number; unpricedDays: number; unpricedDayDates: string[] }
  /** 进程级：本次 REPL/host 进程内的订阅制通道审计，原样透出 degraded。 */
  flatThisProcess: { requests: number; providers: string[]; tokens: number; recalculatedUSD: number; degraded: boolean }
}

// 三个新导出全部标可选：宿主承认后端可能还是旧版（该模块在 apps/ 之外独立演进，
// 桌面端不重新构建 host 就跑得起来），兜底才合法。
type TokenUsageService = {
  getTodayUsage: () => UsageBucket
  getMonthUsage: () => UsageBucket
  getSessionUsage: () => UsageBucket & { records?: unknown[] }
  getRemainingQuota: () => { allowed: boolean; remaining: number; limit: number; used: number }
  estimateTokens: (text: string) => number
  getUsageHistory: (days?: number) => UsageHistoryDay[]
  getModelUsage?: () => ModelUsageRow[]
  getCostCoverage?: (days?: number) => UsageCostCoverage
  getUsageFileStamp?: () => string | null
}

let tokenUsageService: TokenUsageService | null = null

function loadTokenUsageService(): TokenUsageService {
  if (tokenUsageService) return tokenUsageService
  const tuPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'tokenUsageService.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  tokenUsageService = nodeRequire(tuPath) as TokenUsageService
  console.log('[host] tokenUsageService 已加载:', tuPath)
  return tokenUsageService
}

// 上下文窗口分母「总量 Y」的解析链（与 CLI/TUI 同一套真源，DESIGN-ARCH-154）：
//   网关已解析的真值 > env KHY_CONTEXT_WINDOW > 静态真源表 > 128000 兜底
//
// 改动前这里是 `return 128000` 的字面量，与模型、与网关缓存全无关联 —— 于是
// agnes（真实 256K~512K）显示成 128K、deepseek-chat（真实 64K）也显示成 128K，
// 后者会让自动压缩算晚一倍，真发请求时上游直接 400。静态表取「宁可写小不可写大」
// 的保守值（见 constants/modelContextWindows.js 逐条注释与出处）。
//
// 兜底那个数从 contextWindowDefaults 取，不写字面量：本仓的病灶之一就是同一个回退值
// 散在多处各写一遍，改一处不跟其余（contextWindowDefaults.js 文件头自述）。
function loadContextWindowDefaults(): { UNKNOWN_MODEL_CONTEXT_WINDOW?: number } {
  try {
    return nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'constants', 'contextWindowDefaults.js')
    )
  } catch {
    return {}
  }
}

// 滑杆天花板 = 已知模型窗口目录的最大值（真源 modelContextWindows.js，随目录
// 增长，桌面端不写死「最长模型是多少」）。与 contextWindowLimit() 同一加载纪律：
// 真源不可得时降级为 undefined，让前端把滑杆钉死在不可用态，绝不造一个假的
// 「最长模型」数。
function maxKnownContextWindow(): number | undefined {
  try {
    const mod = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'constants', 'modelContextWindows.js')
    ) as { getMaxKnownContextWindow?: () => number }
    const v = Number(mod.getMaxKnownContextWindow?.())
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined
  } catch {
    return undefined
  }
}

// 渲染层滑杆透传的上限：只收有限正数取整，其余一律 undefined（与后端
// normalizeClientContextWindowLimit 同语义 —— 坏值宁可丢，不可误当上限）。
function normalizeContextWindowLimitInput(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function contextWindowLimit(model?: string): number {
  const unknown = loadContextWindowDefaults().UNKNOWN_MODEL_CONTEXT_WINDOW || 128000
  const modelId = String(model || '').trim()
  if (modelId) {
    try {
      // 走 loadGateway() 而非读模块级 gateway 变量：AIGateway 构造函数会把「上次实测到的
      // 窗口」播种进它的缓存，这里必须保证那一刻已经发生，否则首屏会绕过记忆、退回静态表。
      // loadGateway 也在 try 内 —— 后端未部署时它会抛，若放到外面就把「回落静态表」变成
      // 「整条 context.size 报错」。
      const gw = loadGateway() as unknown as { getModelContextWindow?: (id: string) => number } | null
      // 同步 getter 自身已在 miss 时 fire-and-forget 触发后台解析（网关路由层
      // getModelContextWindow 内部如此），故这里不必也不应再 await 一次。
      const live: number | undefined = gw?.getModelContextWindow?.(modelId)
      if (typeof live === 'number' && Number.isFinite(live) && live > 0) return Math.floor(live)
    } catch {
      /* 真值不可得（网关未部署/后端缺文件）：落到下面的静态表 */
    }
  }
  const envVal = Number(process.env.KHY_CONTEXT_WINDOW)
  if (Number.isFinite(envVal) && envVal > 0) return Math.floor(envVal)
  if (!modelId) return unknown
  try {
    const { resolveModelContextWindow } = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'constants', 'modelContextWindows.js')
    )
    return resolveModelContextWindow(modelId, unknown)
  } catch {
    /* 静态表不可用（后端未部署/路径变了）：回到真源兜底 */
    return unknown
  }
}

type ModelOption = {
  id: string
  label: string
  format: string
  channel?: string
  channelKnown?: boolean
  // 网关适配器类型（'api' / 'claude' / …）与模型 id —— 与终端选中后传给网关的
  // 是同一对值（collectModelEntries 的 entry.value）。没有它们，桌面选了模型
  // 也只能换通道、换不了模型。
  adapter?: string
  model?: string
  // 分组依据 = 上游提供商名（终端 composeModelDisplay().group，同一口径）。
  // 用它而不是 id 前缀：所有中转站走的都是 api 适配器，按前缀分会塌成一组。
  group?: string
  // 该条目来自上游真实 /models。false = 来自 providerPresets 静态目录兜底，
  // 那是一份「可能卖过」的猜测，UI 据此调暗显示。
  fromUpstream?: boolean
  // 能力徽章（视觉 / 图像 / 视频 / 音频），判定在采集叶里做。
  tags?: string[]
  // 行属于本地/外部智能体通道（发送要过委派审批）。同名模型在 API 池里也有
  // 一份，标签逐字相同；渲染层据此打标，用户才不会把 CLI 行当 API 行。
  agent?: boolean
  // 该 API 池行替代的旧本地 CLI 行 id（如 commandcode/<model>）。采集叶对同源
  // 去重时挂上，渲染层把旧持久化选中迁到这一行（2026-12-15）。
  aliases?: string[]
  // 模型身份单一真源（采集叶 modelIdentity）：alias=可路由 route、resolvedModel=
  // 实际送上游的模型、tier=能力档（strong/medium/flash/weak）。渲染层四处展示与
  // 降级校验都只读这组字段，不自己解析 id（2026-12-16）。
  resolvedModel?: string
  tier?: string
  identity?: {
    alias: string
    displayName: string
    resolvedModel: string
    provider: string
    tier: string
    contextWindow: number
    updatedAt: number
  }
}

// providerPresets 的条目形状（后端 providerPresets.js 的对外投影）。defaultModel
// 是真源里带的字段，listModelOptions 读它拼 provider 行的标签。
type ProviderPreset = {
  id: string
  label?: string
  name?: string
  apiFormat?: string
  format?: string
  models?: unknown[]
  defaultModel?: string
}

type ProviderPresetSource = { getProviderPresets: () => ProviderPreset[] }

let providerPresets: ProviderPresetSource | null = null

function loadProviderPresets(): ProviderPresetSource {
  if (providerPresets) return providerPresets
  const ppPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'providerPresets.js')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loaded = nodeRequire(ppPath) as ProviderPresetSource
  providerPresets = loaded
  console.log('[host] providerPresets 已加载:', ppPath)
  return loaded
}

// ── T-053：模型列表诊断回传 ────────────────────────────────────────────
// 「列表为什么不全」此前在桌面侧整个吞掉：采集叶的 emitDiagnostics 文案只进终端，
// 桌面拿到一个空表或短表，用户与开发者都只能猜。这里把同一批文案 + 投影侧事实
// （合并了哪些重复 id、为什么走兜底、采集是否抛错）经 models.listResult 带回，
// 渲染层有现成的排版位（useModelCatalog.describeModelListDiagnostics）。
type ModelListDiagnostics = {
  // 选项表来源：'gateway' = 终端同源采集叶投影；'presets' = 采集为空时的静态目录兜底。
  source: 'gateway' | 'presets'
  // 采集叶 onNotice 原文（emitDiagnostics 脚注：「已隐藏 N 个未通过实测的通道…」）。
  notices: string[]
  // 采集叶 onError 原文（「无已启用 AI 通道」一类）。
  errors: string[]
  // 结构化隐藏清单（name/type/reason）， notices 是人话，这是给程序用的同一批。
  hiddenAdapters: Array<{ name: string; type: string; reason: string }>
  skippedUnavailableAdapters: number
  generationWarnCount: number
  filteredModelCount: number
  filteredModelReasonCount: Record<string, number>
  debounceRetried: number
  debounceRecovered: number
  backgroundDeepProbeStarted: number
  // 采集抛错的原因（attached 成员通道未接线 / 网关未起 / 后端文件缺失…）；空串 = 没抛。
  collectError: string
  // 投影期按 id 去重时被合并的重复 id —— 显式记录，不静默丢行。
  duplicateIds: string[]
  // 采集叶的 Auto 决策数据。桌面只画单行 Auto（见 ensureAutoOption 的取舍说明），
  // mode-axis 四档明细随诊断回传，渲染层可自行决定要不要展开。
  auto: { kind: string; previewModel: string; modes: Array<{ key: string; label: string; current?: boolean }> } | null
  // host 进程 PATH 注入记录（T-053 环境对齐的实证，空 = 无需注入）。
  pathInjected: string[]
}

// 本次进程启动时实际注入的便携工具 PATH 目录（ensurePortableToolPath 的返回值），
// 随 diagnostics.pathInjected 回传——「host 进程看不看得见 opencode」的实证字段。
let portablePathInjected: string[] = []

function emptyDiagnostics(source: 'gateway' | 'presets'): ModelListDiagnostics {
  return {
    source,
    notices: [],
    errors: [],
    hiddenAdapters: [],
    skippedUnavailableAdapters: 0,
    generationWarnCount: 0,
    filteredModelCount: 0,
    filteredModelReasonCount: {},
    debounceRetried: 0,
    debounceRecovered: 0,
    backgroundDeepProbeStarted: 0,
    collectError: '',
    duplicateIds: [],
    auto: null,
    pathInjected: portablePathInjected.slice(),
  }
}

// 把 providerPresets 真源投影成模型选择器的选项列表（provider 一级 + 模型二级）。
// 选项的 channel 字段是后端池 key（poolKey）——网关 preferredAdapter 认的是池
// 名（glm/agnes/qwen/deepseek/anthropic/openai/...），不是 preset 的目录 id
// （zhipu/openrouter/...，AGENTS 红线「未注册通道静默空返回」）。preset 无
// poolKey 映射时（聚合网关/第三方，如 openrouter/groq），channel 回退 preset
// id 并标记 channelKnown=false，UI 端据此不传 preferredAdapter（走网关默认
// 通道级联），避免钉死未注册通道。
async function listModelOptions(): Promise<{ options: ModelOption[]; diagnostics: ModelListDiagnostics }> {
  // 冷启动竞态（2026-11-30 实测复现）：渲染层挂载即拉模型列表，而 bootCore 在启动
  // 热身的 setTimeout 里跑——列表请求常常早于核心就绪。彼时 loadGateway() 抛
  // 「核心尚未启动完成」，采集失败后 host 回退 presets 静态目录并**以 ok:true 返回**，
  // 渲染层把它当成功答案缓存整场会话：用户看到内置目录而非实时清单，诊断里虽有
  // collectError 也无从感知。这里先等核心就绪再采集（与启动热身共用
  // ensureCoreBooted 单飞，避免两个 obtainCoreNode 并发走进 attached 分支）；
  // 启动失败则把归一化后的真实原因写进 coreBootError，由采集路径的 catch 落进
  // diagnostics.collectError（渲染层会展示），不在此处提前交静态目录。
  try {
    await ensureCoreBooted()
  } catch (error) {
    coreBootError = toCoreBootError(error)
    console.log('[host] core 启动失败:', String(coreBootError.message))
  }
  const pp = loadProviderPresets()
  const presets = pp.getProviderPresets()
  // 池 key 映射：built-in providerConfig.js 的 poolKey 真源（CH-2 同进程可直调）
  let poolKeyByPreset: Record<string, string> = {}
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const bpc = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'builtinProviderConfig.js'))
    const builtins: Array<{ poolKey?: string; name?: string; defaultEndpoint?: string }> =
      (bpc.BUILTIN_PROVIDERS || bpc.builtinProviders || []).filter(Boolean)
    // 通过 label 名称匹配 preset 与 built-in（两侧都归一化中文括号/空格）
    const norm = (s: string) => String(s || '').replace(/[\s（）()·\/]/g, '').toLowerCase()
    for (const b of builtins) {
      if (!b.poolKey) continue
      const bName = norm(b.name || '')
      for (const p of presets) {
        const pLabel = norm(p.label || p.name || p.id)
        if (pLabel && bName && (pLabel === bName || pLabel.includes(bName) || bName.includes(pLabel))) {
          poolKeyByPreset[p.id] = b.poolKey
        }
      }
      // id 直匹配（preset id 与 poolKey 同名时，如 openai/anthropic/deepseek）
      if (presets.some((p) => p.id === b.poolKey)) {
        poolKeyByPreset[b.poolKey] = b.poolKey
      }
    }
    console.log('[host] poolKey 映射（preset→通道）:', JSON.stringify(poolKeyByPreset))
  } catch {
    /* fail-soft：映射加载失败时回退 preset id（channelKnown=false） */
  }
  // 运行时选项一律走**终端同一个采集真源** modelEntryCollection.collectModelEntries。
  //
  // 为什么不是自己调 listModels：那份「哪些模型可选、归哪组、叫什么」的判定
  // （modelListTruth 真值收敛 / 可靠性过滤 / provider 分组 / 视觉标记）全在采集叶
  // 里，桌面另起一套必然与终端漂移 —— 终端里选得到的模型桌面选不到，反之亦然。
  // presets 静态目录只作**兜底**：采集投影为空（网关未起 / 一个 key 都没有 /
  // 采集抛错）时才用，且标 fromUpstream=false 让 UI 调暗。两套 id 命名空间不相交
  // （采集叶 `api/<pool>:<model>` vs presets `<presetId>/<model>`），并屏会让同一
  // 模型出现两条看着一样的条目、一级栏计数虚高 —— 终端 /model 同样只列采集结果。
  //
  // T-053：兜底判据看**投影行数**（不含 Auto）。此前 collectModelEntriesFromGateway
  // 内部就 ensureAutoOption，采集再空也返回 ≥1 行 → `length > 0` 恒真 → presets
  // 兜底是死分支，采集失败时桌面只剩孤零零一行 ★Auto（实测 attached 场景正是如此）。
  // 现在 Auto 两条路都补（ensureAutoOption 上移到这层），兜底重新可达。
  const collected = await collectModelEntriesFromGateway()
  if (collected.options.length > 0) {
    return {
      options: ensureAutoOption(collected.options, collected.diagnostics.auto?.kind === 'single-auto' ? collected.diagnostics.auto.previewModel : ''),
      diagnostics: collected.diagnostics,
    }
  }
  const diagnostics = collected.diagnostics
  diagnostics.source = 'presets'
  if (!diagnostics.collectError && diagnostics.errors.length === 0) {
    diagnostics.errors.push('采集未返回任何可执行模型（无已启用通道或全部未通过实测）')
  }
  return {
    options: ensureAutoOption(presetOptions(poolKeyByPreset, presets)),
    diagnostics,
  }
}

// ── 模型列表的单飞 + TTL 缓存（2026-12-10，P1）─────────────────────────
// 此前每一次 models.list 都把整条链重跑一遍：等核心 → gateway.init（≤15s）→
// 全通道探测（≤30s）→ 逐通道 listModels。选择器一开、超时后 2.5s 自动重试、
// 用户点「重试」/刷新，四次请求就是四轮全量探测，互相叠着跑，越点越慢
// （实测首开 45s 直接撞 main 的 IPC 上限 → 「提供方 0 家」）。
//
// 这里给同一份采集加两个性质：
//   ① 单飞：并发请求共用一次采集，第二个请求不再发起第二轮探测；
//   ② TTL：采集成功后 90s 内直接复用（presets 兜底只留 15s —— 那是「本机没有
//      可用通道」时的静态目录，用户配好 key 后要能很快看到真清单）。
// 失效由 models.invalidate 显式触发（改 key / 换配置后由 main 转发），并带
// 代号保护：采集途中被失效的那一轮结果不得回写缓存，否则新配置会被旧结果盖住。
const MODEL_LIST_TTL_MS = (() => {
  const raw = Number.parseInt(process.env.KHY_MODEL_LIST_TTL_MS ?? '90000', 10)
  return Number.isFinite(raw) ? Math.max(0, raw) : 90000
})()
const MODEL_LIST_FALLBACK_TTL_MS = 15000

type ModelListResult = { options: ModelOption[]; diagnostics: ModelListDiagnostics }

let modelListCache: (ModelListResult & { at: number; source: 'gateway' | 'presets' }) | null = null
let modelListInFlight: Promise<ModelListResult> | null = null
let modelListGeneration = 0
let modelListSourceSig = ''

// 模型来源文件（网页/终端/桌面任一端新增模型都会改这些文件）的 mtime+size 签名。
// 长驻 host 的 90s 模型表缓存必须在这份签名变化时立即失效，否则另外两端新增的模型
// 在桌面端要等整轮 TTL 甚至重启才出现（2026-12-17 跨端可选择性需求）。
function modelCatalogSourceSig(): string {
  try {
    const dataHomeMod = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'utils', 'dataHome.js')
    ) as { getDataHome?: () => string }
    const dir =
      dataHomeMod && typeof dataHomeMod.getDataHome === 'function' ? dataHomeMod.getDataHome() : ''
    if (!dir) return ''
    return ['model_overrides.json', 'custom_providers.json', 'cc_switch.json', 'api_keys.json']
      .map((f) => {
        try {
          const st = fs.statSync(path.join(dir, f))
          return `${f}:${st.mtimeMs}:${st.size}`
        } catch {
          return `${f}:missing`
        }
      })
      .join('|')
  } catch {
    return ''
  }
}

/** 丢掉缓存；`reason` 只进日志（改 key / 切配置 / 用户刷新）。 */
function invalidateModelList(reason = ''): void {
  modelListGeneration += 1
  modelListCache = null
  console.log('[host] 模型列表缓存已失效:', reason || 'unspecified')
}

function listModelOptionsCached(): Promise<ModelListResult> {
  const srcSig = modelCatalogSourceSig()
  if (srcSig) {
    if (!modelListSourceSig) {
      modelListSourceSig = srcSig
    } else if (srcSig !== modelListSourceSig) {
      invalidateModelList('模型来源文件变化（跨端新增/隐藏模型）')
      modelListSourceSig = srcSig
    }
  }
  const cached = modelListCache
  if (cached) {
    const ttl = cached.source === 'presets' ? MODEL_LIST_FALLBACK_TTL_MS : MODEL_LIST_TTL_MS
    const age = Date.now() - cached.at
    if (age < ttl) {
      console.log('[host] 模型列表命中缓存:', cached.options.length, 'options | age=', age, 'ms')
      return Promise.resolve({ options: cached.options, diagnostics: cached.diagnostics })
    }
  }
  // 单飞：在途采集直接复用，不论缓存是否过期（并发请求排队等同一轮）。
  if (modelListInFlight) return modelListInFlight
  const generation = modelListGeneration
  const startedAt = Date.now()
  const task = listModelOptions()
    .then((res) => {
      console.log('[host] 模型列表采集耗时:', Date.now() - startedAt, 'ms | options=', res.options.length)
      if (generation === modelListGeneration) {
        modelListCache = { at: Date.now(), source: res.diagnostics.source, ...res }
      }
      return res
    })
    .finally(() => {
      if (modelListInFlight === task) modelListInFlight = null
    })
  modelListInFlight = task
  return task
}

// ── Auto（自动选型）入口 ─────────────────────────────────────────────
// 终端 /model 顶部有「★ Auto」，桌面此前一个都没有 —— 采集叶把 Auto 放在
// result.auto 而不是 entries 里，而 host 只投影 entries，于是桌面根本无法表达
// 「让网关按任务自动选」。Auto 不是上游 /models 的条目，也不该被 presets 兜底
// 吞掉：采集为空时它仍是唯一能表达自动选型的入口。
//
// value 形状与终端的关系（T-053 显式取舍）：终端 buildAutoChoice 的 value 是
// `{adapter:'auto', model:'auto'}`（AUTO_SENTINEL 两处都写），桌面这里是
// `{adapter:'auto', model:''}`。**刻意不统一**，理由：
//   ① 后端的 isAutoSelection 认 adapter==='auto' **或** model==='auto'，两种形状
//      都判 True——语义上已兼容；
//   ② 桌面的 {adapter,model} 从不作为一对值过界：选中态经 resolveModelPins 翻译成
//      preferredAdapter='auto' 且**绝不带 model**（带上 'auto' 会被网关当真实模型名
//      送上游，model_not_found）。桌面侧任何读 ModelOption.model 的通用路径
//      （上下文窗解析、标签拼接）若看到 'auto' 字面量都有泄漏风险，留空最稳。
// 终端侧形状由 autoModelSelect 持久化特判（写 env 时清空 GATEWAY_PREFERRED_MODEL），
// 两边各自成立；要统一须先改终端持久化，不在本批范围。
//
// 模式轴（routingMode 开启时终端画四行 Auto/极致/性能/经济）：桌面**只投影单行
// Auto**。理由：桌面 pin 模型只有 preferredAdapter/preferredModel 两个字段，没有
// mode 概念；模式由网关服务端按 routingMode 配置解析，选中 auto 后自然生效。
// 四档明细随 diagnostics.auto 回传（见 collectModelEntriesFromGateway），渲染层
// 想展开时可自取——这是显式投影差异，不是静默丢行。
type AutoModelSelectLeaf = {
  isEnabled: (env?: NodeJS.ProcessEnv) => boolean
}

function loadAutoModelSelect(): AutoModelSelectLeaf | null {
  try {
    const p = path.join(
      resolveKhyOsDir(),
      'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'autoModelSelect.js'
    )
    return nodeRequire(p) as AutoModelSelectLeaf
  } catch {
    return null
  }
}

function ensureAutoOption(options: ModelOption[], previewModel = ''): ModelOption[] {
  const auto = loadAutoModelSelect()
  if (!auto || !auto.isEnabled()) return options
  if (options.some((o) => o.id === 'auto')) return options
  const preview = String(previewModel || '').trim()
  return [
    {
      id: 'auto',
      label: preview ? `★ Auto · ${preview}` : '★ Auto',
      format: 'openai',
      adapter: 'auto',
      model: '',
      channel: 'auto',
      channelKnown: true,
      group: 'Auto',
      // 不是静态目录兜底：UI 据此不调暗、也不落进「未经上游确认」的脚注。
      fromUpstream: true,
    },
    ...options,
  ]
}

// presets 静态目录 → 选项（兜底基线，非真实上游）。
function presetOptions(poolKeyByPreset: Record<string, string>, presets: ProviderPreset[]): ModelOption[] {
  const out: ModelOption[] = []
  for (const p of presets) {
    const label = p.label || p.name || p.id
    const mapped = poolKeyByPreset[p.id]
    const channelId = mapped || p.id
    const format = p.apiFormat || p.format || 'openai'
    out.push({
      id: p.id,
      channel: channelId,
      channelKnown: Boolean(mapped),
      adapter: channelId,
      model: '',
      group: label,
      label: p.defaultModel ? `${label} · ${p.defaultModel}` : label,
      format,
      fromUpstream: false,
    })
    if (Array.isArray(p.models) && p.models.length > 0) {
      for (const m of p.models) {
        const mid = typeof m === 'string' ? m : String((m as { id?: string }).id || m)
        out.push({
          id: `${p.id}/${mid}`,
          channel: channelId,
          channelKnown: Boolean(mapped),
          adapter: channelId,
          model: mid,
          group: label,
          label: mid,
          format,
          fromUpstream: false,
        })
      }
    }
  }
  return out
}

// 采集叶（终端同源）→ 选项。
//
// entry.value 是 {adapter, model} —— 与终端选中后传给网关的完全同一对值，桌面
// 因此能真正把「选中的模型」钉进请求，而不是只换一个通道。
//
// T-053 投影规则（与终端的差异全部显式，除下列差异外条目集合逐条一致）：
//   · external-agent 行：fromUpstream = 「其源适配器已启用即算上游」。这些行来自
//     opencode / claude-code 自己的配置文件（真实凭据 + 真实模型），不是静态目录
//     猜测；此前一律 false 被调暗，还落进「未经上游确认」脚注——是说反话。
//   · default-model 行（通道可用但无模型列表，如 relay/Kiro 超时保留入口）：
//     仍标 fromUpstream=false。它不是上游 /models 的实条，调暗+脚注对它成立。
//   · 模式轴四行不投影（只留单行 Auto），理由见 ensureAutoOption 上方注释。
//   · id 去重：采集叶理论上不产重复 id，但投影行与 model 行命名空间若撞车
//     （external-agent 的 `<adapter>/<model>` vs model 行同形），桌面渲染用 id 做
//     React key 与选中对账，重复会静默错位。首条保留、重复的记进
//     diagnostics.duplicateIds——显式合并，不静默丢。
async function collectModelEntriesFromGateway(): Promise<{ options: ModelOption[]; diagnostics: ModelListDiagnostics }> {
  const diagnostics = emptyDiagnostics('gateway')
  try {
    const gw = loadGateway() as unknown as Record<string, unknown>
    // 已启用适配器集合：external-agent 行的上游态判定用（采集叶的 enabledTypes
    // 门在生产者侧，这里在同一进程内再取一次做实判据，顺带证明 host 进程看得见
    // 这些适配器——T-053 对拍探针的 host 侧读数）。
    const enabledTypes = new Set<string>()
    try {
      const getStatus = (gw as { getStatus?: () => Array<{ type?: string; enabled?: boolean }> }).getStatus
      if (typeof getStatus === 'function') {
        // 保持 this 绑定：AIGateway.getStatus 读实例状态，裸调用会丢。
        for (const s of getStatus.call(gw) || []) {
          if (s && s.enabled) enabledTypes.add(String(s.type || '').trim().toLowerCase())
        }
      }
    } catch {
      /* 状态不可得 → enabledTypes 为空，external-agent 行按未启用处理（不调暗失败，判 false） */
    }
    const collectedPath = path.join(
      resolveKhyOsDir(),
      'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'modelEntryCollection.js'
    )
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { collectModelEntries } = nodeRequire(collectedPath) as {
      collectModelEntries: (opts: {
        gateway: unknown
        onNotice?: (msg: string) => void
        onError?: (msg: string) => void
      }) => Promise<{
        entries: unknown[]
        diagnostics?: Record<string, unknown>
        auto?: { kind?: string; previewModel?: string; modes?: Array<{ key?: string; label?: string; current?: boolean }> } | null
      }>
    }
    // onNotice/onError 全量捕获：emitDiagnostics 的「隐藏了哪些适配器、为什么」
    // 原文经 diagnostics.notices 回传桌面（终端打印、桌面展示，两边同一批文案）。
    const result = await collectModelEntries({
      gateway: gw,
      onNotice: (m) => diagnostics.notices.push(String(m)),
      onError: (m) => diagnostics.errors.push(String(m)),
    })
    const leaf = (result?.diagnostics || {}) as Record<string, unknown>
    diagnostics.hiddenAdapters = Array.isArray(leaf.hiddenAdapters)
      ? (leaf.hiddenAdapters as ModelListDiagnostics['hiddenAdapters'])
      : []
    diagnostics.skippedUnavailableAdapters = Number(leaf.skippedUnavailableAdapters) || 0
    diagnostics.generationWarnCount = Number(leaf.generationWarnCount) || 0
    diagnostics.filteredModelCount = Number(leaf.filteredModelCount) || 0
    diagnostics.filteredModelReasonCount =
      leaf.filteredModelReasonCount && typeof leaf.filteredModelReasonCount === 'object'
        ? (leaf.filteredModelReasonCount as Record<string, number>)
        : {}
    diagnostics.debounceRetried = Number(leaf.debounceRetried) || 0
    diagnostics.debounceRecovered = Number(leaf.debounceRecovered) || 0
    diagnostics.backgroundDeepProbeStarted = Number(leaf.backgroundDeepProbeStarted) || 0
    if (result?.auto && typeof result.auto.kind === 'string') {
      diagnostics.auto = {
        kind: result.auto.kind,
        previewModel: String(result.auto.previewModel || ''),
        modes: Array.isArray(result.auto.modes)
          ? result.auto.modes.map((m) => ({ key: String(m?.key || ''), label: String(m?.label || ''), current: m?.current === true }))
          : [],
      }
    }
    const out: ModelOption[] = []
    const seenIds = new Set<string>()
    for (const raw of Array.isArray(result?.entries) ? result.entries : []) {
      const entry = raw as {
        kind?: string
        group?: string
        display?: { primary?: string; secondary?: string }
        value?: { adapter?: string; model?: string | null }
        model?: { isDefault?: boolean } | null
        // 采集叶对「读得出但调不通」的行（WorkBuddy）打 disabled：列出来让用户看见，
        // 但不许选。桌面必须原样带过，否则标灰只剩终端有、桌面照样能点。
        disabled?: boolean
        // 占位行为什么不能用（key 被拒 / 端点连不上），渲染层当 tooltip 用。
        description?: string
        // 采集叶按委派门的同一张表判定：该行属于本地/外部智能体通道。
        agent?: boolean
        // 同源去重后，这行 API 池条目替代的旧本地 CLI 行 id。
        aliases?: unknown
        // 采集叶 modelIdentity 产出的身份（alias/displayName/resolvedModel/provider/tier/…）。
        identity?: {
          alias?: string
          displayName?: string
          resolvedModel?: string
          provider?: string
          tier?: string
          contextWindow?: number
          updatedAt?: number
        } | null
      }
      const adapter = String(entry.value?.adapter || '')
      const model = String(entry.value?.model || '')
      if (!adapter) continue
      const primary = String(entry.display?.primary || model || adapter)
      // 采集叶的 secondary 已把「视觉 / 来源 / 连接 / ✓ 当前」拼好；桌面只取
      // 能力标签，来源与连接态各有各的呈现口径，不在这里复述。
      const secondary = String(entry.display?.secondary || '')
      const tags = ['视觉', '图像', '视频', '音频'].filter((t) => secondary.includes(t))
      const id = model ? `${adapter}/${model}` : adapter
      if (seenIds.has(id)) {
        // 显式合并：记下被丢的 id（首条保留），diagnostics.duplicateIds 回传。
        diagnostics.duplicateIds.push(id)
        continue
      }
      seenIds.add(id)
      out.push({
        id,
        label: primary,
        format: 'openai',
        adapter,
        model,
        channel: adapter,
        channelKnown: true,
        group: String(entry.group || adapter),
        // 上游态判定（T-053）：model 行恒真；external-agent 行看源适配器是否已启用
        // （采集叶的 enabledTypes 门理论上已保证，这里显式再判，防门漂移+可解释）；
        // default-model 行保持 false（无上游模型列表的占位入口）。
        fromUpstream:
          entry.kind === 'model' ||
          (entry.kind === 'external-agent' && enabledTypes.has(adapter.trim().toLowerCase())),
        // 采集叶按通道自述打的 agent 标是唯一判据，这里只透传、不改写：
        // 不再按 kind 兜底强标——自述走 HTTP 的投影行（claude 中继配置的 api:… 模型）
        // 不是本地智能体，强标会让芯片又谎报要过委派审批（2026-12-15）。
        ...(entry.agent === true ? { agent: true } : {}),
        ...(Array.isArray(entry.aliases)
          ? {
              aliases: (entry.aliases as unknown[]).filter(
                (x): x is string => typeof x === 'string' && x.length > 0
              ),
            }
          : {}),
        ...(entry.identity && typeof entry.identity === 'object'
          ? (() => {
              const id = entry.identity as {
                alias?: string
                displayName?: string
                resolvedModel?: string
                provider?: string
                tier?: string
                contextWindow?: number
                updatedAt?: number
              }
              const alias = String(id.alias || '')
              const resolvedModel = String(id.resolvedModel || '')
              if (!alias || !resolvedModel) return {}
              return {
                resolvedModel,
                tier: String(id.tier || ''),
                identity: {
                  alias,
                  displayName: String(id.displayName || resolvedModel),
                  resolvedModel,
                  provider: String(id.provider || ''),
                  tier: String(id.tier || ''),
                  contextWindow: Number(id.contextWindow) || 0,
                  updatedAt: Number(id.updatedAt) || 0,
                },
              }
            })()
          : {}),
        ...(entry.disabled ? { disabled: true } : {}),
        ...(entry.disabled && entry.description ? { description: entry.description } : {}),
        ...(tags.length > 0 ? { tags } : {}),
      })
    }
    return { options: out, diagnostics }
  } catch (err) {
    // T-053：失败不再静默。原因写进 diagnostics.collectError 随列表回传，桌面能
    // 自解释（attached 成员通道未接线 / 网关未起 / 后端文件缺失…）。
    diagnostics.collectError = String((err as Error)?.message || err)
    console.log('[host] collectModelEntries 失败，回落 presets 静态目录:', diagnostics.collectError)
    return { options: [], diagnostics }
  }
}

// In-flight ai.generate ids → start time and owner controller; a background
// task, per the i18n 真源 template (chat.composer.backgroundWorks.ariaLabel:
// "Bash {n} 个，子智能体 {n} 个，共 {n} 个"), is anything still awaiting an
// aiGateway reply. Entries stay until the tool loop actually exits, including
// after abort has already sent the terminal result.
const activeGenerations = new Map<string, { startedAt: number; controller: AbortController }>()

// 在途工具循环的中断句柄：main 的 ai:abort 经 IPC 到达后立即 abort，让 in-flight
// 工具释放（toolUseLoop 的 abortSignal 语义），而不是干等它跑完自己的超时。
const activeAborts = new Map<string, AbortController>()

// Mid-turn interjection queues owned by each active ai.generate turn. The loop
// consumes them at the next tool boundary, at the top of each iteration, or by
// preempting an in-flight model stream (same in-place reissue as /s!).
type ActiveInterjection = {
  queue: string[]
  urgent: boolean
  onPush?: (text: string) => void
}
const activeInterjections = new Map<string, ActiveInterjection>()

function preemptActiveModelCall(reason: string): boolean {
  let cancelled = false
  try {
    const ai = loadAiModule()
    if (ai && typeof ai.cancelActiveRequest === 'function') {
      if (ai.cancelActiveRequest(reason)) cancelled = true
    }
  } catch {
    /* backend ai module unavailable — no active model request to cancel */
  }
  try {
    const gateway = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'aiGateway.js'),
    ) as { getRelayAdapter?: () => { cancelPending?: (r: string) => unknown } | null }
    const relay = typeof gateway.getRelayAdapter === 'function' ? gateway.getRelayAdapter() : null
    if (relay && typeof relay.cancelPending === 'function') {
      if (relay.cancelPending(reason)) cancelled = true
    }
  } catch {
    /* relay adapter optional */
  }
  return cancelled
}

// ── 活动超时 / 会话状态机（KHY_DESKTOP_ACTIVITY_TIMEOUT，默认开）──────
// 关（显式 0/false/off/no）时逐字节回退旧墙钟行为：不建状态机、不发 ai.sessionState、
// 不加 ceiling。开时 ceiling 只累计「running 且无活动」的时长；requires_action 期间不计时，
// 用户把审批卡片晾一小时也不会把回合杀掉。main 侧据此 hold/renew 自己的 300s。
// 默认开与 main 侧活动超时（同 env，默认开）配套：状态机是 requires_action hold 的唯一真源。
const ACTIVITY_TIMEOUT_DISABLED = /^(0|false|off|no)$/i.test(
  String(process.env.KHY_DESKTOP_ACTIVITY_TIMEOUT || '').trim(),
)
const ACTIVITY_TIMEOUT_ENABLED = !ACTIVITY_TIMEOUT_DISABLED
const DEFAULT_RUN_CEILING_MS = 300_000
function runCeilingMs(): number {
  const raw = Number(process.env.KHY_DESKTOP_RUN_CEILING_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_RUN_CEILING_MS
}

const sessionMachines = new Map<string, SessionStateMachine>()
const pendingActionCounts = new Map<string, number>()

function noteActionRequired(generationId: string): void {
  if (!ACTIVITY_TIMEOUT_ENABLED) return
  const machine = sessionMachines.get(generationId)
  if (!machine) return
  const count = (pendingActionCounts.get(generationId) || 0) + 1
  pendingActionCounts.set(generationId, count)
  if (count === 1) machine.actionRequired()
}

// 一次回合可能有多个并行控制请求：只有最后一个收口才恢复计时。
function noteActionResolved(generationId: string): void {
  if (!ACTIVITY_TIMEOUT_ENABLED) return
  const machine = sessionMachines.get(generationId)
  if (!machine) return
  const count = pendingActionCounts.get(generationId) || 0
  if (count <= 1) {
    pendingActionCounts.delete(generationId)
    machine.actionResolved()
  } else {
    pendingActionCounts.set(generationId, count - 1)
  }
}

// One persisted session (or one request-unique new-session key) owns one loop.
const aiSessions = createAiSessionRegistry()
const terminalAiResults = new Set<string>()

function markTerminalAiResult(id: string): boolean {
  if (terminalAiResults.has(id)) return false
  terminalAiResults.add(id)
  return true
}

function sendHostMessage(msg: unknown): void {
  if (process.send) process.send(msg)
  else console.log('[host]', JSON.stringify(msg))
}

function cancelAiGeneration(
  id: string,
  controller: AbortController,
  reason: string,
  afterAbort: () => void = () => failAllControls(id),
): void {
  try {
    if (!controller.signal.aborted) controller.abort(reason)
  } catch {
    /* already aborted — idempotent */
  }
  // 回合中断立即收口所有等待中的 canonical 请求；不能等 UI 再点一次。
  afterAbort()
  if (activeAborts.get(id) === controller) activeAborts.delete(id)
  if (!markTerminalAiResult(id)) return
  sendHostMessage({
    type: 'ai.result',
    id,
    ok: false,
    code: 'cancelled',
    error: '已停止：本轮工具执行已请求中断，已产生的中间结果将被丢弃',
  })
}

function isAbortError(error: unknown): boolean {
  const value = error as { name?: unknown; code?: unknown } | null
  return value?.name === 'AbortError' || value?.code === 'ABORT_ERR'
}

// runToolUseLoop 默认路径随回调给出后端 tool_use id（onToolCall 第 4 参 /
// onToolResult 第 6 参），但执行引擎路径只播报带 id、回结果不带，文本协议调用
// 则两头都没有 id —— 这些路径仍按「同名先进先出」配对：循环按派发顺序回结果，
// FIFO 是安全口径；不配对则界面只能按名字猜，并行同名会张冠李戴。
const pendingToolCalls = new Map<string, string[]>()
let toolCallSeq = 0

// 已在 onToolCall 播报过的后端 id。onToolResult 的第 6 参只在真实执行路径上
// 是 id；合成系统调教（_system_* ）在那里放的是状态文案，所以一个第 6 参只有
// 先在本表登记过才允许当配对键，否则状态文案会变成 callId 蒙对界面。
const pendingToolUseIds = new Map<string, Set<string>>()

function registerToolCall(generationId: string, toolName: string): string {
  const callId = `tc_${++toolCallSeq}`
  const key = `${generationId}\u0000${toolName}`
  const queue = pendingToolCalls.get(key)
  if (queue) queue.push(callId)
  else pendingToolCalls.set(key, [callId])
  return callId
}

function settleToolCall(generationId: string, toolName: string): string | null {
  const key = `${generationId}\u0000${toolName}`
  const queue = pendingToolCalls.get(key)
  if (!queue || queue.length === 0) return null
  const callId = queue.shift() as string
  if (queue.length === 0) pendingToolCalls.delete(key)
  return callId
}

function registerToolUseId(generationId: string, toolUseId: string): void {
  let ids = pendingToolUseIds.get(generationId)
  if (!ids) {
    ids = new Set()
    pendingToolUseIds.set(generationId, ids)
  }
  ids.add(toolUseId)
}

// 只有「播报过的 id」才认：合成系统调教的第 6 参是状态文案，见 pendingToolUseIds 注释。
function takeToolUseId(generationId: string, toolUseId: unknown): string | null {
  if (typeof toolUseId !== 'string' || !toolUseId) return null
  const ids = pendingToolUseIds.get(generationId)
  if (!ids || !ids.has(toolUseId)) return null
  ids.delete(toolUseId)
  if (ids.size === 0) pendingToolUseIds.delete(generationId)
  return toolUseId
}

function clearToolCallQueue(generationId: string): void {
  const prefix = `${generationId}\u0000`
  for (const key of Array.from(pendingToolCalls.keys())) {
    if (key.startsWith(prefix)) pendingToolCalls.delete(key)
  }
  pendingToolUseIds.delete(generationId)
}

// 人在环：审批 / 澄清 / 批次请求的 promise 注册表。
// 生命周期跟随回合：用户应答、ai.abort 或回合 finally 都会显式收口。
// canonical request 的 expiresAt 由 UI 可见倒计时，宿主计时器负责 renderer 断线时仍能 fail-closed。
type PendingControlEntry = {
  resolve: (v: unknown) => void
  timer?: ReturnType<typeof setTimeout>
  request: unknown
}

const pendingControls = new Map<string, PendingControlEntry>()
const resolvedControls = new Map<string, 'accepted' | 'expired'>()

// 只兜底「无人应答的控制请求」，不限制工具执行/整轮回合的活跃时长。
// 旧请求没有 expiresAt 时也必须可收口；默认 24h，允许宿主按环境覆盖。
const DEFAULT_CONTROL_TIMEOUT_MS = 24 * 60 * 60 * 1000
const MAX_CONTROL_TIMEOUT_MS = 2_147_483_647

function controlTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.KHY_DESKTOP_CONTROL_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 1
    ? Math.min(Math.floor(raw), MAX_CONTROL_TIMEOUT_MS)
    : DEFAULT_CONTROL_TIMEOUT_MS
}

function controlDeadline(request: unknown, now = Date.now()): number {
  const rawExpiresAt = request && typeof request === 'object'
    ? (request as { expiresAt?: unknown }).expiresAt
    : undefined
  const expiresAt = typeof rawExpiresAt === 'number'
    ? rawExpiresAt
    : typeof rawExpiresAt === 'string'
      ? Date.parse(rawExpiresAt)
      : Number.NaN
  if (Number.isFinite(expiresAt)) return expiresAt
  return now + controlTimeoutMs()
}

// v2 要求 batch allow 显式逐项；legacy 缺省 allow 在宿主边界展开成 once，
// 后端 ApprovalBroker 也做同样归一，避免 aggregate grant 无法按 item binding 兑换。
function expandBatchAllowResponse(request: unknown, response: unknown): unknown {
  if (!request || !response || typeof request !== 'object' || typeof response !== 'object') return response
  const canonicalRequest = request as { kind?: unknown; items?: unknown }
  const canonicalResponse = response as { decision?: unknown; itemDecisions?: unknown }
  if (canonicalRequest.kind !== 'batch' || canonicalResponse.decision !== 'allow' || canonicalResponse.itemDecisions !== undefined) return response
  const items = Array.isArray(canonicalRequest.items) ? canonicalRequest.items : []
  return {
    ...canonicalResponse,
    scope: 'once',
    itemDecisions: items.map((item) => ({
      itemId: (item as { itemId?: unknown }).itemId,
      decision: 'allow',
      scope: 'once',
    })),
  }
}

function sendControlResponseAck(
  generationId: string,
  requestId: string,
  status: 'accepted' | 'duplicate' | 'rejected' | 'expired',
  request?: unknown,
  code?: string,
): void {
  const requestDigest = request && typeof request === 'object'
    ? (request as { requestDigest?: unknown }).requestDigest
    : undefined
  const event = {
    type: 'control_response_ack',
    requestId,
    status,
    ...(code ? { code } : {}),
    ...(typeof requestDigest === 'string' ? { requestDigest } : {}),
  }
  if (process.send) process.send({ type: 'ai.collaboration', id: generationId, event })
}

function settleControl(generationId: string, requestId: string, response: unknown): boolean {
  const key = `${generationId}\u0000${requestId}`
  const entry = pendingControls.get(key)
  if (!entry) return false
  pendingControls.delete(key)
  if (entry.timer) clearTimeout(entry.timer)
  noteActionResolved(generationId)
  resolvedControls.set(key, 'accepted')
  entry.resolve(response)
  return true
}

function failAllControls(generationId: string, code = 'TURN_CLOSED'): void {
  const prefix = `${generationId}\u0000`
  for (const key of Array.from(pendingControls.keys())) {
    if (!key.startsWith(prefix)) continue
    const entry = pendingControls.get(key)
    if (!entry) continue
    const requestId = key.slice(prefix.length)
    pendingControls.delete(key)
    if (entry.timer) clearTimeout(entry.timer)
    noteActionResolved(generationId)
    resolvedControls.set(key, 'expired')
    sendControlResponseAck(generationId, requestId, 'expired', entry.request, code)
    // 显式 deny 而非 undefined：三态解码器把 undefined 也读成 deny，
    // 但显式值让行为可解释（用户未响应 ≠ 通道故障）。
    entry.resolve({ behavior: 'deny' })
  }
}

function clearResolvedControls(generationId: string): void {
  const prefix = `${generationId}\u0000`
  for (const key of Array.from(resolvedControls.keys())) {
    if (key.startsWith(prefix)) resolvedControls.delete(key)
  }
}

// 编辑类工具（小写归一）：其参数指明要改的目标文件，用于「本轮文件改动」列表。
// 参数键口径与 guardApproval._rememberApprovedDirectory 相同（file_path / filePath / path）。
const EDITING_TOOL_NAMES = new Set(['edit', 'write', 'multiedit', 'applypatch', 'notebookedit'])

// ── 工具改动的红绿 ±行（桌面端）──────────────────────────────────
// 后端在写入类工具的 result 上附带 `_khyWriteDiff{beforeContent,afterContent}`
// （toolUseLoopCore 写盘后回读）。行模型不在这里重算 —— 直接调用终端端同一个
// 生产者 `cli/writeDiffRows.buildWriteDiffRows`，四端看到的是同一份「改了什么」。
// 加载失败（KHY_OS_DIR 指错 / 后端旧版）→ 返回 null，卡片退回纯文本结果，
// 不抛、不假装有 diff。
type DiffRowsModule = {
  buildWriteDiffRows: (ctx: unknown, expanded?: boolean) => DiffRow[] | null
}

let diffRowsModule: DiffRowsModule | null | undefined

function loadDiffRows(): DiffRowsModule | null {
  if (diffRowsModule !== undefined) return diffRowsModule
  try {
    const mod = nodeRequire(
      path.join(resolveKhyOsDir(), 'terminal', 'src', 'cli', 'writeDiffRows.js')
    ) as Partial<DiffRowsModule>
    diffRowsModule = typeof mod?.buildWriteDiffRows === 'function' ? (mod as DiffRowsModule) : null
    if (!diffRowsModule) console.log('[host] 后端 writeDiffRows 缺少 buildWriteDiffRows，红绿 diff 不可用')
  } catch (err) {
    console.log('[host] 后端 writeDiffRows 加载失败，红绿 diff 不可用:', String(err))
    diffRowsModule = null
  }
  return diffRowsModule
}

// ── 回合阶段（桌面端）────────────────────────────────────────
// 阶段划分不在桌面端重造：直接复用后端单一真源 turnPhaseTracker（纯叶子零依赖，
// 16 态中文词表冻结，设计原则见该文件头「不发明新状态机，消费既有的影子 FSM」）。
// toolUseLoopCore 已逐事件 fire onPhase，桌面端此前没接这个钩子，于是「第几步 /
// 在等谁」这类问题在桌面上结构上答不了（[DESIGN-ARCH-225] G1）。
// 加载机制与 loadDiffRows 同款（KHY_OS_DIR 定位 + nodeRequire）：失败返回 null，
// 阶段广播静默降级，既有通道一个字节都不受影响。
type TurnPhaseSnapshot = {
  phase: string
  label: string
  iteration: number
  maxIterations: number
  toolCalls: number
  toolResults: number
  loopBacks: number
  retries: number
  startedAt: number
  updatedAt: number
}

type TurnPhaseTrackerLike = {
  snapshot(): TurnPhaseSnapshot
  reset(): void
  onLoopEvent(e: Record<string, unknown>): void
  noteShellPhase(state: string): void
  noteToolStart(): void
  noteToolResult(): void
}

type TurnPhaseModule = {
  TURN_PHASES: Record<string, { code: string; label: string }>
  createTurnPhaseTracker: (opts?: { maxIterations?: number }) => TurnPhaseTrackerLike
}

let turnPhaseModule: TurnPhaseModule | null | undefined

function loadTurnPhaseTracker(): TurnPhaseModule | null {
  if (turnPhaseModule !== undefined) return turnPhaseModule
  try {
    const mod = nodeRequire(
      path.join(
        resolveKhyOsDir(),
        'core', 'runtime',
        'node',
        'backend',
        'src',
        'services',
        'domain',
        'state',
        'stateMachine',
        'turnPhaseTracker.js'
      )
    ) as Partial<TurnPhaseModule>
    turnPhaseModule = typeof mod?.createTurnPhaseTracker === 'function' ? (mod as TurnPhaseModule) : null
    if (!turnPhaseModule) console.log('[host] 后端 turnPhaseTracker 缺少 createTurnPhaseTracker，阶段广播不可用')
  } catch (err) {
    console.log('[host] 后端 turnPhaseTracker 加载失败，阶段广播不可用:', String(err))
    turnPhaseModule = null
  }
  return turnPhaseModule
}

/** 新建一个回合追踪器；后端模块不可用时返回 null（调用方按「无阶段」降级）。 */
function newTurnPhaseTracker(): TurnPhaseTrackerLike | null {
  const mod = loadTurnPhaseTracker()
  if (!mod) return null
  try {
    return mod.createTurnPhaseTracker()
  } catch (err) {
    console.log('[host] turnPhaseTracker 初始化失败，阶段广播不可用:', String(err))
    return null
  }
}

// 后端行模型顺着终端口径给的是英文（stat 行 / "⋯ N unchanged lines"）。桌面卡片
// 面向用户用中文：统计行直接丢掉（卡片头已经显示 +N/-N，不重复），gap 文案翻成中文；
// 认不出的文案原样透传，不猜。
function localizeDiffRows(rows: DiffRow[]): DiffRow[] {
  const out: DiffRow[] = []
  for (const row of rows) {
    if (row.kind === 'stat') continue
    if (row.kind === 'gap') {
      const gap = /^⋯\s*(\d+)\s+unchanged lines?$/.exec(row.text)
      if (gap) {
        out.push({ ...row, text: `⋯ ${gap[1]} 行未改动` })
        continue
      }
    }
    out.push(row)
  }
  return out
}

type WriteDiffContext = { filePath?: unknown; beforeContent?: unknown; afterContent?: unknown }

function finishToolDiff(ctx: WriteDiffContext, rows: DiffRow[]): ToolDiff | null {
  if (rows.length === 0) return null
  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.kind === 'add') added++
    else if (row.kind === 'del') removed++
  }
  const localized = localizeDiffRows(rows)
  const truncated = localized.length > MAX_DIFF_ROWS
  const beforeContent = typeof ctx.beforeContent === 'string' ? ctx.beforeContent : undefined
  const afterContent = typeof ctx.afterContent === 'string' ? ctx.afterContent : undefined
  return {
    filePath: typeof ctx.filePath === 'string' ? ctx.filePath : '',
    rows: truncated ? localized.slice(0, MAX_DIFF_ROWS) : localized,
    added,
    removed,
    truncated,
    ...(beforeContent !== undefined ? { beforeContent } : {}),
    ...(afterContent !== undefined ? { afterContent } : {}),
    ...(beforeContent === '' && afterContent ? { created: true } : {}),
  }
}

function rowsFor(ctx: WriteDiffContext): DiffRow[] | null {
  const mod = loadDiffRows()
  if (!mod) return null
  try {
    // expanded=true：折叠由渲染层决定（界面有自己的展开/收起），这里先给全量。
    const rows = mod.buildWriteDiffRows(ctx, true)
    return Array.isArray(rows) ? rows : null
  } catch {
    return null
  }
}

function buildToolDiff(toolResult: unknown): ToolDiff | null {
  const ctx = (toolResult as { _khyWriteDiff?: WriteDiffContext } | null)?._khyWriteDiff
  if (!ctx || typeof ctx !== 'object') return null
  const rows = rowsFor(ctx)
  return rows ? finishToolDiff(ctx, rows) : null
}

// _khyWriteDiff 缺失时的兜底：从工具参数重建 before/after（见 shared/toolDiff 的
// previewContentsFromToolInput）。覆盖旧后端、失败写入，以及 KHY_USE_EXEC_ENGINE
// 路径（toolExecutionEngine 不回读文件，不产生 _khyWriteDiff）。
function buildParamDiff(toolName: string, params: unknown): ToolDiff | null {
  const preview = previewContentsFromToolInput(toolName, params)
  if (!preview) return null
  const rows = rowsFor(preview)
  return rows ? finishToolDiff(preview, rows) : null
}

// 审批卡的写前 diff：优先用后端 editDiffPreview（真读盘、不触盘，与终端审批同一实现），
// 读不到文件时退化为参数级 before/after。只挂在发往渲染层的消息上，不进 canonical 协议。
function buildControlPreviewDiff(request: unknown): ToolDiff | null {
  const rec = request && typeof request === 'object' ? (request as Record<string, unknown>) : {}
  const toolName =
    typeof rec.tool_name === 'string' ? rec.tool_name : typeof rec.toolName === 'string' ? rec.toolName : ''
  const input = rec.input && typeof rec.input === 'object' ? (rec.input as Record<string, unknown>) : null
  if (!toolName || !input) return null
  try {
    const mod = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'editDiffPreview.js'),
    ) as {
      computeEditDiffPreview?: (
        name: string,
        input: unknown,
        opts?: { readFile?: (p: string) => string },
      ) => WriteDiffContext | null
    }
    const preview = mod.computeEditDiffPreview?.(toolName, input, {
      readFile: (p) => fs.readFileSync(p, 'utf8'),
    })
    if (preview) {
      const rows = rowsFor(preview)
      const diff = rows ? finishToolDiff(preview, rows) : null
      if (diff) return diff
    }
  } catch {
    /* 后端模块不可用 → 参数级兜底 */
  }
  return buildParamDiff(toolName, input)
}

// 任务监控：登记本进程在跑的工具调用（与后端网页端同一个服务模块，读同一份
// 队列真源）。跨进程汇总需要先落共享事件日志，不在首版范围。
type TaskMonitorModule = {
  beginRun: (input: { scope?: 'web' | 'desktop'; id: string; title?: string }) => string
  touchRun: (key: string) => boolean
  beginToolCall: (key: string, input: { callId?: string; tool?: string; input?: unknown }) => string | null
  endToolCall: (
    key: string,
    input: { callId?: string; tool?: string; success?: boolean; elapsedMs?: number; result?: unknown }
  ) => boolean
  endRun: (key: string, input?: { ok?: boolean; status?: string; error?: string }) => boolean
  snapshot: (options?: { scope?: 'web' | 'desktop' }) => unknown
}

let taskMonitorModule: TaskMonitorModule | null | undefined

function loadTaskMonitor(): TaskMonitorModule | null {
  if (taskMonitorModule !== undefined) return taskMonitorModule
  try {
    const mod = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'taskMonitorService.js')
    ) as Partial<TaskMonitorModule>
    taskMonitorModule = typeof mod?.beginRun === 'function' ? (mod as TaskMonitorModule) : null
    if (!taskMonitorModule) console.log('[host] 后端 taskMonitorService 缺少 beginRun，任务监控不可用')
  } catch (err) {
    console.log('[host] 后端 taskMonitorService 加载失败，任务监控不可用:', String(err))
    taskMonitorModule = null
  }
  return taskMonitorModule
}

function affectedFilesOf(toolName: string, params: unknown): string[] {
  if (!EDITING_TOOL_NAMES.has(String(toolName).toLowerCase())) return []
  const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
  const raw = p.file_path || p.filePath || p.path || p.notebook_path || ''
  const s = typeof raw === 'string' ? raw.trim() : ''
  return s ? [s] : []
}

// 工具结果的成败各生产方写法不一（success / isError / is_error），监控面板只认
// 明确的失败标记；认不出就是成功，不猜。
function toolResultFailed(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const r = result as Record<string, unknown>
  return r.success === false || r.isError === true || r.is_error === true
}

async function handleAiGenerate(id: string, prompt: string, options: Record<string, unknown> = {}): Promise<void> {
  const send = sendHostMessage
  // 代码已重建但进程未重启：本进程持有旧模块，请求会空转不下发网关。与其让用户
  // 对着「等待模型响应」干等，不如在这里快速失败并说清修法。放在 acquire 之前，
  // 不占用会话租约、不污染会话状态。
  const stale = staleBuildGuard.check()
  if (stale.stale) {
    console.log('[host] 检测到构建产物已更新但进程未重启:', stale.changed.join(', '))
    send({
      type: 'ai.result',
      id,
      ok: false,
      code: 'stale_build',
      error: '代码已更新，当前桌面进程仍是旧版本：请完全退出桌面端（含右下角托盘图标）后重新启动，再重发这条消息。',
    })
    return
  }
  // 续写同一会话：调用方明确给了 sessionId 就必须落在那条链上；恢复不到时
  // 如实报错，不能静默新开一条——那会让用户以为在接着说，实际上下文已换。
  const requestedSessionId =
    typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
  // The lease must exist before restoreSession: two windows/remote callers may
  // otherwise both restore and then run the same persisted session concurrently.
  const lease = aiSessions.acquire(requestedSessionId, id)
  if (!lease) {
    send({
      type: 'ai.result',
      id,
      ok: false,
      code: 'session_busy',
      ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
      error: '该会话已有请求正在处理：请等待当前请求结束后重试',
    })
    return
  }

  const controller = new AbortController()
  activeGenerations.set(id, { startedAt: Date.now(), controller })
  activeAborts.set(id, controller)
  const interjection: ActiveInterjection = { queue: [], urgent: false }
  activeInterjections.set(id, interjection)
  const sendNonTerminal = (msg: unknown): void => {
    if (!controller.signal.aborted) send(msg)
  }
  let sessionFsm: SessionStateMachine | null = null
  const sendResultOnce = (result: Record<string, unknown>): void => {
    if (!markTerminalAiResult(id)) return
    sessionFsm?.result()
    send({ type: 'ai.result', id, ...result })
  }
  if (ACTIVITY_TIMEOUT_ENABLED) {
    sessionFsm = createSessionStateMachine({
      ceilingMs: runCeilingMs(),
      onTransition: (t) => {
        sendNonTerminal({ type: 'ai.sessionState', id, state: t.to, from: t.from, event: t.event })
      },
      // 复用既有取消通道，不新造 kill。cancelAiGeneration 会 abort 控制器并
      // 让循环以 cancelled 收口；这里的文案由它统一负责。
      onCeiling: () => cancelAiGeneration(id, controller, 'run-end ceiling'),
    })
    sessionMachines.set(id, sessionFsm)
    sessionFsm.begin()
  }
  const noteActivity = (): void => { sessionFsm?.activity() }

  let sp: SessionPersistenceModule | null = null
  let priorMessages: unknown[] = []
  let restoredTitle = ''
  let restoredCreatedAt = 0
  let restoredModel = ''
  let approvalBroker: ApprovalBrokerLike | null = null
  let monitor: TaskMonitorModule | null = null
  let monitorKey: string | null = null
  let monitorOutcome: { ok?: boolean; status?: string; error?: string } = { ok: false }
  let turn: TurnPhaseTrackerLike | null = null
  let lastTurnSnap: unknown = null
  let clearTimelineSync: (() => void) | null = null
  const emitTurn = (force = false): void => {
    if (!turn || controller.signal.aborted) return
    const snap = turn.snapshot()
    // snapshot() 无变化时返回同一引用 —— 只在这一层做去重，渲染层因此不会
    // 每收到一个工具事件就重绘一次。
    if (!force && snap === lastTurnSnap) return
    lastTurnSnap = snap
    sendNonTerminal({
      type: 'ai.turn',
      id,
      phase: snap.phase,
      label: snap.label,
      iteration: snap.iteration,
      maxIterations: snap.maxIterations,
      toolCalls: snap.toolCalls,
      toolResults: snap.toolResults,
    })
  }

  try {
    if (requestedSessionId) {
      try {
        sp = loadSessionPersistence()
        const restored = sp.restoreSession(requestedSessionId)
        if (!restored || !Array.isArray(restored.messages)) {
          sendResultOnce({
            ok: false,
            sessionId: requestedSessionId,
            error: `会话 ${requestedSessionId} 已不存在：请刷新会话列表后重试`,
          })
          return
        }
        priorMessages = restored.messages
        restoredTitle = typeof restored.title === 'string' ? restored.title : ''
        restoredCreatedAt = Number(restored.createdAt) || 0
        restoredModel = typeof restored.model === 'string' ? restored.model : ''
      } catch (error) {
        sendResultOnce({
          ok: false,
          error: `读取会话历史失败：${String((error as Error)?.message || error)}，请确认 KHY_OS_DIR 指向仓库根目录后重启应用`,
        })
        return
      }
    }
    // 任务监控登记：工具事件只在本进程，跨进程汇总属二期（见需求边界）。
    monitor = loadTaskMonitor()
    monitorKey = monitor ? monitor.beginRun({ scope: 'desktop', id, title: prompt }) : null
    // 回合阶段：reset 后先喂一个 shell 侧「已接收输入」，让界面在第一件工具起飞前
    // 就有话可说；之后的每一次 FSM 转移由 onPhase 推进。
    turn = newTurnPhaseTracker()
    turn?.reset()
    turn?.noteShellPhase('input_active')
    emitTurn(true)
    loadGatewayEnvFile()
    const chat = loadAiChat()
    // 来源标记（[DESIGN-ARCH-183] §4）：落盘那一刻写进会话，后续分组读它。
    // 桌面端自动化传 {type:'automation', id}；普通对话没有 source → 记 manual。
    const source = normalizeSessionSource(options.source) || { type: 'manual', id: '' }
    const ai = loadAiModule()
    const turnId = typeof options.clientTurnId === 'string' && options.clientTurnId.trim()
      ? options.clientTurnId.trim()
      : id
    const sessionId = requestedSessionId || ai.createSessionId?.() || randomUUID()
    const backendSessionReady = typeof ai.scopeSession === 'function'
    if (backendSessionReady) {
      const scoped = ai.scopeSession?.(sessionId, { reload: true }) as { ok?: boolean; error?: string } | undefined
      if (scoped && scoped.ok === false) {
        throw new Error(`恢复会话上下文失败: ${scoped.error || 'unknown error'}`)
      }
      priorMessages = typeof ai.getConversation === 'function' ? ai.getConversation() : priorMessages
    }
    const historySnapshot = typeof ai.snapshotHistoryTurn === 'function'
      ? ai.snapshotHistoryTurn()
      : null
    const transcriptCollector = new DesktopTranscriptCollector({ turnId, sessionId })
    const timelineMod = loadTimelineModule()
    const timelineStore = timelineMod
      ? timelineMod.createTimelineStore({ turnId, sessionId, startedAt: Date.now() })
      : null
    const timelineSnapshot = (): unknown[] | undefined => {
      if (!timelineMod || !timelineStore) return undefined
      try {
        return timelineMod.publicItems(timelineStore)
      } catch {
        return undefined
      }
    }
    const feedTimeline = (evt: unknown): void => {
      if (!timelineMod || !timelineStore) return
      try {
        timelineMod.pushTimelineEvent(timelineStore, evt)
      } catch {
        /* timeline is display-only; never break the turn */
      }
    }
    const sendTimelineSync = (): void => {
      const timeline = timelineSnapshot()
      if (!timeline) return
      sendNonTerminal({
        type: 'ai.chunk',
        id,
        turnId,
        sessionId,
        chunk: { type: 'timeline_sync' },
        timeline,
      })
    }
    // Streaming text/thinking chunks arrive far faster than a display frame.
    // Coalesce timeline snapshots to ≤16ms; structural events (tool start/end,
    // reset) sync immediately. This avoids O(N²) snapshot IPC on long answers
    // while keeping the UI responsive at ~60fps.
    let timelineSyncTimer: ReturnType<typeof setTimeout> | null = null
    clearTimelineSync = (): void => {
      if (timelineSyncTimer) {
        clearTimeout(timelineSyncTimer)
        timelineSyncTimer = null
      }
    }
    const clearTimelineSyncLocal = clearTimelineSync
    const flushTimelineSync = (): void => {
      clearTimelineSyncLocal()
      sendTimelineSync()
    }
    const scheduleTimelineSync = (): void => {
      if (timelineSyncTimer) return
      timelineSyncTimer = setTimeout(() => {
        timelineSyncTimer = null
        sendTimelineSync()
      }, 16)
    }
    interjection.onPush = (text: string) => {
      feedTimeline({ type: 'interjection', text, at: Date.now() })
      flushTimelineSync()
    }
    const emitTranscriptChunk = (chunk: unknown): DesktopTranscriptEvent | null => {
      feedTimeline(chunk)
      const event = transcriptCollector.appendChunk(chunk)
      sendNonTerminal({
        type: 'ai.chunk',
        id,
        turnId,
        sessionId,
        seq: event?.seq,
        chunk,
      })
      const chunkType = chunk && typeof chunk === 'object'
        ? String((chunk as { type?: unknown }).type || '').toLowerCase()
        : ''
      if (chunkType === 'tool_use' || chunkType === 'tool_result' || chunkType === 'reset' || event?.kind === 'tool') {
        flushTimelineSync()
      } else {
        scheduleTimelineSync()
      }
      if (event && event.kind === 'tool' && event.authoritative !== true) {
        if (event.status === 'running') {
          turn?.noteToolStart()
          emitTurn()
          sendNonTerminal({
            type: 'ai.toolCall',
            id,
            callId: event.toolCallId,
            tool: event.name,
            input: event.input || {},
          })
        } else {
          turn?.noteToolResult()
          emitTurn()
          sendNonTerminal({
            type: 'ai.toolResult',
            id,
            callId: event.toolCallId,
            tool: event.name,
            input: event.input || {},
            result: event.result ?? event.error,
            elapsed: event.completedAt && event.completedAt > event.startedAt
              ? event.completedAt - event.startedAt
              : undefined,
          })
        }
      }
      return event
    }
    const emitNarration = (
      source: DesktopNarrationSource,
      text: unknown,
      extra: {
        phase?: string
        toolCallId?: string
        taskId?: string
        ok?: boolean
        detail?: string
        summary?: string
      } = {},
    ): void => {
      const event = transcriptCollector.appendNarration(source, text, extra)
      if (!event) return
      if (event.kind === 'narration') {
        feedTimeline({ type: 'narration', text: event.text, source, phase: extra.phase })
      }
      scheduleTimelineSync()
      sendNonTerminal({
        type: 'ai.chunk',
        id,
        turnId,
        seq: event.seq,
        chunk: {
          type: 'status',
          text: event.kind === 'narration' ? event.text : '',
          phase: extra.phase,
          narrationSource: source,
          toolCallId: extra.toolCallId,
          taskId: extra.taskId,
          ok: extra.ok,
          detail: extra.detail,
          summary: extra.summary,
        },
      })
    }
    if (typeof ai.setPendingSessionSource === 'function') {
      ai.setPendingSessionSource(source)
    }
    const loop = loadToolLoop()
    // 工作区根：main 侧 getWorkspaceRoot() 注入（工作区单一真源）；缺省回退 host 进程 cwd。
    const cwd = typeof options.workspacePath === 'string' && options.workspacePath.trim()
      ? options.workspacePath.trim()
      : typeof options.cwd === 'string' && options.cwd.trim()
        ? options.cwd.trim()
        : process.cwd()
    const ledgerRuntime = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'collaborationLedgerService.js')).getCollaborationRuntime()
    approvalBroker = new (loadApprovalBrokerCtor())({ persistAlways: true, recorder: ledgerRuntime.recorder })
    const collaborationStage = ['observe', 'assist', 'enforce'].includes(String(process.env.KHY_HUMAN_AGENT_STAGE || ''))
      ? String(process.env.KHY_HUMAN_AGENT_STAGE) as 'observe' | 'assist' | 'enforce'
      : 'observe'
    const collaborationContext = buildDesktopCollaboration({
      id,
      options,
      cwd,
      sessionId: requestedSessionId,
      stage: collaborationStage,
      broker: approvalBroker,
      recorder: ledgerRuntime.recorder,
      onCollaborationEvent: (event: unknown) => {
        if (!controller.signal.aborted) sendNonTerminal({ type: 'ai.collaboration', id, event })
      },
    })
    const costSink: { usage?: unknown } = {}
    // 单一执行路径：runToolUseLoop 是 canonical 循环（CLI / 网页端 / AgentTool 同款），
    // 这里只把它的回调适配成 main↔host 的 IPC 事件流，不自建任何循环逻辑。
    // 权限模式只包住本次请求的 AsyncLocalStorage 作用域，绝不改进程全局默认值。
    const result = await loadToolCallingModule().runWithSessionMode(
      collaborationContext.permissionMode,
      () => loop.runToolUseLoop(prompt, {
      chat,
      chatOpts: {
        cwd,
        effort: options.effort,
        preferredAdapter: options.preferredAdapter,
        preferredModel: options.preferredModel,
        // 上下文上限手动挡（渲染层滑杆）：进 chat opts 后由 aiRequestAnalysis 的
        // _resolveContextBudget 做 Math.min 钳位 —— 模型真实窗口是硬顶，只降不升。
        contextWindowLimit: normalizeContextWindowLimitInput(options.contextWindowLimit),
        strictPreferred: options.strictPreferred,
        userPinnedAdapter: options.userPinnedAdapter,
        _pinSource: options._pinSource,
        ...(typeof options.profileId === 'string' && options.profileId.trim()
          ? {
              profileId: options.profileId.trim(),
              _familyCredentialResolver: (profileId: string) => familyVault.runtime().resolveCredentials(profileId),
              _familyUsageRecorder: (event: unknown) => familyVault.runtime().recordUsage(event),
            }
          : {}),
        images: options.images,
        onContextMetadata: (metadata: unknown) => {
          if (controller.signal.aborted) return
          noteActivity()
          emitTranscriptChunk({ type: 'context', context: metadata })
        },
        onStatus: (status: unknown) => {
          if (controller.signal.aborted) return
          noteActivity()
          const rec = status && typeof status === 'object' ? status as Record<string, unknown> : {}
          const text = typeof rec.message === 'string' ? rec.message : typeof rec.text === 'string' ? rec.text : ''
          if (!text || rec.phase === 'context-metadata') return
          emitNarration(rec.ok === false ? 'error' : 'status', text, {
            phase: typeof rec.phase === 'string' ? rec.phase : undefined,
            ok: typeof rec.ok === 'boolean' ? rec.ok : undefined,
          })
        },
        onChunk: (chunk: unknown) => {
          if (controller.signal.aborted) return
          noteActivity()
          if (monitor && monitorKey) monitor.touchRun(monitorKey)
          emitTranscriptChunk(chunk)
        },
        // chat() 里的内层自然语言工具循环在桌面端是第二个且不可见的执行面：它把
        // 文本协议模型的 <tool_call> 在 chat() 内部执行掉、返回前剥净标签，外层
        // runToolUseLoop 因此看不到这次调用，桌面上永远渲染不出对应工具卡片
        // （唯一还能派发的只剩循环自己注入的 auto-web-search）。CLI（replSession）
        // / TUI（useQueryBridge）/ AgentTool 都显式关掉了它；派发、截断恢复、去重、
        // 审批闸门本就由外层循环负责，内层在桌面端只剩重复与不可见。
        disableNaturalToolLoop: true,
      },
      abortSignal: controller.signal,
      sessionId,
      collaboration: collaborationContext.collaboration,
      collaborationTraceContext: collaborationContext.collaborationTraceContext,
      approvalBroker,
      onCollaborationEvent: collaborationContext.collaboration.onCollaborationEvent,
      initialMessages: priorMessages.length > 0 ? toContinuationMessages(priorMessages) : undefined,
      onCost: (usage: unknown) => {
        costSink.usage = usage
      },
      onDecision: (payload: unknown) => {
        if (controller.signal.aborted) return
        const rec = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
        const iteration = Number(rec.iteration) || 0
        const preview = typeof rec.preview === 'string' ? rec.preview.trim() : ''
        if (!preview) return
        emitNarration('decision', preview, { phase: `decision:${iteration}` })
      },
      onIterationSummary: (payload: unknown) => {
        if (controller.signal.aborted) return
        const rec = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
        const iteration = Number(rec.iteration) || 0
        const succeeded = Number(rec.succeeded) || 0
        const failed = Number(rec.failed) || 0
        const denied = Number(rec.denied) || 0
        const deduped = Number(rec.deduped) || 0
        const modifiedFiles = Array.isArray(rec.modifiedFiles)
          ? rec.modifiedFiles.length
          : Number(rec.modifiedFiles) || 0
        const advance = rec.advance !== false
        const parts = [`第 ${iteration} 轮完成：成功 ${succeeded}，失败 ${failed}，拒绝 ${denied}`]
        if (deduped > 0) parts.push(`去重 ${deduped}`)
        if (modifiedFiles > 0) parts.push(`修改 ${modifiedFiles} 个文件`)
        if (!advance) parts.push('本轮未推进')
        emitNarration('iteration_summary', parts.join('；'), {
          phase: `iteration:${iteration}`,
          detail: parts.join('；'),
        })
      },
      onCompactionPhase: (payload: unknown) => {
        if (controller.signal.aborted) return
        const rec = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
        const phase = typeof rec.phase === 'string' ? rec.phase : ''
        const base = typeof rec.message === 'string' ? rec.message : phase
        if (!base) return
        const before = Number(rec.tokensBefore)
        const after = Number(rec.tokensAfter)
        const delta = Number.isFinite(before) && Number.isFinite(after) ? `：${before} → ${after} tokens` : ''
        emitNarration('compaction', `${base}${delta}`, { phase: phase || 'compaction', detail: `${base}${delta}` })
      },
      onKeyFinding: (finding: unknown) => {
        if (controller.signal.aborted) return
        const rec = finding && typeof finding === 'object' ? finding as Record<string, unknown> : {}
        let text = typeof rec.text === 'string' ? rec.text : typeof rec.message === 'string' ? rec.message : ''
        if (!text && (rec.kind === 'test' || rec.framework || rec.passed !== undefined || rec.failed !== undefined)) {
          const passed = Number(rec.passed) || 0
          const failed = Number(rec.failed) || 0
          const total = Number(rec.total) || passed + failed
          text = `测试结果：${passed}/${total} 通过，失败 ${failed}`
          if (rec.green === true) text += '，已全绿'
        }
        if (text) emitNarration('key_finding', text, { phase: 'key-finding', detail: text })
      },
      onIteration: (iteration: unknown, payload: unknown) => {
        if (controller.signal.aborted) return
        const rec = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
        const text = typeof rec.detail === 'string'
          ? rec.detail
          : typeof rec.summary === 'string'
            ? rec.summary
            : typeof rec.action === 'string'
              ? rec.action
              : typeof rec.message === 'string'
                ? rec.message
                : typeof rec.text === 'string' ? rec.text : ''
        if (text) emitNarration('tool_progress', text, {
          phase: `iteration:${Number(iteration) || 0}`,
          toolCallId: typeof rec.toolCallId === 'string' ? rec.toolCallId : undefined,
          detail: text,
        })
      },
      onToolCall: (name: string, params: unknown, _iteration: number, toolUseId?: string | null) => {
        if (controller.signal.aborted) return
        noteActivity()
        // FIFO 条目照旧登记：执行引擎路径播报带 id、回结果不带，那条路仍靠 FIFO 配对。
        const fifoCallId = registerToolCall(id, name)
        if (toolUseId) registerToolUseId(id, toolUseId)
        turn?.noteToolStart()
        emitTurn()
        if (monitor && monitorKey) {
          monitor.beginToolCall(monitorKey, { callId: toolUseId || fifoCallId, tool: name, input: params })
        }
        const callId = toolUseId || fifoCallId
        transcriptCollector.appendToolCall({ callId, name, params, authoritative: true })
        feedTimeline({ type: 'tool_use', id: callId, name, input: params || {} })
        sendTimelineSync()
        sendNonTerminal({
          type: 'ai.toolCall',
          id,
          callId,
          tool: name,
          input: params || {},
        })
      },
      onToolResult: (
        name: string,
        params: unknown,
        toolResult: unknown,
        iteration: number,
        elapsed: number,
        toolUseId?: string | null
      ) => {
        if (controller.signal.aborted) return
        noteActivity()
        const diff = buildToolDiff(toolResult) ?? buildParamDiff(name, params)
        turn?.noteToolResult()
        emitTurn()
        // 有 diff 时以回读到的真实路径登记改动文件 —— 它已解析成绝对路径，
        // 与「本轮改动」面板匹配得上；参数里的相对路径只作没有 diff 时的回退。
        const affectedFiles = diff?.filePath ? [diff.filePath] : affectedFilesOf(name, params)
        // 配对键只能取一次：takeToolUseId/settleToolCall 都带消费语义，二次调用会把
        // 下一次同名调用的结果认到这一条上。
        const callId = takeToolUseId(id, toolUseId) || settleToolCall(id, name)
        if (monitor && monitorKey) {
          monitor.endToolCall(monitorKey, {
            callId: callId || undefined,
            tool: name,
            success: !toolResultFailed(toolResult),
            elapsedMs: elapsed,
            result: toolResult,
          })
        }
        if (callId) {
          transcriptCollector.appendToolResult({
            callId,
            name,
            params,
            result: toolResult,
            elapsed,
            authoritative: true,
            diff: diff ?? undefined,
          })
        }
        feedTimeline({
          type: 'tool_result',
          id: callId || undefined,
          name,
          input: params || {},
          result: toolResult,
          diff: diff ?? undefined,
          elapsed,
        })
        sendTimelineSync()
        return sendNonTerminal({
          type: 'ai.toolResult',
          id,
          callId,
          tool: name,
          input: params || {},
          result: toolResult,
          diff: diff || undefined,
          iteration,
          elapsed,
          affectedFiles,
        })
      },
      // 人在环：后端 canonical request 先经 @khy/core 归一，再以 canonical 形状
      // 下发；legacyRequest 保留给旧卡片解码器做兼容。应答由 renderer 返回 canonical
      // response，这里再归一一次，后端 ApprovalBroker 会完成 typed/scope/binding 校验。
      onControlRequest: ({ requestId, request }: { requestId: string; request: unknown }) => {
        if (controller.signal.aborted) {
          return Promise.resolve({ behavior: 'deny' })
        }
        const key = `${id}\u0000${requestId}`
        return new Promise((resolve) => {
          let canonicalRequest = request
          try {
            const codec = loadCollaborationCodec()
            canonicalRequest = request && typeof request === 'object' && (request as { version?: unknown }).version === 2
              ? codec.upgradeRequestToV2
                ? codec.upgradeRequestToV2(request, {
                  ...collaborationContext.scope,
                  cwd,
                  workspaceRoot: cwd,
                })
                : codec.normalizeLegacyRequest(request, {
                  ...collaborationContext.scope,
                  cwd,
                  workspaceRoot: cwd,
                })
              : codec.normalizeLegacyRequest(request, {
                ...collaborationContext.scope,
                cwd,
                workspaceRoot: cwd,
              })
          } catch {
            /* 旧后端/坏形状仍保留 legacy 下发，renderer 可走兼容卡片 */
          }
          const deadline = controlDeadline(canonicalRequest)
          if (deadline <= Date.now()) {
            resolve({ behavior: 'deny' })
            return
          }
          // canonical deadline 优先；无/非法 expiresAt 时用可配置宿主兜底。
          // 计时器只拒绝待决控制，不取消活跃工具或整轮 AI 任务。
          const timer = setTimeout(() => {
            if (pendingControls.delete(key)) {
              noteActionResolved(id)
              resolvedControls.set(key, 'expired')
              sendControlResponseAck(id, requestId, 'expired', canonicalRequest, 'EXPIRED')
              resolve({ behavior: 'deny' })
            }
          }, Math.min(deadline - Date.now(), MAX_CONTROL_TIMEOUT_MS))
          pendingControls.set(key, { resolve, request: canonicalRequest, ...(timer ? { timer } : {}) })
          noteActionRequired(id)
          const previewDiff = buildControlPreviewDiff(request)
          sendNonTerminal({ type: 'ai.controlRequest', id, requestId, request: canonicalRequest, legacyRequest: request, previewDiff: previewDiff || undefined })
        })
      },
      // 循环 FSM 的每一次转移 → 阶段追踪 → ai.turn 广播。onLoopEvent 的入参形状
      // （{from,to,event,iteration,at}）与 onPhase 的出参一致，直接透传即可。
      onPhase: (e: Record<string, unknown>) => {
        if (controller.signal.aborted) return
        noteActivity()
        turn?.onLoopEvent(e)
        emitTurn()
        const snap = turn?.snapshot()
        if (snap) emitTranscriptChunk({ type: 'turn_phase', ...snap })
      },
      // Mid-turn interjections: consumed at the next tool boundary, at the top
      // of every iteration, or by preempting the in-flight model stream (the
      // loop reissues in place with the correction injected). A steer that
      // arrives during finalization is also picked up before delivery.
      getSteerMessages: () => interjection.queue.splice(0),
      peekSteerMessages: () => interjection.queue.slice(),
      preemptModelCall: () => {
        const cancelled = preemptActiveModelCall('User interjection — preempt current model call')
        if (cancelled) interjection.urgent = true
        return cancelled
      },
      consumeUrgentSteer: () => {
        const v = interjection.urgent
        interjection.urgent = false
        return v
      },
      }))
    if (controller.signal.aborted || result?.cancelled === true) {
      cancelAiGeneration(id, controller, 'cancelled by tool loop')
      return
    }
    const replyText = String((result && result.finalResponse) || '')
    const toolCallLog = Array.isArray(result?.toolCallLog) ? result.toolCallLog : []
    const taskClosure = result?.taskClosure
    const partialClosure = taskClosure?.action === 'close_partial'
    const turnResult = result as { model?: string; provider?: string } | null
    // 阶段 3：故障转移导致实际 serving 模型与钉选不同 → 消息流插入系统提示
    // 「已从 X 切换到 Y」（与网关响应头 x-khy-failover-from 同一句文案）。
    let failoverNotice = ''
    try {
      const reqModel = typeof options.preferredModel === 'string' ? options.preferredModel.trim() : ''
      const servedModel = String(turnResult?.model || '').trim()
      if (reqModel && servedModel) {
        const miPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'modelIdentity.js')
        const mi = nodeRequire(miPath) as { buildFailoverNotice?: (o: Record<string, unknown>) => string | null }
        if (mi && typeof mi.buildFailoverNotice === 'function') {
          failoverNotice = mi.buildFailoverNotice({
            requestedModel: reqModel,
            servedModel,
            adapterType: typeof options.preferredAdapter === 'string' ? options.preferredAdapter : '',
          }) || ''
        }
      }
    } catch {
      failoverNotice = ''
    }
    const hasToolEvidence = toolCallLog.length > 0 || transcriptCollector.transcript.events.some(
      (event) => event.kind === 'tool',
    )
    const okFlag = !partialClosure && (!!replyText || hasToolEvidence)
    monitorOutcome = partialClosure
      ? { ok: false, status: 'partial', error: '任务未能完整闭环' }
      : { ok: okFlag }
    if (backendSessionReady && typeof ai.reconcileTurnHistory === 'function' && historySnapshot) {
      ai.reconcileTurnHistory(historySnapshot, prompt, replyText, {
        ...(Array.isArray(result?.conversationMessages)
          ? { compactedMessages: result.conversationMessages }
          : {}),
      })
    }
    transcriptCollector.finalize({
      ok: okFlag,
      text: replyText,
      terminalNotice: failoverNotice || result?.terminalNotice,
      usage: costSink.usage as { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined,
      model: turnResult?.model,
      provider: result?.provider,
    })
    feedTimeline({ type: 'finalize', text: replyText })
    if (timelineMod && timelineStore) {
      try {
        timelineMod.finalizeTimeline(timelineStore, { text: replyText })
      } catch {
        /* display-only */
      }
    }
    clearTimelineSyncLocal()
    const artifacts = transcriptCollector.artifacts()
    let persistedId = sessionId
    let richPersisted = false
    if (backendSessionReady && typeof ai.attachTurnArtifacts === 'function') {
      richPersisted = ai.attachTurnArtifacts(artifacts) === true
      persistedId = ai.getLiveSessionId?.() || sessionId
    }
    // 后端富会话是正常真源；只有旧后端或后端刻意跳过落盘（如纯问候）才走兼容回退。
    if (sp && !richPersisted) {
      try {
        if (!sp.restoreSession(sessionId)) {
          const state = composePersistState({
            prior: priorMessages,
            prompt,
            reply: replyText,
            sessionId,
            title: restoredTitle,
            createdAt: restoredCreatedAt,
            model: turnResult?.model || turnResult?.provider || restoredModel,
            cwd,
            source,
          })
          if (!state.messages.some((m) => m && typeof m === 'object' && (m as { role?: string }).role === 'assistant')) {
            state.messages.push({ role: 'assistant', content: replyText })
          }
          const lastAssistant = [...state.messages].reverse().find(
            (m) => m && typeof m === 'object' && (m as { role?: string }).role === 'assistant',
          )
          if (lastAssistant && typeof lastAssistant === 'object') Object.assign(lastAssistant, artifacts)
          persistedId = sp.persistSession(sessionId, state)
        }
      } catch (persistError) {
        console.log('[host] 会话落盘失败:', String((persistError as Error)?.message || persistError))
      }
    }
    sendResultOnce({
      ok: okFlag,
      text: replyText,
      sessionId: persistedId,
      turnId,
      empty: !replyText && !hasToolEvidence,
      provider: result?.provider,
      model: turnResult?.model,
      iterations: result?.iterations,
      toolCallCount: toolCallLog.length,
      tokenUsage: costSink.usage,
      terminalNotice: failoverNotice || result?.terminalNotice,
      ...(timelineSnapshot() ? { timeline: timelineSnapshot() } : {}),
      ...(taskClosure ? { taskClosure } : {}),
    })
  } catch (error) {
    monitorOutcome = { ok: false, error: String((error as Error)?.message || error) }
    // 收口阶段：用户主动停 = 已中断，其余 = 处理错误。两个终态都取自
    // turnPhaseTracker 既有的 _LOOP_STATE_MAP，不新造词。
    turn?.onLoopEvent({
      to: controller.signal.aborted ? 'interrupted' : 'error_handling',
      at: Date.now(),
    })
    if (controller.signal.aborted || isAbortError(error)) {
      cancelAiGeneration(id, controller, 'cancelled after abort error')
    } else {
      emitTurn(true)
      // 规则 2.2：错误消息 = 问题 + 原因 + 修复建议
      sendResultOnce({
        ok: false,
        error: `AI 调用失败：${String((error as Error)?.message || error)}，请运行 khy gateway status 检查通道配置`,
      })
    }
  } finally {
    // Release first: cleanup/monitor failures must never leak the session lease.
    try {
      if (clearTimelineSync) clearTimelineSync()
    } catch {
      /* timer scoped to this turn */
    }
    aiSessions.release(lease)
    terminalAiResults.delete(id)
    // 状态机收尾：result 已经把它带到 idle 时这两个调用都是空操作；异常路径
    // 靠 turn_end 兜底收敛，dispose 之后 ceiling 不会再触发。
    sessionFsm?.turnEnd()
    sessionFsm?.dispose()
    sessionMachines.delete(id)
    pendingActionCounts.delete(id)
    try {
      // 兜底再发一次：循环自己的 final_response 事件可能已被去重吃掉，
      // 这里保证渲染层拿到的最后一个阶段一定是最新的。
      emitTurn()
      if (monitor && monitorKey) {
        monitor.endRun(
          monitorKey,
          controller.signal.aborted ? { status: 'cancelled', error: '用户停止生成' } : monitorOutcome
        )
      }
      clearToolCallQueue(id)
      failAllControls(id)
      clearResolvedControls(id)
      approvalBroker?.close('turn-finished')
    } finally {
      if (activeAborts.get(id) === controller) activeAborts.delete(id)
      const generation = activeGenerations.get(id)
      if (generation?.controller === controller) activeGenerations.delete(id)
      activeInterjections.delete(id)
    }
  }
}

// P3-6①：运行中的后台任务计数（供 Composer「打开运行中的后台任务」按钮，
// 对齐 i18n chat.composer.backgroundWorks.ariaLabel 模板）。数据源是 host
// 进程在途 ai.generate 集合（aiGateway 调用期间）——main 侧另有自动化
// 运行集合（pendingAutomationRuns，经 ai.generate 执行，其 id 也落在
// activeGenerations 里），两边 union 后按 id 去重即得全局在途任务。
// 无任务时 count=0，UI 侧据此隐藏按钮（ZCode 实测空态无此按钮）。
function backgroundTaskStatus(): { count: number; bash: number; subagents: number; taskIds: string[] } {
  const taskIds = Array.from(activeGenerations.keys())
  // 分类启发式：自动化运行 id 带 `auto_` 前缀（main 侧 hostReqId），其余
  // 视为交互会话发起的 AI 调用。Bash 工具子进程计数暂为 0——khy 后端的
  // bash 工具执行不经 aiGateway，事件流桥（bash.start/stop）登记为下轮
  // 余留，不在本轮猜测。
  const subagents = taskIds.filter((tid) => tid.startsWith('auto_')).length
  const bash = 0
  return { count: taskIds.length, bash, subagents, taskIds }
}

// 电脑控制安全闸（backend desktopControl/safetyGate）生效状态：host 进程
// env 是单一真源，safetyGate._envMode() 每次授权调用重读——这里的归一化
// 规则与其保持一致（未知值保守视为 off，fail-closed）。
function desktopGateState(): { mode: string; budget: string | null; allowedApps: string } {
  const raw = String(process.env.KHY_DESKTOP_CONTROL || '').trim().toLowerCase()
  let mode = 'off'
  if (raw === '1' || raw === 'on' || raw === 'true' || raw === 'yes') mode = 'on'
  else if (raw === 'ask') mode = 'ask'
  else if (raw === 'strict') mode = 'strict'
  const budgetRaw = String(process.env.KHY_DESKTOP_MAX_ACTUATIONS || '').trim()
  return {
    mode,
    budget: /^\d+$/.test(budgetRaw) && Number(budgetRaw) > 0 ? budgetRaw : null,
    allowedApps: String(process.env.KHY_COMPUTER_USE_ALLOWED_APPS || '').trim(),
  }
}

// 命令沙箱生效状态（设置 → 电脑控制 → 命令沙箱 的回显真源）。
// effective 只认消费侧 toolSandbox.isOsSandboxEnabled() —— 规划叶 resolveSandboxState
// 在 win32+auto 一格与它相反（叶把「Job Object 后端存在」当成「生效」，而
// toolSandbox.js:277-279 的纪律是 auto 不宣称隔离、只有显式 true 才包裹）。回显若用
// 叶子，Windows 上会把「每条命令都没隔离」显示成「✓ 生效」。
// 平台探测（bwrap/seatbelt）只解释「为什么未生效」，不参与生效判定。
function sandboxGateState(): {
  effective: boolean
  flag: string
  platform: string
  backend: string
  backendAvailable: boolean
  vmFallback: boolean
} {
  let effective = false
  let backend = 'none'
  let backendAvailable = false
  try {
    const toolSandbox = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'tool', 'toolSandbox.js')
    )
    effective = toolSandbox.isOsSandboxEnabled() === true
    if (process.platform === 'linux') {
      backend = 'bubblewrap'
      backendAvailable = !!toolSandbox._detectBwrap()
    } else if (process.platform === 'darwin') {
      backend = 'seatbelt'
      backendAvailable = !!toolSandbox._detectSeatbelt()
    } else if (process.platform === 'win32') {
      backend = 'job-object'
      backendAvailable = true // 始终可用；是否包裹由 flag 决定（见上 effective）
    }
  } catch {
    /* fail-soft：模块不可用 → effective 保守报 false，不假装生效 */
  }
  let flag = 'auto'
  try {
    const leaf = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'domain', 'config', 'config', 'sandboxToggleState.js')
    )
    flag = leaf.normalizeSandboxFlag(process.env.KHY_OS_SANDBOX) || 'auto'
  } catch {
    /* fail-soft：归一失败按 auto（与 CLI 薄壳同一口径） */
  }
  const vmRaw = String(process.env.KHY_VM_FALLBACK || '').trim().toLowerCase()
  return {
    effective,
    flag,
    platform: process.platform,
    backend,
    backendAvailable,
    vmFallback: vmRaw === 'true' || vmRaw === '1',
  }
}

// ── Amoo 秘书车道（桌面端「问 Amoo 一句」+ 中止 + 共享记忆）─────────────────
// 客户端经后端 phoneBridgeClient 的工厂创建（CH-2 服务直调，与上面 10+ 个
// nodeRequire 同一先例，不开新进程、不起 HTTP 服务器）；Amoo 完全缺席时车道
// 零 IO（客户端懒加载），host 启动与其它车道不受影响。release 与六个 RPC 的
// 分派都在 ./amooSecretaryIpc，本文件只留这一处装配挂钩。
const amooSecretaryIpc = createAmooSecretaryIpc(createAmooSecretary())

// ── AI 改动待审闸门（DESIGN-ARCH-210 M3）────────────────────────────────
// 安装在 fileWriteService 内部：只有「编辑器打开集合」内的路径需要人批准，
// 未打开的照旧直写。装载失败只降级为「全部直写」并如实留痕 —— 写盘本身
// 不依赖这条车道，不能因为审阅 UI 缺席把 AI 的写能力一起关掉。
const editorPendingGate = createEditorPendingGate({
  send: (m) => {
    if (process.send) process.send(m)
    else console.log('[host]', JSON.stringify(m))
  },
  nodeRequire: (id) => nodeRequire(id),
  resolveKhyOsDir,
})

function installEditorPendingGate(): void {
  try {
    const sink = nodeRequire(
      path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'fileWriteService.js'),
    ) as { setPendingGate?: (fn: (input: unknown) => Promise<unknown>) => void }
    if (typeof sink?.setPendingGate !== 'function') {
      console.log('[host] fileWriteService 缺少 setPendingGate：AI 改动待审不可用，写盘照旧')
      return
    }
    sink.setPendingGate((input) => editorPendingGate.gate(input as Parameters<typeof editorPendingGate.gate>[0]))
    console.log('[host] AI 改动待审闸门已安装：仅编辑器打开集合内的文件需批准')
  } catch (err) {
    console.log('[host] AI 改动待审闸门安装失败（写盘照旧）:', String(err))
  }
}
installEditorPendingGate()

// ── 开发环境盘点（桌面「开发环境」页 ↔ `khy devenv` 同一条后端链）────────────
// 单一真源是后端 dependency 子系统（DESIGN-ARCH-027 + v1 盘点/清单叶子）：探测、
// 版本、curated 安装表、manual 短路闸全在后端。host 只做 CH-2 适配 —— 桌面端
// 不自建第二套探测/安装机器（agentItemStore.ts 文件头的既定方向）。
// 后端模块在 apps/ 之外独立演进：每个导出都要 typeof 兜底（usage:history 先例），
// 旧后端缺 v1 导出时如实报「版本落后」，绝不静默降级自造数据。
type EnvProgress = { progress?: string; items?: unknown[] }

type EnvInstallPlan = {
  manager?: string
  command?: string[]
  displayCommand?: string
  requiresElevation?: boolean
  label?: string
  version?: string
  versionUnavailable?: boolean
  requestedVersion?: string
  docsUrl?: string
}

type DependencyModule = {
  // v1 新导出（后端缺任一导出 → 分支诚实报错，不做本地替代实现）
  scanInventory?: (opts?: { onProgress?: (p: EnvProgress) => void }) => unknown
  buildManifest?: (inventory: unknown) => unknown
  previewImport?: (manifest: unknown) => unknown
  applyImport?: (manifest: unknown, opts?: { onProgress?: (p: EnvProgress) => void }) => unknown
  devCatalog?: unknown
  assertInstallable?: (depId: string, opts?: { platform?: string }) => { ok?: boolean; code?: string; installHint?: string; message?: string; error?: string } | undefined
  // 既有导出（单项安装走 deps.js 同一条链：plan → runInstall → probe 复验）
  defaultEnv?: () => { cwd?: string }
  buildInstallPlan?: (depId: string, env: unknown, opts?: { version?: string }) => EnvInstallPlan | null
  runInstall?: (plan: EnvInstallPlan, opts?: { cwd?: string }) => Promise<{ ok?: boolean; error?: string; hint?: string; command?: string } | null>
  probe?: (depId: string) => { present?: boolean; detail?: string } | Promise<{ present?: boolean; detail?: string }>
}

let dependencyModule: DependencyModule | null = null

function loadDependency(): DependencyModule {
  if (dependencyModule) return dependencyModule
  const depPath = path.join(
    resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'domain', 'network', 'dependency', 'index.js'
  )
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loaded = nodeRequire(depPath) as DependencyModule
  dependencyModule = loaded
  console.log('[host] dependency 门面已加载:', depPath)
  return loaded
}

// require 失败（KHY_OS_DIR 指错 / 后端缺文件）与导出缺失（后端旧版）两类失败
// 要分开说，修法完全相反 —— usage.history 的 usageErrorMessage 同一先例。
function loadDependencyStrict(): DependencyModule {
  try {
    return loadDependency()
  } catch (error) {
    const raw = String((error as Error)?.message || error)
    if ((error as { code?: string })?.code === 'MODULE_NOT_FOUND' || raw.includes('Cannot find module')) {
      throw new Error(`后端依赖子系统未找到（${raw}）：请确认 KHY_OS_DIR 指向仓库根目录后重启应用`)
    }
    throw new Error(`后端依赖子系统加载失败（${raw}）：请查看导出日志排查 host 状态`)
  }
}

function requireExport(dep: DependencyModule, name: keyof DependencyModule): boolean {
  if (typeof dep[name] === 'function') return true
  throw new Error(`后端服务版本落后（缺 ${String(name)} 导出）：请更新 khyos 后端后重试`)
}

// 上次盘点快照（可再生缓存，丢失即现场重扫，绝不造假快照）。落点解析经后端
// dataHome 单一真源；devEnv 逻辑名登记进 DATA_PATHS 之前，getProjectDataPath
// 会算出 <projectDataHome>/devEnv/... 的错位路径 —— 第二个候选按 T1-domains
// 字面相对路径兜住，两个候选都读不到返回 null，由调用方降级现场扫描。
function readLatestInventorySnapshot(): unknown {
  try {
    const dhPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'utils', 'dataHome.js')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const dh = nodeRequire(dhPath) as { getProjectDataPath?: (...s: string[]) => string; getProjectDataHome?: () => string }
    const candidates: string[] = []
    if (typeof dh.getProjectDataPath === 'function') {
      candidates.push(dh.getProjectDataPath('devEnv', 'scan-latest.json'))
    }
    if (typeof dh.getProjectDataHome === 'function') {
      candidates.push(path.join(dh.getProjectDataHome(), 'T1-domains', 'tools', 'env', 'scan-latest.json'))
    }
    for (const p of candidates) {
      try {
        return JSON.parse(fs.readFileSync(p, 'utf-8'))
      } catch {
        /* 下一个候选 */
      }
    }
  } catch {
    /* dataHome 模块不可用 → 调用方现场扫描 */
  }
  return null
}

let envJobSeq = 0

function handleEnvCatalog(id: string): void {
  const send = (m: unknown) => {
    if (process.send) process.send(m)
    else console.log('[host]', JSON.stringify(m))
  }
  try {
    const dep = loadDependencyStrict()
    if (typeof dep.devCatalog !== 'function' && !dep.devCatalog) {
      throw new Error('后端服务版本落后（缺 devCatalog 导出）：请更新 khyos 后端后重试')
    }
    const raw = typeof dep.devCatalog === 'function' ? (dep.devCatalog as () => unknown)() : dep.devCatalog
    const obj = (raw && typeof raw === 'object' ? raw : {}) as { platform?: string; toolchains?: unknown[] }
    const toolchains = Array.isArray(obj.toolchains) ? obj.toolchains : Array.isArray(raw) ? raw : []
    send({ type: 'env.catalogResult', id, ok: true, catalog: { platform: obj.platform || process.platform, toolchains } })
  } catch (error) {
    send({ type: 'env.catalogResult', id, ok: false, error: `开发环境目录读取失败：${String((error as Error)?.message || error)}` })
  }
}

async function handleEnvScan(id: string): Promise<void> {
  const send = (m: unknown) => {
    if (process.send) process.send(m)
    else console.log('[host]', JSON.stringify(m))
  }
  const jobId = `envjob_scan_${Date.now()}_${++envJobSeq}`
  send({ type: 'env.progress', jobId, progress: '正在盘点开发环境（探测工具链就绪状态与版本）…' })
  try {
    const dep = loadDependencyStrict()
    requireExport(dep, 'scanInventory')
    const inventory = await dep.scanInventory!({
      onProgress: (p) => send({ type: 'env.progress', jobId, progress: p?.progress || '', ...(p?.items ? { items: p.items } : {}) }),
    })
    console.log('[host] env.scanResult 完成')
    send({ type: 'env.scanResult', id, ok: true, inventory })
    send({ type: 'env.jobDone', jobId, state: 'succeeded', result: inventory })
  } catch (error) {
    const message = String((error as Error)?.message || error)
    send({ type: 'env.scanResult', id, ok: false, error: `开发环境盘点失败：${message}` })
    send({ type: 'env.jobDone', jobId, state: 'failed', error: message })
  }
}

async function handleEnvInstall(id: string, depId: string, version?: string): Promise<void> {
  const send = (m: unknown) => {
    if (process.send) process.send(m)
    else console.log('[host]', JSON.stringify(m))
  }
  const jobId = `envjob_install_${Date.now()}_${++envJobSeq}`
  send({ type: 'env.progress', jobId, progress: `正在安装 ${depId}${version ? `（版本 ${version}）` : ''}（第 1/1 项）…` })
  try {
    const dep = loadDependencyStrict()
    // 闸①（单点闸，后端 v1）：manual/informational 条目在此短路，绝不构建安装计划。
    // 第二参是后端的 {platform?} 形参（平台覆盖），不是版本 —— 版本在 buildInstallPlan 的 opts 里。
    if (typeof dep.assertInstallable === 'function') {
      const gate = dep.assertInstallable(depId)
      if (gate && gate.ok === false) {
        const message = gate.message || gate.error || `${depId} 不可自动安装`
        send({ type: 'env.installResult', id, ok: false, code: gate.code, installHint: gate.installHint, error: message })
        send({ type: 'env.jobDone', jobId, state: 'failed', error: message })
        return
      }
    }
    requireExport(dep, 'buildInstallPlan')
    requireExport(dep, 'runInstall')
    requireExport(dep, 'probe')
    // 幂等：已就绪免装（deps.js 同款语义，诚实告知）。
    const before = await dep.probe!(depId)
    if (before?.present) {
      send({ type: 'env.installResult', id, ok: true, result: { alreadyPresent: true, probe: before } })
      send({ type: 'env.jobDone', jobId, state: 'succeeded', result: { alreadyPresent: true } })
      return
    }
    const env = typeof dep.defaultEnv === 'function' ? dep.defaultEnv() : { cwd: process.cwd() }
    const plan = dep.buildInstallPlan!(depId, env, { version })
    if (!plan) {
      throw new Error(`${depId} 无可用安装计划（本平台无预置命令）：请参考官方文档手动安装`)
    }
    // 闸②（host 本地兜底）：script 形态（官方一键脚本）永不自动执行 —— 该红线
    // 不依赖后端是否已带 assertInstallable 闸（旧后端缺导出时这里是唯一防线）。
    if (plan.manager === 'script') {
      send({
        type: 'env.installResult',
        id,
        ok: false,
        code: 'DEV_ENV_MANUAL_ONLY',
        installHint: plan.displayCommand,
        error: `${depId} 为手动安装项：khy 不自动执行官方安装脚本。安装命令（供手动复制执行）：${plan.displayCommand || '见官方文档'}`,
      })
      send({ type: 'env.jobDone', jobId, state: 'failed', error: `${depId} 需手动安装` })
      return
    }
    // 隔离执行（命令仅来自 curated 计划；runInstall 绝不提权、绝不经 shell 拼接）。
    const result = await dep.runInstall!(plan, { cwd: env?.cwd || process.cwd() })
    // 装后复验：必须真就绪才算成功（绝不「装了就当好」；探测不到多半是
    // PATH 未刷新，由 UI 如实提示重开应用，绝不静默转绿）。
    const after = await dep.probe!(depId)
    const okFlag = !!(result && result.ok) && !!after?.present
    send({
      type: 'env.installResult',
      id,
      ok: okFlag,
      result: {
        ok: okFlag,
        label: plan.label || depId,
        version: plan.version || null,
        command: plan.displayCommand || result?.command || '',
        verified: !!after?.present,
        needsReopenHint: !!(result && result.ok && !after?.present),
        requiresElevation: !!plan.requiresElevation,
        ...(okFlag ? {} : { installError: result?.hint || result?.error || '安装命令执行失败' }),
      },
    })
    send({ type: 'env.jobDone', jobId, state: okFlag ? 'succeeded' : 'failed', result: { depId, ok: okFlag } })
  } catch (error) {
    const message = String((error as Error)?.message || error)
    send({ type: 'env.installResult', id, ok: false, error: message })
    send({ type: 'env.jobDone', jobId, state: 'failed', error: message })
  }
}

async function handleEnvImportPreview(id: string, manifestJson?: string): Promise<void> {
  const send = (m: unknown) => {
    if (process.send) process.send(m)
    else console.log('[host]', JSON.stringify(m))
  }
  try {
    let manifest: unknown
    try {
      manifest = JSON.parse(String(manifestJson || ''))
    } catch {
      send({ type: 'env.importPreviewResult', id, ok: false, error: '清单不是有效 JSON：请选择 khy 导出的环境清单文件后重试' })
      return
    }
    const dep = loadDependencyStrict()
    requireExport(dep, 'previewImport')
    // previewImport 是 async（后端要做本机 probe+版本探测）：必须 await 取到计划
    // 再回包，否则 process.send 序列化 Promise 只会送出 `{}`。
    const plan = await dep.previewImport!(manifest)
    send({ type: 'env.importPreviewResult', id, ok: true, plan })
  } catch (error) {
    send({ type: 'env.importPreviewResult', id, ok: false, error: `导入预览失败：${String((error as Error)?.message || error)}` })
  }
}

async function handleEnvImportApply(id: string, manifestJson?: string): Promise<void> {
  const send = (m: unknown) => {
    if (process.send) process.send(m)
    else console.log('[host]', JSON.stringify(m))
  }
  const jobId = `envjob_import_${Date.now()}_${++envJobSeq}`
  try {
    let manifest: unknown
    try {
      manifest = JSON.parse(String(manifestJson || ''))
    } catch {
      send({ type: 'env.importApplyResult', id, ok: false, error: '清单不是有效 JSON：请选择 khy 导出的环境清单文件后重试' })
      return
    }
    const dep = loadDependencyStrict()
    requireExport(dep, 'applyImport')
    send({ type: 'env.progress', jobId, progress: '正在按清单逐项安装（manual 条目自动跳过）…' })
    const result = await dep.applyImport!(manifest, {
      onProgress: (p) => send({ type: 'env.progress', jobId, progress: p?.progress || '', ...(p?.items ? { items: p.items } : {}) }),
    })
    console.log('[host] env.importApplyResult 完成')
    send({ type: 'env.importApplyResult', id, ok: true, result })
    send({ type: 'env.jobDone', jobId, state: 'succeeded', result })
  } catch (error) {
    const message = String((error as Error)?.message || error)
    send({ type: 'env.importApplyResult', id, ok: false, error: `导入安装失败：${message}` })
    send({ type: 'env.jobDone', jobId, state: 'failed', error: message })
  }
}

async function handleEnvExport(id: string): Promise<void> {
  const send = (m: unknown) => {
    if (process.send) process.send(m)
    else console.log('[host]', JSON.stringify(m))
  }
  try {
    const dep = loadDependencyStrict()
    requireExport(dep, 'buildManifest')
    let inventory = readLatestInventorySnapshot()
    if (!inventory && typeof dep.scanInventory === 'function') {
      // 无快照：现场扫一遍再导出（进度事件可见），比报「先盘点」更省用户一步。
      const jobId = `envjob_export_${Date.now()}_${++envJobSeq}`
      send({ type: 'env.progress', jobId, progress: '尚未盘点：正在现场盘点后生成清单…' })
      inventory = await dep.scanInventory!({
        onProgress: (p) => send({ type: 'env.progress', jobId, progress: p?.progress || '' }),
      })
      send({ type: 'env.jobDone', jobId, state: 'succeeded', result: inventory })
    }
    if (!inventory) {
      send({ type: 'env.exportResult', id, ok: false, error: '尚无盘点快照且无法现场盘点：请先运行扫描后再导出' })
      return
    }
    send({ type: 'env.exportResult', id, ok: true, manifestJson: JSON.stringify(dep.buildManifest!(inventory), null, 2) })
  } catch (error) {
    send({ type: 'env.exportResult', id, ok: false, error: `环境清单生成失败：${String((error as Error)?.message || error)}` })
  }
}

function handleMessage(msg: HostMsg): void {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'ping') {
    if (process.send) process.send({ type: 'ready', pid: process.pid })
    return
  }
  if (msg.type === 'ai.generate' && msg.id && typeof msg.prompt === 'string') {
    const profileId = typeof msg.options?.profileId === 'string' ? msg.options.profileId.trim() : ''
    if (profileId) {
      // aiMessageBuilder's gateway option allow-list drops custom keys. Bind the
      // resolver at the backend module boundary and carry secret-free identity
      // in AsyncLocalStorage so the real gateway still sees the profile scope.
      const deps = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'aiGatewayGenerateMethod.js')) as {
        setAiGatewayGenerateMethodDeps?: (input: Record<string, unknown>) => void
      }
      deps.setAiGatewayGenerateMethodDeps?.({
        _familyCredentialResolver: (id: string) => familyVault.runtime().resolveCredentials(id),
        _familyUsageRecorder: (event: unknown) => familyVault.runtime().recordUsage(event),
      })
      const context = nodeRequire(path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'familyRequestContext.js')) as {
        withRequestContext: (input: Record<string, unknown>, fn: () => void) => void
      }
      context.withRequestContext({ profileId }, () => { void handleAiGenerate(msg.id!, msg.prompt!, msg.options) })
    } else {
      void handleAiGenerate(msg.id, msg.prompt, msg.options)
    }
    return
  }
  if (msg.type === 'familyVault.request' && msg.id) {
    void familyVault.execute((msg.request || {}) as FamilyVaultRequest).then((result) => {
      if (process.send) process.send({ type: 'familyVault.result', id: msg.id, ...result })
    })
    return
  }
  if (msg.type === 'ai.interject' && msg.id && typeof msg.text === 'string') {
    const text = msg.text.trim()
    const entry = activeInterjections.get(msg.id)
    if (!text || !entry) return
    entry.queue.push(text)
    if (typeof entry.onPush === 'function') {
      try {
        entry.onPush(text)
      } catch {
        /* timeline is display-only */
      }
    }
    // Immediate preemption when a model call is streaming; returns false while
    // a tool is executing (the loop then injects at the next tool boundary).
    entry.urgent = true
    const preempted = preemptActiveModelCall('User interjection — preempt current model call')
    if (!preempted) entry.urgent = false
    return
  }
  if (msg.type === 'ai.abort' && msg.id) {
    const controller = activeAborts.get(msg.id)
    if (!controller) return
    try {
      controller.abort('aborted by host caller')
    } catch {
      /* already aborted — idempotent */
    }
    // 回合中断立即收口所有等待中的 canonical 请求；不能等 UI 再点一次。
    failAllControls(msg.id)
    cancelAiGeneration(msg.id, controller, 'aborted by host caller', () => {})
    return
  }
  if (msg.type === 'ai.controlResponse' && msg.id && typeof msg.requestId === 'string') {
    const key = `${msg.id}\u0000${msg.requestId}`
    const prior = resolvedControls.get(key)
    if (prior === 'accepted') {
      sendControlResponseAck(msg.id, msg.requestId, 'duplicate', undefined, 'ALREADY_RESOLVED')
      return
    }
    if (prior === 'expired') {
      sendControlResponseAck(msg.id, msg.requestId, 'expired', undefined, 'EXPIRED')
      return
    }
    const entry = pendingControls.get(key)
    if (!entry) {
      sendControlResponseAck(msg.id, msg.requestId, 'rejected', undefined, 'NOT_FOUND')
      return
    }
    try {
      const codec = loadCollaborationCodec()
      const requestVersion = entry.request && typeof entry.request === 'object'
        ? (entry.request as { version?: unknown }).version
        : undefined
      let canonical: unknown
      if (requestVersion === 2 && codec.upgradeResponseToV2) {
        canonical = codec.upgradeResponseToV2(expandBatchAllowResponse(entry.request, msg.response), entry.request)
        if (codec.validateResponseAgainstRequest) {
          canonical = codec.validateResponseAgainstRequest(entry.request, canonical)
        }
      } else {
        canonical = codec.normalizeLegacyResponse(msg.response, msg.requestId)
      }
      // 新后端可消费 canonical；编码成 legacy 镜像后，旧后端的三态解码器也保持兼容。
      const response = codec.encodeLegacyResponse(canonical)
      settleControl(msg.id, msg.requestId, response)
      sendControlResponseAck(msg.id, msg.requestId, 'accepted', entry.request)
    } catch {
      // 未受理的决定保留 pending，renderer 可修正后重试。
      sendControlResponseAck(msg.id, msg.requestId, 'rejected', entry.request, 'INVALID_RESPONSE')
    }
    return
  }
  if (msg.type === 'collaboration.ledgerRequest' && msg.id) {
    try {
      const request = msg.request as DesktopLedgerRequest
      const result = executeDesktopLedgerRequest(loadCollaborationLedgerApi(), request)
      if (process.send) process.send({ type: 'collaboration.ledgerResult', id: msg.id, ok: true, result })
    } catch (error) {
      if (process.send) process.send({
        type: 'collaboration.ledgerResult',
        id: msg.id,
        ok: false,
        error: `协作账本操作失败：${String((error as Error)?.message || error)}`,
      })
    }
    return
  }
  if (msg.type === 'session.list' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    const limit = typeof msg.limit === 'number' && msg.limit > 0 ? Math.min(msg.limit, 500) : 50
    try {
      const sp = loadSessionPersistence()
      // 整形与 main 的直读快路径共用一份（shared/sessionRow），两条通路同名同序。
      const sessions = sp.listPersistedSessions({ limit }).map(shapeSessionRow)
      console.log('[host] session.listResult: ', sessions.length, 'sessions')
      send({ type: 'session.listResult', id: msg.id, ok: true, sessions })
    } catch (error) {
      // 规则 2.2：错误消息 = 问题 + 原因 + 修复建议
      send({
        type: 'session.listResult',
        id: msg.id,
        ok: false,
        error: `读取本地会话列表失败：${String((error as Error)?.message || error)}，请确认 KHY_OS_DIR 指向仓库根目录后重启应用`,
      })
    }
    return
  }
  if (msg.type === 'sessionGroup.request' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    const op = String((msg as { op?: string }).op || '')
    const reply = (payload: Record<string, unknown>) =>
      send({ type: 'sessionGroup.result', id: msg.id, ok: true, result: payload })
    const fail = (error: string) =>
      send({ type: 'sessionGroup.result', id: msg.id, ok: false, error })
    try {
      const svc = loadSessionGroupService()
      switch (op) {
        case 'list': {
          const limit = typeof msg.limit === 'number' && msg.limit > 0 ? Math.min(msg.limit, 500) : 50
          const res = svc.listSessionsWithGroups({ limit })
          if (!res.ok) { fail(res.error || '读取会话分组失败：请查看导出日志排查 host 状态'); return }
          reply({
            groups: res.groups || [],
            assignment: res.assignment || {},
            counts: res.counts || {},
            ungrouped: res.ungrouped || [],
          })
          return
        }
        case 'create': {
          const res = svc.createGroup({
            title: String((msg as { title?: string }).title || ''),
            color: String((msg as { color?: string }).color || ''),
          })
          if (!res.ok) { fail(res.error || '创建分组失败'); return }
          reply({ group: res.group })
          return
        }
        case 'update': {
          const patch = ((msg as { patch?: unknown }).patch || {}) as { title?: string; color?: string }
          const res = svc.updateGroup(String((msg as { groupId?: string }).groupId || ''), patch)
          if (!res.ok) { fail(res.error || '修改分组失败'); return }
          reply({ group: res.group })
          return
        }
        case 'delete': {
          const res = svc.deleteGroup(String((msg as { groupId?: string }).groupId || ''))
          if (!res.ok) { fail(res.error || '删除分组失败'); return }
          reply({})
          return
        }
        case 'move': {
          const raw = (msg as { groupId?: string | null }).groupId
          const res = svc.moveSession(
            String((msg as { sessionId?: string }).sessionId || ''),
            raw === null || raw === undefined ? null : String(raw),
            String((msg as { projectKey?: string }).projectKey || ''),
          )
          if (!res.ok) { fail(res.error || '归组失败'); return }
          reply({ sessionId: (msg as { sessionId?: string }).sessionId, groupId: raw ?? null })
          return
        }
        case 'reorder': {
          const order = Array.isArray((msg as { order?: unknown }).order)
            ? ((msg as { order?: unknown[] }).order || []).map((x) => String(x))
            : []
          const res = svc.reorderGroups(order)
          if (!res.ok) { fail(res.error || '排序保存失败'); return }
          reply({})
          return
        }
        case 'import': {
          const payload = {
            groups: Array.isArray((msg as { groups?: unknown }).groups)
              ? ((msg as { groups?: unknown[] }).groups || [])
              : [],
            assignments: ((msg as { assignments?: unknown }).assignments || {}) as Record<string, string>,
          }
          const res = svc.importLegacyGroups(payload)
          if (!res.ok) { fail(res.error || '导入旧分组失败'); return }
          reply({ imported: true })
          return
        }
        default:
          fail(`未知的分组操作：${op || '(空)'}`)
          return
      }
    } catch (error) {
      fail(`会话分组操作失败：${String((error as Error)?.message || error)}，请查看导出日志排查 host 状态`)
    }
    return
  }
  if (msg.type === 'session.create' && msg.id && typeof msg.cwd === 'string') {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    try {
      const sp = loadSessionPersistence() as {
        listPersistedSessions: (opts?: { limit?: number }) => PersistedSession[]
        persistSession: (sessionId: string | undefined, state: { messages: unknown[]; metadata?: { cwd?: string; projectDir?: string }; title?: string }) => string
      }
      const sessionId = sp.persistSession(undefined, {
        messages: [],
        metadata: { cwd: msg.cwd, projectDir: msg.cwd },
        title: '',
      })
      console.log('[host] session.createResult:', sessionId)
      send({ type: 'session.createResult', id: msg.id, ok: true, sessionId })
    } catch (error) {
      // 规则 2.2：错误消息 = 问题 + 原因 + 修复建议
      send({
        type: 'session.createResult',
        id: msg.id,
        ok: false,
        error: `创建会话失败：${String((error as Error)?.message || error)}，请确认 KHY_OS_DIR 指向仓库根目录后重启应用`,
      })
    }
    return
  }
  if (msg.type === 'session.messages' && msg.id && typeof msg.sessionId === 'string') {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    try {
      // 经 unknown 中转：sessionPersistence 真实实现同时带 restoreSession 与
      // listPersistedSessions/persistSession，这里只声明本分支用到的那半个面，
      // 直接 as 会因「两侧都不充分重叠」被 TS2352 拒掉。
      const sp = loadSessionPersistence() as unknown as {
        restoreSession: (sessionId: string) => {
          sessionId: string
          title?: string
          model?: string
          messages?: { role?: string; content?: unknown; uuid?: string; timestamp?: number; _desktopTranscript?: unknown }[]
        }
        jsonlPathFor?: (sessionId: string) => string
      }
      const restored = sp.restoreSession(msg.sessionId)
      const restoredMessages = restored.messages || []
      // 工具过程在存档里本来就是结构化块（assistant 的 tool_use + 工具轮里的
      // tool_result）；只拍平成正文，重开旧会话时就只剩一问一答。按 id 配对后
      // 随消息返回，渲染层再灌回执行面板。
      const toolCallsByIndex = collectToolCalls(restoredMessages)
      const hiddenIndices = desktopTranscriptHiddenIndices(restoredMessages)
      const messages = restoredMessages.map((m, index) => {
        const safe = sanitizeDesktopMessageForDisplay(m)
        let transcript = sanitizeDesktopTranscriptForDisplay(m._desktopTranscript)
        const tools = toolCallsByIndex.get(index)?.map((tool) => ({
          ...tool,
          input: sanitizeDesktopToolInput(tool.name, tool.input),
          ...(tool.result !== undefined ? { result: sanitizeDesktopToolResultText(tool.result) } : {}),
          ...(tool.error !== undefined ? { error: sanitizeDesktopToolResultText(tool.error) } : {}),
        }))
        if (!transcript && safe.role === 'assistant' && (tools?.length ?? 0) > 0 && safe.content.trim()) {
          // 旧存档没有 canonical transcript。带工具调用的助手消息里，工具之前的
          // 文字是过程（模型发起调用前复述的计划/推理），不是答复 —— 合成一条
          // assistant_preface narration，让渲染层把它放进「关键步骤」，而不是
          // 当成正文把思考过程泄露出来。
          const turnId = `legacy_${msg.sessionId}_${index}`
          const at = typeof m.timestamp === 'number' ? m.timestamp : Date.now()
          transcript = createDesktopTurnTranscript({ turnId, sessionId: restored.sessionId || msg.sessionId || '', startedAt: at })
          reduceDesktopTranscriptEvent(transcript, {
            id: `${turnId}:1`,
            turnId,
            seq: 1,
            at,
            kind: 'narration',
            source: 'assistant_preface',
            text: safe.content,
          })
        }
        let timelineItems: unknown[] | undefined
        if (transcript) {
          const tlMod = loadTimelineModule()
          if (tlMod) {
            try {
              const store = tlMod.replayTranscriptEvents(transcript.events, {
                turnId: transcript.turnId,
                startedAt: transcript.startedAt,
                endedAt: transcript.endedAt,
              })
              timelineItems = tlMod.publicItems(store)
            } catch {
              timelineItems = undefined
            }
          }
        }
        return {
          index,
          hidden:
            hiddenIndices.has(index) ||
            restoredMessages[index]?.role === 'system' ||
            isMachineOnlyDesktopMessage(restoredMessages[index]) ||
            (safe.hidden && !transcript && !tools?.length),
          message: {
            role: safe.role === 'assistant' || safe.role === 'system' ? safe.role : 'user',
            content: safe.content,
            timestamp: typeof m.timestamp === 'number' ? m.timestamp : Date.now(),
            reasoning: safe.reasoning,
            ...(transcript ? { transcript } : {}),
            ...(timelineItems ? { timeline: timelineItems } : {}),
            ...(tools && tools.length > 0 ? { tools } : {}),
          },
        }
      }).filter((entry) => !entry.hidden).map((entry) => entry.message)
      console.log('[host] session.messagesResult:', msg.sessionId, messages.length, 'messages')
      // 会话落盘路径（复制路径/复制 JSONL 路径用）：来自后端 jsonlPathFor 的
      // 真实解析结果，renderer 侧不再拼造路径。后端无此方法时留空（UI 会
      // 如实显示「路径不可用」而不是复制一个不存在的文件路径）。
      let jsonlPath = ''
      try {
        jsonlPath = sp.jsonlPathFor?.(msg.sessionId) || ''
      } catch {
        jsonlPath = ''
      }
      send({
        type: 'session.messagesResult',
        id: msg.id,
        ok: true,
        sessionId: restored.sessionId || msg.sessionId,
        title: restored.title ? sanitizeSessionTitle(restored.title, '') : '',
        model: restored.model || '',
        messages,
        jsonlPath,
      })
    } catch (error) {
      send({
        type: 'session.messagesResult',
        id: msg.id,
        ok: false,
        messages: [],
        error: `读取会话内容失败：${String((error as Error)?.message || error)}，请确认该会话仍存在于 .khy/sessions 后重试`,
      })
    }
    return
  }
  // ── API 连通性测试（复用既有网关，不新建请求系统）─────────────────────
  // 记录落盘在 main（apiTests.ts）；这里只负责「用同一个 AIGateway 跑一次最小
  // 探针」。runner 内部对 text/stream/tool 三种测试分别判定，绝不把文本成功
  // 冒充成流式/工具能力正常。
  if (msg.type === 'apiTest.run' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    const requestId = msg.id
    void (async () => {
      try {
        loadGatewayEnvFile()
        await ensureCoreBooted()
        const gateway = loadGateway()
        const runner = nodeRequire(
          path.join(
            resolveKhyOsDir(),
            'core', 'runtime',
            'node',
            'backend',
            'src',
            'services',
            'apiTest',
            'apiTestRunner.js',
          ),
        ) as {
          runApiTest: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
        }
        const result = await runner.runApiTest({
          gateway,
          provider: String(msg.provider || ''),
          model: String(msg.model || ''),
          testType: String(msg.testType || 'text'),
          timeoutMs: Number(msg.timeoutMs) || 20_000,
        })
        send({ type: 'apiTest.runResult', id: requestId, ok: true, result })
      } catch (error) {
        send({
          type: 'apiTest.runResult',
          id: requestId,
          ok: false,
          error: `API 测试未能执行：${String((error as Error)?.message || error)}，请运行 khy doctor 检查核心状态`,
        })
      }
    })()
    return
  }
  if (msg.type === 'token.usage' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    try {
      const tu = loadTokenUsageService()
      const usage = {
        today: tu.getTodayUsage(),
        month: tu.getMonthUsage(),
        session: tu.getSessionUsage(),
        quota: tu.getRemainingQuota(),
      }
      console.log('[host] token.usageResult: month.totalTokens=', usage.month.totalTokens)
      send({ type: 'token.usageResult', id: msg.id, ok: true, usage })
    } catch (error) {
      // 规则 2.2：错误消息 = 问题 + 原因 + 修复建议
      send({
        type: 'token.usageResult',
        id: msg.id,
        ok: false,
        error: `读取 Token 用量统计失败：${String((error as Error)?.message || error)}，请确认 KHY_OS_DIR 指向仓库根目录后重启应用`,
      })
    }
    return
  }
  if (msg.type === 'usage.history' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
// Clamp to the persistence horizon (recordUsage prunes days > 90).
    const days = typeof msg.days === 'number' && msg.days > 0 ? Math.min(Math.floor(msg.days), 90) : 30
    // 两类失败必须分开说：require 失败（KHY_OS_DIR 指错，后端文件找不到）与
    // 后端版本落后（模块在、导出缺）修法完全相反，混成一句话会把用户引向错的方向。
    const usageErrorMessage = (error: unknown): string => {
      const raw = String((error as Error)?.message || error)
      const code = (error as { code?: string })?.code
      if (code === 'MODULE_NOT_FOUND' || raw.includes('Cannot find module')) {
        return `读取用量历史失败：后端服务模块未找到（${raw}），请确认 KHY_OS_DIR 指向仓库根目录后重启应用`
      }
      return `读取用量历史失败：后端服务版本不匹配（${raw}），请重新构建 host 后重试`
    }
    let tu: TokenUsageService
    let history: UsageHistoryDay[]
    try {
      tu = loadTokenUsageService()
      history = tu.getUsageHistory(days)
    } catch (error) {
      // 规则 2.2：错误消息 = 问题 + 原因 + 修复建议
      send({
        type: 'usage.historyResult',
        id: msg.id,
        ok: false,
        error: usageErrorMessage(error),
      })
      return
    }
    // 下面三个是**可选**导出，各自独立兜底 —— 写在这个 try 之外是刻意的：
    // 把它们塞进同一个 try，任一缺失/抛错都会把已经取到的 history 连坐掉，
    // 渲染层因 models 为空而整页落空态（症状：总用量 0 + 每日暂无记录）。
    let models: ModelUsageRow[] = []
    let coverage: UsageCostCoverage | null = null
    let stamp: string | null = null
    if (typeof tu.getModelUsage === 'function') {
      try {
        models = tu.getModelUsage() || []
      } catch (error) {
        console.log('[host] usage.history: getModelUsage 失败，模型维度留空:', String((error as Error)?.message || error))
      }
    } else {
      console.log('[host] usage.history: 后端无 getModelUsage 导出（服务版本落后），模型维度留空')
    }
    if (typeof tu.getCostCoverage === 'function') {
      try {
        coverage = tu.getCostCoverage(days)
      } catch (error) {
        console.log('[host] usage.history: getCostCoverage 失败:', String((error as Error)?.message || error))
      }
    }
    if (typeof tu.getUsageFileStamp === 'function') {
      try {
        stamp = tu.getUsageFileStamp()
      } catch (error) {
        console.log('[host] usage.history: getUsageFileStamp 失败:', String((error as Error)?.message || error))
      }
    }
    console.log(
      '[host] usage.historyResult: days=', days,
      '| history=', history.length,
      '| models=', models.length,
      '| coverage=', coverage ? `计价 ${coverage.byDay.pricedDays}/${coverage.byDay.daysWithRequests} 天` : '不可用',
      '| stamp=', stamp || '未知',
    )
    send({ type: 'usage.historyResult', id: msg.id, ok: true, history, models, coverage, stamp })
    return
  }
  if (msg.type === 'context.size' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    const contentChars = typeof msg.contentChars === 'number' ? msg.contentChars : 0
    const text = String((msg as { text?: string }).text ?? '').slice(0, 400_000)
    try {
      const tu = loadTokenUsageService()
      // estimateTokens(text) is the backend's real heuristic (tokenPricing,
      // 同 /cost 与 gateway token-budget 同源) — 比字符数更贴近真实 token 数。
      const estimate = tu.estimateTokens(text)
      send({
        type: 'context.sizeResult',
        id: msg.id,
        ok: true,
        estimate: { used: estimate, total: contextWindowLimit(String((msg as { model?: string }).model ?? '')), maxKnown: maxKnownContextWindow() },
      })
    } catch (error) {
      // 规则 2.2：错误消息 = 问题 + 原因 + 修复建议
      send({
        type: 'context.sizeResult',
        id: msg.id,
        ok: false,
        error: `估算上下文 token 数失败：${String((error as Error)?.message || error)}，请确认 KHY_OS_DIR 指向仓库根目录后重启应用`,
      })
    }
    return
  }
  if (msg.type === 'models.invalidate') {
    // 改 key / 切通道 / 用户显式刷新后清缓存：下一笔 models.list 必走真采集。
    invalidateModelList(typeof (msg as { reason?: string }).reason === 'string' ? String((msg as { reason?: string }).reason) : 'main')
    return
  }
  if (msg.type === 'models.list' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    listModelOptionsCached().then(({ options, diagnostics }) => {
      console.log(
        '[host] models.listResult:', options.length, 'options',
        '| source=', diagnostics.source,
        '| hidden=', diagnostics.skippedUnavailableAdapters,
        diagnostics.collectError ? `| collectError=${diagnostics.collectError}` : '',
      )
      // T-053：diagnostics 随列表回传（隐藏适配器及原因 / 投影合并的重复 id /
      // 采集失败原因 / Auto 决策数据 / PATH 注入记录），桌面侧自解释「为何不全」。
      send({ type: 'models.listResult', id: msg.id, ok: true, models: options, diagnostics })
    }).catch((error) => {
      // 规则 2.2：错误消息 = 问题 + 原因 + 修复建议
      send({
        type: 'models.listResult',
        id: msg.id,
        ok: false,
        error: `读取模型列表失败：${String((error as Error)?.message || error)}，请确认 KHY_OS_DIR 指向仓库根目录后重启应用`,
      })
    })
    return
  }
  if (msg.type === 'background.status' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    const status = backgroundTaskStatus()
    send({ type: 'background.statusResult', id: msg.id, ok: true, status })
    return
  }
  if (msg.type === 'taskMonitor.snapshot' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    const monitor = loadTaskMonitor()
    if (!monitor) {
      send({
        type: 'taskMonitor.snapshotResult',
        id: msg.id,
        ok: false,
        error: '任务监控不可用：后端 taskMonitorService 未加载，请确认 KHY_OS_DIR 指向仓库根目录后重启应用',
      })
      return
    }
    try {
      send({
        type: 'taskMonitor.snapshotResult',
        id: msg.id,
        ok: true,
        snapshot: monitor.snapshot({ scope: 'desktop' }),
      })
    } catch (err) {
      send({
        type: 'taskMonitor.snapshotResult',
        id: msg.id,
        ok: false,
        error: `任务监控快照失败：${String((err as Error)?.message || err)}，请重启应用后重试`,
      })
    }
    return
  }
  if (msg.type === 'desktopGate.set' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    // fail-closed：非法值一律忽略，绝不落入宽松模式。
    const mode = typeof msg.mode === 'string' ? msg.mode.trim().toLowerCase() : ''
    if (['off', 'ask', 'on', 'strict'].includes(mode)) process.env.KHY_DESKTOP_CONTROL = mode
    const budget = typeof msg.budget === 'string' ? msg.budget.trim() : ''
    if (/^\d+$/.test(budget) && Number(budget) > 0) process.env.KHY_DESKTOP_MAX_ACTUATIONS = budget
    if (typeof msg.allowedApps === 'string') {
      if (msg.allowedApps.trim()) process.env.KHY_COMPUTER_USE_ALLOWED_APPS = msg.allowedApps.trim()
      else delete process.env.KHY_COMPUTER_USE_ALLOWED_APPS
    }
    console.log('[host] desktopGate.set:', JSON.stringify(desktopGateState()))
    send({ type: 'desktopGate.setResult', id: msg.id, ok: true, gate: desktopGateState() })
    return
  }
  if (msg.type === 'desktopGate.get' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    send({ type: 'desktopGate.getResult', id: msg.id, ok: true, gate: desktopGateState() })
    return
  }
  if (msg.type === 'sandboxGate.set' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    // fail-closed：未知值一律忽略，绝不落入宽松模式。mode=auto → 删键回默认
    // （default auto），与 CLI /sandbox-toggle auto 的「删 KHY_OS_SANDBOX」同义。
    const mode = typeof msg.mode === 'string' ? msg.mode.trim().toLowerCase() : ''
    if (mode === 'auto') delete process.env.KHY_OS_SANDBOX
    else if (mode === 'on') process.env.KHY_OS_SANDBOX = 'true'
    else if (mode === 'off') process.env.KHY_OS_SANDBOX = 'false'
    if (typeof msg.vmFallback === 'boolean') {
      if (msg.vmFallback) process.env.KHY_VM_FALLBACK = 'true'
      else delete process.env.KHY_VM_FALLBACK
    }
    console.log('[host] sandboxGate.set:', JSON.stringify(sandboxGateState()))
    send({ type: 'sandboxGate.setResult', id: msg.id, ok: true, sandbox: sandboxGateState() })
    return
  }
  if (msg.type === 'sandboxGate.get' && msg.id) {
    const send = (m: unknown) => {
      if (process.send) process.send(m)
      else console.log('[host]', JSON.stringify(m))
    }
    send({ type: 'sandboxGate.getResult', id: msg.id, ok: true, sandbox: sandboxGateState() })
    return
  }
  // ── 开发环境页（khy devenv 同一条后端链，CH-2 适配）──
  if (msg.type === 'env.catalog' && msg.id) {
    handleEnvCatalog(msg.id)
    return
  }
  if (msg.type === 'env.scan' && msg.id) {
    void handleEnvScan(msg.id)
    return
  }
  if (msg.type === 'env.install' && msg.id && typeof msg.depId === 'string' && msg.depId.trim()) {
    void handleEnvInstall(msg.id, msg.depId.trim(), typeof msg.version === 'string' && msg.version.trim() ? msg.version.trim() : undefined)
    return
  }
  if (msg.type === 'env.importPreview' && msg.id) {
    void handleEnvImportPreview(msg.id, msg.manifestJson)
    return
  }
  if (msg.type === 'env.importApply' && msg.id) {
    void handleEnvImportApply(msg.id, msg.manifestJson)
    return
  }
  if (msg.type === 'env.export' && msg.id) {
    void handleEnvExport(msg.id)
    return
  }
  // ── 内建编辑器（DESIGN-ARCH-210 M2）──
  // 人在工作台保存后，主进程通知这里把该路径重新记成「已读」。不同步的话，
  // AI 下一步 Edit 会按「磁盘已变」拒绝一个它刚刚读过的文件。
  if (msg.type === 'editor.fileWritten' && typeof msg.path === 'string' && typeof msg.mtimeMs === 'number') {
    try {
      const tracker = nodeRequire(
        path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'tools', '_readTracker.js'),
      ) as { markRead: (filePath: string, mtimeMs?: number) => void }
      tracker.markRead(msg.path, msg.mtimeMs)
    } catch {
      /* 台账不可用 → AI 被要求重新 Read（宁可多一次读，不盲写） */
    }
    return
  }
  // 编辑器打开集合：只有这些路径的 AI 改动需要人批准（未打开照旧直写）。
  if (msg.type === 'editor.watchSet') {
    editorPendingGate.setOpenPaths(Array.isArray(msg.paths) ? msg.paths : [])
    return
  }
  if (msg.type === 'editor.pendingDecision' && typeof msg.id === 'string') {
    const res = editorPendingGate.decide(msg.id, { accept: msg.accept, acceptedHunks: msg.acceptedHunks })
    if (!res.ok && res.error) console.log('[host] 待审决定未生效:', res.error)
    return
  }
  if (msg.type === 'editor.cancelAllPending') {
    const n = editorPendingGate.settleAll('编辑器窗口已关闭：未批准的改动不落盘')
    if (n > 0) console.log('[host] 关窗取消待审改动:', n, '处')
    return
  }
  // Amoo 秘书的 release 与六个 RPC 分派都在 ./amooSecretaryIpc，这里只留挂钩。
  if (amooSecretaryIpc.handleMessage(msg)) return
}

process.on('message', handleMessage)

// 兼容 stdin JSON（保留 Phase 0c 行为）
process.stdin.on('data', (data) => {
  for (const line of data.toString().split('\n')) {
    if (!line.trim()) continue
    try {
      handleMessage(JSON.parse(line))
    } catch {
      /* ignore malformed line */
    }
  }
})

console.log('[host] 进程启动, pid:', process.pid)
if (process.send) process.send({ type: 'ready', pid: process.pid })

// T-053：在任何适配器探测（gateway.init → detect → opencodeBinResolver → PATH
// `where`）可能发生**之前**把便携工具目录挂进 PATH。放在模块装载末尾而不是
// bootCore 里：bootCore 只 require 不探测，而采集/生成路径随时可能触发探测，
// 早一分钟注入少一分钟「host 看不见 opencode」的窗口。零个人路径硬编码、
// 存在性门控，非便携布局下是 no-op（见 resolvePortableToolDirs 注释）。
portablePathInjected = ensurePortableToolPath()

// ── 启动热身 ────────────────────────────────────────────────────────────
// 首次 session.list 要**同步**读全部会话快照（实测 714 个 .json / 约 12MB），
// 冷盘上这一趟要几秒。这笔成本原本算在用户的第一次请求头上：侧栏在应用刚启动
// 时立刻拉会话列表，正好撞上它 —— 碰上慢盘/冷缓存就超时，用户看到
// 「会话列表读取失败」，而侧栏没有重试，只能重启应用（用户实测：总是加载失败）。
//
// 现在把成本挪到启动后的空闲时刻：host 先报 ready（窗口立刻可用），再在
// setTimeout 里热身 —— 模块加载 + **会话清单读一遍**（把元数据缓存焐热）。
// 用户的第一笔请求到来时，缓存已经是热的，列表读回是毫秒级。
function warmUpHostModules(): void {
  const timer = setTimeout(() => {
    // B2：先 obtain 核心（embedded），再热身其余模块——loadGateway() 之后照旧同步返回。
    void (async () => {
      try {
        await ensureCoreBooted()
      } catch (error) {
        coreBootError = toCoreBootError(error)
        console.log('[host] core 启动失败:', String(coreBootError.message))
      }
    })()
    try {
      loadSessionPersistence()
      console.log('[host] 会话模块热身完成')
    } catch (error) {
      console.log('[host] 会话模块热身失败:', String((error as Error)?.message || error))
    }
    // 焐热会话元数据缓存：这一趟是全量读，冷盘上要几秒；读完之后
    // 用户的第一次列表请求就是毫秒级（否则那几秒算在他的请求头上）。
    try {
      const sp = loadSessionPersistence()
      const list = sp.listPersistedSessions({ limit: 50 })
      console.log('[host] 会话清单缓存已预热:', list.length, 'sessions')
    } catch (error) {
      console.log('[host] 会话清单预热失败:', String((error as Error)?.message || error))
    }
    try {
      const svcPath = path.join(resolveKhyOsDir(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'sessionGroupService.js')
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const svc = nodeRequire(svcPath) as { ensureSystemGroups?: () => boolean }
      svc.ensureSystemGroups?.()
      console.log('[host] 会话分组模块热身完成')
    } catch (error) {
      console.log('[host] 会话分组模块热身失败:', String((error as Error)?.message || error))
    }
    // 模型列表预热（2026-12-10，P1）：这条采集是整条链最贵的（核心启动 → 网关
    // 初始化 → 全通道探测 → 逐通道 listModels，冷启十几到几十秒）。此前它一律
    // 算在用户第一次打开模型选择器头上。挪到启动后空闲时刻跑一趟，结果落进
    // listModelOptionsCached 的缓存：用户点开选择器时要么命中缓存（0ms），要么
    // 与这轮在途采集单飞合流，不再发起第二轮。
    // 延迟 2s 起步：让窗口与首屏会话先拿到资源，别和用户的第一笔请求抢。
    const modelWarm = setTimeout(() => {
      // KHY_MODEL_LIST_PREWARM=false 关掉预热（跑床/脚本要确定性采集时序时用）。
      if (String(process.env.KHY_MODEL_LIST_PREWARM || 'true').toLowerCase() === 'false') return
      void listModelOptionsCached()
        .then((res) => console.log('[host] 模型列表预热完成:', res.options.length, 'options | source=', res.diagnostics.source))
        .catch((error) => console.log('[host] 模型列表预热失败:', String((error as Error)?.message || error)))
    }, 2000)
    modelWarm.unref?.()
  }, 0)
  timer.unref?.()
}
warmUpHostModules()
