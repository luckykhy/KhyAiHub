/**
 * petMotion —— 桌宠在桌面上的位移：跑动缓动、重力下落、落地小弹跳。
 *
 * 与 petPlacement 一样零依赖、纯函数：主进程只负责按帧喂 `now` 并调
 * `win.setPosition()`，决策全在这里，测试里给个假时钟就能全枚举。
 *
 * 窗坐标系与屏幕坐标系在这里是同一套（都是 DIP 左上角原点），
 * 所以「角色脚下的地面」就是 `petPlacement.groundYOf()`。
 */
import type { Point } from './petPlacement'

/** 跑动速度。缓动是 1-(1-p)^2.4：起步快、到点前自然减速，**平均速度仍等于标称值**
 *  （距离 ÷ 时长），所以标称直接取需求区间 200–300 px/s 的中间偏上（250）。 */
export const RUN_SPEED_PX_PER_S = 250
/** 再近也要跑这么久，否则「跑」会退化成一次瞬移。 */
export const RUN_MIN_DURATION_MS = 160
/** 朝向的迟滞：横向位移小于这个值时保持上一次朝向，避免原地抖成左右反复翻。 */
export const FACING_HYSTERESIS_PX = 6

/** 重力（px/s²）。2600 是「从屏幕中部掉到底」大约 0.6s 的量级 —— 太慢像月球，
 *  太快看不见弹跳。 */
export const GRAVITY_PX_PER_S2 = 2600
/** 落地小跳的高度与时长。 */
export const BOUNCE_HEIGHT_PX = 9
export const BOUNCE_MS = 150

export type Facing = 1 | -1

export interface RunPlan {
  from: Point
  to: Point
  startedAt: number
  durationMs: number
  facing: Facing
}

export interface FallPlan {
  fromY: number
  landY: number
  startedAt: number
  durationMs: number
}

function easeOut(progress: number): number {
  return 1 - Math.pow(1 - Math.min(1, Math.max(0, progress)), 2.4)
}

/** 朝向：位移够大才翻面，否则沿用上一次。 */
export function resolveFacing(from: Point, to: Point, previous: Facing): Facing {
  const dx = to.x - from.x
  if (Math.abs(dx) < FACING_HYSTERESIS_PX) return previous
  return dx > 0 ? 1 : -1
}

export function planRun(from: Point, to: Point, now: number, previousFacing: Facing = 1): RunPlan {
  const distance = Math.hypot(to.x - from.x, to.y - from.y)
  const durationMs = Math.max(RUN_MIN_DURATION_MS, (distance / RUN_SPEED_PX_PER_S) * 1000)
  return { from, to, startedAt: now, durationMs, facing: resolveFacing(from, to, previousFacing) }
}

export function evaluateRun(plan: RunPlan, now: number): { x: number; y: number; done: boolean } {
  const elapsed = now - plan.startedAt
  const progress = plan.durationMs <= 0 ? 1 : elapsed / plan.durationMs
  if (progress >= 1) return { x: plan.to.x, y: plan.to.y, done: true }
  const eased = easeOut(progress)
  return {
    x: Math.round(plan.from.x + (plan.to.x - plan.from.x) * eased),
    y: Math.round(plan.from.y + (plan.to.y - plan.from.y) * eased),
    done: false,
  }
}

export function planFall(fromY: number, landY: number, now: number): FallPlan {
  const drop = Math.max(0, landY - fromY)
  const durationMs = drop === 0 ? 0 : Math.sqrt((2 * drop) / GRAVITY_PX_PER_S2) * 1000
  return { fromY, landY, startedAt: now, durationMs }
}

export function evaluateFall(plan: FallPlan, now: number): { y: number; landed: boolean } {
  if (plan.durationMs <= 0) return { y: plan.landY, landed: true }
  const t = Math.max(0, (now - plan.startedAt) / 1000)
  const y = plan.fromY + 0.5 * GRAVITY_PX_PER_S2 * t * t
  if (y >= plan.landY) return { y: plan.landY, landed: true }
  return { y: Math.round(y), landed: false }
}

/** 落地后的那一次小跳：正弦半个周期，返回**窗口的纵向偏移**（负 = 向上）。 */
export function bounceOffsetY(elapsedMs: number): number {
  if (elapsedMs < 0 || elapsedMs >= BOUNCE_MS) return 0
  const offset = Math.round(BOUNCE_HEIGHT_PX * Math.sin((Math.PI * elapsedMs) / BOUNCE_MS))
  // Math.round(0) 取负会得到 -0，与 0 在 strictEqual 里不相等 —— 显式归零。
  return offset === 0 ? 0 : -offset
}
