// khy-canary: Khy-20261102-266-H0XXY4Z9
// proxyStatus — khy local proxy (gateway/proxyServer.js) discovery for the
// Key/Endpoint Manager (DESIGN-ARCH-091 §8b.3 Mode B).
//
// Zero hardcoding (repo rule 1): the actual port/host come from
// <dataHome>/proxy_server_runtime.json (written by proxyServer on start); the
// relay credential from <dataHome>/proxy_server_auth.json. A stale runtime
// file with no live listener surfaces as running:false after the /health
// probe, so the UI always shows the truthful state (rule 2).

import { openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import { getDataHome } from './keyStore.ts'
import {
  PROXY_AUTH_FILE,
  PROXY_DEFAULT_PORT,
  PROXY_PORT_SCAN_WINDOW,
  PROXY_RUNTIME_FILE,
  VALIDATE_TIMEOUT_MS,
} from './types.ts'
import { keyFingerprint } from './keyStore.ts'

export interface ProxyRuntimeFile {
  /** 嵌套形态：早期桌面端自己的写法（旧 fixture / 手工放的文件） */
  http?: { enabled?: boolean; port?: number; host?: string; url?: string }
  https?: { enabled?: boolean; port?: number; host?: string; url?: string }
  /** 扁平形态：网关 proxyServer.js writeRuntimeStatus 的真实写法
   *  （proxyServer.js:330-345：{pid,host,port,httpPort,httpsPort,
   *   httpsEnabled,httpsOnly,mode,startedAt,updatedAt}，**没有** http/https
   *   嵌套对象）。只认嵌套会让桌面端对真实运行的网关永远判 running:false。 */
  host?: string
  /** 网关进程身份；bootId 随进程重启变化，用于阻止 PID 复用误杀。 */
  bootId?: string
  heartbeatAt?: number
  /** 扁平形态的进程号 —— 停止脱离式网关的唯一依据（托盘菜单/槽位页「停止网关」） */
  pid?: number | null
  port?: number | null
  httpPort?: number | null
  httpsPort?: number | null
  httpsEnabled?: boolean
  httpsOnly?: boolean
}

export interface ProxyStatus {
  running: boolean
  endpoint: string
  host: string
  port: number | null
  relayFingerprint: string | null
  detail: string
}

function runtimeFile(): string {
  return path.join(getDataHome(), PROXY_RUNTIME_FILE)
}

function authFile(): string {
  return path.join(getDataHome(), PROXY_AUTH_FILE)
}

// sync read: callers (IPC) run in the main process where a sync JSON read is
// fine; missing file → not running.
//
// 两种 schema 都认（读侧兼容，不迁移已落盘文件）：
//   · 扁平 —— 网关 proxyServer.js:330-345 的真实写法。这是**主路径**。
//   · 嵌套 —— 早期桌面端自己的写法，旧 fixture 与手工文件仍是这个形状。
// 判活口径与网关自己的读方 utils/proxyBaseUrl.js 对齐：http 优先，https-only
// 时取 https；两者都没有可用端口 → not running。
export function readProxyRuntime(): {
  running: boolean
  endpoint: string
  host: string
  port: number | null
  pid: number | null
  bootId: string | null
} {
  try {
    const raw = readFileSync(runtimeFile(), 'utf-8')
    const rt = JSON.parse(raw) as ProxyRuntimeFile
    const pid = pickPort(rt.pid)
    const httpPort = pickPort(rt.http?.port, rt.httpPort)
    const httpsPort = pickPort(rt.https?.port, rt.httpsPort)
    // http 可用（嵌套 enabled 或扁平有 httpPort 且非 httpsOnly）→ http
    const httpOk = Boolean(rt.http?.enabled) || (httpPort !== null && !rt.httpsOnly)
    if (httpOk && httpPort !== null) {
      const host = rt.http?.host || rt.host || '127.0.0.1'
      const endpoint = rt.http?.url || `http://${host}:${httpPort}`
      return { running: true, endpoint, host, port: httpPort, pid, bootId: rt.bootId || null }
    }
    const httpsOk = Boolean(rt.https?.enabled) || (httpsPort !== null && Boolean(rt.httpsEnabled || rt.httpsOnly))
    if (httpsOk && httpsPort !== null) {
      const host = rt.https?.host || rt.host || '127.0.0.1'
      const endpoint = rt.https?.url || `https://${host}:${httpsPort}`
      return { running: true, endpoint, host, port: httpsPort, pid, bootId: rt.bootId || null }
    }
  } catch {
    /* no runtime file yet */
  }
  return { running: false, endpoint: '', host: '', port: null, pid: null, bootId: null }
}

// 端口字段归一：只收有限正数（网关的 null 占位 / 字符串脏值都算没有）。
function pickPort(...candidates: unknown[]): number | null {
  for (const c of candidates) {
    const n = Number(c)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  return null
}

// relay 令牌：env 优先，与网关 resolvePrimaryAuthToken（proxyServer.js:629-644）
// 同序 —— 网关以 PROXY_AUTH_TOKEN 启动时，持久化文件里那份是上一轮的残留，
// 只读文件会让 probe 稳定拿到空令牌 → 401 → 文案把用户引向错误的修复动作。
export function readProxyToken(): string {
  const envToken = String(process.env.PROXY_AUTH_TOKEN || '').trim()
  if (envToken) return envToken
  try {
    const raw = readFileSync(authFile(), 'utf-8')
    const parsed = JSON.parse(raw) as { authToken?: string }
    return parsed.authToken || ''
  } catch {
    return ''
  }
}

export async function proxyStatus(): Promise<ProxyStatus> {
  const rt = readProxyRuntime()
  const token = readProxyToken()
  if (!rt.running) {
    return {
      running: false,
      endpoint: '',
      host: '',
      port: null,
      relayFingerprint: token ? keyFingerprint(token) : null,
      detail: 'khy 代理未运行：启动本地网关后重试（动作: 启动本地网关 目标: 127.0.0.1）'
    }
  }
  // liveness probe (short I/O, 3s — handshake exception class)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), VALIDATE_TIMEOUT_MS)
  let live = false
  let liveBootId: string | null = null
  try {
    const res = await fetch(`${rt.endpoint.replace(/\/+$/, '')}/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal: ctrl.signal,
    })
    live = res.status >= 200 && res.status < 500
    if (res.ok) {
      const health = await res.json() as { bootId?: unknown }
      liveBootId = typeof health.bootId === 'string' ? health.bootId : null
    }
  } catch {
    live = false
  }
  clearTimeout(timer)
  if (!live) {
    return {
      running: false,
      endpoint: rt.endpoint,
      host: rt.host,
      port: rt.port,
      relayFingerprint: token ? keyFingerprint(token) : null,
      detail: 'khy 代理运行时文件已过期：端口无响应，请启动本地网关（动作: 重启网关 目标: 127.0.0.1）'
    }
  }
  if (rt.bootId && liveBootId && rt.bootId !== liveBootId) {
    return {
      running: false,
      endpoint: rt.endpoint,
      host: rt.host,
      port: rt.port,
      relayFingerprint: token ? keyFingerprint(token) : null,
      detail: 'khy 代理实例身份不匹配：运行时记录可能已过期，拒绝控制该监听器'
    }
  }
  return {
    running: true,
    endpoint: rt.endpoint,
    host: rt.host,
    port: rt.port,
    relayFingerprint: token ? keyFingerprint(token) : null,
    detail: `khy 代理运行中：${rt.endpoint}（模型/密钥切换为纯 khy 侧操作）`
  }
}

// test seam
export function _proxyFiles(): { runtime: string; auth: string } {
  return { runtime: runtimeFile(), auth: authFile() }
}

// one-click gateway start (spec §5.2: proxy 未运行 → 提供一键启动). Delegates
// to the backend proxyServer module when resolvable; honest fail-soft message
// when the backend is absent (rule 2.2 error template).
export async function startProxy(options: { lockHeld?: boolean } = {}): Promise<{ ok: boolean; error?: string; detail?: string }> {
  const { resolveBackendServicesRoot } = await import('./agentWriters.ts')
  const root = resolveBackendServicesRoot()
  if (!root) {
    return {
      ok: false,
      error: '本地网关启动失败：未找到 backend 服务（env KHY_BACKEND_SERVICES 或仓库内 core/runtime/node/backend），请改用 khy CLI 启动网关'
    }
  }
  try {
    const { createRequire } = await import('node:module')
    const req = createRequire(path.join(root, 'noop.js'))
    const proxyServer = req(path.join(root, 'gateway/proxyServer.js'))
    if (proxyServer.isRunning()) {
      return { ok: true, detail: '本地网关已在运行' }
    }
    const previousLockFlag = process.env.KHY_PROXY_START_LOCK_HELD
    if (options.lockHeld) process.env.KHY_PROXY_START_LOCK_HELD = '1'
    try {
      await proxyServer.start()
    } finally {
      if (options.lockHeld) {
        if (previousLockFlag === undefined) delete process.env.KHY_PROXY_START_LOCK_HELD
        else process.env.KHY_PROXY_START_LOCK_HELD = previousLockFlag
      }
    }
    await new Promise((r) => setTimeout(r, 500))
    const st = await proxyStatus()
    return st.running
      ? { ok: true, detail: `本地网关已启动：${st.endpoint}` }
      : { ok: false, error: '本地网关启动中：500ms 后仍未就绪，请查看网关日志（动作: 检查日志 目标: 本地网关）' }
  } catch (e) {
    return { ok: false, error: `本地网关启动失败：${(e instanceof Error ? e.message : String(e)).slice(0, 120)}` }
  }
}

export type StopProxyDeps = {
  readRuntime?: typeof readProxyRuntime
  kill?: (pid: number) => void
  gracefulStop?: (endpoint: string, token: string, bootId: string) => Promise<boolean>
  verifyInstance?: (endpoint: string, bootId: string) => Promise<boolean>
  removeRuntime?: () => void
}

/**
 * 停止脱离式网关：运行时文件里的 pid 是唯一依据（桌面端不持有该进程句柄）。
 * kill 失败（进程已退出）与文件删除失败都按「目标已达成」处理；没有运行时
 * 记录或记录里没有 pid → 明确返回未运行，不做任何猜测性 kill。
 * 依赖可注入（测试不碰真进程）。
 */
export async function stopProxy(deps: StopProxyDeps = {}): Promise<{ ok: boolean; detail?: string; error?: string }> {
  const read = deps.readRuntime || readProxyRuntime
  const kill = deps.kill || ((pid: number) => process.kill(pid))
  const remove =
    deps.removeRuntime ||
    (() => {
      try {
        unlinkSync(runtimeFile())
      } catch {
        /* already gone */
      }
    })
  const rt = read()
  if (rt.running && rt.bootId && rt.pid !== null) {
    const stop = deps.gracefulStop || (async (endpoint: string, bearer: string, bootId: string) => {
      try {
        const response = await fetch(`${endpoint.replace(/\/+$/, '')}/internal/shutdown`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearer}`, 'X-Khy-Proxy-Boot-Id': bootId },
          signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
        })
        return response.ok
      } catch {
        return false
      }
    })
    const stopped = await stop(rt.endpoint, readProxyToken(), rt.bootId)
    if (stopped) {
      const deadline = Date.now() + VALIDATE_TIMEOUT_MS
      while (Date.now() < deadline) {
        try {
          process.kill(rt.pid, 0)
        } catch {
          remove()
          return { ok: true, detail: '本地网关已完成优雅停止' }
        }
        await sleep(100)
      }
      return { ok: false, error: '网关已收到优雅停止请求但仍未退出：保留运行时记录，请查看网关活动请求' }
    }
    const verify = deps.verifyInstance || (async (endpoint: string, bootId: string) => {
      try {
        const token = readProxyToken()
        const response = await fetch(`${endpoint.replace(/\/+$/, '')}/health`, {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
        })
        if (!response.ok) return false
        const health = await response.json() as { bootId?: unknown }
        return health.bootId === bootId
      } catch {
        return false
      }
    })
    if (await verify(rt.endpoint, rt.bootId)) {
      return { ok: false, error: '网关拒绝优雅停止：实例仍在运行，未强制终止；请重试或使用 khy proxy stop' }
    }
    return { ok: false, error: '无法核验当前监听器身份：保留运行时记录，未终止任何进程' }
  }
  if (!rt.running && rt.pid === null) {
    return { ok: false, error: '本地网关未运行（无运行时记录）' }
  }
  if ((rt.pid === null || rt.pid <= 0) && rt.running) {
    // 记录说在运行却没有 pid（旧嵌套 schema / 手工放的运行时文件）：杀不掉。
    // 这时删记录会让网关变成孤儿（还活着但桌面以为已停），所以保留记录并如实报错。
    return { ok: false, error: '运行时记录缺少 PID：请改用 khy proxy stop 停止该网关' }
  }
  if (rt.bootId) {
    try {
      const current = readProxyRuntime()
      if (current.pid !== rt.pid || current.bootId !== rt.bootId) {
        return { ok: false, error: '网关实例身份已变化：拒绝终止可能复用该 PID 的其他进程' }
      }
    } catch {
      return { ok: false, error: '无法核验网关进程身份：保留运行时记录，不执行强制终止' }
    }
  }
  try {
    kill(rt.pid as number)
  } catch {
    /* 进程已退出 —— 与要达成的效果一致 */
  }
  remove()
  return { ok: true, detail: '本地网关已停止' }
}

/** 候选端口去重（保留优先序，只收有限正整数）。纯函数，测试直接覆盖。 */
export function buildGatewayCandidates(
  ports: ReadonlyArray<number | null | undefined>,
): number[] {
  const out: number[] = []
  for (const raw of ports) {
    const n = Number(raw)
    if (!Number.isFinite(n) || n <= 0) continue
    const port = Math.floor(n)
    if (!out.includes(port)) out.push(port)
  }
  return out
}

export type AdoptGatewayDeps = {
  /** true = 该端口上有活着的网关（2xx-4xx 即算活着；401 只说明鉴权层在响应）。 */
  probePort?: (port: number) => Promise<boolean>
  candidates?: number[]
  writeRuntime?: (port: number) => void
}

/** 端口 → 监听进程 PID（收养时补上，否则托盘「停止/重启网关」对被收养实例失效）。
 *  Windows 用 netstat -ano 解析；其它平台放弃（pid=null，停止时给出 CLI 指引）。 */
function findPidOnPort(port: number): number | null {
  if (process.platform !== 'win32') return null
  try {
    // 本地系统工具，非网络目标；同步 3s 上限（启动期一次，可接受）。
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 3000 })
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue
      const parts = line.trim().split(/\s+/)
      if (parts.length >= 5 && parts[1].endsWith(`:${port}`)) {
        const pid = Number(parts[parts.length - 1])
        return Number.isFinite(pid) && pid > 0 ? Math.floor(pid) : null
      }
    }
  } catch {
    /* netstat 不可用 → 无 pid */
  }
  return null
}

function writeAdoptedRuntime(port: number): void {
  const now = new Date().toISOString()
  const payload = {
    pid: findPidOnPort(port),
    host: '127.0.0.1',
    port,
    httpPort: port,
    httpsPort: null,
    httpsEnabled: false,
    httpsOnly: false,
    mode: 'http-only',
    endpoint: `http://127.0.0.1:${port}`,
    startedAt: now,
    updatedAt: now,
    adopted: true,
  }
  writeFileSync(runtimeFile(), JSON.stringify(payload, null, 2), 'utf-8')
}

/**
 * 拉起前先「收养」：扫描候选端口，发现活着的网关就复用它，并把运行时记录
 * 校正到该端口（2026-12-08 用户裁定「规避实例竞争，优先拉取现有实例」）。
 *
 * 为什么要它：运行时文件可能被删/过期（今天两次），但实例还活着。旧逻辑只看
 * 运行时文件 → 误判未运行 → 再起一个 → 端口 +1、两份运行时记录互相覆盖
 * （9101 事故）。收养让「已有实例」永远赢过「新建实例」。
 * 默认端口锚点来自 constants（types.ts，与后端 getPort 的 env ?? 默认同源）。
 */
export async function adoptRunningGateway(
  deps: AdoptGatewayDeps = {},
): Promise<{ endpoint: string; port: number } | null> {
  const probe =
    deps.probePort ||
    (async (port: number) => {
      try {
        const token = readProxyToken()
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(1500),
        })
        if (res.status !== 200) return false
        const health = await res.json().catch(() => null)
        if (!health || health.status !== 'ok') return false
        const remoteHome = health.runtime?.dataHome
        if (remoteHome) {
          const a = path.resolve(String(remoteHome))
          const b = path.resolve(getDataHome())
          const same = process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
          if (!same) return false
        }
        return true
      } catch {
        return false
      }
    })
  let candidates = deps.candidates
  if (!candidates) {
    const runtimePort = readProxyRuntime().port
    const envPort = Number(process.env.PROXY_PORT)
    const base = Number.isFinite(envPort) && envPort > 0 ? Math.floor(envPort) : PROXY_DEFAULT_PORT
    const tail: number[] = []
    for (let i = 1; i <= PROXY_PORT_SCAN_WINDOW; i += 1) tail.push(base + i)
    candidates = buildGatewayCandidates([runtimePort, envPort, base, ...tail])
  }
  for (const port of candidates) {
    let alive = false
    try {
      alive = await probe(port)
    } catch {
      alive = false // 探测异常（ECONNRESET 等）只代表该端口不可用，不阻断后续候选
    }
    if (!alive) continue
    const endpoint = `http://127.0.0.1:${port}`
    try {
      if (deps.writeRuntime) deps.writeRuntime(port)
      else writeAdoptedRuntime(port)
    } catch {
      /* 运行时记录写不动不影响复用 */
    }
    return { endpoint, port }
  }
  return null
}

export interface EnsureProxyResult {
  ok: boolean
  endpoint?: string
  token?: string
  detail?: string
  error?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * Ensure the khy gateway is reachable, and return the endpoint + relay token
 * Claude Code must use. Starts it DETACHED so the gateway keeps serving
 * terminal Claude Code sessions after the desktop window closes (an in-process
 * start would die with the app). Falls back to the in-process starter when the
 * detached child cannot come up (e.g. no backend root resolvable).
 */
async function ensureProxyRunningUnlocked(): Promise<EnsureProxyResult> {
  const first = await proxyStatus()
  if (first.running) {
    return { ok: true, endpoint: first.endpoint, token: readProxyToken(), detail: first.detail }
  }

  // 实例竞争防护（2026-12-08 用户裁定：优先拉取现有实例）：运行时文件被删/过期
  // 但网关还活着时先收养，绝不凭空再起一个（否则端口 +1、两份记录互相覆盖）。
  try {
    const adopted = await adoptRunningGateway()
    if (adopted) {
      return {
        ok: true,
        endpoint: adopted.endpoint,
        token: readProxyToken(),
        detail: `已复用运行中的本地网关：${adopted.endpoint}（运行时记录已校正）`,
      }
    }
  } catch {
    /* 收养失败退回正常拉起 */
  }

  const { resolveBackendServicesRoot } = await import('./agentWriters.ts')
  const root = resolveBackendServicesRoot()
  if (root) {
    try {
      const entry = path.join(root, 'gateway', 'proxyServer.js')
      // Hot-reload the key pool so endpoints added after the gateway started
      // become visible without a restart.
      const watcher = path.join(root, 'apiKeyPoolWatcher.js')
      const code = `try{require(${JSON.stringify(watcher)}).start()}catch{};require(${JSON.stringify(entry)}).start().catch((e)=>{console.error(e);process.exit(1)})`
      // 子进程输出落文件：2026-12-08 网关被看护拉起后死亡，stdio:'ignore' 让
      // 死因完全不可见（只能看到栈式 ECONNREFUSED）。下次崩溃能在这里看到栈。
      let startLog: number | 'ignore' = 'ignore'
      try {
        startLog = openSync(path.join(getDataHome(), 'gateway_start.log'), 'a')
      } catch {
        startLog = 'ignore'
      }
      const child = spawn(process.execPath, ['-e', code], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', KHY_DATA_HOME: getDataHome(), KHY_PROXY_START_LOCK_HELD: '1' },
        detached: true,
        stdio: startLog === 'ignore' ? 'ignore' : ['ignore', startLog, startLog],
        windowsHide: true
      })
      child.unref()
      for (let i = 0; i < 24; i += 1) {
        await sleep(250)
        const st = await proxyStatus()
        if (st.running) {
          return { ok: true, endpoint: st.endpoint, token: readProxyToken(), detail: st.detail }
        }
      }
    } catch {
      /* fall through to the in-process starter */
    }
  }

  const r = await startProxy({ lockHeld: true })
  if (!r.ok) return { ok: false, error: r.error || '本地网关启动失败' }
  const st = await proxyStatus()
  return st.running
    ? { ok: true, endpoint: st.endpoint, token: readProxyToken(), detail: r.detail }
    : { ok: false, error: '本地网关未就绪：端口无响应（动作: 重启网关 目标: 127.0.0.1）' }
}

// 跨进程单飞锁叶子（后端 CommonJS）：CLI 与桌面端共用同一把
// <dataHome>/proxy_start.lock。锁不可用（backend 不存在等）时 fail-soft 回旧路径，
// 但正常环境下「复检 → 收养 → 拉起」整个临界区都受锁保护。
let _proxyStartLockModule: Promise<{
  acquireProxyStartLock: (options: {
    dataHome: string
    log?: (line: string) => void
  }) => Promise<{ release: () => void }>
} | null> | null = null

function getProxyStartLockModule() {
  if (!_proxyStartLockModule) {
    _proxyStartLockModule = (async () => {
      const { resolveBackendServicesRoot } = await import('./agentWriters.ts')
      const root = resolveBackendServicesRoot()
      if (!root) return null
      const { createRequire } = await import('node:module')
      return createRequire(path.join(root, 'noop.js'))(
        path.resolve(root, '../utils/proxyStartLock.js'),
      ) as {
        acquireProxyStartLock: (options: {
          dataHome: string
          log?: (line: string) => void
        }) => Promise<{ release: () => void }>
      }
    })().catch(() => null)
  }
  return _proxyStartLockModule
}

/**
 * Ensure the khy gateway is reachable, and return the endpoint + relay token
 * Claude Code must use. Cross-process single-flight (2026-12-08 user directive):
 * every entry point (tray / slot page / watchdog) goes through this function.
 * After acquiring the shared lock we re-check, adopt an existing live instance,
 * and only spawn when none exists — concurrent CLI/desktop starts cannot race
 * into duplicate instances (9101 incident).
 */
export async function ensureProxyRunning(): Promise<EnsureProxyResult> {
  const first = await proxyStatus()
  if (first.running) {
    return { ok: true, endpoint: first.endpoint, token: readProxyToken(), detail: first.detail }
  }

  const lockModule = await getProxyStartLockModule()
  if (!lockModule) return ensureProxyRunningUnlocked()

  let lock: { release: () => void } | null = null
  try {
    lock = await lockModule.acquireProxyStartLock({
      dataHome: getDataHome(),
      log: (line) => console.log(line),
    })
  } catch (error) {
    // 等锁超时：最后再复检一次（对方可能刚完成启动），否则明确失败，不 fail-open。
    const last = await proxyStatus()
    if (last.running) {
      return { ok: true, endpoint: last.endpoint, token: readProxyToken(), detail: last.detail }
    }
    throw error
  }

  try {
    const recheck = await proxyStatus()
    if (recheck.running) {
      return { ok: true, endpoint: recheck.endpoint, token: readProxyToken(), detail: recheck.detail }
    }
    return await ensureProxyRunningUnlocked()
  } finally {
    lock?.release()
  }
}

