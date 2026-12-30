// 电脑端配对二维码弹窗的后端准备：启动/复用设备出向链路、向 admin 申请
// 一次性票据、按 `khy mobile app` 同一份 buildPairingPayload 生成载荷与 PNG。
//
// 只在本机主进程里跑：票据只在内存与二维码图像里出现，不写日志、不回传渲染层。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const nodeRequire = createRequire(import.meta.url)

export type PairingQrResult =
  | {
      ok: true
      payload: string
      dataUrl: string
      apiBaseUrl: string
      wssPort: number
      ticketAttached: boolean
      expiresAt: number | null
      ttlMs: number
      hostStarted: boolean
    }
  | {
      ok: false
      code: string
      message: string
      guidance: string
    }

export type GeneratePairingQrInput = {
  src?: string
  env?: NodeJS.ProcessEnv
  logger?: (line: string) => void
}

let ownedHostModule: Record<string, unknown> | null = null

function backendRequire(src: string): NodeRequire {
  // Anchor resolution at the backend src directory so `./utils/...` and the
  // backend's own node_modules (qrcode) both resolve without a second copy.
  return createRequire(path.join(src, '__khy_pairing_qr__.js'))
}

export function resolveDesktopBackendSrc(env: NodeJS.ProcessEnv = process.env): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  let root = env.KHY_OS_DIR ? path.resolve(env.KHY_OS_DIR) : path.resolve(here)
  if (!env.KHY_OS_DIR) {
    let dir = root
    for (let i = 0; i < 8; i += 1) {
      if (fs.existsSync(path.join(dir, 'core', 'runtime', 'node', 'backend'))) { root = dir; break }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const src = path.join(root, 'core/runtime/node/backend/src')
  if (!fs.existsSync(path.join(src, 'utils', 'deviceLinkRuntime.js'))) {
    throw new Error(
      `未找到设备链路 runtime 模块（${path.join(src, 'utils', 'deviceLinkRuntime.js')}）：请设置 KHY_OS_DIR 指向 khy-os 仓库根`,
    )
  }
  return src
}

export function resolveDesktopMobileHandler(src: string, env: NodeJS.ProcessEnv = process.env): string {
  const repoRoot = env.KHY_OS_DIR
    ? path.resolve(env.KHY_OS_DIR)
    : path.resolve(src, '..', '..', '..', '..', '..')
  const moved = path.join(repoRoot, 'terminal', 'src', 'cli', 'handlers', 'mobile.js')
  if (fs.existsSync(moved)) return moved
  return path.join(src, 'cli', 'handlers', 'mobile.js')
}

export function isPairingQrPopupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.KHY_PAIRING_QR_POPUP || '').trim()
  if (!raw) return true
  return !/^(?:0|false|off|no)$/i.test(raw)
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderPairingQrHtml(result: PairingQrResult): string {
  const body = result.ok
    ? `<div class="qr"><img src="${escapeHtml(result.dataUrl)}" alt="配对二维码" width="320" height="320"></div>
       <div class="meta">后端：${escapeHtml(result.apiBaseUrl)} · WSS 端口：${escapeHtml(result.wssPort)}</div>
       <div class="badge ${result.ticketAttached ? 'ok' : 'warn'}">${
         result.ticketAttached
           ? `已附带一次性登记票据${result.ttlMs > 0 ? `（${Math.round(result.ttlMs / 1000)}s 内有效）` : ''}：扫码后自动登记设备`
           : '本次未取得一次性票据：扫码后可先保存基础配对信息'
       }</div>`
    : `<div class="error"><div class="err-title">无法生成配对二维码</div>
         <div>${escapeHtml(result.message)}</div>
         <div class="guidance">${escapeHtml(result.guidance)}</div>
       </div>`
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Khy OS · 扫码配对电脑</title>
<style>
  html, body { margin: 0; height: 100%; background: #101218; color: #e8eaf0; font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; }
  body { display: flex; align-items: center; justify-content: center; }
  .card { width: 360px; padding: 24px 24px 20px; border: 1px solid #2a2f3a; border-radius: 18px; background: #181b23; text-align: center; box-sizing: border-box; }
  .kicker { font-size: 12px; letter-spacing: 0.14em; color: #9aa3b2; margin-bottom: 6px; }
  h1 { font-size: 20px; margin: 0 0 8px; font-weight: 650; }
  .hint { color: #aab2c0; font-size: 13px; line-height: 1.55; margin: 0 0 14px; }
  .qr { background: #fff; border-radius: 14px; padding: 10px; display: inline-flex; }
  .qr img { display: block; border-radius: 6px; }
  .meta { margin-top: 12px; font-size: 12px; color: #9aa3b2; word-break: break-all; }
  .badge { margin-top: 8px; padding: 8px 10px; border-radius: 10px; font-size: 12px; line-height: 1.45; }
  .badge.ok { background: #163326; color: #9ce8c1; }
  .badge.warn { background: #342a12; color: #f0cf86; }
  .error { margin: 16px 0 8px; padding: 14px; border-radius: 12px; background: #34191c; color: #ffc6c9; text-align: left; font-size: 13px; line-height: 1.6; word-break: break-word; }
  .err-title { font-weight: 600; margin-bottom: 6px; }
  .guidance { margin-top: 8px; color: #f0d7d9; }
  button { margin-top: 16px; padding: 9px 22px; border-radius: 9px; border: 1px solid #3a4150; background: #222734; color: #e8eaf0; font-size: 13px; cursor: pointer; }
  button:hover { background: #2b3140; }
</style>
</head>
<body>
  <div class="card">
    <div class="kicker">KHY-OS · 扫码配对</div>
    <h1>用手机扫描此二维码</h1>
    <p class="hint">手机端打开「设置 → 跨端互联 → 扫码配对电脑」；电脑检测到无线调试设备且扫码页打开时会同步弹出本窗口。</p>
    ${body}
    <button onclick="window.close()">关闭</button>
  </div>
</body>
</html>`
}

export function resolvePairingAdbExecutable(src: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.KHY_PAIRING_QR_ADB || '').trim()
  if (explicit) return explicit
  let resolved = process.platform === 'win32' ? 'adb.exe' : 'adb'
  try {
    const cfg = backendRequire(src)('./services/domain/network/phone/phoneBridgeConfig.js')
    if (cfg && typeof cfg.resolveAdbExecutableProbed === 'function') {
      resolved = cfg.resolveAdbExecutableProbed(env, { hasExecutable: fs.existsSync })
    }
  } catch {
    /* fall through to portable candidates / bare name */
  }
  if (path.isAbsolute(resolved) && fs.existsSync(resolved)) return resolved
  const inherited = String(env.KHY_PHONE_BRIDGE_ADB || '').trim()
  if (inherited) return inherited
  // 便携部署树里 Android 工具链与仓库同挂在 <portableRoot>/2-tools/ 下；从
  // 仓库根相对推导，不写死盘符。只有带多段路径的结果才算命中（裸名交给 PATH）。
  const repoRoot = env.KHY_OS_DIR ? path.resolve(env.KHY_OS_DIR) : path.resolve(src, '..', '..', '..', '..', '..')
  const portableRoot = path.resolve(repoRoot, '..', '..')
  if (fs.existsSync(path.join(repoRoot, '.portable'))) {
    const candidates = [
      path.join(portableRoot, '2-tools', 'android-toolchain', 'android-sdk', 'platform-tools'),
      path.join(portableRoot, '2-tools', 'Tools', 'platform-tools'),
    ]
    for (const dir of candidates) {
      for (const name of process.platform === 'win32' ? ['adb.exe', 'adb'] : ['adb', 'adb.exe']) {
        const candidate = path.join(dir, name)
        if (fs.existsSync(candidate)) return candidate
      }
    }
  }
  return resolved
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function probeAdminRuntime(runtime: Record<string, unknown>, timeoutMs = 900): Promise<boolean> {
  const port = Number(runtime.adminPort)
  const token = String(runtime.adminToken || '')
  if (!Number.isFinite(port) || port <= 0 || !token) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/cert',
      method: 'GET',
      timeout: timeoutMs,
      headers: { 'x-khy-admin-token': token },
    }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { raw += String(chunk) })
      res.on('end', () => {
        if (res.statusCode !== 200) return finish(false)
        try {
          const parsed = JSON.parse(raw) as { ok?: unknown }
          finish(parsed.ok === true)
        } catch {
          finish(false)
        }
      })
    })
    req.once('timeout', () => {
      req.destroy()
      finish(false)
    })
    req.once('error', () => finish(false))
    req.end()
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

export function stopOwnedDeviceLinkHost(): void {
  const mod = ownedHostModule
  ownedHostModule = null
  if (!mod || typeof mod.stopDeviceLinkHost !== 'function') return
  try {
    mod.stopDeviceLinkHost()
  } catch {
    /* best effort on quit */
  }
}

async function ensureDeviceLinkHost(
  src: string,
  env: NodeJS.ProcessEnv,
  logger: (line: string) => void,
): Promise<{ _req: NodeRequire; hostStarted: boolean; runtime: Record<string, unknown> | null }> {
  const req = backendRequire(src)
  const runtimeMod = req('./utils/deviceLinkRuntime.js')
  const hostMod = req('./services/crossPlatform/ws/deviceLinkHost.js') as Record<string, any>

  let host: Record<string, any> | null =
    typeof hostMod.getDeviceLinkHost === 'function' ? hostMod.getDeviceLinkHost() : null
  let hostStarted = false
  if (!host) {
    const runtime = runtimeMod.readDeviceLinkRuntime()
    const externalAlive = Boolean(
      runtime &&
        Number(runtime.pid) > 0 &&
        isProcessAlive(Number(runtime.pid)) &&
        runtime.adminPort &&
        runtime.adminToken &&
        await probeAdminRuntime(runtime),
    )
    if (externalAlive) {
      logger(`[pairing-qr] 复用已在运行的设备链路进程（pid=${runtime.pid}）`)
      return { _req: req, hostStarted: false, runtime }
    }
    try {
      host = hostMod.startDeviceLinkHost({ viewerServer: true, env, warn: logger })
    } catch (err) {
      const msg = String((err as Error)?.message || err)
      logger(`[pairing-qr] 设备链路启动失败：${msg}`)
      throw Object.assign(new Error(msg), { code: 'host_start_failed', guidance: '' })
    }
    if (host && host.ok === false) {
      const err = new Error(String(host.message || '设备链路启动失败'))
      ;(err as Error & { code?: string; guidance?: string }).code = String(host.code || 'host_start_failed')
      ;(err as Error & { code?: string; guidance?: string }).guidance = String(host.guidance || '')
      throw err
    }
    ownedHostModule = hostMod
    hostStarted = true
    if (host && host.ready && typeof host.ready.then === 'function') {
      await Promise.race([
        host.ready.catch(() => null),
        delay(5000),
      ])
    }
    if (host && host.ok === false) {
      const err = new Error(String(host.message || '设备链路 WSS 未监听'))
      ;(err as Error & { code?: string; guidance?: string }).code = String(host.code || 'wss_bind_failed')
      ;(err as Error & { code?: string; guidance?: string }).guidance = String(host.guidance || '')
      throw err
    }
    logger(`[pairing-qr] 已在本进程启动设备链路（wss=${host?.actualPorts?.wssPort || 'pending'}）`)
  }
  let runtime: Record<string, any> | null = runtimeMod.readDeviceLinkRuntime()
  if (!runtime) {
    await delay(50)
    runtime = runtimeMod.readDeviceLinkRuntime()
  }
  if ((!runtime || !runtime.fingerprint || !runtime.wssPort) && host && typeof host.getState === 'function') {
    try {
      const state = host.getState() || {}
      runtime = {
        ...(runtime || {}),
        fingerprint: runtime?.fingerprint || state.fingerprint || host?.paths?.fingerprint || '',
        wssPort: runtime?.wssPort || state.wssPort || host?.actualPorts?.wssPort || 0,
      }
    } catch {
      /* runtime snapshot is best effort */
    }
  }
  return { _req: req, hostStarted, runtime }
}

/**
 * 生成电脑端配对二维码。所有失败都收敛成 {ok:false, code, message, guidance}
 * 供弹窗如实展示；调用方不需要再 try/catch。
 */
export async function generateDesktopPairingQr(input: GeneratePairingQrInput = {}): Promise<PairingQrResult> {
  const env = input.env || process.env
  const logger = input.logger || (() => {})
  try {
    const src = input.src || resolveDesktopBackendSrc(env)
    const req = backendRequire(src)
    const mobile = req(resolveDesktopMobileHandler(src, env))
    const lanOverride = String(env.KHY_PAIRING_QR_LAN_IP || '').trim()
    const lanIp = lanOverride || String(mobile.getLanIPv4?.().best || '').trim()
    if (!lanIp) {
      return {
        ok: false,
        code: 'no_lan_ip',
        message: '未检测到局域网 IPv4 地址，无法生成可供手机访问的配对二维码',
        guidance: '请确认电脑已连接 Wi-Fi 或有线局域网，然后在电脑端重试（手机扫码页保持打开会自动重新弹出）',
      }
    }

    let host;
    try {
      host = await ensureDeviceLinkHost(src, env, logger)
    } catch (err) {
      const e = err as Error & { code?: string; guidance?: string }
      return {
        ok: false,
        code: String(e.code || 'host_start_failed'),
        message: e.message || '设备链路启动失败，无法生成带票据的配对二维码',
        guidance: e.guidance || '请检查电脑端设备链路证书是否可用（必要时运行 khy doctor 或重新生成证书）后重试',
      }
    }

    const runtime = host.runtime || {}
    const fingerprint = String(runtime.fingerprint || '').replace(/:/g, '').trim().toLowerCase()
    const wssPort = Number(runtime.wssPort)
    if (!fingerprint || !Number.isFinite(wssPort) || wssPort <= 0) {
      return {
        ok: false,
        code: 'host_not_ready',
        message: '设备链路尚未写出证书指纹或 WSS 端口，无法生成配对二维码',
        guidance: '请稍等一两秒后重新打开手机扫码页；若仍失败请检查电脑端设备链路服务日志',
      }
    }

    const extras: Record<string, unknown> = {
      certFingerprint: fingerprint,
      wssPort,
    }
    let ticketInfo: { ticket?: string; expiresAt?: number; ttlMs?: number } | null = null
    try {
      ticketInfo = await mobile.requestPairingTicket({ timeoutMs: 1800, env })
    } catch {
      ticketInfo = null
    }
    if (ticketInfo && ticketInfo.ticket) extras.enrollTicket = ticketInfo.ticket
    try {
      const relayHost = req('./services/crossPlatform/relay/relayHost.js')
      if (relayHost && typeof relayHost.relayPairingExtras === 'function') {
        Object.assign(extras, relayHost.relayPairingExtras(env))
      }
    } catch {
      /* relay is optional; direct WSS remains valid */
    }

    let backendPort = Number(env.KHY_PAIRING_QR_BACKEND_PORT) || 0
    if (!backendPort) {
      try {
        const resolved = mobile.resolveBackendPort()
        backendPort = Number(resolved?.port) || 0
      } catch {
        backendPort = 0
      }
    }
    if (!backendPort) {
      return {
        ok: false,
        code: 'backend_port_missing',
        message: '未能解析电脑端后端 HTTP 端口，无法生成配对载荷',
        guidance: '请先启动电脑后端或设置 KHY_PAIRING_QR_BACKEND_PORT 后重试',
      }
    }

    const built = mobile.buildPairingPayload(lanIp, backendPort, extras) as {
      payload: string
      apiBaseUrl: string
    }
    let qrcode: { toDataURL: (text: string, opts: Record<string, unknown>) => Promise<string> }
    try {
      qrcode = req('qrcode')
    } catch {
      return {
        ok: false,
        code: 'qr_dependency_missing',
        message: '二维码生成依赖 qrcode 缺失，无法绘制二维码',
        guidance: '请在仓库根目录执行依赖装配后重启电脑端（本仓库自带 qrcode 依赖，通常重启即可恢复）',
      }
    }
    const dataUrl = await qrcode.toDataURL(built.payload, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 360,
    })
    return {
      ok: true,
      payload: built.payload,
      dataUrl,
      apiBaseUrl: built.apiBaseUrl,
      wssPort,
      ticketAttached: Boolean(ticketInfo && ticketInfo.ticket),
      expiresAt: Number.isFinite(Number(ticketInfo?.expiresAt)) ? Number(ticketInfo?.expiresAt) : null,
      ttlMs: Number.isFinite(Number(ticketInfo?.ttlMs)) ? Number(ticketInfo?.ttlMs) : 0,
      hostStarted: host.hostStarted,
    }
  } catch (err) {
    const e = err as Error & { code?: string; guidance?: string }
    logger(`[pairing-qr] 生成配对二维码失败：${String(e?.message || err).slice(0, 200)}`)
    return {
      ok: false,
      code: String(e?.code || 'qr_generate_failed'),
      message: e?.message || String(err),
      guidance: e?.guidance || '请检查电脑端设备链路状态后重新打开手机扫码页重试',
    }
  }
}
