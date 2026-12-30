import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const {
  createHostSupervisor,
  HOST_SUPERVISOR_BACKOFF_MS,
  HOST_SUPERVISOR_MAX_CONSECUTIVE_FAILURES,
  HOST_SUPERVISOR_ALIVE_RESET_MS,
} = await import(pathToFileURL(path.resolve(here, '../src/main/hostSupervisor.ts')).href)

const LOG_PREFIX = '[host-supervisor] '

function parseLogLine(line) {
  assert.ok(line.startsWith(LOG_PREFIX), `结构化日志必须以统一前缀开头: ${line}`)
  return JSON.parse(line.slice(LOG_PREFIX.length))
}

// Fake clock + fake timers: the supervisor is driven deterministically, no
// real host process, no sleeping. spawn() only records the fake time.
function createHarness(options = {}) {
  let time = 0
  let nextTimerId = 1
  const timers = []
  const spawnTimes = []
  const logs = []
  const giveUps = []

  const fakeTimers = {
    setTimeout(callback, ms) {
      const timer = { id: nextTimerId++, at: time + ms, callback, cancelled: false, fired: false }
      timers.push(timer)
      return timer.id
    },
    clearTimeout(id) {
      const timer = timers.find((t) => t.id === id)
      if (timer) timer.cancelled = true
    },
  }

  const supervisor = createHostSupervisor({
    spawn: () => {
      spawnTimes.push(time)
    },
    now: () => time,
    timers: fakeTimers,
    log: (line) => logs.push(line),
    onGiveUp: (info) => giveUps.push(info),
    ...options,
  })

  function advance(ms) {
    const target = time + ms
    for (;;) {
      const pending = timers
        .filter((t) => !t.cancelled && !t.fired && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)
      if (pending.length === 0) break
      const timer = pending[0]
      timer.fired = true
      time = timer.at
      timer.callback()
    }
    time = target
  }

  function events(name) {
    return logs.map(parseLogLine).filter((entry) => entry.event === name)
  }

  return { supervisor, advance, spawnTimes, logs, giveUps, events, getTime: () => time }
}

test('退避曲线常量与失败上限是规格值', () => {
  assert.deepEqual(HOST_SUPERVISOR_BACKOFF_MS, [1000, 2000, 4000, 8000, 16000, 30000])
  assert.equal(HOST_SUPERVISOR_MAX_CONSECUTIVE_FAILURES, 5)
  assert.equal(HOST_SUPERVISOR_ALIVE_RESET_MS, 60_000)
})

test('连续失败按 1s→2s→4s→8s 退避；第 5 次失败后第 6 次尝试直接 park', () => {
  const h = createHarness()
  h.supervisor.start()
  assert.equal(h.spawnTimes.length, 1)

  h.supervisor.noteExit(1) // 连续失败 1 -> 1s
  h.advance(999)
  assert.equal(h.spawnTimes.length, 1, '退避未到点不得重启')
  h.advance(1)
  assert.equal(h.spawnTimes.length, 2)

  h.supervisor.noteExit(1) // 连续失败 2 -> 2s
  h.advance(1999)
  assert.equal(h.spawnTimes.length, 2)
  h.advance(1)
  assert.equal(h.spawnTimes.length, 3)

  h.supervisor.noteExit(1) // 连续失败 3 -> 4s
  h.advance(3999)
  assert.equal(h.spawnTimes.length, 3)
  h.advance(1)
  assert.equal(h.spawnTimes.length, 4)

  h.supervisor.noteExit(1) // 连续失败 4 -> 8s
  h.advance(7999)
  assert.equal(h.spawnTimes.length, 4)
  h.advance(1)
  assert.equal(h.spawnTimes.length, 5)

  h.supervisor.noteExit(1) // 连续失败 5 -> park，不再有第 6 次尝试
  assert.equal(h.spawnTimes.length, 5)
  assert.equal(h.supervisor.isParked(), true)
  assert.deepEqual(
    h.events('host.restart_scheduled').map((entry) => entry.delayMs),
    [1000, 2000, 4000, 8000],
  )
  assert.deepEqual(h.giveUps, [{ attempts: 5, consecutiveFailures: 5 }])

  // park 之后时间再久也不重启，除非显式 unpark()
  h.advance(30 * 60 * 1000)
  assert.equal(h.spawnTimes.length, 5)
  assert.equal(h.supervisor.getState().stopped, false)
})

test('完整退避曲线含 16s/30s，且 30s 封顶（提高失败上限时）', () => {
  const expectedDelays = [1000, 2000, 4000, 8000, 16000, 30000, 30000]
  const h = createHarness({ maxConsecutiveFailures: expectedDelays.length + 1 })
  h.supervisor.start()
  assert.equal(h.spawnTimes.length, 1)

  for (let i = 0; i < expectedDelays.length; i += 1) {
    h.supervisor.noteExit(1)
    h.advance(expectedDelays[i] - 1)
    assert.equal(h.spawnTimes.length, i + 1, `第 ${i + 1} 次退避未到点不得重启`)
    h.advance(1)
    assert.equal(h.spawnTimes.length, i + 2)
  }

  h.supervisor.noteExit(1) // 第 8 次连续失败 -> park
  assert.equal(h.supervisor.isParked(), true)
  assert.equal(h.spawnTimes.length, 8)
  assert.deepEqual(
    h.events('host.restart_scheduled').map((entry) => entry.delayMs),
    expectedDelays,
  )
})

test('host 存活满 60s 清零失败计数，下一次退出从 1s 重新退避', () => {
  const h = createHarness()
  h.supervisor.start()
  h.supervisor.noteExit(1)
  h.advance(1000) // 第 2 次尝试
  assert.equal(h.supervisor.getState().consecutiveFailures, 1)

  h.advance(60_000) // 存活满 60s：alive 定时器清零计数
  assert.equal(h.events('host.alive').length, 1)
  assert.equal(h.supervisor.getState().consecutiveFailures, 0)

  h.supervisor.noteExit(1)
  assert.equal(h.supervisor.getState().consecutiveFailures, 1)
  assert.equal(h.events('host.restart_scheduled').at(-1).delayMs, 1000)
})

test('未满 60s 的退出继续累计失败次数（不重置）', () => {
  const h = createHarness()
  h.supervisor.start()
  h.supervisor.noteExit(1)
  assert.equal(h.supervisor.getState().consecutiveFailures, 1)
  h.advance(1000) // 第 2 次尝试，存活远不足 60s
  h.supervisor.noteExit(1)
  assert.equal(h.supervisor.getState().consecutiveFailures, 2)
  assert.equal(h.events('host.restart_scheduled').at(-1).delayMs, 2000)
  assert.equal(h.events('host.alive').length, 0)
})

test('stop() 阻止后续重启并清掉待发定时器', () => {
  const h = createHarness()
  h.supervisor.start()
  h.supervisor.noteExit(1) // 已有待发的 1s 重启
  h.supervisor.stop()
  h.advance(60 * 60 * 1000)
  assert.equal(h.spawnTimes.length, 1, 'stop 后不得再 cold start')
  assert.equal(h.supervisor.getState().stopped, true)
  h.supervisor.start()
  assert.equal(h.spawnTimes.length, 1, 'stop 后显式 start 也被拒绝')
})

test('park 后只有显式 unpark() 放行一次新尝试', () => {
  const h = createHarness()
  h.supervisor.start()
  const delays = [1000, 2000, 4000, 8000]
  for (let i = 0; i < 5; i += 1) {
    h.supervisor.noteExit(1)
    if (i < delays.length) h.advance(delays[i])
  }
  assert.equal(h.supervisor.isParked(), true)
  assert.equal(h.spawnTimes.length, 5)

  h.supervisor.unpark()
  assert.equal(h.supervisor.isParked(), false)
  assert.equal(h.spawnTimes.length, 6, 'unpark 立即放行一次新的冷启动')
  assert.equal(h.supervisor.getState().consecutiveFailures, 0)

  h.supervisor.noteExit(1)
  assert.equal(h.events('host.restart_scheduled').at(-1).delayMs, 1000)
})

test('canRestart=false（退出中/窗口全关）时不重启，窗口回来后 start() 放行', () => {
  let allowed = false
  const h = createHarness({ canRestart: () => allowed })
  h.supervisor.start()
  h.supervisor.noteExit(1)
  h.advance(60_000)
  assert.equal(h.spawnTimes.length, 1)
  assert.equal(h.events('host.restart_blocked').length, 1)
  assert.equal(h.supervisor.isParked(), false, '被闸门挡住不等于 park')

  allowed = true
  h.supervisor.start('activate')
  assert.equal(h.spawnTimes.length, 2)
})

test('spawn 同步抛错按一次失败计入退避，不炸穿调用方', () => {
  const h = createHarness({
    spawn: () => {
      throw new Error('fork failed')
    },
  })
  h.supervisor.start()
  assert.equal(h.events('host.spawn_error').length, 1)
  assert.equal(h.supervisor.getState().consecutiveFailures, 1)
  assert.equal(h.events('host.restart_scheduled').at(-1).delayMs, 1000)
  h.advance(1000)
  assert.equal(h.events('host.spawn_error').length, 2)
  assert.equal(h.supervisor.getState().consecutiveFailures, 2)
})

test('每次尝试恰好一条结构化 JSON 日志，内容只含事件/计数', () => {
  const h = createHarness()
  h.supervisor.start()
  h.supervisor.noteExit(1)
  h.advance(1000)
  h.supervisor.noteExit(1)

  const starts = h.events('host.start')
  assert.equal(starts.length, h.spawnTimes.length)
  assert.deepEqual(starts.map((entry) => entry.reason), ['start', 'restart'])
  for (const line of h.logs) {
    const entry = parseLogLine(line)
    assert.equal(typeof entry.event, 'string')
    assert.equal(typeof entry.ts, 'number')
    // 不允许把请求内容/密钥带进日志：仅事件名与计数类字段
    for (const key of Object.keys(entry)) {
      assert.ok(
        ['event', 'ts', 'attempt', 'attempts', 'reason', 'consecutiveFailures', 'delayMs', 'aliveMs', 'code', 'maxConsecutiveFailures', 'why', 'error'].includes(key),
        `日志字段白名单外的字段: ${key}`,
      )
    }
  }
})
