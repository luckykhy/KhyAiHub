// F-11 desktop Electron main module tests: fake capturer/admin/injector drive
// the polling controller; pure helpers cover coordinate mapping and PowerShell
// script escaping; loopback admin client reads runtime token only in main.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const modPath = path.resolve(here, '../src/main/deviceDesktopMirror.ts')
const mod = await import(pathToFileURL(modPath).href)

const require = createRequire(import.meta.url)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f11-desktop-'))
process.env.KHY_OS_DIR = repoRoot
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project')
process.env.KHY_DATA_HOME = path.join(TMP, 'data')
const dataHome = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/utils/dataHome.js'))
if (typeof dataHome._resetStorageCaches === 'function') dataHome._resetStorageCaches()
const runtimeMod = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/utils/deviceLinkRuntime.js'))

after(() => {
  try { runtimeMod.clearDeviceLinkRuntime() } catch { /* best effort */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* best effort */ }
})

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9])

function makeFakeAdmin(initial = {}) {
  const state = {
    enabled: true,
    state: 'pending',
    sessions: [{
      session_id: 's1', device_id: 'dev-1', state: 'pending', fps: 5, quality: 70, max_width: 1280,
    }],
    ...initial,
  }
  const frames = []
  const acks = []
  const stops = []
  const inputsBySeq = new Map()
  let statusCalls = 0
  let inputCalls = 0
  const admin = {
    status: async () => {
      statusCalls += 1
      return { ok: true, ...state, sessions: state.sessions.map((s) => ({ ...s })) }
    },
    frame: async (payload) => {
      frames.push(payload)
      const s = state.sessions.find((x) => x.session_id === payload.session_id)
      if (s) {
        s.state = 'active'
        s.seq = payload.seq
        s.last_frame_seq = payload.seq
      }
      return { ok: true, seq: payload.seq, state: 'active' }
    },
    inputs: async (sessionId, afterSeq) => {
      inputCalls += 1
      const inputs = Array.from(inputsBySeq.values())
        .filter((i) => i.seq > afterSeq)
        .sort((a, b) => a.seq - b.seq)
      return { ok: true, session_id: sessionId, inputs, count: inputs.length }
    },
    ackInput: async (payload) => {
      acks.push(payload)
      inputsBySeq.delete(payload.seq)
      return { ok: true, acked: true, seq: payload.seq }
    },
    stopSession: async (payload) => {
      stops.push(payload)
      const s = state.sessions.find((x) => x.session_id === payload.session_id)
      if (s) s.state = payload.state === 'error' ? 'error' : 'stopped'
      if (state.sessions.length > 0) state.state = payload.state === 'error' ? 'error' : 'stopped'
      return { ok: true, stopped: true }
    },
    queueInput(item) {
      inputsBySeq.set(item.seq, item)
    },
    setStatus(patch) {
      Object.assign(state, patch)
    },
    setSessions(list) {
      state.sessions = list
    },
    get state() { return state },
    frames,
    acks,
    stops,
    get statusCalls() { return statusCalls },
    get inputCalls() { return inputCalls },
  }
  return admin
}

function makeFakeCapturer(jpeg = JPEG) {
  const calls = []
  const qualities = []
  const capturer = {
    getSources: async (opts) => {
      calls.push(opts)
      return [{
        id: 'screen:1',
        name: 'Entire Screen',
        thumbnail: {
          toJPEG: (quality) => {
            qualities.push(quality)
            return jpeg
          },
          getSize: () => ({ width: opts.thumbnailSize.width, height: opts.thumbnailSize.height }),
        },
      }]
    },
  }
  return { capturer, calls, qualities }
}

function makeHarness(options = {}) {
  let nowMs = options.nowMs ?? 1700000000000
  const admin = options.admin || makeFakeAdmin()
  const cap = options.cap || makeFakeCapturer()
  const injected = []
  const logs = []
  const events = []
  const controller = mod.createDeviceDesktopMirrorController({
    admin,
    capturer: cap.capturer,
    getScreenBounds: options.getScreenBounds || (() => ({ width: 1920, height: 1080 })),
    injectInput: options.injectInput || ((input) => {
      injected.push(input)
      return { ok: true }
    }),
    now: () => nowMs,
    autoTimers: options.autoTimers === true,
    pollIntervalMs: options.pollIntervalMs,
    logger: (line) => logs.push(line),
    onEvent: (event) => events.push(event),
  })
  return {
    admin,
    cap,
    injected,
    logs,
    events,
    controller,
    get nowMs() { return nowMs },
    advance(ms) { nowMs += ms; return nowMs },
  }
}

test('pure helpers: capture option clamp, thumbnail size, normalized -> pixel mapping', () => {
  assert.deepEqual(mod.clampDesktopCaptureOptions({}), { fps: 15, quality: 70, maxLongSide: 1280 })
  assert.deepEqual(mod.clampDesktopCaptureOptions({ fps: 99, quality: 1, maxWidth: 4000 }), { fps: 30, quality: 30, maxLongSide: 1280 })
  assert.deepEqual(mod.clampDesktopCaptureOptions({ fps: 0, quality: 200, max_width: 100 }), { fps: 5, quality: 90, maxLongSide: 320 })

  assert.deepEqual(mod.computeThumbnailSize(1920, 1080, 1280), { width: 1280, height: 720 })
  assert.deepEqual(mod.computeThumbnailSize(800, 600, 1280), { width: 800, height: 600 })
  assert.deepEqual(mod.computeThumbnailSize(3000, 1000, 1200), { width: 1200, height: 400 })
  assert.deepEqual(mod.computeThumbnailSize(0, 1080, 1280), { width: 0, height: 0 })

  const bounds = { width: 1920, height: 1080 }
  assert.deepEqual(mod.mapNormalizedToPixel(0, 0, bounds), { x: 0, y: 0 })
  assert.deepEqual(mod.mapNormalizedToPixel(1, 1, bounds), { x: 1919, y: 1079 })
  assert.deepEqual(mod.mapNormalizedToPixel(0.5, 0.25, bounds), { x: 960, y: 270 })
  assert.deepEqual(mod.mapNormalizedToPixel(-2, 3, bounds), { x: 0, y: 1079 })

  const tap = mod.normalizeDesktopInput({ kind: 'tap', x: 0.5, y: 0.5 }, bounds)
  assert.deepEqual(tap, { kind: 'tap', mode: 'absolute', x: 0.5, y: 0.5, screenX: 960, screenY: 540 })
  assert.deepEqual(
    mod.normalizeDesktopInput({ kind: 'move', mode: 'relative', dx: 12, dy: -7 }, bounds),
    { kind: 'move', mode: 'relative', dx: 12, dy: -7 },
  )
  assert.deepEqual(
    mod.normalizeDesktopInput({ kind: 'click', mode: 'relative', button: 'right' }, bounds),
    { kind: 'click', mode: 'relative', button: 'right' },
  )
  assert.deepEqual(
    mod.normalizeDesktopInput({ kind: 'scroll', mode: 'relative', delta_y: 2 }, bounds),
    { kind: 'scroll', mode: 'relative', deltaY: 2, deltaX: 0 },
  )
  assert.equal(mod.normalizeDesktopInput({ kind: 'tap', x: 1.5, y: 0.5 }, bounds), null)
  assert.equal(mod.normalizeDesktopInput({ kind: 'tap', x: 0.5 }, bounds), null)
  const click = mod.normalizeDesktopInput({ kind: 'click', x: 0.1, y: 0.9, button: 'right' }, bounds)
  assert.equal(click.button, 'right')
  assert.equal(mod.normalizeDesktopInput({ kind: 'click', x: 0.1, y: 0.9, button: 'side' }, bounds), null)
  assert.equal(mod.normalizeDesktopInput({ kind: 'text', text: '' }, bounds), null)
  assert.equal(mod.normalizeDesktopInput({ kind: 'text', text: 'x'.repeat(2049) }, bounds), null)
  assert.deepEqual(mod.normalizeDesktopInput({ kind: 'text', text: '你好' }, bounds), { kind: 'text', text: '你好' })
  assert.deepEqual(mod.normalizeDesktopInput({ kind: 'key', key: 'Enter' }, bounds), { kind: 'key', key: 'enter' })
  const scroll = mod.normalizeDesktopInput({ kind: 'scroll', x: 0.25, y: 0.75, delta_y: -3, delta_x: 99 }, bounds)
  assert.equal(scroll.deltaY, -3)
  assert.equal(scroll.deltaX, 10)
  assert.equal(scroll.screenX, 480)
  assert.equal(scroll.screenY, 809)
  assert.deepEqual(mod.normalizeDesktopInput({ kind: 'back' }, bounds), { kind: 'back' })
  assert.deepEqual(mod.normalizeDesktopInput({ kind: 'home' }, bounds), { kind: 'home' })
  assert.equal(mod.normalizeDesktopInput({ kind: 'drag', x: 0.5, y: 0.5 }, bounds), null)
})

test('PowerShell script builder: P/Invoke user32 calls and base64-only text escaping', () => {
  const dangerous = "'); Remove-Item -Recurse C:\\ #中文"
  const script = mod.buildPowerShellInputScript({ kind: 'text', text: dangerous })
  assert.match(script, /SetCursorPos/)
  assert.match(script, /mouse_event/)
  assert.match(script, /keybd_event/)
  assert.match(script, /\[KhyDesktopNative\]::TypeText/)
  assert.equal(script.includes(dangerous), false, '原始文本不得插值进脚本')
  assert.equal(script.includes('Remove-Item'), false)
  const b64 = Buffer.from(dangerous, 'utf8').toString('base64')
  assert.ok(script.includes(`FromBase64String('${b64}')`), '文本必须以 base64 字面量传入')
  assert.match(script, /Add-Type -TypeDefinition @'\nusing System;/)

  const tap = mod.buildPowerShellInputScript({ kind: 'tap', screenX: 960, screenY: 540, button: 'left' })
  assert.match(tap, /MoveTo\(960, 540\)/)
  assert.match(tap, /MouseDown\(2\)/)
  assert.match(tap, /MouseUp\(4\)/)

  const right = mod.buildPowerShellInputScript({ kind: 'click', screenX: 10, screenY: 20, button: 'right' })
  assert.match(right, /MouseDown\(8\)/)
  assert.match(right, /MouseUp\(16\)/)
  const scroll = mod.buildPowerShellInputScript({ kind: 'scroll', screenX: 100, screenY: 200, deltaX: -2, deltaY: 3 })
  assert.match(scroll, /Wheel\(-2, 3\)/)
  const enter = mod.buildPowerShellInputScript({ kind: 'key', key: 'enter' })
  assert.match(enter, /Key\(13, \$true\)/)
  assert.match(enter, /Key\(13, \$false\)/)
  const back = mod.buildPowerShellInputScript({ kind: 'back' })
  assert.match(back, /Key\(0x12, \$true\)/)
  assert.match(back, /Key\(0x25, \$true\)/)
  const combo = mod.buildPowerShellInputScript({ kind: 'key', key: 'ctrl+c' })
  assert.match(combo, /Key\(17, \$true\)/)
  assert.match(combo, /Key\(67, \$true\)/)
})

test('PowerShell injector: non-Windows unsupported, bounded timeout, no shell interpolation', async () => {
  const linux = mod.createPowerShellInputInjector({ platform: 'linux' })
  const unsupported = await linux({ kind: 'tap', screenX: 1, screenY: 1 })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.code, 'unsupported_platform')

  const seen = []
  const win = mod.createPowerShellInputInjector({
    platform: 'win32',
    timeoutMs: 1234,
    runScript: async (script, timeoutMs) => {
      seen.push({ script, timeoutMs })
      return { ok: true }
    },
  })
  const ok = await win({ kind: 'text', text: '"; calc #' })
  assert.equal(ok.ok, true)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].timeoutMs, 1234)
  assert.equal(seen[0].script.includes('"; calc #'), false)

  const failing = mod.createPowerShellInputInjector({
    platform: 'win32',
    runScript: async () => ({ ok: false, code: 'inject_timeout', message: '超时' }),
  })
  const failed = await failing({ kind: 'home' })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'inject_timeout')
})

test('controller: pending session -> capture frames at fps, inject queued inputs and ack, stop on status stop', async () => {
  const h = makeHarness()
  const first = await h.controller.pollOnce()
  assert.equal(first.capturing, true)
  assert.equal(first.sessionId, 's1')
  assert.equal(h.admin.frames.length, 1)
  const frame = h.admin.frames[0]
  assert.equal(frame.session_id, 's1')
  assert.equal(frame.seq, 1)
  assert.equal(frame.format, 'jpeg')
  assert.equal(frame.width, 1280)
  assert.equal(frame.height, 720)
  assert.deepEqual(Buffer.from(frame.data_b64, 'base64'), JPEG)
  assert.equal(h.cap.calls.length, 1)
  assert.deepEqual(h.cap.calls[0].types, ['screen'])
  assert.deepEqual(h.cap.calls[0].thumbnailSize, { width: 1280, height: 720 })
  assert.deepEqual(h.cap.qualities, [70])

  // Adding inputs: next poll (after fps interval) captures the next frame,
  // normalizes coordinates, injects, and posts acks in seq order.
  h.admin.queueInput({ seq: 1, kind: 'tap', x: 0.5, y: 0.5 })
  h.admin.queueInput({ seq: 2, kind: 'text', text: 'SECRET-TEXT' })
  h.advance(250)
  const second = await h.controller.pollOnce()
  assert.equal(second.capturing, true)
  assert.equal(h.admin.frames.length, 2)
  assert.equal(h.admin.frames[1].seq, 2)
  assert.equal(h.injected.length, 2)
  assert.equal(h.injected[0].kind, 'tap')
  assert.equal(h.injected[0].screenX, 960)
  assert.equal(h.injected[0].screenY, 540)
  assert.equal(h.injected[1].kind, 'text')
  assert.equal(h.injected[1].text, 'SECRET-TEXT')
  assert.deepEqual(h.admin.acks.map((a) => ({ seq: a.seq, ok: a.ok, session_id: a.session_id })), [
    { seq: 2, ok: true, session_id: 's1' },
  ])
  assert.equal(h.admin.acks[0].last_applied_seq, 2)
  assert.equal(second.stats.inputsInjected, 2)
  assert.equal(second.stats.inputsAcked, 1)
  assert.equal(h.logs.join('\n').includes('SECRET-TEXT'), false, '日志不得包含输入正文')

  // Same tick (no clock advance): frame interval not due, inputs already acked.
  const third = await h.controller.pollOnce()
  assert.equal(third.capturing, true)
  assert.equal(h.admin.frames.length, 2)

  // Backend marks session stopped -> controller drops capture and stops posting.
  h.admin.setSessions([{ session_id: 's1', device_id: 'dev-1', state: 'stopped', fps: 5, quality: 70, max_width: 1280 }])
  h.advance(250)
  const stopped = await h.controller.pollOnce()
  assert.equal(stopped.capturing, false)
  assert.equal(h.admin.frames.length, 2)
  assert.equal(stopped.sessionIds.length, 0)
})

test('controller: repeated start keeps polling while the first status request is in flight', async () => {
  const admin = makeFakeAdmin()
  const originalStatus = admin.status
  let first = true
  admin.status = async () => {
    if (first) {
      first = false
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    return originalStatus()
  }
  const h = makeHarness({ admin, autoTimers: true, pollIntervalMs: 20 })
  try {
    h.controller.start()
    h.controller.start()
    await new Promise((resolve) => setTimeout(resolve, 450))
    assert.ok(admin.statusCalls >= 2)
    assert.ok(admin.frames.length > 0)
  } finally {
    await h.controller.stop()
  }
})

test('controller: explicit stop posts /desktop/stop; opt-in disabled gate prevents capture', async () => {
  const h = makeHarness()
  await h.controller.pollOnce()
  assert.equal(h.admin.frames.length, 1)
  const stopped = await h.controller.stop()
  assert.equal(stopped.capturing, false)
  assert.equal(h.admin.stops.length, 1)
  assert.equal(h.admin.stops[0].session_id, 's1')
  assert.equal(h.admin.stops[0].reason, 'desktop_stop')
  h.advance(250)
  await h.controller.pollOnce()
  // After explicit stop the backend session is marked stopped, so no new frames.
  assert.equal(h.admin.frames.length, 1)

  const disabledAdmin = makeFakeAdmin({ enabled: false, state: 'idle', sessions: [] })
  const cap = makeFakeCapturer()
  const disabled = makeHarness({ admin: disabledAdmin, cap })
  const status = await disabled.controller.pollOnce()
  assert.equal(status.capturing, false)
  assert.equal(cap.calls.length, 0)
  assert.equal(disabledAdmin.frames.length, 0)
  assert.equal(status.lastError.code, 'DESKTOP_UNAVAILABLE')
  assert.match(status.lastError.message, /未启用/)
})

test('controller: capture failure reports error to backend, injector failure acks failed, oversized frame lowers quality', async () => {
  const failingCap = { getSources: async () => { throw new Error('no display') } }
  const admin = makeFakeAdmin()
  const h = makeHarness({ admin, cap: { capturer: failingCap, calls: [], qualities: [] } })
  const status = await h.controller.pollOnce()
  assert.equal(status.capturing, false)
  assert.equal(status.lastError.code, 'DESKTOP_UNAVAILABLE')
  assert.equal(admin.stops.length, 1)
  assert.equal(admin.stops[0].state, 'error')
  assert.equal(admin.stops[0].reason, 'capture_failed')
  assert.equal(admin.stops[0].session_id, 's1')

  // Injector failure -> ack ok:false with code and stats inputsFailed.
  const admin2 = makeFakeAdmin()
  const failInject = () => ({ ok: false, code: 'unsupported_key', message: '不支持的按键' })
  const h2 = makeHarness({ admin: admin2, injectInput: failInject })
  await h2.controller.pollOnce()
  admin2.queueInput({ seq: 5, kind: 'key', key: 'weird' })
  h2.advance(250)
  const afterInject = await h2.controller.pollOnce()
  const ack = admin2.acks.find((a) => a.seq === 5)
  assert.equal(ack.ok, false)
  assert.equal(ack.code, 'unsupported_key')
  assert.equal(afterInject.stats.inputsFailed, 1)
  assert.equal(afterInject.lastError.code, 'unsupported_key')

  // Oversized JPEG is not posted; quality is lowered for the next capture.
  let call = 0
  const qualities = []
  const toggling = {
    getSources: async (opts) => {
      call += 1
      const jpeg = call === 1 ? Buffer.alloc(mod.DESKTOP_MIRROR_MAX_FRAME_BYTES + 1, 0x41) : JPEG
      return [{
        id: 'screen:1',
        thumbnail: {
          toJPEG: (q) => { qualities.push(q); return jpeg },
          getSize: () => opts.thumbnailSize,
        },
      }]
    },
  }
  const admin3 = makeFakeAdmin()
  const h3 = makeHarness({ admin: admin3, cap: { capturer: toggling, calls: [], qualities } })
  const bigStatus = await h3.controller.pollOnce()
  assert.equal(admin3.frames.length, 0)
  assert.equal(bigStatus.lastError.code, 'SCREEN_FRAME_TOO_LARGE')
  assert.match(bigStatus.lastError.message, /下调 JPEG 质量/)
  h3.advance(250)
  const retried = await h3.controller.pollOnce()
  assert.equal(admin3.frames.length, 1)
  assert.equal(admin3.frames[0].seq, 1)
  assert.deepEqual(qualities, [70, 60])
  assert.equal(retried.lastError, null)
})

test('controller: admin failure is fail-soft and logs no token', async () => {
  const logs = []
  const admin = makeFakeAdmin()
  admin.status = async () => ({ ok: false, code: 'admin_unreachable', error: '桌面投屏管理口不可达（127.0.0.1:8793）：请确认电脑端设备链路服务已启动后重试' })
  const h = makeHarness({ admin })
  const status = await h.controller.pollOnce()
  assert.equal(status.capturing, false)
  assert.equal(status.lastError.code, 'admin_unreachable')
  assert.ok(h.logs.some((line) => /\[desktop-mirror\]/.test(line)))
  assert.equal(h.logs.join('\n').includes('Authorization'), false)
})

function startFakeAdmin(handler) {
  return new Promise((resolve) => {
    const received = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        let body = null
        try { body = raw ? JSON.parse(raw) : null } catch { body = raw }
        received.push({ method: req.method, url: req.url, headers: req.headers, body })
        const reply = handler ? handler(req, { body, raw }) : { status: 200, body: { ok: true } }
        res.writeHead(reply.status || 200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply.body || {}))
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }))
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

test('loopback admin client: reads runtime adminToken, only hits /desktop/* without JWT, fail-soft', async () => {
  const admin = await startFakeAdmin((req) => {
    if (req.method === 'GET' && req.url.startsWith('/desktop/status')) {
      return { status: 200, body: { ok: true, enabled: true, state: 'pending', sessions: [{ session_id: 's1', state: 'pending' }] } }
    }
    if (req.method === 'POST' && req.url === '/desktop/frame') {
      return { status: 413, body: { ok: false, code: 'SCREEN_FRAME_TOO_LARGE', message: '桌面帧过大' } }
    }
    if (req.method === 'GET' && req.url.startsWith('/desktop/inputs')) {
      return { status: 200, body: { ok: true, inputs: [{ seq: 1, kind: 'tap', x: 0.5, y: 0.5 }] } }
    }
    if (req.method === 'POST' && req.url === '/desktop/input-ack') {
      return { status: 200, body: { ok: true, acked: true, seq: 1 } }
    }
    if (req.method === 'POST' && req.url === '/desktop/stop') {
      return { status: 200, body: { ok: true, stopped: true } }
    }
    return { status: 404, body: { ok: false, error: 'not_found' } }
  })
  const adminToken = `f11-admin-token-${process.pid}`
  runtimeMod.writeDeviceLinkRuntime({ adminPort: admin.port, adminToken, wssPort: 8792 })
  try {
    const client = mod.createDeviceLinkDesktopAdminClient({ src: path.resolve(repoRoot, 'core/runtime/node/backend/src') })
    const logs = []
    const status = await client.status()
    assert.equal(status.ok, true, JSON.stringify(status))
    assert.equal(status.enabled, true)
    assert.equal(JSON.stringify(status).includes(adminToken), false, '返回体不得回显 adminToken')

    const tooBig = await client.frame({ session_id: 's1', seq: 1, data_b64: 'AA==' })
    assert.equal(tooBig.ok, false)
    assert.equal(tooBig.status, 413)
    assert.equal(tooBig.code, 'SCREEN_FRAME_TOO_LARGE')
    assert.equal(tooBig.error, '桌面帧过大')

    const inputs = await client.inputs('s1', 0)
    assert.equal(inputs.ok, true)
    assert.equal(inputs.inputs.length, 1)
    const ack = await client.ackInput({ session_id: 's1', seq: 1, ok: true })
    assert.equal(ack.ok, true)
    const stop = await client.stopSession({ session_id: 's1', reason: 'desktop_stop' })
    assert.equal(stop.ok, true)
    assert.equal(logs.join('\n').includes(adminToken), false)

    assert.equal(admin.received.length, 5)
    for (const req of admin.received) {
      assert.equal(req.headers['x-khy-admin-token'], adminToken)
      assert.equal(req.headers.host, `127.0.0.1:${admin.port}`, '只打 127.0.0.1 loopback')
      assert.equal(req.headers.authorization, undefined, '无 JWT/Authorization 头')
      assert.equal(req.headers.origin, undefined)
      assert.ok(req.url.startsWith('/desktop/'), `应只访问 loopback admin /desktop/*：${req.url}`)
    }
    const [statusReq, frameReq, inputsReq, ackReq, stopReq] = admin.received
    assert.equal(statusReq.method, 'GET')
    assert.equal(statusReq.url, '/desktop/status')
    assert.equal(frameReq.method, 'POST')
    assert.equal(frameReq.url, '/desktop/frame')
    assert.equal(frameReq.headers['content-type'], 'application/json')
    assert.deepEqual(frameReq.body, { session_id: 's1', seq: 1, data_b64: 'AA==' })
    assert.match(inputsReq.url, /^\/desktop\/inputs\?session_id=s1&after_seq=0&limit=200$/)
    assert.equal(ackReq.url, '/desktop/input-ack')
    assert.deepEqual(ackReq.body, { session_id: 's1', seq: 1, ok: true })
    assert.equal(stopReq.url, '/desktop/stop')
    assert.equal(stopReq.body.reason, 'desktop_stop')
    assert.equal(JSON.stringify([status, tooBig, inputs, ack, stop, logs]).includes(adminToken), false)
  } finally {
    await new Promise((resolve) => admin.server.close(resolve))
  }

  // Missing adminToken -> admin_token_missing, fail-soft; unreachable port fast.
  runtimeMod.writeDeviceLinkRuntime({ adminPort: admin.port, adminToken: '' })
  const missing = await mod.createDeviceLinkDesktopAdminClient({ src: path.resolve(repoRoot, 'core/runtime/node/backend/src') }).status()
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'admin_token_missing')
  assert.match(missing.error, /khy server start/)

  const closedPort = await freePort()
  const secret = `secret-token-${process.pid}-DO-NOT-LOG`
  runtimeMod.writeDeviceLinkRuntime({ adminPort: closedPort, adminToken: secret })
  const started = Date.now()
  const unreachable = await mod.createDeviceLinkDesktopAdminClient({
    src: path.resolve(repoRoot, 'core/runtime/node/backend/src'),
    timeoutMs: 900,
  }).status()
  assert.equal(unreachable.ok, false)
  assert.ok(['admin_unreachable', 'admin_timeout'].includes(unreachable.code))
  assert.ok(Date.now() - started < 3000)
  assert.equal(JSON.stringify(unreachable).includes(secret), false)
})
