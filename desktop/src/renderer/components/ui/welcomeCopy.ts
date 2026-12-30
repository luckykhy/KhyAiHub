// welcomeCopy.ts — Khy AIHub 新会话欢迎页的文案池与时段逻辑。
//
// 运营改文案只改同目录的 welcomeCopy.json；本文件只做类型收口与抽取逻辑，
// 不硬编码任何一句文案。EmptyState（问候/副文案/胶囊排序）与 Composer
// （占位符）都从这里取词，避免两处各写一份。
//
// 时段口径（与产品定义一致）：
//   清晨 05:00–09:00 / 上午 09:00–12:00 / 午间 12:00–14:00
//   下午 14:00–18:00 / 傍晚 18:00–22:00 / 深夜 22:00–05:00
//
// 「好运」是品牌母题，但每个时段最多保留 1 条轻表达（见 welcomeCopy.json），
// 其余文案用场景代替功能清单，避免首页变成签文。

import data from './welcomeCopy.json'

export type TimeSlot = 'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'night'

export interface WelcomeLine {
  /** 主问候，≤12 字。 */
  main: string
  /** 副文案，一句话，场景化表达。 */
  sub: string
  /** 仅在指定星期生效（0=周日 … 6=周六）；省略=每天可用。 */
  days?: number[]
}

export const WELCOME_COPY = data.welcome as Record<TimeSlot, WelcomeLine[]>
export const PLACEHOLDERS = data.placeholders as Record<TimeSlot, string[]>
export const QUICK_ACTION_ORDER = data.quickActionOrder as Record<TimeSlot, string[]>

/** 本地时间 → 时段。边界取左闭右开：05:00 起算清晨，22:00 起算深夜。 */
export function resolveTimeSlot(date: Date = new Date()): TimeSlot {
  const hour = date.getHours()
  if (hour >= 5 && hour < 9) return 'dawn'
  if (hour >= 9 && hour < 12) return 'morning'
  if (hour >= 12 && hour < 14) return 'noon'
  if (hour >= 14 && hour < 18) return 'afternoon'
  if (hour >= 18 && hour < 22) return 'evening'
  return 'night'
}

function pick<T>(list: readonly T[], random: () => number): T {
  const index = Math.min(list.length - 1, Math.floor(random() * list.length))
  return list[index] as T
}

/**
 * 抽取一条问候。规则：
 *   1. 有当天专属条目（days 命中）→ 只从专属条目里抽，保证「周五下午」必现；
 *   2. 否则从通用条目里抽，避免把其他星期的专属文案带出来。
 */
export function pickWelcomeLine(
  slot: TimeSlot,
  date: Date = new Date(),
  random: () => number = Math.random
): WelcomeLine {
  const day = date.getDay()
  const pool = WELCOME_COPY[slot]
  const daySpecific = pool.filter((line) => line.days?.includes(day))
  const generic = pool.filter((line) => !line.days)
  return pick(daySpecific.length > 0 ? daySpecific : generic.length > 0 ? generic : pool, random)
}

/** 抽取一条占位符。 */
export function pickPlaceholder(slot: TimeSlot, random: () => number = Math.random): string {
  return pick(PLACEHOLDERS[slot], random)
}

/**
 * 快捷胶囊的时段推荐顺序（返回 id 列表）。
 * 周末清晨/上午不推「写周报」，把代码审查与报错修复提到前面。
 */
export function orderQuickActions(slot: TimeSlot, date: Date = new Date()): string[] {
  const day = date.getDay()
  const isWeekend = day === 0 || day === 6
  if (isWeekend && (slot === 'dawn' || slot === 'morning')) {
    return ['review', 'bugfix', 'doc', 'report', 'ppt', 'idle']
  }
  return [...QUICK_ACTION_ORDER[slot]]
}
