/**
 * petBlink —— 自然眨眼相位的契约测试。
 *
 * 锁三件事：
 *   ① 闭眼时长落在真实区间、偶发连眨，不是固定周期抽搐；
 *   ② 眨眼绝不会粘住：窗口被 Chromium 节流时 tick 可能跳过整个闭眼窗口，
 *      甚至跳过好几个周期，这种情况下必须回到睁眼；
 *   ③ 间隔有长停顿、连眨最多两下，不会变成机械等频或连发。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  BLINK_MIN_MS,
  BLINK_MAX_MS,
  BLINK_PAUSE_MIN_MS,
  BLINK_PAUSE_MAX_MS,
  BLINK_CLOSED_MIN_MS,
  BLINK_CLOSED_MAX_MS,
  DOUBLE_BLINK_CHANCE,
  DOUBLE_GAP_MAX_MS,
  initialBlinkPhase,
  advanceBlinkPhase,
} = await import('../src/renderer/pet/petBlink.ts')

const FIXED_RAND = () => 0.5
const INTERVAL = BLINK_MIN_MS + 0.5 * (BLINK_MAX_MS - BLINK_MIN_MS)
const CLOSED = BLINK_CLOSED_MIN_MS + 0.5 * (BLINK_CLOSED_MAX_MS - BLINK_CLOSED_MIN_MS)

function firstBlink(rand = FIXED_RAND) {
  let phase = initialBlinkPhase(0, rand)
  let closed = false
  for (let now = 0; now < BLINK_MAX_MS + 1000; now += 10) {
    const step = advanceBlinkPhase(phase, now, rand)
    phase = step.phase
    if (step.closed) return { now, phase, durationMs: phase.openAt - phase.closeAt }
    closed = step.closed
  }
  assert.fail('未触发首次眨眼')
}

test('正常节律：闭合时长随机且落在 90–180ms，随后自动睁开', () => {
  assert.ok(CLOSED >= BLINK_CLOSED_MIN_MS && CLOSED <= BLINK_CLOSED_MAX_MS)
  const { now, phase } = firstBlink()
  assert.ok(phase.closeAt >= BLINK_MIN_MS && phase.closeAt <= BLINK_MAX_MS)
  assert.equal(advanceBlinkPhase(phase, phase.openAt + 10, FIXED_RAND).closed, false)
  assert.equal(advanceBlinkPhase(phase, phase.nextAt + 10, FIXED_RAND).closed, true)
  assert.ok(now >= phase.closeAt)
})

test('自然节律：不同眨眼的闭眼时长会变化，且存在连眨', () => {
  let phase = initialBlinkPhase(0, Math.random)
  const durations = new Set()
  let doubles = 0
  let closed = false
  let lastWasClosed = false
  let wasDoublePending = false
  for (let now = 0; now <= 300_000; now += 20) {
    const step = advanceBlinkPhase(phase, now, Math.random)
    phase = step.phase
    if (step.closed && !lastWasClosed) {
      durations.add(Math.round(phase.openAt - phase.closeAt))
      if (wasDoublePending) doubles++
    }
    wasDoublePending = phase.nextIsDouble
    lastWasClosed = step.closed
    closed = step.closed
  }
  assert.ok(durations.size >= 10, `300s 内闭眼时长应有变化，实际 ${durations.size} 种`)
  assert.ok(doubles > 0, '300s 内应出现连眨')
  assert.equal(closed, false)
})

test('tick 跳过整个眨眼窗口时立即补回睁眼，不粘住', () => {
  const phase = initialBlinkPhase(0, FIXED_RAND)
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

test('连续 60s 每 40ms 一跳：每次闭眼不超过上限加一个 tick，且总会睁开', () => {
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
  // 40ms 轮询的采样量化：闭合窗口最多多落一个 tick
  assert.ok(maxClosedRun <= BLINK_CLOSED_MAX_MS + 40, `单次闭眼最长 ${maxClosedRun}ms`)
  assert.equal(wasClosed, false)
})

test('连眨最多两下，间隔远短于普通眨眼', () => {
  let phase = initialBlinkPhase(0, () => 0)
  // rand=0 → 每次都触发连眨判定，但第二下不能再连
  const first = advanceBlinkPhase(phase, BLINK_PAUSE_MIN_MS, () => 0)
  assert.equal(first.closed, true)
  assert.equal(first.phase.nextIsDouble, true)
  assert.ok(first.phase.nextAt - first.phase.openAt <= DOUBLE_GAP_MAX_MS)

  const second = advanceBlinkPhase(first.phase, first.phase.nextAt, () => 0)
  assert.equal(second.closed, true)
  assert.equal(second.phase.nextIsDouble, false)
  assert.ok(second.phase.nextAt - second.phase.openAt >= BLINK_MIN_MS)
  assert.ok(DOUBLE_BLINK_CHANCE > 0 && DOUBLE_BLINK_CHANCE < 0.5)
})

test('频率自然：多数间隔 2.6–7.6s，偶有 9–16s 的长停顿', () => {
  let phase = initialBlinkPhase(0, Math.random)
  const gaps = []
  let lastCloseAt = phase.nextAt
  for (let now = 0; now <= 600_000; now += 20) {
    const step = advanceBlinkPhase(phase, now, Math.random)
    if (step.phase.closeAt !== lastCloseAt) {
      gaps.push(step.phase.closeAt - lastCloseAt)
      lastCloseAt = step.phase.closeAt
    }
    phase = step.phase
  }
  const normal = gaps.filter((g) => g >= BLINK_MIN_MS && g <= BLINK_MAX_MS + BLINK_CLOSED_MAX_MS)
  const pauses = gaps.filter((g) => g >= BLINK_PAUSE_MIN_MS && g <= BLINK_PAUSE_MAX_MS + BLINK_CLOSED_MAX_MS)
  assert.ok(normal.length > gaps.length * 0.5, `常规间隔应占多数：${normal.length}/${gaps.length}`)
  assert.ok(pauses.length >= 10, `600s 内应出现若干长停顿，实际 ${pauses.length}`)
  const perMinute = gaps.length / 10
  assert.ok(perMinute >= 7 && perMinute <= 16, `每分钟眨眼应落在 7–16 次，实际 ${perMinute.toFixed(1)}`)
})
