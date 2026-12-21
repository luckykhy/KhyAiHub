/**
 * petMotion —— 跑动缓动 / 重力下落 / 落地弹跳的纯函数测试。
 *
 * 锁死四件事：
 *   ① 跑动时长按距离算，且不许短到像瞬移；
 *   ② 缓动单调、到点即停（不会冲过目标再弹回）；
 *   ③ 朝向有迟滞：横向位移小于 6px 不翻面（否则原地抖会左右反复翻）；
 *   ④ 下落用真实重力关系（t = √(2d/g)），落地判据在 landY 上收口；
 *   ⑤ 弹跳是半个正弦：起点 0、中点最高、结束回 0。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  RUN_SPEED_PX_PER_S,
  RUN_MIN_DURATION_MS,
  FACING_HYSTERESIS_PX,
  GRAVITY_PX_PER_S2,
  BOUNCE_HEIGHT_PX,
  BOUNCE_MS,
  resolveFacing,
  planRun,
  evaluateRun,
  planFall,
  evaluateFall,
  bounceOffsetY,
} = await import('../src/main/pet/petMotion.ts')

test('① 跑动时长按距离算，近距离有下限', () => {
  const near = planRun({ x: 0, y: 0 }, { x: 3, y: 0 }, 1000)
  assert.equal(near.durationMs, RUN_MIN_DURATION_MS)
  const far = planRun({ x: 0, y: 0 }, { x: RUN_SPEED_PX_PER_S, y: 0 }, 1000)
  assert.ok(Math.abs(far.durationMs - 1000) < 1)
})

test('② 缓动单调、到点即停，平均速度落在 200–300 px/s', () => {
  const plan = planRun({ x: 0, y: 0 }, { x: 640, y: 0 }, 0)
  let lastX = -1
  for (let t = 0; t <= plan.durationMs; t += 16) {
    const step = evaluateRun(plan, t)
    assert.ok(step.x >= lastX, 'x must not go backwards')
    lastX = step.x
  }
  const end = evaluateRun(plan, plan.durationMs + 1)
  assert.deepEqual([end.x, end.done], [640, true])
  const averageSpeed = (640 / plan.durationMs) * 1000
  assert.ok(averageSpeed > 200 && averageSpeed < 300, `average ${averageSpeed}`)
  // 缓动改的是速度曲线，不改平均值：平均必须等于标称值
  assert.ok(Math.abs(averageSpeed - RUN_SPEED_PX_PER_S) < 0.001)
})

test('③ 朝向迟滞：小位移不翻面', () => {
  assert.equal(resolveFacing({ x: 100, y: 0 }, { x: 100 + FACING_HYSTERESIS_PX - 1, y: 0 }, 1), 1)
  assert.equal(resolveFacing({ x: 100, y: 0 }, { x: 100 - FACING_HYSTERESIS_PX + 1, y: 0 }, 1), 1)
  assert.equal(resolveFacing({ x: 100, y: 0 }, { x: 0, y: 0 }, 1), -1)
  assert.equal(resolveFacing({ x: 100, y: 0 }, { x: 300, y: 0 }, -1), 1)
})

test('④ 下落：时长符合 t=√(2d/g)，到 landY 收口', () => {
  const plan = planFall(0, 500, 0)
  const expected = Math.sqrt((2 * 500) / GRAVITY_PX_PER_S2) * 1000
  assert.ok(Math.abs(plan.durationMs - expected) < 0.001)
  const half = evaluateFall(plan, plan.durationMs / 2)
  assert.ok(half.y < 500 && !half.landed)
  const landed = evaluateFall(plan, plan.durationMs)
  assert.deepEqual([landed.y, landed.landed], [500, true])
  // 零高度：立刻落地，不产生 NaN 或负时长
  const flat = planFall(100, 100, 0)
  assert.deepEqual(evaluateFall(flat, 0), { y: 100, landed: true })
})

test('⑤ 弹跳：半个正弦，起点中点亮、结束归零', () => {
  assert.equal(bounceOffsetY(-1), 0)
  assert.equal(bounceOffsetY(0), 0)
  assert.equal(bounceOffsetY(BOUNCE_MS / 2), -BOUNCE_HEIGHT_PX)
  assert.equal(bounceOffsetY(BOUNCE_MS), 0)
  assert.ok(bounceOffsetY(BOUNCE_MS / 4) < 0)
})
