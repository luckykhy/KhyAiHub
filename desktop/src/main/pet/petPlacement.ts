/**
 * petPlacement —— 桌宠窗的几何：工作区夹取、跨屏归属、落地目标。
 *
 * 这个文件里没有一个 import：全是纯函数，喂 `screen.getDisplayNearestPoint()`
 * 的形状就能跑测试（Electron 的 Display 结构与这里的 WorkArea 结构兼容，
 * 只用到 x/y/width/height 四个字段）。
 *
 * 为什么不用 `screen.getPrimaryDisplay().workAreaSize`：`workAreaSize` 只有宽高，
 * 没有原点。副屏在主屏左边或上边时原点是负的，用它算出来的边界会把桌宠拽回
 * 主屏 —— 那不是「限制在任务栏之上」，是「限制在第一个屏上」。
 */

export interface Point {
  x: number
  y: number
}

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** 桌宠窗尺寸（DIP）。固定不随动画 resize：Windows 透明窗改 bounds 会闪，
 *  而窗口变大在命中测试看来毫无副作用 —— 大一点只是为了装下气泡和速度线。 */
export const PET_WINDOW_WIDTH = 176
export const PET_WINDOW_HEIGHT = 200

/** 贴边余量：0 = 允许角色顶到工作区边缘（她自己是透明的，贴边不挡东西）。 */
export const EDGE_MARGIN = 0

/** 松手后最少要掉这么高，才播「下落」；低于它就直接算落地（否则在场底拖一下
 *  会变成原地抽搐）。 */
export const MIN_DROP_PX = 40

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (max < min) return min
  return Math.min(max, Math.max(min, value))
}

/** 把左上角坐标夹进工作区（含窗口自身尺寸）。 */
export function clampIntoWorkArea(position: Point, area: Box): Point {
  return {
    x: Math.round(clampNumber(position.x, area.x + EDGE_MARGIN, area.x + area.width - PET_WINDOW_WIDTH - EDGE_MARGIN)),
    y: Math.round(clampNumber(position.y, area.y + EDGE_MARGIN, area.y + area.height - PET_WINDOW_HEIGHT - EDGE_MARGIN)),
  }
}

/** 工作区里「站在地面上」时窗口的 y（窗口底边贴着工作区底边）。 */
export function groundYOf(area: Box): number {
  return area.y + area.height - PET_WINDOW_HEIGHT
}

/**
 * 一次松手之后该落到哪。
 *
 * D2 的裁决是「就近落地」：需求 3 要求能把桌宠放到屏幕任何角落，需求 4 要求
 * 松手有下落+弹跳 —— 无条件掉到工作区底边会直接否定前者。所以：
 *   · 离地 ≤ MIN_DROP_PX：真的落地，落点是地面线（这是「放下来」的语义）；
 *   · 离地更高：只掉 MIN_DROP_PX 就停 —— 下落与弹跳都在，位置留在用户放的地方。
 */
export function planLanding(releasedY: number, area: Box): { landY: number; toGround: boolean } {
  const groundY = groundYOf(area)
  if (releasedY >= groundY) return { landY: groundY, toGround: true }
  if (groundY - releasedY <= MIN_DROP_PX) return { landY: groundY, toGround: true }
  return { landY: Math.round(releasedY + MIN_DROP_PX), toGround: false }
}

/** 哪个工作区「拥有」这个点；不在任何屏里时给最近的那块。 */
export function pickWorkArea(areas: readonly Box[], point: Point, fallback: Box): Box {
  if (areas.length === 0) return fallback
  for (const area of areas) {
    if (
      point.x >= area.x &&
      point.y >= area.y &&
      point.x < area.x + area.width &&
      point.y < area.y + area.height
    ) {
      return area
    }
  }
  let best = areas[0]
  let bestDistance = Number.POSITIVE_INFINITY
  for (const area of areas) {
    const cx = area.x + area.width / 2
    const cy = area.y + area.height / 2
    const distance = (point.x - cx) ** 2 + (point.y - cy) ** 2
    if (distance < bestDistance) {
      bestDistance = distance
      best = area
    }
  }
  return best
}

/**
 * 双击后的随机落点。**落在工作区地面上**（y 取 groundY）而不是随机高度：
 * 桌宠是「站着跑过去」的，随机高度会让她悬在半空、下一帧又掉下来，像坏了。
 */
export function randomRunTarget(area: Box, rng: () => number = Math.random): Point {
  const maxX = area.x + area.width - PET_WINDOW_WIDTH - EDGE_MARGIN
  const minX = area.x + EDGE_MARGIN
  const spanX = Math.max(0, maxX - minX)
  const target: Point = {
    x: Math.round(minX + spanX * rng()),
    y: groundYOf(area),
  }
  return target
}

/**
 * 窗口与工作区并集的「可见比例」。
 *
 * 各屏的矩形互不相交，所以窗口与每块屏的交集可以**直接相加**，不会重复计算。
 */
export function visibleRatio(position: Point, areas: readonly Box[]): number {
  if (areas.length === 0) return 0
  let covered = 0
  for (const area of areas) {
    const left = Math.max(position.x, area.x)
    const right = Math.min(position.x + PET_WINDOW_WIDTH, area.x + area.width)
    const top = Math.max(position.y, area.y)
    const bottom = Math.min(position.y + PET_WINDOW_HEIGHT, area.y + area.height)
    if (right > left && bottom > top) covered += (right - left) * (bottom - top)
  }
  return covered / (PET_WINDOW_WIDTH * PET_WINDOW_HEIGHT)
}

/** 只剩不到一半身子在屏上就该拉回来：露一条边的时候用户会以为桌宠跑丢了。 */
export const MIN_VISIBLE_RATIO = 0.5

/**
 * 最后一道闸：任何一帧的位置都得让窗口大半个身子留在屏上。
 *
 * 拖拽、跑动终点、落地各自都夹过一次，正常路径走不到这里。它拦的是另外两种时刻：
 *   1. **跨屏跑动** —— 两块屏斜着摆或上下错开时，A 到 B 的直线会穿过没有屏幕的
 *      空洞；那里窗口整块不可见，人看到的就是「桌宠跑出去没了」。
 *   2. **显示器刚变** —— 拔屏、改分辨率、改缩放的那一帧，上一帧算好的坐标已经
 *      不在任何屏上。
 * 这两种情况下宁可把她按在屏边上，也不能让她消失。
 */
export function ensureVisible(position: Point, areas: readonly Box[], fallback: Box): Point {
  if (areas.length === 0) return clampIntoWorkArea(position, fallback)
  if (visibleRatio(position, areas) >= MIN_VISIBLE_RATIO) return position
  return clampIntoWorkArea(position, pickWorkArea(areas, position, fallback))
}

/** 窗口整个在工作区之外（拔掉副屏 / 分辨率变了）—— 需要回收，否则用户再也
 *  找不到它。判定用「完全无交集」，半个身子在屏里也算可见。 */
export function isFullyOffscreen(position: Point, areas: readonly Box[]): boolean {
  for (const area of areas) {
    const overlaps =
      position.x + PET_WINDOW_WIDTH > area.x &&
      position.x < area.x + area.width &&
      position.y + PET_WINDOW_HEIGHT > area.y &&
      position.y < area.y + area.height
    if (overlaps) return false
  }
  return true
}

/** 默认停靠点离工作区底边抬起的像素：留出应用底部状态栏（模型/上下文用量）一条，
 *  避免桌宠默认蹲在右下角把状态栏盖住（用户报障「右下角还被角色立绘遮住」）。 */
export const DEFAULT_DOCK_CLEARANCE_PX = 44

/** 恢复上次位置：越界就拽回主工作区地面（避开底部状态栏），而不是静默丢弃。 */
export function restorePosition(
  saved: Point | null,
  areas: readonly Box[],
  fallbackArea: Box,
): Point {
  const dock = {
    x: Math.round(fallbackArea.x + fallbackArea.width - PET_WINDOW_WIDTH - 24),
    y: Math.max(fallbackArea.y, groundYOf(fallbackArea) - DEFAULT_DOCK_CLEARANCE_PX),
  }
  if (!saved) return dock
  if (isFullyOffscreen(saved, areas)) {
    return dock
  }
  return clampIntoWorkArea(saved, pickWorkArea(areas, saved, fallbackArea))
}
