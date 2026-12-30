// 手机扫码页 → 电脑端配对二维码同步：ADB 无线设备探测 + 扫码页状态轮询。
//
// 手机扫码页打开时把状态写进 App 本机 HttpBridge 的 /pair/scan-state（只含
// open 布尔，不含票据/令牌）。无线调试连上后 PC 用 `adb -s <无线序列号>
// forward tcp:0 tcp:8896` 把该 loopback 口转到本机临时端口轮询；不用局域网
// UDP，所以 Windows 防火墙挡入站时也能工作。失败一律 fail-soft 并重试。
import { execFile } from 'node:child_process'
import http from 'node:http'

export type AdbRunResult = {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  error?: string
}

export type ScanStateResult = {
  ok: boolean
  open?: boolean
  code?: string
}

export type PairingScanWatcherOptions = {
  adbPath: string
  httpPort: number
  serial?: string
  runCommand?: (args: string[], timeoutMs: number) => Promise<AdbRunResult>
  fetchState?: (port: number, timeoutMs: number) => Promise<ScanStateResult>
  onOpen: (serial: string) => void | Promise<void>
  onClose?: () => void
  logger?: (line: string) => void
  devicePollMs?: number
  statePollMs?: number
  closeHoldPolls?: number
}

const DEFAULT_DEVICE_POLL_MS = 1500
const DEFAULT_STATE_POLL_MS = 300
const DEFAULT_CLOSE_HOLD_POLLS = 2
const ADB_TIMEOUT_MS = 2500
const STATE_TIMEOUT_MS = 1500

const WIRELESS_IP_SERIAL = /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/
const WIRELESS_MDNS_SUFFIX = '_adb-tls-connect._tcp'
const DEVICE_LINE = /^(.+?)\s+(device|offline|unauthorized|no permissions|recovery|sideload|bootloader)\b/

export function isWirelessAdbSerial(serial: string): boolean {
  const s = String(serial || '').trim()
  return WIRELESS_IP_SERIAL.test(s) || s.includes(WIRELESS_MDNS_SUFFIX)
}

/** 从 `adb devices` 输出里只挑 state=device 的无线设备（IP:port 或 mDNS 连接实例）。 */
export function parseWirelessAdbSerials(output: string): string[] {
  const seen = new Set<string>()
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue
    const match = line.match(DEVICE_LINE)
    if (!match || match[2] !== 'device') continue
    const serial = match[1].trim()
    if (isWirelessAdbSerial(serial)) seen.add(serial)
  }
  return Array.from(seen)
}

export function parseForwardPort(output: string): number | null {
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^\d+$/.test(line)) continue
    const port = Number(line)
    if (port > 0 && port <= 65535) return port
    return null
  }
  return null
}

function runAdb(adbPath: string, args: string[], timeoutMs: number): Promise<AdbRunResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        adbPath,
        args,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean }
            resolve({
              ok: false,
              code: typeof err.code === 'number' ? err.code : null,
              stdout: String(stdout || ''),
              stderr: String(stderr || ''),
              error: err.killed ? 'timeout' : String(err.code || err.message || 'spawn_failed'),
            })
            return
          }
          resolve({ ok: true, code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
        },
      )
    } catch (err) {
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: '',
        error: String((err as Error)?.message || err),
      })
    }
  })
}

/** 轮询手机桥的 /pair/scan-state；health 和业务错误用 ok/code 区分。 */
export function fetchPairingScanState(port: number, timeoutMs: number): Promise<ScanStateResult> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: ScanStateResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let req: http.ClientRequest
    try {
      req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/pair/scan-state',
          method: 'GET',
          agent: false,
          timeout: timeoutMs,
          headers: { accept: 'application/json' },
        },
        (res) => {
          let raw = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => {
            raw += chunk
          })
          res.on('end', () => {
            if (res.statusCode !== 200) {
              finish({ ok: false, code: `http_${res.statusCode || 0}` })
              return
            }
            try {
              const parsed = JSON.parse(raw) as { ok?: unknown; open?: unknown }
              if (!parsed || parsed.ok !== true) {
                finish({ ok: false, code: 'bad_response' })
                return
              }
              finish({ ok: true, open: parsed.open === true })
            } catch {
              finish({ ok: false, code: 'bad_json' })
            }
          })
        },
      )
    } catch (err) {
      finish({ ok: false, code: String((err as Error)?.message || 'request_failed') })
      return
    }
    req.on('timeout', () => {
      try {
        req.destroy()
      } catch {
        /* already gone */
      }
      finish({ ok: false, code: 'timeout' })
    })
    req.on('error', (err) => {
      finish({ ok: false, code: String((err as Error)?.message || 'unreachable') })
    })
    req.end()
  })
}

export type PairingScanWatcher = {
  start: () => void
  stop: () => void
  status: () => {
    running: boolean
    serial: string
    forwardPort: number
    scanOpen: boolean
  }
}

export function createPairingScanWatcher(options: PairingScanWatcherOptions): PairingScanWatcher {
  const adbPath = options.adbPath
  const httpPort = Number(options.httpPort)
  const runCommand =
    options.runCommand || ((args: string[], timeoutMs: number) => runAdb(adbPath, args, timeoutMs))
  const fetchState = options.fetchState || fetchPairingScanState
  const log = options.logger || (() => {})
  const devicePollMs = Number(options.devicePollMs) > 0 ? Number(options.devicePollMs) : DEFAULT_DEVICE_POLL_MS
  const statePollMs = Number(options.statePollMs) > 0 ? Number(options.statePollMs) : DEFAULT_STATE_POLL_MS
  const closeHoldPolls = Math.max(1, Number(options.closeHoldPolls) || DEFAULT_CLOSE_HOLD_POLLS)

  let running = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let serial = String(options.serial || '').trim()
  let serialCandidates: string[] = serial ? [serial] : []
  let serialCursor = 0
  let forwardPort = 0
  let scanOpen = false
  let falseStreak = 0
  let warnedKey = ''

  function warnOnce(key: string, line: string): void {
    if (warnedKey === key) return
    warnedKey = key
    log(line)
  }

  function schedule(delayMs: number): void {
    if (stopped || !running) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, delayMs)
    timer.unref?.()
  }

  function markClosed(reason: string): void {
    if (!scanOpen) return
    scanOpen = false
    falseStreak = 0
    log(`[pairing-qr] 扫码页已关闭（${reason}），关闭电脑端二维码窗口`)
    try {
      options.onClose?.()
    } catch {
      /* callback failures must not stop polling */
    }
  }

  async function removeForward(): Promise<void> {
    const port = forwardPort
    forwardPort = 0
    if (!port || !serial) return
    try {
      await runCommand(['-s', serial, 'forward', '--remove', `tcp:${port}`], ADB_TIMEOUT_MS)
    } catch {
      /* best-effort cleanup */
    }
  }

  async function resetConnection(reason: string): Promise<void> {
    markClosed(reason)
    await removeForward()
    serial = String(options.serial || '').trim()
    warnedKey = ''
  }

  async function tick(): Promise<void> {
    if (stopped || !running) return
    let delay = devicePollMs
    try {
      if (!serial) {
        const listed = await runCommand(['devices'], ADB_TIMEOUT_MS)
        if (stopped || !running) return
        if (!listed.ok) {
          warnOnce(
            `devices:${listed.error || 'fail'}`,
            `[pairing-qr] 无法执行 adb devices（${listed.error || '失败'}）：请确认已安装 adb / platform-tools，或在环境变量 KHY_PAIRING_QR_ADB / KHY_PHONE_BRIDGE_ADB 指定 adb 路径`,
          )
          schedule(devicePollMs)
          return
        }
        const serials = parseWirelessAdbSerials(listed.stdout)
        if (serials.length === 0) {
          schedule(devicePollMs)
          return
        }
        serialCandidates = serials
        serial = serialCandidates[serialCursor % serialCandidates.length]
        serialCursor += 1
        log(`[pairing-qr] 发现无线调试设备 ${serial}，建立 adb forward 轮询扫码页状态（tcp:${httpPort}）`)
      }

      if (!forwardPort) {
        const forwarded = await runCommand(
          ['-s', serial, 'forward', 'tcp:0', `tcp:${httpPort}`],
          ADB_TIMEOUT_MS,
        )
        if (stopped || !running) return
        const port = forwarded.ok ? parseForwardPort(forwarded.stdout) : null
        if (!port) {
          warnOnce(
            `forward:${forwarded.error || forwarded.stderr || 'fail'}`,
            `[pairing-qr] adb forward 失败（${forwarded.error || forwarded.stderr || '无输出'}）：设备 ${serial} 可能已断开，等待下一轮无线调试探测`,
          )
          serial = String(options.serial || '').trim()
          schedule(devicePollMs)
          return
        }
        forwardPort = port
      }

      const state = await fetchState(forwardPort, STATE_TIMEOUT_MS)
      if (stopped || !running) return
      if (!state.ok) {
        warnOnce(
          `state:${state.code || 'fail'}`,
          `[pairing-qr] 读取扫码页状态失败（${state.code || '不可达'}）：手机桥未就绪或设备已断开，稍后重连`,
        )
        await resetConnection(`状态不可达：${state.code || 'unreachable'}`)
        schedule(devicePollMs)
        return
      }

      warnedKey = ''
      if (state.open === true) {
        falseStreak = 0
        if (!scanOpen) {
          scanOpen = true
          log(`[pairing-qr] 检测到手机扫码页已打开（${serial}），生成配对二维码`)
          try {
            void Promise.resolve(options.onOpen(serial)).catch((err) => {
              log(`[pairing-qr] 打开二维码失败：${String((err as Error)?.message || err).slice(0, 200)}`)
            })
          } catch (err) {
            log(`[pairing-qr] 打开二维码失败：${String((err as Error)?.message || err).slice(0, 200)}`)
          }
        }
      } else if (scanOpen) {
        falseStreak += 1
        if (falseStreak >= closeHoldPolls) markClosed('扫码页状态返回 false')
      }
      delay = statePollMs
    } catch (err) {
      log(`[pairing-qr] 轮询异常：${String((err as Error)?.message || err).slice(0, 160)}`)
      await resetConnection('轮询异常')
      delay = devicePollMs
    }
    schedule(delay)
  }

  return {
    start(): void {
      if (running) return
      stopped = false
      running = true
      schedule(0)
    },
    stop(): void {
      if (!running && stopped) return
      running = false
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      markClosed('电脑端停止监听')
      const port = forwardPort
      forwardPort = 0
      if (port && serial) {
        void runCommand(['-s', serial, 'forward', '--remove', `tcp:${port}`], ADB_TIMEOUT_MS).catch(() => {})
      }
    },
    status() {
      return { running, serial, forwardPort, scanOpen }
    },
  }
}
