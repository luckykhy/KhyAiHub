// F-03 远程事件推送契约：审批 / 完成事件（含桌面端自己发起的非 remote_gen 生成）
// 经 loopback admin `/remote-event` 推给同 owner 设备；带 adminToken、去重、payload 防敏感，
// 管理口不可达 fail-soft。顺带钉住 deviceLinkWss admin `/remote-event` → `remote:event` 帧转换。
import { test, after } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..')
process.env.KHY_OS_DIR = repoRoot
// 隔离 runtime 文件落点，避免读写宿主真实数据家。
const tempProjectHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f03-notify-'))
const isolatedCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f03-notify-cert-'))
process.env.KHY_PROJECT_DATA_HOME = tempProjectHome
process.env.KHY_DEVICE_LINK_DATA_DIR = isolatedCertDir

const require = createRequire(import.meta.url)
const runtimeMod = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/utils/deviceLinkRuntime.js'))
const { createRemoteHub, notifyDeviceLinkRemoteEvent } = await import(
  pathToFileURL(path.resolve(here, '../src/main/remote/index.ts')).href
)

after(() => {
  for (const dir of [tempProjectHome, isolatedCertDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 3000) {
  const started = Date.now()
  while (!fn()) {
    if (Date.now() - started > ms) throw new Error('等待远程事件推送超时')
    // eslint-disable-next-line no-await-in-loop
    await sleep(20)
  }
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

function startFakeAdmin() {
  return new Promise((resolve) => {
    const received = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        let body = null
        try {
          body = raw ? JSON.parse(raw) : null
        } catch {
          body = raw
        }
        received.push({ method: req.method, url: req.url, headers: req.headers, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sent: 1 }))
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }))
  })
}

function makeHub(logs) {
  return createRemoteHub({
    sendToHost: () => {},
    hostAlive: () => false,
    getWorkspaceRoot: async () => repoRoot,
    onEvent: () => {},
    logger: (line) => logs.push(line),
  })
}

test('consume：非 remote_gen 的审批/完成也推送，带 adminToken、去重、payload 不泄露原文', async () => {
  const admin = await startFakeAdmin()
  const adminToken = `f03-admin-token-${process.pid}`
  runtimeMod.writeDeviceLinkRuntime({ adminPort: admin.port, adminToken, wssPort: 8792 })
  const logs = []
  const hub = makeHub(logs)
  try {
    // 1) 桌面端自己发起的工具审批（id 非 remote_gen）
    const control = {
      type: 'ai.controlRequest',
      id: 'desk_gen_1',
      requestId: 'ctl_1',
      sessionId: 'sess_desktop',
      request: { tool_name: 'shell', input: { command: 'TOP-SECRET-CONTENT' } },
    }
    const startedAt = Date.now()
    assert.equal(hub.consume(control), false)
    await until(() => admin.received.length >= 1)
    assert.ok(Date.now() - startedAt <= 2000, '审批推送应在 2s 内到达 loopback admin（验收阈值）')
    const first = admin.received[0]
    assert.equal(first.method, 'POST')
    assert.equal(first.url, '/remote-event')
    assert.equal(first.headers['x-khy-admin-token'], adminToken, '必须带 runtime 里的 adminToken')
    assert.match(String(first.headers['content-type']), /application\/json/)
    assert.equal(first.body.ownerUserId, 0, '推给同 owner（默认本地 owner=0）设备')
    assert.equal(first.body.sessionId, 'sess_desktop')
    assert.equal(first.body.msg_id, 'desk_gen_1')
    assert.equal(first.body.event.kind, 'control_request')
    assert.equal(first.body.event.requestId, 'ctl_1')
    assert.equal(first.body.event.tool, 'shell')
    assert.ok(
      !JSON.stringify(first.body).includes('TOP-SECRET-CONTENT'),
      '通知载荷不得带工具 input 原文',
    )

    // 同一审批帧重复到达：按事件身份去重，不重复推送。
    hub.consume(control)
    await sleep(200)
    assert.equal(admin.received.length, 1, '重复的 controlRequest 不得二次推送')

    // 同一 id 下不同 requestId 是另一条审批，必须推送。
    hub.consume({ ...control, requestId: 'ctl_2' })
    await until(() => admin.received.length >= 2)
    assert.equal(admin.received[1].body.event.requestId, 'ctl_2')

    // 2) 桌面端自己发起的任务完成
    const resultMsg = {
      type: 'ai.result',
      id: 'desk_gen_2',
      ok: true,
      text: 'PRIVATE-MODEL-TEXT',
      sessionId: 'sess_done',
    }
    hub.consume(resultMsg)
    await until(() => admin.received.length >= 3)
    const resultBody = admin.received[2].body
    assert.equal(resultBody.ownerUserId, 0)
    assert.equal(resultBody.msg_id, 'desk_gen_2')
    assert.equal(resultBody.event.kind, 'result')
    assert.equal(resultBody.event.ok, true)
    assert.equal(resultBody.sessionId, 'sess_done')
    assert.ok(!JSON.stringify(resultBody).includes('PRIVATE-MODEL-TEXT'), '通知不搬运模型正文')

    hub.consume(resultMsg)
    await sleep(200)
    assert.equal(admin.received.length, 3, '重复的 ai.result 不得二次推送')

    // 3) remote_gen 流：即使远程服务未启动（server 为空），推送钩子仍在 remote_gen 守卫外触发。
    hub.consume({ type: 'ai.result', id: 'remote_gen_r1', ok: false, error: 'boom', sessionId: 'sess_remote' })
    await until(() => admin.received.length >= 4)
    const rg = admin.received[3].body
    assert.equal(rg.msg_id, 'remote_gen_r1')
    assert.equal(rg.event.kind, 'result')
    assert.equal(rg.event.ok, false)
    assert.equal(rg.event.error, 'boom')
  } finally {
    await new Promise((resolve) => admin.server.close(resolve))
  }
})

test('notifyDeviceLinkRemoteEvent：无 token 或 admin 不可达时 fail-soft 不抛错', async () => {
  const logs = []
  const closedPort = await freePort()
  runtimeMod.writeDeviceLinkRuntime({ adminPort: closedPort, adminToken: '' })
  const noToken = await notifyDeviceLinkRemoteEvent(
    { ownerUserId: 0, event: { kind: 'result', ok: true } },
    { logger: (l) => logs.push(l) },
  )
  assert.equal(noToken, false)

  runtimeMod.writeDeviceLinkRuntime({ adminPort: closedPort, adminToken: 'tok-not-listening' })
  const started = Date.now()
  const refused = await notifyDeviceLinkRemoteEvent(
    { ownerUserId: 0, event: { kind: 'result', ok: true } },
    { logger: (l) => logs.push(l) },
  )
  assert.equal(refused, false)
  assert.ok(Date.now() - started < 3000, 'loopback 连接失败应立即返回，不应卡满超时')
  assert.ok(logs.some((l) => /remote-event|跳过推送|推送失败/.test(l)), '失败要留日志，不静默')
  assert.ok(!logs.join('\n').includes('tok-not-listening'), '日志不得回显 adminToken')
})

test('deviceLinkWss admin /remote-event：带 token 转发 command remote:event 给同 owner 设备', async () => {
  const wssMod = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/services/crossPlatform/ws/deviceLinkWss.js'))
  const calls = []
  const adminPort = await freePort()
  const adminToken = 'admin-token-route-test'
  const handler = wssMod.createAdminRequestHandler({
    adminPort,
    adminToken,
    cert: { fingerprint: 'x' },
    state: {},
    registry: () => null,
    actualPorts: { wssPort: 8792, adminPort },
    getStatePayload: () => ({ pinMatch: true, publicKeyB64: '' }),
    handlers: {
      broadcastToOwner(owner, frame) {
        calls.push({ owner, frame })
        return 1
      },
      broadcastCommand(frame) {
        calls.push({ all: frame })
        return 2
      },
      maxDevices: () => 8,
    },
  })
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(adminPort, '127.0.0.1', resolve))
  const post = (headers, body) =>
    new Promise((resolve) => {
      const raw = body === undefined ? '' : JSON.stringify(body)
      const req = http.request(
        {
          host: '127.0.0.1',
          port: adminPort,
          path: '/remote-event',
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
        },
        (res) => {
          let out = ''
          res.on('data', (c) => { out += c })
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out) }))
        },
      )
      req.on('error', (err) => resolve({ status: 0, error: String(err.message) }))
      req.end(raw)
    })
  try {
    const ok = await post(
      { 'x-khy-admin-token': adminToken },
      {
        ownerUserId: 0,
        sessionId: 'sess_admin',
        msg_id: 'm1',
        event: { kind: 'control_request', tool: 'shell' },
      },
    )
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body, { ok: true, sent: 1 })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].owner, 0, '应走 broadcastToOwner 传给同 owner 设备')
    assert.equal(calls[0].frame.command, 'remote:event')
    assert.equal(calls[0].frame.payload.kind, 'control_request')
    assert.equal(calls[0].frame.sessionId, 'sess_admin')
    assert.equal(calls[0].frame.msgId, 'm1')

    // 无 token / 浏览器式 Origin / 错 Content-Type 均拒绝，避免管理口被网页调用。
    const noToken = await post({}, { event: { kind: 'result' } })
    assert.equal(noToken.status, 401)
    const withOrigin = await post(
      { 'x-khy-admin-token': adminToken, origin: 'https://evil.example' },
      { event: { kind: 'result' } },
    )
    assert.equal(withOrigin.status, 403)
    const wrongType = await post(
      { 'x-khy-admin-token': adminToken, 'content-type': 'text/plain' },
      { event: { kind: 'result' } },
    )
    assert.equal(wrongType.status, 415)
    assert.equal(calls.length, 1, '被拒请求不得转发任何命令帧')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
