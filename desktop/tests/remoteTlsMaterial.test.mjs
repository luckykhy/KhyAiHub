// F-03 桌面主进程 HTTPS /r 接线契约：证书材料（p12 + passphrase + pinned sha256）
// 校验通过时把 opts.tls 传给 webRemoteControl；指纹不符 / 缺失时禁用 TLS 且
// status 说明原因，HTTP 9413 继续可用。不启 Electron，直接驱动 remote/index.ts。
import { test, after } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import https from 'node:https'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..')
process.env.KHY_OS_DIR = repoRoot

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

// serviceDefaults 在模块加载期读 env：必须在首次 require 后端 serviceDefaults 前定好端口。
const remotePort = await freePort()
const tlsPort = await freePort()
process.env.KHY_REMOTE_PORT = String(remotePort)
process.env.KHY_REMOTE_TLS_PORT = String(tlsPort)
const isolatedEmptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f03-empty-'))
process.env.KHY_DEVICE_LINK_DATA_DIR = isolatedEmptyDir
after(() => {
  try {
    fs.rmSync(isolatedEmptyDir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

const { createRemoteHub } = await import(pathToFileURL(path.resolve(here, '../src/main/remote/index.ts')).href)
const require = createRequire(import.meta.url)
const pathsMod = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/services/crossPlatform/ws/deviceLinkPaths.js'))
const certFixture = require(path.resolve(repoRoot, 'core/runtime/node/backend/src/webRemoteControl/__tests__/deviceLinkTestCert.js'))

function httpsHealth(port) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { host: '127.0.0.1', port, path: '/r/health', rejectUnauthorized: false, timeout: 5000 },
      (res) => {
        let raw = ''
        res.on('data', (c) => { raw += c })
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(raw) })
          } catch (err) {
            reject(err)
          }
        })
      },
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('https timeout')))
  })
}

function makeHarness(extra = {}) {
  const events = []
  const hub = createRemoteHub({
    sendToHost: () => {},
    hostAlive: () => false,
    getWorkspaceRoot: async () => repoRoot,
    onEvent: (e) => events.push(e),
    logger: () => {},
    ...extra,
  })
  return { hub, events }
}

test('resolveDeviceLinkTlsMaterial：夹具证书 + 注入 pin 校验通过；错 pin 拒绝', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f03-cert-ok-'))
  certFixture.writeFixture(tmp)
  try {
    const ok = pathsMod.resolveDeviceLinkTlsMaterial(
      { KHY_DEVICE_LINK_DATA_DIR: tmp },
      { pin: certFixture.FINGERPRINT },
    )
    assert.equal(ok.ok, true, JSON.stringify(ok))
    assert.equal(ok.fingerprint, certFixture.FINGERPRINT)
    assert.equal(ok.p12Path, path.join(tmp, 'device-link.p12'))
    assert.equal(ok.pemPath, path.join(tmp, 'device-link-cert.pem'))
    assert.equal(ok.passphrase, certFixture.PASSPHRASE)
    assert.equal(ok.pinMatch, true)

    const mismatch = pathsMod.resolveDeviceLinkTlsMaterial(
      { KHY_DEVICE_LINK_DATA_DIR: tmp },
      { pin: 'a'.repeat(64) },
    )
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.code, 'cert_pin_mismatch')
    assert.match(mismatch.message, /不一致/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ensureServer：证书材料通过校验 → opts.tls 传后端，HTTPS 监听与 pairUrl 优先 https，HTTP 仍可用', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f03-cert-hub-'))
  certFixture.writeFixture(tmp)
  try {
    let called = 0
    const { hub } = makeHarness({
      resolveTlsMaterial: () => {
        called += 1
        return {
          ok: true,
          p12Path: path.join(tmp, 'device-link.p12'),
          passphrase: certFixture.PASSPHRASE,
          fingerprint: certFixture.FINGERPRINT,
        }
      },
    })
    await hub.start({ lanEnabled: false })
    try {
      assert.equal(called, 1, 'ensureServer 应解析一次证书材料')
      const s = hub.status()
      assert.equal(s.tls.enabled, true, `TLS 应启用：${JSON.stringify(s.tls)}`)
      assert.equal(s.tls.port, tlsPort)
      assert.equal(s.tls.fingerprint, certFixture.FINGERPRINT)
      assert.equal(s.tlsError, null)
      assert.match(s.url, new RegExp(`^https://127\\.0\\.0\\.1:${tlsPort}/r#p=[A-Z0-9]{8}$`))

      // HTTP 9413（本轮 env 端口）浏览器路径保留，health 与页面仍可访问。
      const httpHealth = await fetch(`http://127.0.0.1:${s.port}/r/health`).then((r) => r.json())
      assert.deepEqual(httpHealth, { ok: true, service: 'khy-web-remote' })
      const tlsHealth = await httpsHealth(tlsPort)
      assert.equal(tlsHealth.status, 200)
      assert.deepEqual(tlsHealth.body, { ok: true, service: 'khy-web-remote' })
    } finally {
      await hub.stop()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ensureServer：pin 不符（注入失败结果）→ 禁用 TLS，status 说明原因，HTTP 照常', async () => {
  const { hub } = makeHarness({
    resolveTlsMaterial: () => ({
      ok: false,
      code: 'cert_pin_mismatch',
      message: '证书指纹与内置 pin 不一致（deadbeef !== pin）：已禁用 HTTPS，请同步两端证书后重启',
    }),
  })
  await hub.start({ lanEnabled: false })
  try {
    const s = hub.status()
    assert.equal(s.tls.enabled, false)
    assert.equal(s.tls.port, 0)
    assert.match(String(s.tlsError), /cert_pin_mismatch/)
    assert.match(String(s.tlsError), /禁止|禁用 HTTPS|pin/)
    assert.match(String(s.detail), /HTTPS 未启用/)
    assert.match(s.url, new RegExp(`^http://127\\.0\\.0\\.1:${remotePort}/r#p=`))
    const health = await fetch(`http://127.0.0.1:${s.port}/r/health`).then((r) => r.json())
    assert.deepEqual(health, { ok: true, service: 'khy-web-remote' })
  } finally {
    await hub.stop()
  }
})

test('真实后端解析：夹具证书与生产 pin 不符 → 桌面端禁用 TLS 并在 status 报 cert_pin_mismatch', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f03-cert-real-'))
  certFixture.writeFixture(tmp)
  const prev = process.env.KHY_DEVICE_LINK_DATA_DIR
  process.env.KHY_DEVICE_LINK_DATA_DIR = tmp
  try {
    const { hub } = makeHarness()
    await hub.start({ lanEnabled: false })
    try {
      const s = hub.status()
      assert.equal(s.tls.enabled, false)
      assert.match(String(s.tlsError), /cert_pin_mismatch/)
      assert.match(String(s.tlsError), /指纹与内置 pin 不一致/)
      assert.match(s.url, new RegExp(`^http://127\\.0\\.0\\.1:${remotePort}/r#p=`))
    } finally {
      await hub.stop()
    }
  } finally {
    process.env.KHY_DEVICE_LINK_DATA_DIR = prev
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('真实后端解析：无证书 → 桌面端禁用 TLS 并说明缺失与处置步骤', async () => {
  process.env.KHY_DEVICE_LINK_DATA_DIR = isolatedEmptyDir
  const { hub } = makeHarness()
  await hub.start({ lanEnabled: false })
  try {
    const s = hub.status()
    assert.equal(s.tls.enabled, false)
    assert.match(String(s.tlsError), /cert_missing/)
    assert.match(String(s.tlsError), /证书缺失|预置|迁移|ALLOW_NEW_CERT/)
    assert.match(s.url, /^http:\/\//)
  } finally {
    await hub.stop()
  }
})
