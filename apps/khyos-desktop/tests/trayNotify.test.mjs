import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { classifyWatchdogEvent } = await import(
  pathToFileURL(path.resolve(here, '../src/main/trayNotify.ts')).href
)

const line = (event, fields = {}) =>
  `[gateway-watchdog] ${JSON.stringify({ event, ts: 0, fields })}`

test('自愈成功 → 「已自动恢复」气泡（带端点）', () => {
  const notice = classifyWatchdogEvent(
    line('watchdog.self_heal', { kind: 'restart', ok: true, endpoint: 'http://127.0.0.1:9100' })
  )
  assert.ok(notice)
  assert.match(notice.title, /已自动恢复|恢复/)
  assert.match(notice.body, /http:\/\/127\.0\.0\.1:9100/)
  assert.match(notice.body, /重启/)
})

test('拉起（bringup）文案区分于重启', () => {
  const notice = classifyWatchdogEvent(line('watchdog.self_heal', { kind: 'bringup', ok: true }))
  assert.ok(notice)
  assert.match(notice.body, /重新拉起/)
})

test('自愈失败 → 「自愈未成功」并带原因', () => {
  const notice = classifyWatchdogEvent(
    line('watchdog.self_heal', { kind: 'restart', ok: false, error: 'spawn EPERM' })
  )
  assert.ok(notice)
  assert.match(notice.title, /未成功/)
  assert.match(notice.body, /spawn EPERM/)
})

test('自愈暂停 → 告知暂停分钟数与手动入口', () => {
  const notice = classifyWatchdogEvent(line('watchdog.park', { parkMs: 600000 }))
  assert.ok(notice)
  assert.match(notice.body, /10 分钟/)
  assert.match(notice.body, /重启网关/)
})

test('其它看护事件与非看护日志 → 不弹气泡', () => {
  assert.equal(classifyWatchdogEvent(line('watchdog.dead', { strike: 1 })), null)
  assert.equal(classifyWatchdogEvent('[proxy] Using auth token from env'), null)
  assert.equal(classifyWatchdogEvent('[gateway-watchdog] {bad json'), null)
  assert.equal(classifyWatchdogEvent(''), null)
})
