// khy-canary: Khy-20261102-272-E952F4T5
// 移动端远程控制（Web Remote Control）在主进程的接线层。
//
// 分工：协议/HTTP/WS/配对全在后端 `core/runtime/node/backend/src/webRemoteControl/`
// （那里不认识 Electron）；本文件只做三件事——
//   1. 按路径 require 后端模块（CH-2 服务直调，与 host 桥 aiGateway 同一手法）；
//   2. 把后端的六个动作（列工作区/列任务/读会话/发消息/中止/转达审批）落到
//      既有的 main↔host fork IPC 通道上，不新造第二条会话通路；
//   3. 把 host 的 ai.* 流事件抄一份灌给手机（consume()，在主 handleHostMessage 顶部）。
//
// 工具执行权限不在这里判定：ai.controlRequest 只是被转达，批准与否由桌面端
// 自己的审批 UI 和 host 的 desktopGate 决定，手机与桌面同时应答时以先到者为准。

import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { APP_BRAND_NAME } from '../../shared/brand.ts'

const nodeRequire = createRequire(import.meta.url)

type HostMessage = { type?: string; id?: string; [k: string]: unknown }

export type RemoteHub = {
  start: (opts?: { lanEnabled?: boolean }) => Promise<Record<string, unknown>>
  stop: () => Promise<Record<string, unknown>>
  status: () => Record<string, unknown>
  refreshQr: () => Promise<Record<string, unknown>>
  approve: (pairingId: string, role: string) => Promise<Record<string, unknown>>
  reject: (pairingId: string) => Promise<Record<string, unknown>>
  revoke: (deviceId: string) => Promise<Record<string, unknown>>
  consume: (m: HostMessage) => boolean
  failActive: (error: string) => void
  running: () => boolean
  probeBridge: (opts?: { basePort?: number }) => Promise<Record<string, unknown>>
  grantTerminalWrite: (sessionId: string | undefined, allowWrite: boolean) => boolean
  setTerminalWriteGrant: (sessionId: string | undefined, allowWrite: boolean) => boolean
}

type Deps = {
  sendToHost: (m: Record<string, unknown>) => void
  hostAlive: () => boolean
  getWorkspaceRoot: () => Promise<string>
  // 面板的事件出口：status 变化与待确认配对推给渲染进程。
  onEvent: (payload: Record<string, unknown>) => void
  logger?: (line: string) => void
  // 证书材料解析注入面：生产走 deviceLinkPaths.js，测试可替换成夹具证书结果。
  resolveTlsMaterial?: () => TlsMaterial
}

type TlsMaterial =
  | { ok: true; p12Path: string; passphrase: string; fingerprint: string }
  | { ok: false; code: string; message: string }

function normalizeFingerprint(value: unknown): string {
  return String(value || '').replace(/:/g, '').trim().toLowerCase()
}

function readTlsMaterialDirect(src: string): TlsMaterial {
  try {
    const pathsMod = nodeRequire(path.join(src, 'services', 'crossPlatform', 'ws', 'deviceLinkPaths.js'))
    const defaults = nodeRequire(path.join(src, 'constants', 'serviceDefaults.js'))
    const resolved = pathsMod.resolveDeviceLinkPaths()
    if (!resolved || resolved.ok !== true) {
      return {
        ok: false,
        code: String((resolved && resolved.code) || 'cert_missing'),
        message: String((resolved && resolved.message) || '出向链路证书不可用'),
      }
    }
    const dataDir = String(resolved.dataDir || '')
    const p12Path = path.join(dataDir, 'device-link.p12')
    const pemPath = path.join(dataDir, 'device-link-cert.pem')
    if (!fs.existsSync(p12Path)) {
      return { ok: false, code: 'cert_missing', message: `HTTPS 证书私钥文件缺失（${p12Path}）：请预置或迁移带 pin 的证书后重启` }
    }
    if (!fs.existsSync(pemPath)) {
      return { ok: false, code: 'cert_missing', message: `HTTPS 证书 PEM 缺失（${pemPath}）：请预置或迁移带 pin 的证书后重启` }
    }
    let passphrase = ''
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dataDir, 'device-link-cert-meta.json'), 'utf8'))
      passphrase = String((meta && meta.passphrase) || '')
    } catch {
      /* 下面统一报口令缺失 */
    }
    if (!passphrase) {
      return { ok: false, code: 'cert_meta_missing', message: 'HTTPS 证书口令缺失（device-link-cert-meta.json 无 passphrase）：请重新预置或迁移出向链路证书' }
    }
    const fingerprint = normalizeFingerprint(new crypto.X509Certificate(fs.readFileSync(pemPath)).fingerprint256)
    const pin = normalizeFingerprint(defaults.DEVICE_LINK_CERT_FINGERPRINT_PIN)
    if (fingerprint !== pin) {
      return {
        ok: false,
        code: 'cert_pin_mismatch',
        message: `证书指纹与内置 pin 不一致（${fingerprint} !== ${pin}）：已禁用 HTTPS，请同步两端证书后重启`,
      }
    }
    return { ok: true, p12Path, passphrase, fingerprint }
  } catch (err) {
    return {
      ok: false,
      code: 'tls_material_error',
      message: `读取设备链路 HTTPS 证书材料失败：${String((err as Error)?.message || err).slice(0, 200)}`,
    }
  }
}

// 桌面主进程取证书材料：优先 deviceLinkPaths 的共享解析（pin 校验在其中），
// 旧后端缺该导出时在同文件按同一口径直读（resolveDeviceLinkPaths + meta + pem）。
function resolveTlsMaterialFromBackend(src: string): TlsMaterial {
  try {
    const pathsMod = nodeRequire(path.join(src, 'services', 'crossPlatform', 'ws', 'deviceLinkPaths.js'))
    if (pathsMod && typeof pathsMod.resolveDeviceLinkTlsMaterial === 'function') {
      const r = pathsMod.resolveDeviceLinkTlsMaterial()
      if (r && r.ok === true && r.p12Path && r.passphrase && r.fingerprint) {
        return {
          ok: true,
          p12Path: String(r.p12Path),
          passphrase: String(r.passphrase),
          fingerprint: normalizeFingerprint(r.fingerprint),
        }
      }
      return {
        ok: false,
        code: String((r && r.code) || 'tls_material_unavailable'),
        message: String((r && r.message) || '出向链路证书材料不可用'),
      }
    }
  } catch (err) {
    return {
      ok: false,
      code: 'tls_material_error',
      message: `读取设备链路 HTTPS 证书材料失败：${String((err as Error)?.message || err).slice(0, 200)}`,
    }
  }
  return readTlsMaterialDirect(src)
}

export type DeviceLinkRemoteEventBody = {
  ownerUserId?: string | number
  sessionId?: string
  msg_id?: string
  event: Record<string, unknown>
}

/**
 * 把桌面端/手机端发起任务的审批或完成事件推给出向链路同 owner 的在线设备，
 * 由 deviceLinkWss 的 loopback admin `/remote-event` 转成 `remote:event` 帧。
 * loopback 管理口只认 per-process adminToken（从 device-link-runtime.json 读）；
 * 全部失败 fail-soft，不阻断主进程的 host 消息路由。
 */
export async function notifyDeviceLinkRemoteEvent(
  body: DeviceLinkRemoteEventBody,
  opts: {
    logger?: (line: string) => void
    src?: string
    adminConnection?: () => { adminPort: number; adminToken: string }
  } = {},
): Promise<boolean> {
  let src = opts.src
  try {
    if (!src) src = resolveBackendSrc()
    let adminPort = 0
    let adminToken = ''
    if (opts.adminConnection) {
      const conn = opts.adminConnection()
      adminPort = Number(conn?.adminPort) || 0
      adminToken = String(conn?.adminToken || '')
    } else {
      const runtimeMod = nodeRequire(path.join(src, 'utils', 'deviceLinkRuntime.js'))
      const defaults = nodeRequire(path.join(src, 'constants', 'serviceDefaults.js'))
      const conn = typeof runtimeMod.readAdminConnection === 'function' ? runtimeMod.readAdminConnection() : null
      adminPort = Number(conn?.adminPort) > 0 ? Number(conn.adminPort) : Number(defaults.DEVICE_LINK_ADMIN_PORT)
      adminToken = String(conn?.adminToken || '')
    }
    if (!adminPort || !adminToken) {
      opts.logger?.('[remote-event] 跳过推送：未读到出向链路 runtime 的 adminToken/端口（链路未启动？）')
      return false
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 2500)
    timer.unref?.()
    try {
      const res = await fetch(`http://127.0.0.1:${adminPort}/remote-event`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-khy-admin-token': adminToken,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
      if (!res.ok) {
        opts.logger?.(`[remote-event] 推送失败：HTTP ${res.status}`)
        return false
      }
      return true
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    opts.logger?.(`[remote-event] 推送失败：${String((err as Error)?.message || err).slice(0, 200)}`)
    return false
  }
}

// 后端根目录：env 优先，否则从 out/main 上溯 4 级到仓库根
// （out/main → out → khyos-desktop → apps → <repo>），与 app:brandingLinks 同一基准。
function resolveBackendSrc(): string {
  let root = process.env.KHY_OS_DIR ? path.resolve(process.env.KHY_OS_DIR) : path.resolve(__dirname)
  if (!process.env.KHY_OS_DIR) {
    let dir = root
    for (let i = 0; i < 8; i += 1) {
      if (fs.existsSync(path.join(dir, 'core', 'runtime', 'node', 'backend'))) { root = dir; break }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const src = path.join(root, 'core/runtime/node/backend/src')
  return src
}

// 局域网 IPv4 探测复用后端真源 src/cli/handlers/mobile.js 的 getLanIPv4（含虚拟网卡
// 降权排序），不在桌面端复制第二份网卡启发式。
function lanIPv4(): string {
  try {
    const src = resolveBackendSrc()
    const mobile = nodeRequire(path.join(src, 'cli', 'handlers', 'mobile.js'))
    return mobile.getLanIPv4().best || '127.0.0.1'
  } catch {
    return '127.0.0.1'
  }
}

let rpcSeq = 0
function nextId(prefix: string): string {
  rpcSeq += 1
  return `${prefix}_${Date.now().toString(36)}_${rpcSeq}`
}

// 工具结果 → 手机帧里的一段有界预览。桌面端自己的卡片给 4000/600 字，
// 手机页是纯文本流，再收紧一档；超长截断并标注，不静默吞掉尾部。
// 认不出的形状退回 JSON，仍失败就退回空串 —— 绝不为了有东西可看而编内容。
const REMOTE_PREVIEW_MAX = 300

function remoteResultPreview(result: unknown): string | undefined {
  let text: string
  if (typeof result === 'string') {
    text = result
  } else if (result && typeof result === 'object') {
    try {
      text = JSON.stringify(result)
    } catch {
      return undefined
    }
  } else if (result === undefined || result === null) {
    return undefined
  } else {
    text = String(result)
  }
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > REMOTE_PREVIEW_MAX ? `${flat.slice(0, REMOTE_PREVIEW_MAX)}…` : flat
}

export function createRemoteHub(deps: Deps): RemoteHub {
  const pending = new Map<string, (m: HostMessage) => void>()
  let server: any = null
  let lanEnabled = false
  let activeGeneration: string | null = null
  let activeGenerationSessionId = ''
  // F-10 terminal subscriptions keyed by sessionId; each subscriber belongs to
  // one phone page. Output is multiplexed per session and replayed from the
  // host's session history on subscribe.
  type TerminalSub = {
    sessionId: string
    role: string
    mode: string
    allowWrite: boolean
    onOutput: (payload: unknown) => void
    onState: (state: unknown, meta?: unknown) => void
    onEvent: (event: unknown) => void
  }
  const terminalSubs = new Map<string, Set<TerminalSub>>()
  // 审批/完成事件经出向链路推给手机：按事件身份做有界去重，避免同一 host 帧重复推送。
  const notifiedEvents = new Map<string, number>()
  const NOTIFY_DEDUPE_MAX = 512
  const NOTIFY_DEDUPE_TTL_MS = 10 * 60 * 1000

  function markNotifyOnce(key: string): boolean {
    const now = Date.now()
    if (notifiedEvents.size >= NOTIFY_DEDUPE_MAX) {
      for (const [k, at] of notifiedEvents) {
        if (now - at > NOTIFY_DEDUPE_TTL_MS) notifiedEvents.delete(k)
      }
      while (notifiedEvents.size >= NOTIFY_DEDUPE_MAX) {
        const oldest = notifiedEvents.keys().next().value
        if (oldest === undefined) break
        notifiedEvents.delete(oldest)
      }
    }
    if (notifiedEvents.has(key)) return false
    notifiedEvents.set(key, now)
    return true
  }

  function maybeNotifyDeviceLink(m: HostMessage): void {
    if (m.type !== 'ai.controlRequest' && m.type !== 'ai.result') return
    const id = String(m.id || '')
    if (!id) return
    let body: DeviceLinkRemoteEventBody | null = null
    let dedupeKey = ''
    if (m.type === 'ai.controlRequest') {
      const request = (m.request && typeof m.request === 'object' ? m.request : {}) as Record<string, unknown>
      const requestId = String(m.requestId || '')
      const tool = String(request.tool_name ?? request.toolName ?? m.tool_name ?? m.toolName ?? '').slice(0, 120)
      const sessionId = String((typeof m.sessionId === 'string' ? m.sessionId : '') || request.sessionId || '')
      dedupeKey = `control:${id}:${requestId}`
      // 只推审批定位所需的标识，不带 input / 文件内容 —— 通知面不应承载敏感载荷。
      body = {
        ownerUserId: 0,
        sessionId,
        msg_id: id,
        event: { kind: 'control_request', source: 'ai.controlRequest', requestId, tool, sessionId, at: Date.now() },
      }
    } else {
      const ok = m.ok !== false
      const sessionId = typeof m.sessionId === 'string' ? m.sessionId : ''
      dedupeKey = `result:${id}`
      body = {
        ownerUserId: 0,
        sessionId,
        msg_id: id,
        event: {
          kind: 'result',
          source: 'ai.result',
          ok,
          sessionId,
          error: ok ? undefined : String(m.error ?? '').slice(0, 200),
          at: Date.now(),
        },
      }
    }
    if (!body || !markNotifyOnce(dedupeKey)) return
    void notifyDeviceLinkRemoteEvent(body, { logger: deps.logger })
  }

  function terminalSubscribersFor(sessionId: string): TerminalSub[] {
    const out: TerminalSub[] = []
    const sid = String(sessionId || '')
    if (sid) {
      const set = terminalSubs.get(sid)
      if (set) out.push(...set)
    }
    // Sessions without an explicit session id (new tasks) fan out to all
    // subscribers so the phone's currently selected terminal still sees chunks.
    if (!sid || out.length === 0) {
      for (const set of terminalSubs.values()) out.push(...set)
    }
    return out
  }

  function emitTerminalOutput(sessionId: string, payload: unknown): void {
    const sid = String(sessionId || '')
    if (!sid) return
    for (const sub of terminalSubscribersFor(sid)) {
      try { sub.onOutput(payload) } catch { /* subscriber callback must not break host routing */ }
    }
  }

  function emitTerminalState(sessionId: string, state: string, meta: Record<string, unknown> = {}): void {
    const sid = String(sessionId || '')
    for (const sub of terminalSubscribersFor(sid)) {
      try { sub.onState(state, meta) } catch { /* ignore */ }
    }
  }

  function emitTerminalEvent(sessionId: string, event: unknown): void {
    const sid = String(sessionId || '')
    for (const sub of terminalSubscribersFor(sid)) {
      try { sub.onEvent(event) } catch { /* ignore */ }
    }
  }

  function consumeTerminalHostMessage(m: HostMessage): void {
    const type = String(m.type || '')
    if (type !== 'ai.chunk' && type !== 'ai.result' && type !== 'ai.controlRequest') return
    const msgSession = typeof m.sessionId === 'string' ? m.sessionId : ''
    const sid = msgSession || activeGenerationSessionId
    if (type === 'ai.chunk') {
      const raw = m.chunk
      const text = typeof raw === 'string' ? raw : ((raw as any)?.text ?? (raw as any)?.content ?? '')
      if (text && sid) {
        emitTerminalOutput(sid, { text: String(text), stream: 'stdout', timestamp: Date.now() })
      }
      return
    }
    if (type === 'ai.result') {
      if (!sid) return
      emitTerminalState(sid, m.ok !== false ? 'idle' : 'error', {
        ok: m.ok !== false,
        error: m.error ? String(m.error).slice(0, 200) : undefined,
        sessionId: msgSession || undefined,
      })
      return
    }
    if (type === 'ai.controlRequest' && sid) {
      const request = (m.request && typeof m.request === 'object' ? m.request : {}) as Record<string, unknown>
      emitTerminalEvent(sid, {
        kind: 'control_request',
        requestId: String(m.requestId || ''),
        tool: String(request.tool_name ?? request.toolName ?? m.tool_name ?? m.toolName ?? '').slice(0, 120),
        at: Date.now(),
      })
    }
  }

  function failActive(error: string): void {
    if (!activeGeneration) return
    activeGeneration = null
    activeGenerationSessionId = ''
    server?.broadcastStream({ kind: 'end', ok: false, text: '', error })
  }

  function askHost(type: string, fields: Record<string, unknown>, timeoutMs: number): Promise<HostMessage> {
    return new Promise((resolve) => {
      if (!deps.hostAlive()) {
        resolve({ ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` })
        return
      }
      const id = nextId('remote')
      // 仅 reject/resolve 的 RPC 超时，不 kill 任何在途任务（RUNTIME-003 合法例外：
      // 只 reject 的 Promise 超时）。到点只报告「没回音」，host 侧该跑完还跑完。
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        resolve({ ok: false, error: `${type} 无响应（${Math.round(timeoutMs / 1000)}s）：host 仍在处理，可在桌面端继续查看` })
      }, timeoutMs)
      timer.unref?.()
      pending.set(id, (m) => {
        clearTimeout(timer)
        pending.delete(id)
        resolve(m)
      })
      deps.sendToHost({ type, id, ...fields })
    })
  }

  function ensureServer() {
    if (server) return server
    const src = resolveBackendSrc()
    const mod = nodeRequire(path.join(src, 'webRemoteControl', 'index.js'))
    const { REMOTE_DEFAULT_PORT, REMOTE_TLS_DEFAULT_PORT } = nodeRequire(path.join(src, 'constants', 'serviceDefaults.js'))
    // HTTPS /r 复用出向链路的 pinned 自签证书（手机 App 内置同一 sha256 pin）。
    // 材料缺失 / 指纹不符 / 口令读不到时禁用 TLS，只保留 HTTP 9413，原因进 status。
    const material = deps.resolveTlsMaterial ? deps.resolveTlsMaterial() : resolveTlsMaterialFromBackend(src)
    const tls = material.ok
      ? {
          p12Path: material.p12Path,
          passphrase: material.passphrase,
          fingerprint: material.fingerprint,
          tlsPort: REMOTE_TLS_DEFAULT_PORT,
        }
      : null
    const tlsUnavailableReason = material.ok ? null : `${material.code}: ${material.message}`
    server = mod.createRemoteControl({
      port: REMOTE_DEFAULT_PORT,
      tls,
      tlsPort: REMOTE_TLS_DEFAULT_PORT,
      tlsUnavailableReason,
      isLanEnabled: () => lanEnabled,
      logger: {
        info: (line: string) => deps.logger?.(line),
        warn: (line: string) => deps.logger?.(line),
      },
      onStatus: (s: Record<string, unknown>) => deps.onEvent({ kind: 'status', ...s }),
      onPairRequest: (r: Record<string, unknown>) => deps.onEvent({ kind: 'pairRequest', ...r }),
      capabilities: {
        async listWorkspaces() {
          const root = await deps.getWorkspaceRoot()
          return [{ path: root, name: path.basename(root) }]
        },
        async listTasks() {
          const r = await askHost('session.list', { limit: 50 }, 15000)
          if (!r.ok) return []
          return (r.sessions as unknown[]) || []
        },
        async loadSession({ sessionId }: { sessionId: string }) {
          return askHost('session.messages', { sessionId }, 30000)
        },
        async sendMessage({ sessionId, text }: { sessionId?: string; text: string }) {
          if (activeGeneration) {
            const error = new Error('当前已有远程请求正在处理：请等待结束后重试') as Error & { code?: string }
            error.code = 'request_busy'
            throw error
          }
          if (!deps.hostAlive()) throw new Error(`host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试`)
          const id = nextId('remote_gen')
          // Claim ownership before awaiting workspace resolution so concurrent
          // phone sends cannot both enter the host bridge.
          activeGeneration = id
          // sessionId 必须透传：手机选的是哪条任务，这一轮就得续在哪条 .khy/sessions
          // 链上；丢掉它会在桌面侧另开一条新会话，手机与电脑各看各的。
          const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
          activeGenerationSessionId = sid
          try {
            const cwd = await deps.getWorkspaceRoot()
            if (activeGeneration !== id) {
              return { ok: false, code: 'host_exit', error: 'host 进程已退出：请重试' }
            }
            if (!deps.hostAlive()) throw new Error(`host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试`)
            deps.sendToHost({
              type: 'ai.generate',
              id,
              prompt: text,
              options: { cwd, ...(sid ? { sessionId: sid } : {}) },
            })
            return { ok: true, generationId: id }
          } catch (error) {
            if (activeGeneration === id) {
              activeGeneration = null
              activeGenerationSessionId = ''
            }
            throw error
          }
        },
        async abort() {
          const id = activeGeneration
          if (!id) return { ok: false, error: '当前没有在途任务：无需中止' }
          deps.sendToHost({ type: 'ai.abort', id })
          if (activeGeneration === id) {
            activeGeneration = null
            activeGenerationSessionId = ''
          }
          return { ok: true }
        },
        // ── F-10 terminal / session event stream ──────────────────────
        async subscribeSession(args: {
          sessionId: string
          role?: string
          mode?: string
          allowWrite?: boolean
          onOutput?: (payload: unknown) => void
          onState?: (state: unknown, meta?: unknown) => void
          onEvent?: (event: unknown) => void
        }) {
          const sid = String(args?.sessionId || '').trim()
          if (!sid) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 sessionId：请选择要查看的会话' }
          const sub: TerminalSub = {
            sessionId: sid,
            role: String(args?.role || 'viewer'),
            mode: args?.mode === 'write' && args?.allowWrite === true ? 'write' : 'readonly',
            allowWrite: args?.allowWrite === true,
            onOutput: typeof args?.onOutput === 'function' ? args.onOutput : () => {},
            onState: typeof args?.onState === 'function' ? args.onState : () => {},
            onEvent: typeof args?.onEvent === 'function' ? args.onEvent : () => {},
          }
          let set = terminalSubs.get(sid)
          if (!set) {
            set = new Set<TerminalSub>()
            terminalSubs.set(sid, set)
          }
          set.add(sub)
          const backlog: unknown[] = []
          try {
            const r = await askHost('session.messages', { sessionId: sid }, 15000)
            const record = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
            const messages = Array.isArray(record.messages) ? record.messages : []
            for (const item of messages.slice(-100)) {
              if (!item || typeof item !== 'object') continue
              const m = item as Record<string, unknown>
              const content = m.content ?? m.text ?? ''
              if (typeof content === 'string' && content.trim()) {
                backlog.push({ text: content, stream: m.role === 'assistant' ? 'stdout' : m.role === 'user' ? 'stdin' : 'system', timestamp: Number(m.timestamp) || Date.now() })
              } else if (Array.isArray(content)) {
                for (const part of content) {
                  if (part && typeof part === 'object' && typeof (part as any).text === 'string' && String((part as any).text).trim()) {
                    backlog.push({ text: String((part as any).text), stream: 'stdout', timestamp: Date.now() })
                  }
                }
              }
            }
          } catch {
            /* history unavailable; live stream still works */
          }
          const cleanup = (): void => {
            const current = terminalSubs.get(sid)
            if (!current) return
            current.delete(sub)
            if (current.size === 0) terminalSubs.delete(sid)
          }
          return {
            ok: true,
            mode: sub.mode,
            state: 'active',
            backlog,
            unsubscribe: cleanup,
          }
        },
        async unsubscribeSession(args: { sessionId: string }) {
          const sid = String(args?.sessionId || '').trim()
          if (sid && terminalSubs.has(sid)) {
            // Keep callbacks safe: mark subscribers stale by clearing the set.
            terminalSubs.delete(sid)
          }
          return { ok: true }
        },
        async sessionInput(args: { sessionId: string; text: string }) {
          const sid = String(args?.sessionId || '').trim()
          const text = String(args?.text || '')
          if (!sid) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 sessionId：请选择要操作的会话' }
          if (!text) return { ok: false, code: 'VALIDATION_ERROR', message: '输入为空：请先输入命令内容' }
          if (activeGeneration) return { ok: false, code: 'request_busy', message: '当前已有远程请求正在处理：请等待结束后重试' }
          if (!deps.hostAlive()) return { ok: false, code: 'DESKTOP_DISCONNECTED', message: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
          const id = nextId('remote_term')
          activeGeneration = id
          activeGenerationSessionId = sid
          try {
            const cwd = await deps.getWorkspaceRoot()
            deps.sendToHost({ type: 'ai.generate', id, prompt: text, options: { cwd, sessionId: sid } })
            return { ok: true, generationId: id }
          } catch (error) {
            if (activeGeneration === id) {
              activeGeneration = null
              activeGenerationSessionId = ''
            }
            return { ok: false, code: 'HOST_UNAVAILABLE', message: String((error as Error)?.message || error).slice(0, 200) }
          }
        },
        async sessionInterrupt(args: { sessionId: string }) {
          const sid = String(args?.sessionId || '').trim()
          if (!sid) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 sessionId：请选择要中断的会话' }
          const id = activeGeneration
          if (!id) return { ok: false, code: 'INVALID_STATE', message: '当前没有在途任务：无需中断' }
          deps.sendToHost({ type: 'ai.abort', id })
          if (activeGeneration === id) {
            activeGeneration = null
            activeGenerationSessionId = ''
          }
          return { ok: true, interrupted: true }
        },
        async respondControl({ requestId, response }: { requestId: string; response: unknown }) {
          deps.sendToHost({ type: 'ai.controlResponse', id: nextId('remote_ctl'), requestId, response })
          return { ok: true }
        },
        async gateState() {
          const r = await askHost('desktopGate.get', {}, 8000)
          return r.gate ?? null
        },
      },
    })
    return server
  }

  return {
    async start(opts) {
      if (typeof opts?.lanEnabled === 'boolean') lanEnabled = opts.lanEnabled
      if (server && server.getStatus().status !== 'idle') {
        await server.stop()
      }
      const s = ensureServer()
      try {
        return await s.start()
      } catch (err) {
        throw new Error(String((err as Error).message || err))
      }
    },
    async stop() {
      if (!server) return { ok: true }
      await server.stop()
      return { ok: true }
    },
    status() {
      if (!server) {
        return { status: 'idle', detail: '等待连接。', lanEnabled, devices: [], pending: [] }
      }
      return { ...server.getStatus(), lanEnabled }
    },
    async refreshQr() {
      if (!server) throw new Error('远程控制未开启：请先点「开启」再生成二维码')
      return server.refreshQr()
    },
    async approve(pairingId, role) {
      if (!server) throw new Error('远程控制未开启：没有待确认的配对')
      return server.approvePairing(pairingId, role)
    },
    async reject(pairingId) {
      if (!server) return { ok: false }
      return server.rejectPairing(pairingId)
    },
    async revoke(deviceId) {
      if (!server) return { ok: false }
      return server.revokeDevice(deviceId)
    },
    // 控制对象 = 后端 CLI 会话：bridge 服务器活在 CLI 进程里，桌面端既不代它启动，
    // 也拿不到它打印的 PIN —— 探测到就出地址二维码，探测不到就如实说。
    async probeBridge(opts?: { basePort?: number }) {
      // 两处都要带 ?.：守卫句已经用 opts?.basePort 判过 > 0，右侧再写 opts.basePort
      // 在 strict 下是 TS18048（'opts' is possibly 'undefined'）—— 运行时因守卫
      // 不可达，但类型门会红。
      let base = Number(opts?.basePort) > 0 ? Math.floor(Number(opts?.basePort)) : 0
      if (!base) {
        try {
          const src = resolveBackendSrc()
          base = nodeRequire(path.join(src, 'constants', 'serviceDefaults.js')).BRIDGE_DEFAULT_PORT
        } catch (err) {
          return { found: false, error: `未读取到 bridge 默认端口：${String((err as Error).message || err)}` }
        }
      }
      for (let i = 0; i <= 3; i += 1) {
        const port = base + i
        try {
          const ctrl = new AbortController()
          const timer = setTimeout(() => ctrl.abort(), 1200)
          timer.unref?.()
          // 只认 bridge 自己的 /health：端口段里常坐着别的 200 页面（实测本机 9223
          // 是某应用的 WebView devtools 页），按「有 HTTP 响应就算命中」会把二维码
          // 指到毫不相干的端口上，扫码后必然连不上。
          const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal })
          clearTimeout(timer)
          if (res.ok) {
            const body = (await res.json().catch(() => null)) as { status?: unknown; clients?: unknown } | null
            if (body && body.status === 'ok' && typeof body.clients === 'number') {
              return { found: true, port, url: `http://${lanIPv4()}:${port}` }
            }
          }
        } catch {
          /* 该端口没在监听，试下一个 */
        }
      }
      return {
        found: false,
        port: base,
        error: `未发现运行中的 CLI 会话（探测端口 ${base}-${base + 3}）：请先在终端执行 khy bridge start 后重新探测`,
      }
    },
    failActive,
    running() {
      return Boolean(server && server.getStatus().status !== 'idle')
    },
    // 主 handleHostMessage 顶部的抄送口：先结算自己发的 RPC（id 前缀 remote_），
    // 再把远程控制发起的生成事件转给手机。
    consume(m) {
      if (!m?.id) return false
      consumeTerminalHostMessage(m)
      const waiter = pending.get(String(m.id))
      if (waiter) {
        waiter(m)
        maybeNotifyDeviceLink(m)
        return true
      }
      // 推送钩子在 remote_gen 守卫外：桌面端自己发起的任务（id 非 remote_gen）也要推审批/完成。
      maybeNotifyDeviceLink(m)
      if (!server || !String(m.id).startsWith('remote_gen')) return false
      const generationId = String(m.id)
      if (activeGeneration !== generationId) return false
      if (m.type === 'ai.chunk') {
        const raw = m.chunk
        const text = typeof raw === 'string' ? raw : ((raw as any)?.text ?? (raw as any)?.content ?? '')
        server.broadcastStream({ kind: 'chunk', text: String(text ?? '') })
        return false // 不吞：桌面端窗口同样要看流
      }
      if (m.type === 'ai.toolCall') {
        server.broadcastStream({ kind: 'tool_call', tool: String(m.tool || '') })
        return false
      }
      if (m.type === 'ai.toolResult') {
        // 手机端此前只拿得到 {tool, ok}，而 ok 还是手机页唯一没消费的字段 ——
        // 失败与成功在手机上长得一模一样（[DESIGN-ARCH-225] G6）。这里补上
        // 成败、耗时与一段有界的结果预览。
        //
        // 刻意**不**下发 input / diff.rows / affectedFiles：手机页是纯文本流，
        // 红绿 diff 在它上面没有对应形态，而 diff.rows 动辄上千行、input 可能
        // 带整份文件内容 —— 那会把一条 WS 帧撑爆，也会把本该留在桌面端的
        // 细节推到手机上。要详情请用桌面端。
        server.broadcastStream({
          kind: 'tool_result',
          tool: String(m.tool || ''),
          ok: m.ok !== false,
          elapsed: Number.isFinite(m.elapsed as number) ? Number(m.elapsed) : undefined,
          preview: remoteResultPreview(m.result),
        })
        return false
      }
      if (m.type === 'ai.controlRequest') {
        server.broadcastControl({ requestId: String(m.requestId || ''), request: m.request })
        return false
      }
      if (m.type === 'ai.result') {
        const endedSession = typeof m.sessionId === 'string' ? m.sessionId : activeGenerationSessionId
        activeGeneration = null
        activeGenerationSessionId = ''
        server.broadcastStream({
          kind: 'end',
          ok: m.ok !== false,
          text: typeof m.text === 'string' ? m.text : '',
          error: typeof m.error === 'string' ? m.error : undefined,
          // 手机首次发消息时还没有会话 id（新任务由 host 铸），靠这一帧认领，
          // 否则它下一条消息又落回「无 sessionId → 再开一条新会话」。
          sessionId: typeof m.sessionId === 'string' ? m.sessionId : (endedSession || undefined),
        })
        return false
      }
      return false
    },
    grantTerminalWrite(sessionId, allowWrite) {
      if (!server || typeof server.grantTerminalWrite !== 'function') return false
      try {
        server.grantTerminalWrite(sessionId || undefined, allowWrite === true)
        return true
      } catch {
        return false
      }
    },
    setTerminalWriteGrant(sessionId, allowWrite) {
      if (!server || typeof server.grantTerminalWrite !== 'function') return false
      try {
        server.grantTerminalWrite(sessionId || undefined, allowWrite === true)
        return true
      } catch {
        return false
      }
    },
  }
}
