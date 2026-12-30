// F-06 桌面主进程：deviceLinkNotifications/Read/Dismiss 从 device-link-runtime.json
// 读 adminPort+adminToken，只打 127.0.0.1 loopback admin 的 /notifications*（无 JWT，
// 不走 REST authMiddleware）；token 不回显、失败 fail-soft。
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
const tempProjectHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f06-main-'))
const isolatedCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f06-main-cert-'))
process.env.KHY_PROJECT_DATA_HOME = tempProjectHome
process.env.KHY_DEVICE_LINK_DATA_DIR = isolatedCertDir

const require = createRequire(import.meta.url)
const dataHome = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/utils/dataHome.js'))
if (typeof dataHome._resetStorageCaches === 'function') dataHome._resetStorageCaches()
const runtimeMod = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/utils/deviceLinkRuntime.js'))
const mod = await import(pathToFileURL(path.resolve(here, '../src/main/deviceLinkNotifications.ts')).href)

after(() => {
  runtimeMod.clearDeviceLinkRuntime()
  for (const dir of [tempProjectHome, isolatedCertDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

function startFakeAdmin(handler) {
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

test('loopback admin 调用：带 adminToken、无 Authorization/JWT、路径只走 /notifications*', async () => {
  const admin = await startFakeAdmin((req) => {
    if (req.method === 'GET' && req.url.startsWith('/notifications')) {
      return {
        status: 200,
        body: {
          ok: true,
          status: 'ok',
          enabled: true,
          authorized: true,
          listenerConnected: true,
          count: 2,
          unread: 1,
          notifications: [
            { id: 'n2', key: 'key-n2', title: '新通知', body: '正文', status: 'unread', timestamp: 2000 },
            { id: 'n1', key: 'key-n1', title: '旧通知', body: '正文', status: 'read', timestamp: 1000 },
          ],
        },
      }
    }
    return {
      status: 200,
      body: { ok: true, updated: 1, count: 2, unread: 0, control: { msgId: 'ctrl-1', keys: 1, sent: true } },
    }
  })
  const adminToken = `f06-admin-token-${process.pid}`
  runtimeMod.writeDeviceLinkRuntime({ adminPort: admin.port, adminToken, wssPort: 8792 })
  try {
    const listed = await mod.deviceLinkNotifications({ query: { limit: 20, unread: true } })
    assert.equal(listed.ok, true, JSON.stringify(listed))
    assert.equal(listed.notifications.length, 2)
    assert.equal(listed.status, 'ok')
    assert.equal(listed.unread, 1)
    assert.equal(JSON.stringify(listed).includes(adminToken), false, '返回体不得回显 adminToken')

    const read = await mod.deviceLinkRead({ ids: ['n1'] })
    assert.equal(read.ok, true)
    assert.equal(read.updated, 1)

    const dismissed = await mod.deviceLinkDismiss({ id: 'n2' })
    assert.equal(dismissed.ok, true)
    assert.equal(dismissed.control.sent, true)

    assert.equal(admin.received.length, 3)
    const [getReq, readReq, dismissReq] = admin.received
    assert.equal(getReq.method, 'GET')
    assert.equal(getReq.url, '/notifications?limit=20&unread=1')
    assert.equal(getReq.headers['x-khy-admin-token'], adminToken)
    assert.equal(getReq.headers.host, `127.0.0.1:${admin.port}`, '只打 127.0.0.1 loopback')
    assert.equal(getReq.headers.authorization, undefined, '无 JWT/Authorization 头')
    assert.equal(getReq.headers.origin, undefined)

    assert.equal(readReq.method, 'POST')
    assert.equal(readReq.url, '/notifications/read')
    assert.equal(readReq.headers['x-khy-admin-token'], adminToken)
    assert.match(String(readReq.headers['content-type']), /^application\/json/)
    assert.deepEqual(readReq.body, { ids: ['n1'] })
    assert.equal(readReq.headers.authorization, undefined)

    assert.equal(dismissReq.method, 'POST')
    assert.equal(dismissReq.url, '/notifications/dismiss')
    assert.equal(dismissReq.headers['x-khy-admin-token'], adminToken)
    assert.deepEqual(dismissReq.body, { id: 'n2' })
    assert.equal(dismissReq.headers.authorization, undefined)

    // 不碰 REST authMiddleware 路径。
    for (const req of admin.received) {
      assert.ok(req.url.startsWith('/notifications'), `应只访问 loopback admin /notifications*：${req.url}`)
      assert.equal(req.url.includes('/api/'), false)
      assert.equal(/auth/i.test(req.url), false)
    }
  } finally {
    await new Promise((resolve) => admin.server.close(resolve))
  }
})

test('无 token / admin 不可达 / 401：fail-soft 不抛错、日志不泄露 token', async () => {
  const closedPort = await freePort()
  runtimeMod.writeDeviceLinkRuntime({ adminPort: closedPort, adminToken: '' })
  const logs = []
  const noToken = await mod.deviceLinkNotifications({ logger: (line) => logs.push(line) })
  assert.equal(noToken.ok, false)
  assert.equal(noToken.code, 'admin_token_missing')
  assert.match(noToken.error, /adminToken/)
  assert.match(noToken.error, /khy server start/)
  assert.ok(logs.some((line) => /跳过调用|adminToken/.test(line)))
  assert.equal(logs.join('\n').includes('Bearer'), false)

  const secretToken = `secret-token-${process.pid}-DO-NOT-LOG`
  runtimeMod.writeDeviceLinkRuntime({ adminPort: closedPort, adminToken: secretToken })
  const started = Date.now()
  const unreachable = await mod.deviceLinkDismiss({ id: 'n1' }, {
    logger: (line) => logs.push(line),
    timeoutMs: 900,
  })
  assert.equal(unreachable.ok, false)
  assert.ok(['admin_unreachable', 'admin_timeout'].includes(unreachable.code))
  assert.ok(Date.now() - started < 3000, 'loopback 连接失败/超时应快速返回')
  assert.ok(logs.some((line) => /notifications/.test(line)))
  assert.equal(logs.join('\n').includes(secretToken), false, '日志不得回显 adminToken')

  // 401：错误文案给出下一步，不泄露 token。
  const admin = await startFakeAdmin(() => ({ status: 401, body: { ok: false, error: 'unauthorized' } }))
  runtimeMod.writeDeviceLinkRuntime({ adminPort: admin.port, adminToken: secretToken })
  try {
    const rejected = await mod.deviceLinkRead({ all: true }, { logger: (line) => logs.push(line) })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'admin_http_401')
    assert.match(rejected.error, /adminToken/)
    assert.match(rejected.error, /重启/)
    assert.equal(JSON.stringify(rejected).includes(secretToken), false)
    assert.equal(logs.join('\n').includes(secretToken), false)
  } finally {
    await new Promise((resolve) => admin.server.close(resolve))
  }
})

test('主进程接线源码契约：IPC 通道登记、preload 暴露、只走 loopback admin 不走 auth REST', () => {
  const mainSrc = fs.readFileSync(path.resolve(here, '../src/main/index.ts'), 'utf8')
  const preloadSrc = fs.readFileSync(path.resolve(here, '../src/preload/index.ts'), 'utf8')
  const moduleSrc = fs.readFileSync(path.resolve(here, '../src/main/deviceLinkNotifications.ts'), 'utf8')

  for (const channel of ['deviceLink:notifications', 'deviceLink:read', 'deviceLink:dismiss']) {
    assert.match(mainSrc, new RegExp(`ipcHandleOnce\\('${channel.replace(':', '\\:')}'`), `main 应注册 ${channel}`)
    assert.ok(preloadSrc.includes(`ipcRenderer.invoke('${channel}'`), `preload 应 invoke ${channel}`)
  }
  for (const fn of ['deviceLinkNotifications', 'deviceLinkRead', 'deviceLinkDismiss']) {
    assert.ok(preloadSrc.includes(`${fn}:`), `preload 应暴露 ${fn}`)
    assert.ok(moduleSrc.includes(`export async function ${fn}`), `主进程模块应导出 ${fn}`)
  }

  assert.match(moduleSrc, /deviceLinkRuntime\.js/)
  assert.match(moduleSrc, /x-khy-admin-token/)
  assert.match(moduleSrc, /http:\/\/127\.0\.0\.1:\$\{adminPort\}/)
  const code = moduleSrc.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(code.includes('Authorization'), false, '通知镜像不得使用 JWT Authorization')
  assert.equal(code.includes('authMiddleware'), false, '通知镜像不得走 REST authMiddleware')
  assert.equal(code.includes('/api/'), false, '通知镜像不得打 /api REST 路径')
  // token 只来自 runtime 文件，不写日志。
  assert.match(moduleSrc, /opts\.logger\?\.\(`\[notifications\]/)
})
