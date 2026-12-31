/**
 * petBlink —— 自然眨眼节律。立绘是静态图，眨眼由「眼皮层」实现（PetFace /
 * KhyPetModel 的浮雕叠层负责画），这里只管什么时候闭、闭多久。
 *
 * 按时间戳算相位，而不是「闭眼定时器里再挂一个睁眼定时器」：后台/被遮挡的窗
 * 会被 Chromium 节流，链式定时器里的睁眼那一下一旦迟到，眼皮就永远停在
 * opacity:1。相位推进用单调时钟，任何一次 tick 迟到都会在下个 tick 补回睁眼。
 *
 * 节律刻意不规整：单次闭合 90–180ms 随机、约 16% 概率连眨第二下；
 * 间隔多数 2.6–7.6s，另有约 22% 的长停顿 9–16s —— 等频眨眼像定时器，
 * 真人的节律是「一阵几下 + 放空一会儿」。
 *
 * `keptClosed`（睡着）时返回 `held`，眼皮常闭且不播眨眼动画；醒来自动恢复节律。
 */
import { useEffect, useState } from 'react'

export const BLINK_MIN_MS = 2600
export const BLINK_MAX_MS = 7600
export const BLINK_PAUSE_CHANCE = 0.22
export const BLINK_PAUSE_MIN_MS = 9000
export const BLINK_PAUSE_MAX_MS = 16000
export const BLINK_CLOSED_MIN_MS = 90
export const BLINK_CLOSED_MAX_MS = 180
export const DOUBLE_BLINK_CHANCE = 0.16
export const DOUBLE_GAP_MIN_MS = 70
export const DOUBLE_GAP_MAX_MS = 150
const TICK_MS = 40

export interface BlinkPhase {
  /** 最近一次闭眼的起止（绝对毫秒）；closeAt=0 表示还没眨过 */
  closeAt: number
  openAt: number
  /** 下一次开始闭眼的时刻 */
  nextAt: number
  /** 下一次眨眼是不是连眨的第二下（避免三连以上） */
  nextIsDouble: boolean
}

export interface BlinkSignal {
  closed: boolean
  /** 本次闭眼时长（ms），供眼皮动画用；常闭时为 0 */
  durationMs: number
  /** 常闭（睡着）：与瞬时眨眼区分开，不播眨眼动画 */
  held: boolean
}

function nextDelay(rand: () => number): number {
  if (rand() < BLINK_PAUSE_CHANCE) {
    return BLINK_PAUSE_MIN_MS + rand() * (BLINK_PAUSE_MAX_MS - BLINK_PAUSE_MIN_MS)
  }
  return BLINK_MIN_MS + rand() * (BLINK_MAX_MS - BLINK_MIN_MS)
}

export function initialBlinkPhase(now: number, rand = Math.random): BlinkPhase {
  return { closeAt: 0, openAt: 0, nextAt: now + nextDelay(rand), nextIsDouble: false }
}

/** 推进到 now 并给出此刻是否该闭眼。跳过的眨眼周期不补播，直接对齐当下。 */
export function advanceBlinkPhase(phase: BlinkPhase, now: number, rand = Math.random): {
  phase: BlinkPhase
  closed: boolean
} {
  // 窗口挂起/被节流很久后，历史周期逐条补算没有意义，直接重开一轮。
  if (now - phase.nextAt > BLINK_PAUSE_MAX_MS + BLINK_CLOSED_MAX_MS + DOUBLE_GAP_MAX_MS) {
    return { phase: initialBlinkPhase(now, rand), closed: false }
  }
  let cur = phase
  while (now >= cur.nextAt) {
    const duration = BLINK_CLOSED_MIN_MS + rand() * (BLINK_CLOSED_MAX_MS - BLINK_CLOSED_MIN_MS)
    const closeAt = cur.nextAt
    const openAt = closeAt + duration
    const pair = !cur.nextIsDouble && rand() < DOUBLE_BLINK_CHANCE
    const gap = pair
      ? DOUBLE_GAP_MIN_MS + rand() * (DOUBLE_GAP_MAX_MS - DOUBLE_GAP_MIN_MS)
      : nextDelay(rand)
    cur = { closeAt, openAt, nextAt: openAt + gap, nextIsDouble: pair }
  }
  return { phase: cur, closed: now >= cur.closeAt && now < cur.openAt }
}

export function usePetBlink(keptClosed = false): BlinkSignal {
  const [signal, setSignal] = useState<BlinkSignal>(() => ({
    closed: keptClosed,
    held: keptClosed,
    durationMs: 0,
  }))
  useEffect(() => {
    if (keptClosed) {
      setSignal((prev) => (prev.held && prev.closed ? prev : { closed: true, held: true, durationMs: 0 }))
      return
    }
    setSignal((prev) => (!prev.held && !prev.closed ? prev : { closed: false, held: false, durationMs: 0 }))
    let phase = initialBlinkPhase(performance.now())
    const id = window.setInterval(() => {
      const now = performance.now()
      const next = advanceBlinkPhase(phase, now)
      phase = next.phase
      const durationMs = next.phase.openAt - next.phase.closeAt
      setSignal((prev) =>
        !prev.held && prev.closed === next.closed && (!next.closed || prev.durationMs === durationMs)
          ? prev
          : { closed: next.closed, held: false, durationMs },
      )
    }, TICK_MS)
    return () => window.clearInterval(id)
  }, [keptClosed])
  return signal
}
