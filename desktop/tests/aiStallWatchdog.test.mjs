import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const mod = await import(pathToFileURL(path.resolve(here, '../src/main/aiStallWatchdog.ts')).href)
const { AiStallWatchdog, stallErrorMessage, stallErrorCode, STALL_DEFAULT_FIRST_TOKEN_MS, STALL_DEFAULT_IDLE_MS } = mod

// 确定性时钟 + 定时器：看门狗的每条断言都是「推进到某个毫秒时发生/不发生什么」，
// 用真实 sleep 会既慢又抖（网关看护测试踩过），因此注入而不是等待。
function makeClock() {
  let now = 0
  let seq = 0
  const pending = new Map()
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) {
        seq += 1
        pending.set(seq, { fn, at: now + Math.max(0, ms) })
        return seq
      },
      clearTimeout(handle) {
        pending.delete(handle)
      },
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let pickId = null
        let pick = null
        for (const [id, timer] of pending) {
          if (timer.at > target) continue
          if (!pick || timer.at < pick.at) {
            pickId = id
            pick = timer
          }
        }
        if (!pick) break
        pending.delete(pickId)
        now = pick.at
        pick.fn()
      }
      now = target
    },
    pendingCount: () => pending.size,
  }
}

function makeWatchdog(overrides = {}) {
  const clock = makeClock()
  const fires = []
  const logs = []
  const watchdog = new AiStallWatchdog({
    onStall: (fire) => fires.push(fire),
    env: {},
    now: clock.now,
    timers: clock.timers,
    log: (line) => logs.push(line),
    ...overrides,
  })
  return { clock, fires, logs, watchdog }
}

test('默认预算是 120s 首 token / 180s 流空闲', () => {
  const { watchdog } = makeWatchdog()
  assert.equal(watchdog.enabled, true)
  assert.equal(watchdog.firstTokenMs, STALL_DEFAULT_FIRST_TOKEN_MS)
  assert.equal(watchdog.idleMs, STALL_DEFAULT_IDLE_MS)
  assert.equal(STALL_DEFAULT_FIRST_TOKEN_MS, 120_000)
  assert.equal(STALL_DEFAULT_IDLE_MS, 180_000)
})

test('首 token：预算内不响，到点按 waiting_first_token 报一次', () => {
  const { clock, fires, watchdog } = makeWatchdog()
  assert.equal(watchdog.arm('ai_1'), true)
  clock.advance(119_000)
  assert.equal(fires.length, 0, '119s 仍在预算内')
  clock.advance(1_000)
  assert.deepEqual(fires, [
    { id: 'ai_1', phase: 'waiting_first_token', silentMs: 120_000, budgetMs: 120_000 },
  ])
  assert.equal(watchdog.size(), 0, '报过之后自行摘表')
  assert.equal(clock.pendingCount(), 0, '不能留下还在跑的计时器')
})

test('第一个真实流事件把阶段推进到 streaming，预算换成流空闲', () => {
  const { clock, fires, watchdog } = makeWatchdog()
  watchdog.arm('ai_2')
  clock.advance(60_000)
  assert.equal(watchdog.touch('ai_2'), true)
  const snap = watchdog.snapshot()
  assert.equal(snap.tracked[0].phase, 'streaming')
  clock.advance(179_000)
  assert.equal(fires.length, 0, '已开始输出后不该按首 token 预算掐断')
  clock.advance(1_000)
  assert.equal(fires.length, 1)
  assert.equal(fires[0].phase, 'streaming', '吐过内容再停住走 stream_idle 文案')
  assert.equal(fires[0].silentMs, 180_000)
})

test('持续活动会一直续命（不会因为总时长到点而误杀）', () => {
  const { clock, fires, watchdog } = makeWatchdog()
  watchdog.arm('ai_3')
  for (let i = 0; i < 20; i += 1) {
    clock.advance(100_000)
    watchdog.touch('ai_3')
  }
  assert.equal(fires.length, 0, '每次活动都重置静默段，2000s 的长回答照样活着')
})

test('等人类决策时停表，决策回来重新给一整段预算', () => {
  const { clock, fires, watchdog } = makeWatchdog()
  watchdog.arm('ai_4')
  clock.advance(30_000)
  watchdog.touch('ai_4')
  clock.advance(10_000)
  assert.equal(watchdog.hold('ai_4'), true)
  clock.advance(600_000)
  assert.equal(fires.length, 0, '在等用户点「允许」的 10 分钟里不许掐断')
  assert.equal(watchdog.snapshot().tracked[0].held, true)
  watchdog.resume('ai_4')
  clock.advance(179_000)
  assert.equal(fires.length, 0)
  clock.advance(1_000)
  assert.equal(fires.length, 1, 'resume 后满额 180s 才到点')
})

test('结算摘表后计时器不再响（迟到回调必须是空操作）', () => {
  const { clock, fires, watchdog, logs } = makeWatchdog()
  watchdog.arm('ai_5')
  assert.equal(watchdog.disarm('ai_5'), true)
  clock.advance(1_000_000)
  assert.equal(fires.length, 0)
  assert.equal(watchdog.size(), 0)
  assert.deepEqual(logs, [])
  assert.equal(watchdog.disarm('ai_5'), false, '重复摘表返回 false')
})

test('未登记的 id 一律忽略（自动化跑批的 id 不该被看护）', () => {
  const { watchdog, clock, fires } = makeWatchdog()
  assert.equal(watchdog.touch('automation_1'), false)
  assert.equal(watchdog.hold('automation_1'), false)
  assert.equal(watchdog.resume('automation_1'), false)
  clock.advance(1_000_000)
  assert.equal(fires.length, 0)
})

test('retainOnly 只保留仍在途的 id', () => {
  const { watchdog } = makeWatchdog()
  watchdog.arm('a')
  watchdog.arm('b')
  watchdog.arm('c')
  assert.equal(watchdog.retainOnly((id) => id !== 'b'), 1)
  assert.deepEqual(watchdog.ids().sort(), ['a', 'c'])
})

test('KHY_DESKTOP_STALL_WATCHDOG 关掉后全部方法退化为空操作', () => {
  const { watchdog, clock, fires } = makeWatchdog({
    env: { KHY_DESKTOP_STALL_WATCHDOG: 'off' },
  })
  assert.equal(watchdog.enabled, false)
  assert.equal(watchdog.arm('ai_6'), false)
  clock.advance(10_000_000)
  assert.equal(fires.length, 0)
  assert.equal(watchdog.size(), 0)
})

test('预算可用 env 覆盖并按 [5s, 30min] 钳位', () => {
  const tight = makeWatchdog({ env: { KHY_DESKTOP_FIRST_TOKEN_TIMEOUT_MS: '45000' } }).watchdog
  assert.equal(tight.firstTokenMs, 45_000)
  const tiny = makeWatchdog({ env: { KHY_DESKTOP_FIRST_TOKEN_TIMEOUT_MS: '10' } }).watchdog
  assert.equal(tiny.firstTokenMs, 5_000, '过小钳到 5s，防呆')
  const huge = makeWatchdog({ env: { KHY_DESKTOP_STREAM_IDLE_TIMEOUT_MS: '99999999' } }).watchdog
  assert.equal(huge.idleMs, 1_800_000, '过大钳到 30min')
  const garbage = makeWatchdog({ env: { KHY_DESKTOP_STREAM_IDLE_TIMEOUT_MS: 'abc' } }).watchdog
  assert.equal(garbage.idleMs, STALL_DEFAULT_IDLE_MS, '解析不了就用默认，不静默变成 0')
})

test('onStall 抛错不会把主进程带崩', () => {
  const { clock, logs, watchdog } = makeWatchdog({
    onStall: () => {
      throw new Error('boom')
    },
  })
  watchdog.arm('ai_7')
  clock.advance(120_000)
  assert.equal(watchdog.size(), 0)
  assert.match(logs.join('\n'), /onStall 回调失败/)
})

test('错误文案与结算码：两种静默给出不同修法', () => {
  const first = { id: 'x', phase: 'waiting_first_token', silentMs: 120_000, budgetMs: 120_000 }
  const idle = { id: 'y', phase: 'streaming', silentMs: 180_000, budgetMs: 180_000 }
  assert.equal(stallErrorCode(first), 'first_token_timeout')
  assert.equal(stallErrorCode(idle), 'stream_idle_timeout')
  const firstMsg = stallErrorMessage(first)
  assert.match(firstMsg, /120 秒没有任何响应/)
  assert.match(firstMsg, /重试/, '文案必须给动作')
  assert.match(firstMsg, /模型管理/, '文案必须给修法入口')
  const idleMsg = stallErrorMessage(idle)
  assert.match(idleMsg, /180 秒/)
  assert.notEqual(firstMsg, idleMsg)
})

test('钉选通道写进到点文案：说清「钉选时不自动切通道」', () => {
  const base = { id: 'z', phase: 'waiting_first_token', silentMs: 120_000, budgetMs: 120_000 }
  const plain = stallErrorMessage(base)
  const pinned = stallErrorMessage({ ...base, context: { pinnedAdapter: 'api' } })
  assert.ok(!plain.includes('钉选'), '没钉选时不该提钉选，免得误导')
  assert.match(pinned, /钉选通道「api」/)
  assert.match(pinned, /不自动切到其它通道/)
  assert.match(pinned, /模型管理/)
})

test('arm 登记的钉选上下文随触发一起回传，空上下文不生成字段', () => {
  const { clock, fires, logs, watchdog } = makeWatchdog()
  watchdog.arm('p1', { pinnedAdapter: 'api' })
  watchdog.arm('p2')
  clock.advance(120_000)
  assert.equal(fires.length, 2)
  const byId = Object.fromEntries(fires.map((fire) => [fire.id, fire]))
  assert.deepEqual(byId.p1.context, { pinnedAdapter: 'api' })
  assert.equal('context' in byId.p2, false, '没钉选就别塞空对象')
  assert.match(logs.join('\n'), /pinned=api/, '日志要能定位到钉选通道')
})
