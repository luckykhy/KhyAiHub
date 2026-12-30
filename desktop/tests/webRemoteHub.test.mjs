// 桌面 main 侧远程控制接线的运行时契约测试：不启 Electron，用假 host 子进程驱动
// src/main/remote/index.ts，验证「面板指令 → host IPC → 后端服务 → 手机事件」这条
// 链上的字段映射与角色判定真的对得上（此前只有类型检查兜底）。
import { test, after } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
// 后端根：仓库根 = desktop/../
process.env.KHY_OS_DIR = path.resolve(here, '..', '..', '..')
// 隔离本机 legacy 证书：否则便携机上会自动启用 F-03 HTTPS，本文件断言的是 HTTP 链路。
const isolatedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-webremote-hub-'))
process.env.KHY_DEVICE_LINK_DATA_DIR = isolatedDataDir
// 也隔离 runtime 文件读点：否则会读到宿主正在跑的 device-link-runtime.json，
// 让每个 ai.result 都对不存在的 admin 口发一次等待超时的推送。
process.env.KHY_PROJECT_DATA_HOME = isolatedDataDir
after(() => {
  try {
    fs.rmSync(isolatedDataDir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

const { createRemoteHub } = await import(pathToFileURL(path.resolve(here, '../src/main/remote/index.ts')).href)

function harness() {
  const toHost = []
  const events = []
  const hub = createRemoteHub({
    sendToHost: (m) => toHost.push(m),
    hostAlive: () => true,
    getWorkspaceRoot: async () => 'D:/Portable/khy-os',
    onEvent: (e) => events.push(e),
    logger: () => {},
  })
  return { hub, toHost, events }
}

function respondTo(hub, msg) {
  // 后端 askHost 的 id 是 remote_*，主路由把回帧交给 hub.consume
  hub.consume(msg)
}

test('面板开启后 status 走 idle→running，且带可核对的监听地址', async () => {
  const { hub } = harness()
  assert.equal(hub.status().status, 'idle')
  const r = await hub.start({ lanEnabled: false })
  const s = hub.status()
  assert.equal(r.status, 'running')
  assert.equal(s.bindHost, '127.0.0.1')
  assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/r#p=[A-Z0-9]{8}$/)
  assert.equal(s.lanEnabled, false)
  await hub.stop()
  assert.equal(hub.status().status, 'idle')
})

test('手机的任务/会话/发消息请求映射到 host IPC 协议', async () => {
  const { hub, toHost } = harness()
  await hub.start({ lanEnabled: false })
  const code = hub.status().pairCode
  const s = hub.status()
  const url = new URL(s.url)
  const ws = new WebSocket(`ws://${url.host}/r/ws`)
  const got = []
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)))
  await new Promise((res) => { ws.onopen = res })
  ws.send(JSON.stringify({ khy_type: 'khy_bootstrap_request', pairCode: code, deviceInfo: { name: 'test-phone' } }))
  await new Promise((res) => setTimeout(res, 300))
  assert.ok(got.some((m) => m.type === 'khy_pair_pending'), '配对请求应到达桌面侧')

  // 桌面端点「同意（可发消息）」
  const pending = hub.status().pending[0]
  await hub.approve(pending.pairingId, 'operator')
  await new Promise((res) => setTimeout(res, 200))

  // 手机要任务列表：host 回帧后应转成 khy_task_list_response
  toHost.length = 0
  ws.send(JSON.stringify({ khy_type: 'khy_task_list_request', requestId: 'q1' }))
  await new Promise((res) => setTimeout(res, 200))
  const sent = toHost.find((m) => m.type === 'session.list')
  assert.ok(sent && /^remote_/.test(sent.id), '应发 session.list 给 host')
  respondTo(hub, { type: 'session.listResult', id: sent.id, ok: true, sessions: [{ sessionId: 's1', title: '任务甲' }] })
  await new Promise((res) => setTimeout(res, 300))
  const taskResp = got.find((m) => m.type === 'khy_task_list_response')
  assert.equal(taskResp.result[0].title, '任务甲')

  // 手机发消息 → ai.generate 带工作区根；host 的流事件回流到手机
  toHost.length = 0
  ws.send(JSON.stringify({ khy_type: 'khy_session_send_request', requestId: 'q2', sessionId: 's1', text: '跑一下' }))
  await new Promise((res) => setTimeout(res, 200))
  const gen = toHost.find((m) => m.type === 'ai.generate')
  assert.equal(gen.prompt, '跑一下')
  assert.equal(gen.options.cwd, 'D:/Portable/khy-os')
  // 手机选中的是哪条任务，这一轮就必须续在哪条会话上——丢掉 sessionId 会在桌面侧
  // 另开一条新会话，两端各看各的。
  assert.equal(gen.options.sessionId, 's1', 'ai.generate 应带上手机选中的 sessionId')

  ws.send(JSON.stringify({ khy_type: 'khy_session_send_request', requestId: 'q2busy', sessionId: 's1', text: '第二条' }))
  await new Promise((res) => setTimeout(res, 200))
  const busy = got.find((m) => m.type === 'khy_error' && /已有远程请求/.test(String(m.message || '')))
  assert.ok(busy, '远程第二条 send 必须明确拒绝，不能静默接受')
  assert.equal(toHost.filter((m) => m.type === 'ai.generate').length, 1, '被拒绝的请求不得进入 host')

  hub.consume({ type: 'ai.chunk', id: gen.id, chunk: { text: '第一段' } })
  hub.consume({ type: 'ai.toolCall', id: gen.id, tool: 'readFile' })
  hub.consume({
    type: 'ai.toolResult',
    id: gen.id,
    tool: 'readFile',
    ok: true,
    elapsed: 1234,
    result: { success: true, path: 'main.ts' },
  })
  await new Promise((res) => setTimeout(res, 200))
  const streams = got.filter((m) => m.type === 'khy_stream')
  assert.deepEqual(streams.map((m) => m.event.kind), ['chunk', 'tool_call', 'tool_result'])
  assert.equal(streams[0].event.text, '第一段')

  // [DESIGN-ARCH-225] G6：tool_result 帧此前只带 {tool, ok}，而 ok 还是手机页
  // 唯一没消费的字段 —— 失败与成功在手机上长得一模一样。现在必须带上成败、
  // 耗时与一段有界预览；超长要截断标注，不静默吞尾部。
  const tr = streams[2].event
  assert.equal(tr.tool, 'readFile')
  assert.equal(tr.ok, true)
  assert.equal(tr.elapsed, 1234)
  assert.ok(typeof tr.preview === 'string' && tr.preview.length > 0, '应有结果预览')
  assert.ok(tr.preview.length <= 301, `预览必须有界（实际 ${tr.preview.length}）`)
  assert.ok(!('diff' in tr) && !('input' in tr) && !('affectedFiles' in tr),
    '不得把 diff/input/affectedFiles 下发到手机：会把 WS 帧撑爆，详情归桌面端')

  // 失败必须与成功可区分：ok=false 时帧里就是 false，不能默认成 true。
  hub.consume({ type: 'ai.toolResult', id: gen.id, tool: 'shell', ok: false, elapsed: 90, result: 'EACCES' })
  await new Promise((res) => setTimeout(res, 200))
  const failed = got.filter((m) => m.type === 'khy_stream').pop()
  assert.equal(failed.event.ok, false, '失败必须如实送达')
  assert.equal(failed.event.preview, 'EACCES')

  // 没有 elapsed / result 时（旧 host 或纯工具轮）不得崩，字段缺省即可。
  hub.consume({ type: 'ai.toolResult', id: gen.id, tool: 'noop' })
  await new Promise((res) => setTimeout(res, 200))
  const bare = got.filter((m) => m.type === 'khy_stream').pop()
  assert.equal(bare.event.tool, 'noop')
  assert.equal(bare.event.ok, true)
  assert.equal(bare.event.elapsed, undefined)
  assert.equal(bare.event.preview, undefined)

  hub.consume({ type: 'ai.result', id: gen.id, ok: true, text: '完成', sessionId: 's1' })
  await new Promise((res) => setTimeout(res, 200))
  const ended = got.filter((m) => m.type === 'khy_stream').pop()
  assert.equal(ended.event.kind, 'end')
  assert.equal(ended.event.sessionId, 's1', '结束帧应把会话 id 回给手机')

  const settledStreamCount = got.filter((m) => m.type === 'khy_stream').length
  hub.consume({ type: 'ai.chunk', id: gen.id, chunk: { text: '迟到的流片段' } })
  hub.consume({ type: 'ai.result', id: gen.id, ok: true, text: '迟到的终态' })
  await new Promise((res) => setTimeout(res, 200))
  assert.equal(got.filter((m) => m.type === 'khy_stream').length, settledStreamCount, '终态后的迟到事件必须忽略')

  toHost.length = 0
  ws.send(JSON.stringify({ khy_type: 'khy_session_send_request', requestId: 'q4', sessionId: 's1', text: '新一轮' }))
  await new Promise((res) => setTimeout(res, 200))
  const gen2 = toHost.find((m) => m.type === 'ai.generate')
  assert.ok(gen2, '上一轮结算后应允许新远程请求')
  hub.failActive('host 进程退出，请求已中断')
  await new Promise((res) => setTimeout(res, 200))
  const hostExitEnd = got.filter((m) => m.type === 'khy_stream').pop()
  assert.equal(hostExitEnd.event.kind, 'end')
  assert.equal(hostExitEnd.event.ok, false)
  assert.match(hostExitEnd.event.error, /host 进程退出/)
  const afterFailCount = got.filter((m) => m.type === 'khy_stream').length
  hub.consume({ type: 'ai.result', id: gen2.id, ok: true, text: '迟到的成功' })
  await new Promise((res) => setTimeout(res, 200))
  assert.equal(got.filter((m) => m.type === 'khy_stream').length, afterFailCount, 'host exit 后的迟到终态必须忽略')

  // 手机转达审批 → host ai.controlResponse
  toHost.length = 0
  ws.send(JSON.stringify({ khy_type: 'khy_control_response', requestId: 'ctl1', response: { behavior: 'allow' } }))
  await new Promise((res) => setTimeout(res, 200))
  const ctl = toHost.find((m) => m.type === 'ai.controlResponse')
  assert.equal(ctl.requestId, 'ctl1')
  assert.deepEqual(ctl.response, { behavior: 'allow' })

  ws.close()
  await hub.stop()
})

test('host 不可达时如实报错，不静默成功', async () => {
  const events = []
  const hub = createRemoteHub({
    sendToHost: () => {},
    hostAlive: () => false,
    getWorkspaceRoot: async () => 'D:/Portable/khy-os',
    onEvent: (e) => events.push(e),
  })
  await hub.start({ lanEnabled: false })
  const s = hub.status()
  const url = new URL(s.url)
  const ws = new WebSocket(`ws://${url.host}/r/ws`)
  const got = []
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)))
  await new Promise((res) => { ws.onopen = res })
  ws.send(JSON.stringify({ khy_type: 'khy_bootstrap_request', pairCode: s.pairCode, deviceInfo: { name: 'p2' } }))
  await new Promise((res) => setTimeout(res, 250))
  await hub.approve(hub.status().pending[0].pairingId, 'operator')
  await new Promise((res) => setTimeout(res, 400))
  const tasks = got.find((m) => m.type === 'khy_task_list_response')
  assert.ok(!tasks || tasks.ok !== true, 'host 不可达时不得返回成功的任务列表')
  ws.close()
  await hub.stop()
})

test('probeBridge 只认 bridge 的 /health，不被端口段里的其他 200 页面骗到', async () => {
  const http = await import('node:http')
  const { hub } = harness()
  // 假「别的应用」：任何路径都 200 + HTML（实机 9223 上的 WebView devtools 页就是这样）。
  const decoy = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end("<html><head><title>WebView remote debugging</title></head></html>")
  })
  await new Promise((res) => decoy.listen(0, '127.0.0.1', res))
  const decoyPort = decoy.address().port
  try {
    const r = await hub.probeBridge({ basePort: decoyPort })
    assert.equal(r.found, false, '只有 200 HTML 的端口不是 bridge')
    assert.match(String(r.error), /khy bridge start/, '探不到时要给出可执行的下一步')
  } finally {
    await new Promise((res) => decoy.close(res))
  }

  // 真 bridge 的应答形状必须仍然认得出来（/health → {status:'ok', clients:N}）。
  const bridge = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', clients: 0 }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((res) => bridge.listen(0, '127.0.0.1', res))
  const bridgePort = bridge.address().port
  try {
    const r = await hub.probeBridge({ basePort: bridgePort })
    assert.equal(r.found, true)
    assert.equal(r.port, bridgePort)
    assert.match(String(r.url), new RegExp(`:${bridgePort}$`))
  } finally {
    await new Promise((res) => bridge.close(res))
  }
})
