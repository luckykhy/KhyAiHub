/**
 * petBlink —— 眨眼相位的契约测试。
 *
 * 锁的是「闭眼绝不会粘住」：窗口被 Chromium 节流时，tick 可能一次跳过整个
 * 140ms 的眨眼窗口，甚至跳过好几个周期；这种情况下必须回到睁眼，不能停在闭眼。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { BLINK_CLOSED_MS, BLINK_MIN_MS, BLINK_MAX_MS, initialBlinkPhase, advanceBlinkPhase } =
  await import('../src/renderer/pet/petBlink.ts')

const FIXED_RAND = () => 0.5
const INTERVAL = BLINK_MIN_MS + 0.5 * (BLINK_MAX_MS - BLINK_MIN_MS)

test('正常节律：只在 140ms 窗口内闭眼，随后自动睁开', () => {
  let phase = initialBlinkPhase(0, FIXED_RAND)
  assert.equal(advanceBlinkPhase(phase, 0, FIXED_RAND).closed, false)
  assert.equal(advanceBlinkPhase(phase, INTERVAL - 40, FIXED_RAND).closed, false)

  const start = advanceBlinkPhase(phase, INTERVAL + 20, FIXED_RAND)
  assert.equal(start.closed, true)
  assert.equal(start.phase.openAt, INTERVAL + BLINK_CLOSED_MS)

  const after = advanceBlinkPhase(start.phase, INTERVAL + BLINK_CLOSED_MS + 40, FIXED_RAND)
  assert.equal(after.closed, false)
  assert.equal(advanceBlinkPhase(after.phase, INTERVAL + BLINK_CLOSED_MS + INTERVAL + 20, FIXED_RAND).closed, true)
})

test('tick 跳过整个眨眼窗口时立即补回睁眼，不粘住', () => {
  let phase = initialBlinkPhase(0, FIXED_RAND)
  // 一次跳 2s：跨过 INTERVAL..INTERVAL+140 的闭眼窗口
  const jumped = advanceBlinkPhase(phase, INTERVAL + 2000, FIXED_RAND)
  assert.equal(jumped.closed, false)
  assert.ok(jumped.phase.nextAt > INTERVAL + 2000)
})

test('窗口挂起一小时后恢复：重开节律且睁眼', () => {
  const phase = initialBlinkPhase(0, FIXED_RAND)
  const resumed = advanceBlinkPhase(phase, 3_600_000, FIXED_RAND)
  assert.equal(resumed.closed, false)
  assert.ok(resumed.phase.nextAt >= 3_600_000 + BLINK_MIN_MS)
  assert.ok(resumed.phase.nextAt <= 3_600_000 + BLINK_MAX_MS)
})

test('连续 60s 每 40ms 一跳：每次闭眼不超过 140ms 且总会睁开', () => {
  let phase = initialBlinkPhase(0, FIXED_RAND)
  let closedRun = 0
  let maxClosedRun = 0
  let blinks = 0
  let wasClosed = false
  for (let now = 0; now <= 60_000; now += 40) {
    const step = advanceBlinkPhase(phase, now, FIXED_RAND)
    phase = step.phase
    if (step.closed) {
      closedRun += 40
      if (!wasClosed) blinks++
    } else {
      maxClosedRun = Math.max(maxClosedRun, closedRun)
      closedRun = 0
    }
    wasClosed = step.closed
  }
  assert.ok(blinks >= 10, `60s 内应眨十几次，实际 ${blinks}`)
  // 40ms 轮询的采样量化：140ms 窗口最多落在 4 个 tick 上
  assert.ok(maxClosedRun <= BLINK_CLOSED_MS + 40, `单次闭眼最长 ${maxClosedRun}ms`)
  assert.equal(wasClosed, false)
})
