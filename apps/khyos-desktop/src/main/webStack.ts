// webStack — 桌面端「打开网页版」的控制面（主进程侧）。
//
// 为什么需要这个文件：`app:webVersion` 过去只返回一个 URL，从不探测端口、从不启动服务，
// 渲染层拿到 URL 直接 openExternal。于是本机 khy 服务栈没在跑时，用户看到的是浏览器的
// ERR_CONNECTION_REFUSED —— 而服务栈整体停摆在这台机器上是常态（实测 2026-11-26：
// ai_frontend_runtime.json 的 pid 死于 11-16、backend_runtime.json 的 pid 死于 11-23，
// 8090/9090/3000 三个口全无监听）。本文件把「找到它，找不到就起它」变成一步。
//
// 三条设计约束，都是有实测依据的：
//
// 1) **不 import electron。** main/index.ts 顶部 import 了 electron，无法被
//    node --experimental-strip-types 导入，逻辑写在里面就等于没有单测。
//    依赖全部经参数注入（nodeRequire / repoRoot / spawnImpl / fetchImpl …），
//    结构与 fileAssociation.ts、amoon/index.ts 相同。
//
// 2) **绝不 spawn process.execPath + ELECTRON_RUN_AS_NODE。** amoon/index.ts:603-605
//    确实是这个写法，但那个桥是纯 JS CLI、无原生依赖；本仓 better-sqlite3 的预编译件是
//    Node-24 ABI，与 Electron 自己的 NODE_MODULE_VERSION 不符，ELECTRON_RUN_AS_NODE 下
//    会 DLOPEN 失败，而症状是「启动慢、不报错」。所以这里永远解析一个**真 node**。
//    同理，node 路径一律扫出来，不写盘符字面量（check-agent-rules 的 ABS_PATH_PATTERNS
//    会拦，而且硬编码别人的 checkout 路径对每个用户都是错的）。
//
// 3) **「已经在跑」的判据以运行时文件打头，不能只靠 discoverKhyFrontend。**
//    discoverKhyFrontend 认人靠 /khy-frontend-identity.json 或 <title> 含 KHY；
//    而 delivery/channel/web/ai-frontend/dist/index.html 的标题是
//    「基于执行轨迹记录与链路校验技术的AI助手平台」，不含 KHY，静态 dist 模式也不提供
//    identity 端点（入口还是 /admin/ai-gateway 而不是 /）。只靠 discover 会在
//    pip/便携安装最常落到的静态模式上重复起一整个栈。
//    另外运行时文件里的 frontendPid **不可信**：实测该字段指向 npm.cmd→cmd→node 链的
//    中间进程（已死），真实 vite pid 要从 identity 端点才拿得到。只信 pid + frontendAvailable
//    + 一次 HTTP 探测。

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

// 回环主机单独一个常量：URL 一律由 serviceDefaults 的端口 + 这个变量拼出来。
// check-agent-rules 的 HARD_ENDPOINT_PATTERNS 禁 `127.0.0.1:<端口>` 与
// `http://127.0.0.1:<端口>` 字面量——写死端口正是这次要修的 bug 本身。
const LOOPBACK_HOST = '127.0.0.1'

// 后端各模块相对仓库根的位置。目录布局迁过三轮（apps/ai-frontend →
// delivery/channel/web/ai-frontend，forest 布局又多两级），所以一律经后端自己的
// 解析器取址，不在这里重算一份。
const SERVICE_DEFAULTS_REL = ['runtime', 'node', 'backend', 'src', 'constants', 'serviceDefaults.js']
const DATA_HOME_REL = ['runtime', 'node', 'backend', 'src', 'utils', 'dataHome.js']
const LOCATOR_REL = ['runtime', 'node', 'backend', 'src', 'services', 'aiFrontendLocator.js']
const SPAWN_LOCATION_REL = ['runtime', 'node', 'backend', 'src', 'services', 'daemonSpawnLocation.js']
const GATEWAY_MANAGE_REL = ['runtime', 'node', 'backend', 'src', 'cli', 'handlers', 'gatewayManageDaemon.js']
const DAEMON_REL = ['runtime', 'node', 'backend', 'scripts', 'ai-manage-daemon.js']

const RUNTIME_FILENAME = 'ai_manage_runtime.json'

// 对齐 CLI 的 _waitAiManageRuntimeReady：间隔 250ms，总超时取 AI_MANAGE_READY_TIMEOUT_MS
// 的默认 180s。daemon 脚本自己的注释记录整栈冷启动（web 后端 120s 上限 + vite）实测可达 90s+，
// 所以这个数不是拍的。
const POLL_MS = 250
const READY_TIMEOUT_MS = 180000
const PROBE_TIMEOUT_MS = 2000
const DISCOVER_TIMEOUT_MS = 900
const DISCOVER_SCAN = 20
// 守护进程的空闲回收下限（ai-manage-daemon.js:1232 的 Math.max(10_000, …)）。
const IDLE_MS_FLOOR = 10000
// 空闲熔断默认 2 小时，与 runtime/node/backend/src/cli/handlers/gatewayManageDaemon.js
// 的 CLI 默认值一致（用户 2026-11-26 定）。不传的话 daemon 脚本自己用 10 分钟，
// 桌面端拉起来的栈会比 CLI 拉起来的短命 12 倍——同一种「放着就没了」的投诉。
const IDLE_MS_DEFAULT = 2 * 60 * 60 * 1000
// 只在这个 node 明确报告「没有任何 sqlite 驱动」时才拦住。探测本身跑不起来算未知 → 放行。
const NODE_CAPABILITY_TIMEOUT_MS = 10000

export type WebVersionSource = 'settings' | 'running' | 'started'

export type WebVersionResult =
  | { ok: true; url: string; source: WebVersionSource; note?: string }
  | { ok: false; error: string; hint?: string; logFile?: string }

export type WebStackDeps = {
  nodeRequire?: (id: string) => unknown
  repoRoot?: string
  fetchImpl?: typeof fetch
  spawnImpl?: typeof spawn
  existsSync?: (p: string) => boolean
  mkdirSync?: (p: string, options: { recursive: true }) => void
  readFileSync?: (p: string, encoding: 'utf8') => string
  openSync?: (p: string, flags: string) => number
  closeSync?: (fd: number) => void
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  log?: (line: string) => void
  /** 测试缝。生产态由 dataHome.js 的 getDataHome() 解析（本机实测落到 <repo>/works/data/khy）。 */
  dataHome?: string
  /** 仅测试用；生产不传，继承 daemon 自带的空闲回收。 */
  idleMs?: number
  pollMs?: number
  readyTimeoutMs?: number
  probeTimeoutMs?: number
}

type Ports = { webFrontendPort: number; aiBackendPort: number }

type RuntimeRecord = {
  pid?: number
  phase?: string
  frontendAvailable?: boolean
  frontendPort?: number
  frontendHost?: string
  frontendUrl?: string
}

type DaemonSpawnLocation = { cwd: string; envPatch: Record<string, string> }

/** pid 是否还活着。EPERM = 进程存在但属于别的用户，算活着（与 ai-manage-daemon.js 同规则）。 */
function isPidAlive(pid: unknown): boolean {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return !!err && (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    // 不拉住事件循环：桌面端主进程还要干别的。
    timer.unref?.()
  })
}

function validPort(value: unknown): number {
  const n = parseInt(String(value ?? '').trim(), 10)
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : 0
}

export function createWebStackService(deps: WebStackDeps = {}) {
  const req = deps.nodeRequire
  const repoRoot = deps.repoRoot
  const env = deps.env || process.env
  const platform = deps.platform || process.platform
  const fetchImpl = deps.fetchImpl || ((...args: Parameters<typeof fetch>) => fetch(...args))
  const spawnImpl = deps.spawnImpl || spawn
  const existsSync = deps.existsSync || ((p: string) => fs.existsSync(p))
  const readFileSync = deps.readFileSync || ((p: string, enc: 'utf8') => fs.readFileSync(p, enc))
  const mkdirSync = deps.mkdirSync || ((p: string, o: { recursive: true }) => fs.mkdirSync(p, o))
  const openSync = deps.openSync || ((p: string, flags: string) => fs.openSync(p, flags))
  const closeSync = deps.closeSync || ((fd: number) => fs.closeSync(fd))
  const sleep = deps.sleep || defaultSleep
  const now = deps.now || (() => Date.now())
  const log = deps.log || (() => {})
  const pollMs = deps.pollMs ?? POLL_MS
  const readyTimeoutMs = deps.readyTimeoutMs ?? READY_TIMEOUT_MS
  const probeTimeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS

  // 双击/连点去重：第二个 ensure() 等第一个的 promise。
  // 只在 settlement 时清槽（失败不楔死下一次点击），且**不缓存成功结果**——
  // 每次点击重探只是一次文件读 + 一次 HTTP GET，而缓存会让「服务后来挂了」
  // 这个真话再也说不出口。
  let inFlight: Promise<WebVersionResult> | null = null

  function requireBackend<T>(rel: string[]): T | null {
    if (!req || !repoRoot) return null
    try {
      return req(path.join(repoRoot, ...rel)) as T
    } catch (err) {
      log(`[webStack] require ${rel.join('/')} failed: ${String((err as Error)?.message || err)}`)
      return null
    }
  }

  function resolvePorts(): Ports | null {
    const sd = requireBackend<Record<string, number>>(SERVICE_DEFAULTS_REL)
    const webFrontendPort = validPort(sd?.WEB_FRONTEND_PORT)
    const aiBackendPort = validPort(sd?.AI_BACKEND_DEFAULT_PORT)
    if (!webFrontendPort || !aiBackendPort) return null
    return { webFrontendPort, aiBackendPort }
  }

  function resolveDataHome(): string | null {
    if (deps.dataHome) return deps.dataHome
    const mod = requireBackend<{ getDataHome?: () => string }>(DATA_HOME_REL)
    try {
      const home = mod?.getDataHome?.()
      return home ? String(home) : null
    } catch {
      return null
    }
  }

  function frontendUrlOf(host: string, port: number): string {
    return `http://${host}:${port}`
  }

  async function probeUrl(url: string): Promise<boolean> {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), probeTimeoutMs)
      timer.unref?.()
      const res = await fetchImpl(url, { signal: controller.signal })
      return !!res && res.ok
    } catch {
      return false
    } finally {
      // controller 已随函数作用域结束；timer 在上面 unref，不额外清理。
    }
  }

  function readRuntimeRecord(dataHome: string): RuntimeRecord | null {
    try {
      const parsed = JSON.parse(readFileSync(path.join(dataHome, RUNTIME_FILENAME), 'utf8'))
      return parsed && typeof parsed === 'object' ? (parsed as RuntimeRecord) : null
    } catch {
      return null
    }
  }

  /** 主数据家读不到时再试 legacy 家（dataHome.js 的约定：非便携部署两份都算候选）。 */
  function readRuntimeRecordAnywhere(primary: string): RuntimeRecord | null {
    const direct = readRuntimeRecord(primary)
    if (direct) return direct
    const mod = requireBackend<{ getLegacyDataHome?: () => string }>(DATA_HOME_REL)
    try {
      const legacy = mod?.getLegacyDataHome?.()
      if (legacy && String(legacy) !== primary) return readRuntimeRecord(String(legacy))
    } catch {
      /* 拿不到 legacy 家就只用主家 */
    }
    return null
  }

  /**
   * 「已经在跑的那个」——两条路，运行时文件打头（理由见文件头第 3 条）。
   * 返回 null = 没找到，此时调用方决定是起还是报错。
   */
  async function findRunning(
    dataHome: string,
    ports: Ports
  ): Promise<{ url: string; via: 'runtime-file' | 'discovery' } | null> {
    const record = readRuntimeRecordAnywhere(dataHome)
    if (record && isPidAlive(record.pid)) {
      const port = validPort(record.frontendPort)
      const host = String(record.frontendHost || LOOPBACK_HOST).trim() || LOOPBACK_HOST
      const url = String(record.frontendUrl || '').trim() || frontendUrlOf(host, port)
      if (port && (await probeUrl(url))) {
        return { url, via: 'runtime-file' }
      }
    }

    const locator = requireBackend<{
      discoverKhyFrontend?: (opts: {
        host: string
        basePort: number
        scan: number
        timeoutMs: number
      }) => Promise<{ url: string } | null>
    }>(LOCATOR_REL)
    try {
      const found = await locator?.discoverKhyFrontend?.({
        host: LOOPBACK_HOST,
        basePort: ports.webFrontendPort,
        scan: DISCOVER_SCAN,
        timeoutMs: DISCOVER_TIMEOUT_MS,
      })
      if (found?.url) return { url: String(found.url), via: 'discovery' }
    } catch {
      /* 探测失败 = 没找到，不是错误 */
    }
    return null
  }

  /**
   * node 解析。顺序照抄 mdAssociation.js:101-108 的候选清单，一个盘符字面量都不写。
   * 返回 null 时由调用方产出诚实报错。
   */
  function resolveNodeBinary(): string | null {
    const fromEnv = String(env.KHY_NODE_BIN || env.KHYOS_NODE_BIN || '').trim()
    if (fromEnv && existsSync(fromEnv)) return fromEnv

    const exe = platform === 'win32' ? 'node.exe' : 'node'
    const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean)
    for (const dir of dirs) {
      const candidate = path.join(dir, exe)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        /* 这个 PATH 项读不了，继续下一个 */
      }
    }

    const extra: string[] = []
    const appData = String(env.APPDATA || '').trim()
    if (appData) extra.push(path.join(appData, 'fnm', 'aliases', 'default', exe))
    const programFiles = String(env.ProgramFiles || '').trim()
    if (programFiles) extra.push(path.join(programFiles, 'nodejs', exe))
    for (const candidate of extra) {
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        /* 同上 */
      }
    }
    return null
  }

  /**
   * 选中的 node 能不能载入后端的 sqlite 驱动。这是项目记忆里记录过的精确故障：
   * better-sqlite3 预编译件是 Node-24 ABI，装在 ABI 不符的 node 上会 DLOPEN 失败，
   * 而 DB 层静默降级——症状是「启动慢、不报错」，最难查的那一类。
   * 只在本脚本明确打印 `none` 时才拦住；跑不起来/输出不可解析都算未知 → 放行。
   */
  async function nodeSqliteCapability(nodeBin: string): Promise<'ok' | 'none' | 'unknown'> {
    if (!repoRoot) return 'unknown'
    const adapterRel = path.join('vendor', 'shared', 'src', 'config', 'sqlite-adapter.js')
    const adapter = path.join(repoRoot, 'runtime', 'node', 'backend', ...adapterRel.split(/[\\/]/))
    // 用单引号包住 require 的目标：adapter 路径里可能有空格。
    const script =
      `try{require('node:sqlite');console.log('node:sqlite')}` +
      `catch(_){try{require(${JSON.stringify(adapter)});console.log('adapter')}` +
      `catch(e){console.log('none')}}`
    return new Promise((resolve) => {
      let settled = false
      const done = (value: 'ok' | 'none' | 'unknown') => {
        if (!settled) {
          settled = true
          resolve(value)
        }
      }
      try {
        const child = spawnImpl(nodeBin, ['-e', script], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        let out = ''
        child.stdout?.on('data', (chunk: Buffer | string) => {
          out += String(chunk)
        })
        const timer = setTimeout(() => {
          try {
            child.kill()
          } catch {
            /* 已经退了 */
          }
          done('unknown')
        }, NODE_CAPABILITY_TIMEOUT_MS)
        timer.unref?.()
        child.on('error', () => {
          clearTimeout(timer)
          done('unknown')
        })
        child.on('close', () => {
          clearTimeout(timer)
          const text = out.trim()
          if (text === 'none') done('none')
          else if (text) done('ok')
          else done('unknown')
        })
      } catch {
        done('unknown')
      }
    })
  }

  function daemonLogPath(dataHome: string): string {
    return path.join(dataHome, 'logs', 'ai_manage_daemon.log')
  }

  /** 与 CLI 的 _spawnAiManageDaemon 同形：detached + windowsHide + 日志 fd + unref。 */
  function spawnDaemon(
    nodeBin: string,
    dataHome: string,
    ports: Ports,
    frontendDir: string | null,
    frontendDistDir: string | null
  ): { pid: number; logFile: string } {
    const daemonScript = path.join(repoRoot as string, ...DAEMON_REL)
    if (!existsSync(daemonScript)) {
      throw new Error(`未找到守护脚本: ${daemonScript}`)
    }

    const args = [
      daemonScript,
      '--api-port',
      String(ports.aiBackendPort),
      '--frontend-port',
      String(ports.webFrontendPort),
      '--frontend-host',
      LOOPBACK_HOST,
      '--idle-ms',
      String(Math.max(IDLE_MS_FLOOR, deps.idleMs ?? IDLE_MS_DEFAULT)),
    ]
    // 守护进程自己不解析这两个（resolveFrontend 只用 argv），不传就退化成纯 API 栈。
    if (frontendDir) args.push('--frontend-dir', frontendDir)
    if (frontendDistDir) args.push('--frontend-dist-dir', frontendDistDir)
    // 空闲熔断默认 2 小时（与 gatewayManageDaemon.js 的 CLI 默认值一致，
  // 用户 2026-11-26 定）。不传的话 daemon 脚本自己用 10 分钟，桌面端拉起来的栈
  // 会比 CLI 拉起来的短命 12 倍——同一种「放着就没了」的投诉。
  // deps.idleMs 仅供测试注入。
  // idle-ms 的默认值见模块顶部 IDLE_MS_DEFAULT（与 CLI 的默认值一致）；
  // deps.idleMs 仅供测试注入。

    // cwd 迁出站点包目录，免得运行中的进程锁住它、让 pip 升级撞 WinError 32。
    // 取不到就退仓库根——与 CLI 的 fail-soft 一致。
    let daemonCwd = repoRoot as string
    let envPatch: Record<string, string> = {}
    const loc = requireBackend<{
      resolveDaemonSpawnLocation?: (input: {
        platform: NodeJS.Platform
        resolvedRoot: string
        dataHome: string
        gateEnabled: boolean
      }) => DaemonSpawnLocation
    }>(SPAWN_LOCATION_REL)
    try {
      const resolved = loc?.resolveDaemonSpawnLocation?.({
        platform,
        resolvedRoot: path.join(repoRoot as string, 'runtime', 'node', 'backend'),
        dataHome,
        gateEnabled: true,
      })
      if (resolved?.cwd) {
        daemonCwd = resolved.cwd
        envPatch = resolved.envPatch || {}
      }
    } catch {
      /* 退仓库根 */
    }

    const logFile = daemonLogPath(dataHome)
    let fd: number | null = null
    let stdio: 'ignore' | ['ignore', number, number] = 'ignore'
    try {
      mkdirSync(path.dirname(logFile), { recursive: true })
      fd = openSync(logFile, 'a')
      stdio = ['ignore', fd, fd]
    } catch {
      stdio = 'ignore' // 日志开不开不影响服务起不起
    }

    const child = spawnImpl(nodeBin, args, {
      detached: true,
      windowsHide: true,
      stdio,
      cwd: daemonCwd,
      env: { ...env, ...envPatch },
    })
    // fd 只在父进程这边用，交给子进程后立刻关掉父进程这一份。
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* 已经关了 */
      }
    }
    child.on?.('error', (err: Error) => {
      log(`[webStack] daemon spawn error: ${err?.message || String(err)}`)
    })
    child.unref?.()

    return { pid: Number(child.pid) || 0, logFile }
  }

  async function waitReady(
    spawnedPid: number,
    dataHome: string,
    logFile: string
  ): Promise<WebVersionResult> {
    const deadline = now() + readyTimeoutMs
    let waited = 0
    for (;;) {
      // 守护进程自己死了就没必要等满——快速失败比让用户干等 180 秒诚实。
      if (spawnedPid > 0 && !isPidAlive(spawnedPid)) {
        return {
          ok: false,
          error: '本机网页版服务进程启动后即退出，未能就绪',
          hint: `查看 ${logFile} 定位启动失败原因；或手动执行 khy gateway manage start`,
          logFile,
        }
      }
      const record = readRuntimeRecordAnywhere(dataHome)
      const phase = String(record?.phase || '')
      const port = validPort(record?.frontendPort)
      const host = String(record?.frontendHost || LOOPBACK_HOST).trim() || LOOPBACK_HOST
      const url = String(record?.frontendUrl || '').trim() || (port ? frontendUrlOf(host, port) : '')
      if (record?.frontendAvailable && port && url && (await probeUrl(url))) {
        const seconds = Math.round((now() - (deadline - readyTimeoutMs)) / 1000)
        return {
          ok: true,
          url,
          source: 'started',
          note: `已为你启动本机网页版，用时约 ${seconds} 秒`,
        }
      }
      log(`[webStack] waiting: phase=${phase || '(none)'} waited=${waited}ms`)
      if (now() >= deadline) {
        return {
          ok: false,
          error: `本机网页版在 ${Math.round(readyTimeoutMs / 1000)} 秒内未就绪`,
          hint: `查看 ${logFile}；或手动执行 khy gateway manage start`,
          logFile,
        }
      }
      await sleep(pollMs)
      waited += pollMs
    }
  }

  async function ensure(): Promise<WebVersionResult> {
    // 去重：连点时第二个调用等第一个，避免两个守护进程抢同一个基准端口、
    // 两个写者抢同一份日志。
    if (inFlight) return inFlight
    const run = ensureOnce().finally(() => {
      inFlight = null
    })
    inFlight = run
    return run
  }

  async function ensureOnce(): Promise<WebVersionResult> {
    const ports = resolvePorts()
    if (!ports) {
      return {
        ok: false,
        error: '网页版地址不可用：serviceDefaults 加载失败',
        hint: '确认 KHY_OS_DIR 指向的仓库里存在 runtime/node/backend/src/constants/serviceDefaults.js',
      }
    }
    const dataHome = resolveDataHome()
    if (!dataHome) {
      return {
        ok: false,
        error: '网页版数据家不可用：无法解析 ai_manage_runtime.json 的位置',
        hint: '确认 runtime/node/backend/src/utils/dataHome.js 可加载',
      }
    }

    const running = await findRunning(dataHome, ports)
    if (running) {
      return {
        ok: true,
        url: running.url,
        source: 'running',
        note: running.via === 'runtime-file' ? '本机网页版已在运行' : '本机网页版已在运行（经端口身份探测发现）',
      }
    }

    // 守护进程在跑但明确不带前端（--no-auto-frontend / pip 安装缺 node_modules）：
    // 这是配置选择，不是故障，别再起一个进程去覆盖它。
    const record = readRuntimeRecordAnywhere(dataHome)
    if (record && isPidAlive(record.pid) && record.frontendAvailable === false) {
      return {
        ok: false,
        error: '本机网页版未启用：守护进程正以纯 API 模式运行',
        hint: '在仓库根执行 npm install 后重试，或手动执行 khy gateway manage start',
      }
    }

    const nodeBin = resolveNodeBinary()
    if (!nodeBin) {
      return {
        ok: false,
        error: '找不到可用的 Node 运行时（已尝试：KHY_NODE_BIN、PATH、fnm 别名、Program Files\\nodejs）',
        hint: '安装 Node ≥ 22.5，或设置 KHY_NODE_BIN 指向 node.exe 后重试',
      }
    }

    const capability = await nodeSqliteCapability(nodeBin)
    if (capability === 'none') {
      return {
        ok: false,
        error: `选中的 Node 运行时载不入后端 sqlite 驱动：${nodeBin}`,
        hint: '它的 ABI 与 better-sqlite3 预编译件不符（数据库层会静默降级）。换一个 Node ≥ 22.5，或用 KHY_NODE_BIN 指定便携运行时',
      }
    }

    // 前端目录经后端自己的解析器取址（布局迁过三轮，不在这里重算第三份）。
    const gateway = requireBackend<{
      _resolveAiFrontendDir?: (options: Record<string, never>) => string | null
      _resolveAiFrontendDistDir?: (
        options: Record<string, never>,
        frontendDir: string | null
      ) => string | null
    }>(GATEWAY_MANAGE_REL)
    let frontendDir: string | null = null
    let frontendDistDir: string | null = null
    try {
      frontendDir = gateway?._resolveAiFrontendDir?.({}) ?? null
      frontendDistDir = gateway?._resolveAiFrontendDistDir?.({}, frontendDir) ?? null
    } catch (err) {
      log(`[webStack] frontend dir resolve failed: ${String((err as Error)?.message || err)}`)
    }

    let spawned: { pid: number; logFile: string }
    try {
      spawned = spawnDaemon(nodeBin, dataHome, ports, frontendDir, frontendDistDir)
    } catch (err) {
      return {
        ok: false,
        error: `启动本机网页版服务失败：${String((err as Error)?.message || err)}`,
        hint: '手动执行 khy gateway manage start 查看完整输出',
        logFile: daemonLogPath(dataHome),
      }
    }

    return waitReady(spawned.pid, dataHome, spawned.logFile)
  }

  return { ensure }
}

export default createWebStackService
