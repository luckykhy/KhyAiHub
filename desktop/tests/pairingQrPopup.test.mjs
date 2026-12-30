import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const {
  isPairingQrPopupEnabled,
  resolveDesktopBackendSrc,
  resolveDesktopMobileHandler,
  resolvePairingAdbExecutable,
  renderPairingQrHtml,
} = await import(pathToFileURL(path.resolve(here, '../src/main/pairingQrPopup.ts')).href)

test('popup toggle defaults on and accepts explicit off values', () => {
  assert.equal(isPairingQrPopupEnabled({}), true)
  assert.equal(isPairingQrPopupEnabled({ KHY_PAIRING_QR_POPUP: '1' }), true)
  assert.equal(isPairingQrPopupEnabled({ KHY_PAIRING_QR_POPUP: '0' }), false)
  assert.equal(isPairingQrPopupEnabled({ KHY_PAIRING_QR_POPUP: 'off' }), false)
})

test('resolves backend src and adb executable without hardcoded absolute paths', () => {
  const src = resolveDesktopBackendSrc({})
  assert.ok(src.endsWith(path.join('runtime', 'node', 'backend', 'src')))
  assert.equal(resolvePairingAdbExecutable(src, { KHY_PAIRING_QR_ADB: 'adb-custom' }), 'adb-custom')
  assert.equal(resolvePairingAdbExecutable(src, { KHY_PHONE_BRIDGE_ADB: 'adb-phone' }), 'adb-phone')
})

test('resolves the moved terminal mobile handler used by QR generation', () => {
  const src = resolveDesktopBackendSrc({})
  const handler = resolveDesktopMobileHandler(src, {})
  assert.ok(handler.endsWith(path.join('terminal', 'src', 'cli', 'handlers', 'mobile.js')))
  assert.equal(fs.existsSync(handler), true)
})

test('success HTML renders QR data URL, endpoint and ticket badge', () => {
  const html = renderPairingQrHtml({
    ok: true,
    payload: '{"apiBaseUrl":"http://192.168.1.9:3000"}',
    dataUrl: 'data:image/png;base64,AAAA',
    apiBaseUrl: 'http://192.168.1.9:3000',
    wssPort: 8792,
    ticketAttached: true,
    expiresAt: 1,
    ttlMs: 120000,
    hostStarted: true,
  })
  assert.ok(html.includes('src="data:image/png;base64,AAAA"'))
  assert.ok(html.includes('http://192.168.1.9:3000'))
  assert.ok(html.includes('8792'))
  assert.ok(html.includes('120s 内有效'))
  assert.ok(html.includes('window.close()'))
  assert.ok(!html.includes('{"apiBaseUrl"'), 'payload itself must not be echoed in the window')
})

test('error HTML escapes message and guidance', () => {
  const html = renderPairingQrHtml({
    ok: false,
    code: 'host_start_failed',
    message: '启动失败 <script>alert(1)</script>',
    guidance: '请检查 & 重试',
  })
  assert.ok(html.includes('无法生成配对二维码'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(html.includes('请检查 &amp; 重试'))
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(!html.includes('data:image/png'))
})
