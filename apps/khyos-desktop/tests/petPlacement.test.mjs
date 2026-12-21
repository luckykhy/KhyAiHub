/**
 * petPlacement —— 桌宠窗的几何判据测试（纯函数，Node 类型剥离直跑 .ts）。
 *
 * 锁死五件事：
 *   ① 夹取：窗口整体留在工作区内，越界的恢复值会被拉回来；
 *   ② 地面：groundY 是「窗底边贴工作区底边」，不是「屏幕高度」；
 *   ③ 落地规则（D2=B 就近落地）：离地高只掉 40px，离地近才真落地；
 *   ④ 跨屏：点落在哪个工作区就归哪块，不在任何屏里时归最近的一块；
 *   ⑤ 回收：整窗在工作区外才算越界，半个身子在屏里算可见；
 *   ⑥ 可见性：任何一帧都得让窗口大半个身子留在屏上（跨屏空洞不许穿）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  PET_WINDOW_WIDTH,
  PET_WINDOW_HEIGHT,
  MIN_DROP_PX,
  MIN_VISIBLE_RATIO,
  clampIntoWorkArea,
  ensureVisible,
  visibleRatio,
  groundYOf,
  planLanding,
  pickWorkArea,
  randomRunTarget,
  isFullyOffscreen,
  restorePosition,
} = await import('../src/main/pet/petPlacement.ts')

const primary = { x: 0, y: 0, width: 1920, height: 1040 }
// 副屏在主屏左边：原点是负的。用 workAreaSize（只有宽高）就会把它当成主屏。
const leftScreen = { x: -1280, y: -200, width: 1280, height: 1024 }

test('① 夹取：窗口整体留在工作区内', () => {
  assert.deepEqual(clampIntoWorkArea({ x: -50, y: -50 }, primary), { x: 0, y: 0 })
  assert.deepEqual(
    clampIntoWorkArea({ x: 9999, y: 9999 }, primary),
    { x: primary.width - PET_WINDOW_WIDTH, y: primary.height - PET_WINDOW_HEIGHT },
  )
  // 右下角贴边不算越界
  const corner = clampIntoWorkArea({ x: primary.width - PET_WINDOW_WIDTH, y: primary.height - PET_WINDOW_HEIGHT }, primary)
  assert.ok(corner.x + PET_WINDOW_WIDTH <= primary.width)
  assert.ok(corner.y + PET_WINDOW_HEIGHT <= primary.height)
})

test('② 地面 = 窗底边贴工作区底边（任务栏之上）', () => {
  assert.equal(groundYOf(primary), primary.height - PET_WINDOW_HEIGHT)
  assert.equal(groundYOf(leftScreen), leftScreen.y + leftScreen.height - PET_WINDOW_HEIGHT)
})

test('③ 就近落地：高处只掉 MIN_DROP，接近地面才真的落地', () => {
  const groundY = groundYOf(primary)
  // 屏幕中部松手 → 只掉 40px，位置留在用户放的地方（需求 3）
  const mid = planLanding(300, primary)
  assert.equal(mid.toGround, false)
  assert.equal(mid.landY, 300 + MIN_DROP_PX)
  // 已经贴地 → 落在地面线上
  assert.deepEqual(planLanding(groundY - 10, primary), { landY: groundY, toGround: true })
  // 低于地面（理论上不该发生）→ 拉回地面，不往下掉
  assert.deepEqual(planLanding(groundY + 200, primary), { landY: groundY, toGround: true })
})

test('④ 跨屏：点在哪块屏就归哪块，界外归最近的', () => {
  const areas = [primary, leftScreen]
  assert.equal(pickWorkArea(areas, { x: 800, y: 400 }, primary), primary)
  assert.equal(pickWorkArea(areas, { x: -600, y: 300 }, primary), leftScreen)
  // 界外（比如两块屏之间的缝隙）：归最近的那块，不抛
  assert.equal(pickWorkArea(areas, { x: -2000, y: 5000 }, primary), leftScreen)
  assert.equal(pickWorkArea([], { x: 10, y: 10 }, primary), primary)
})

test('⑤ 越界判定：整窗在外才算，半个身子在屏里算可见', () => {
  const areas = [primary]
  assert.equal(isFullyOffscreen({ x: -PET_WINDOW_WIDTH, y: 100 }, areas), true)
  assert.equal(isFullyOffscreen({ x: -PET_WINDOW_WIDTH + 1, y: 100 }, areas), false)
  assert.equal(isFullyOffscreen({ x: 100, y: 100 }, areas), false)
})

test('随机落点落在工作区地面上，且横向不越界', () => {
  for (const r of [0, 0.13, 0.5, 0.87, 1]) {
    const target = randomRunTarget(primary, () => r)
    assert.equal(target.y, groundYOf(primary))
    assert.ok(target.x >= primary.x)
    assert.ok(target.x <= primary.x + primary.width - PET_WINDOW_WIDTH)
  }
})

test('恢复：存过的位置越界时拽回可见处，没存过时给右下角地面', () => {
  const saved = { x: 400, y: 300 }
  assert.deepEqual(restorePosition(saved, [primary], primary), saved)
  const offscreen = restorePosition({ x: 5000, y: 5000 }, [primary], primary)
  assert.ok(!isFullyOffscreen(offscreen, [primary]))
  const fresh = restorePosition(null, [primary], primary)
  // 默认停靠抬起一条状态栏高度：仍贴右下角，但不压住底部状态栏。
  assert.ok(fresh.y < groundYOf(primary) && fresh.y > groundYOf(primary) - 80)
  assert.ok(fresh.x > primary.width / 2)
  // 拔掉副屏后，存在副屏上的位置要被回收
  const onLeft = { x: -900, y: 100 }
  assert.deepEqual(restorePosition(onLeft, [primary, leftScreen], primary), onLeft)
  assert.ok(!isFullyOffscreen(restorePosition(onLeft, [primary], primary), [primary]))
})

test('⑥ 可见性守卫：半出界按回屏内，跨屏拼满的不动', () => {
  assert.equal(visibleRatio({ x: 100, y: 100 }, [primary]), 1)
  // 左边出去 150px：176 宽的窗只剩 26px 在屏里，用户看到的就是「没了」
  const halfOut = { x: -150, y: 100 }
  assert.ok(visibleRatio(halfOut, [primary]) < MIN_VISIBLE_RATIO)
  assert.equal(ensureVisible(halfOut, [primary], primary).x, 0)
  // 整窗在屏外（比如刚拔掉副屏）
  const gone = ensureVisible({ x: 5000, y: 5000 }, [primary], primary)
  assert.equal(gone.x, primary.width - PET_WINDOW_WIDTH)
  assert.equal(gone.y, primary.height - PET_WINDOW_HEIGHT)
  // 已经没有屏了：夹到兜底工作区，不能返回屏外坐标
  assert.deepEqual(ensureVisible({ x: 9000, y: 9000 }, [], primary), {
    x: primary.width - PET_WINDOW_WIDTH,
    y: primary.height - PET_WINDOW_HEIGHT,
  })
})

test('⑦ 跨屏：窗口横跨两屏之间时不许被拽走（并集盖满就算可见）', () => {
  const areas = [primary, leftScreen]
  // 窗口一半在左屏、一半在主屏：两块屏拼起来正好盖满它
  const straddle = { x: -PET_WINDOW_WIDTH / 2, y: 100 }
  assert.equal(visibleRatio(straddle, areas), 1)
  assert.deepEqual(ensureVisible(straddle, areas, primary), straddle)
})

test('⑧ 跨屏空洞：斜摆的两块屏之间没有屏，跑过去必须被按住', () => {
  // 主屏上排，副屏在下排且往右错开：两块屏之间留出一块空隙
  const upper = { x: 0, y: 0, width: 1920, height: 1040 }
  const lower = { x: 700, y: 1040, width: 1280, height: 1024 }
  const areas = [upper, lower]
  // 空隙正中间：与任何屏都无交集
  const hole = { x: 200, y: 1040 }
  assert.equal(visibleRatio(hole, areas), 0)
  const rescued = ensureVisible(hole, areas, upper)
  assert.ok(visibleRatio(rescued, areas) >= MIN_VISIBLE_RATIO, '按住之后必须真的可见')
  assert.ok(rescued.y + PET_WINDOW_HEIGHT <= upper.height + 1 || rescued.x >= lower.x, '要么回到上屏，要么进下屏')
})
