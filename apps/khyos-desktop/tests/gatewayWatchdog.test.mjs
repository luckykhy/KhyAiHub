import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const {
  createGatewayWatchdog,
  GATEWAY_WATCHDOG_DEAD_STRIKES,
  GATEWAY_WATCHDOG_MAX_CONSECUTIVE_RECOVERIES,
  GATEWAY_WATCHDOG_ENV,
} = await import(pathToFileURL(path.resolve(here, '../src/main/keyManager/gatewayWatchdog.ts')).href)

const LOG_PREFIX = '[gateway-watchdog] '

function parseLogLine(line) {
  assert.ok(line.startsWith(LOG_PREFIX), `结构化日志必须以统一前缀开头: ${line}`)
  return JSON.parse(line.slice(LOG_PREFIX.length))
}

// 决策逻辑全走注入面：没有真实进程、真实网络、真实定时器。checkOnce 由测试
// 直接驱动（生产入口是 setInterval → checkOnce，同一函数）。
function createHarness(options = {}) {
  let time = 0
  const probes = []
  const ensures = []
  const kills = []
  const logs = []

  const deps = {
    probeHealth: async () => {
      probes.push(time)
      return options.alive !== false
    },
    ensureProxy: async () => {
      ensures.push(time)
      return { ok: true, endpoint: options.ensureEndpoint || 'http://127.0.0.1:9100' }
    },
    readRuntimeEndpoint: () => {
      if (options.runtimeEndpoint === undefined) return 'http://127.0.0.1:9100'
      // 模拟真实世界：脱离式拉起成功后网关会把运行时文件写出来
      if (options.runtimeEndpoint === '' && ensures.length > 0) return 'http://127.0.0.1:9100'
      return options.runtimeEndpoint
    },
    readRuntimePid: () => (options.runtimePid === undefined ? 4242 : options.runtimePid),
    killProcess: (pid) => {
      kills.push({ pid, at: time })
    },
    isGatewayNeeded: async () => (options.needed === undefined ? true : options.needed),
    env: options.env ?? {},
    now: () => time,
    log: (line) => logs.push(line),
    intervalMs: options.intervalMs ?? 30_000,
    probeTimeoutMs: 1_000,
    deadStrikes: options.deadStrikes,
    maxConsecutiveRecoveries: options.maxConsecutiveRecoveries,
    parkMs: options.parkMs ?? 10 * 60_000,
  }
  const watchdog = createGatewayWatchdog(deps)
  return {
    watchdog,
    probes,
    ensures,
    kills,
    logs,
    events: () => logs.map((l) => parseLogLine(l)),
    advance: (ms) => {
      time += ms
    },
  }
}

test('module constants: two dead strikes, three recoveries then park', () => {
  assert.equal(GATEWAY_WATCHDOG_DEAD_STRIKES, 2)
  assert.equal(GATEWAY_WATCHDOG_MAX_CONSECUTIVE_RECOVERIES, 3)
})

test('healthy gateway → probe only, no kill, no ensure', async () => {
  const h = createHarness({ alive: true })
  await h.watchdog.checkOnce('test')
  assert.equal(h.probes.length, 1)
  assert.equal(h.kills.length, 0)
  assert.equal(h.ensures.length, 0)
  const events = h.events()
  assert.ok(events.every((e) => !['watchdog.recover', 'watchdog.self_heal'].includes(e.event)))
})

test('single dead probe does NOT act (busy-streaming grace)', async () => {
  const h = createHarness({ alive: false })
  await h.watchdog.checkOnce('test')
  assert.equal(h.probes.length, 1)
  assert.equal(h.kills.length, 0)
  assert.equal(h.ensures.length, 0)
  const dead = h.events().find((e) => e.event === 'watchdog.dead')
  assert.equal(dead?.fields?.strike, 1)
})

test('two consecutive dead probes → kill stale pid + detached bring-up + self-heal count', async () => {
  const h = createHarness({ alive: false, runtimePid: 4242 })
  await h.watchdog.checkOnce('t1')
  await h.watchdog.checkOnce('t2')
  assert.deepEqual(h.kills.map((k) => k.pid), [4242])
  assert.equal(h.ensures.length, 1)
  const heal = h.events().find((e) => e.event === 'watchdog.self_heal')
  assert.equal(heal?.fields?.kind, 'restart')
  assert.equal(heal?.fields?.selfHealCount, 1)
  assert.ok(h.watchdog.snapshot().lastSelfHeal?.startsWith('restart@'))
  // 自愈后连败清零：第三次探测仍死时要重新积两连败才再动手
  await h.watchdog.checkOnce('t3')
  assert.equal(h.probes.length, 3)
  assert.equal(h.kills.length, 1)
  await h.watchdog.checkOnce('t4')
  assert.equal(h.kills.length, 2)
})

test('kill switch env disables all action', async () => {
  const h = createHarness({ alive: false, env: { [GATEWAY_WATCHDOG_ENV]: 'off' } })
  h.watchdog.start()
  await h.watchdog.checkOnce('test')
  assert.equal(h.probes.length, 0)
  assert.equal(h.kills.length, 0)
  assert.equal(h.ensures.length, 0)
  const disabled = h.events().find((e) => e.event === 'watchdog.disabled')
  assert.ok(disabled)
})

test('all-direct slots (gateway not needed) → never touches the gateway', async () => {
  const h = createHarness({ alive: false, needed: false })
  await h.watchdog.checkOnce('t1')
  await h.watchdog.checkOnce('t2')
  await h.watchdog.checkOnce('t3')
  assert.equal(h.probes.length, 0)
  assert.equal(h.kills.length, 0)
  assert.equal(h.ensures.length, 0)
})

test('missing runtime endpoint + slots routed → bring-up without kill', async () => {
  const h = createHarness({ alive: false, runtimeEndpoint: '', runtimePid: null })
  await h.watchdog.checkOnce('t1')
  await h.watchdog.checkOnce('t2')
  assert.equal(h.kills.length, 0) // 没有 PID 可杀
  assert.equal(h.ensures.length, 1)
  const heal = h.events().find((e) => e.event === 'watchdog.self_heal')
  assert.equal(heal?.fields?.kind, 'bringup')
})

test('three consecutive recoveries without health → park, no further action until expiry', async () => {
  const h = createHarness({
    alive: false,
    deadStrikes: 1,
    maxConsecutiveRecoveries: 3,
    parkMs: 10 * 60_000,
  })
  for (let i = 0; i < 3; i++) await h.watchdog.checkOnce(`r${i}`)
  assert.equal(h.ensures.length, 3)
  // 第 4 次死探才 park：连救 3 次的上限在 recover 入口检查
  await h.watchdog.checkOnce('fourth')
  const park = h.events().find((e) => e.event === 'watchdog.park')
  assert.ok(park, '连续 3 次自愈仍不健康后，第 4 次死探必须 park 而不是继续拉起')
  assert.equal(h.ensures.length, 3, 'park 分支不拉起')
  await h.watchdog.checkOnce('during-park')
  await h.watchdog.checkOnce('during-park-2')
  assert.equal(h.ensures.length, 3, 'park 期间不得再动手')
  h.advance(10 * 60_000 + 1)
  await h.watchdog.checkOnce('after-park')
  assert.equal(h.ensures.length, 4, 'park 到点自动解除后恢复动作')
})

test('structured log lines never carry secrets or payloads', async () => {
  const h = createHarness({ alive: false })
  await h.watchdog.checkOnce('t1')
  await h.watchdog.checkOnce('t2')
  for (const line of h.logs) {
    const parsed = JSON.parse(line.slice(LOG_PREFIX.length))
    assert.ok(typeof parsed.event === 'string')
    assert.ok(!/khy-|Bearer|apiKey/.test(line), '日志行不得包含凭据形态字段')
  }
})
