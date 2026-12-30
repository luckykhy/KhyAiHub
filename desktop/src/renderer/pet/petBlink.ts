/**
 * petBlink —— 眨眼节律。立绘是静态图，眨眼由「眼皮层」实现（PetFace /
 * KhyPetModel 的浮雕叠层负责画），这里只管什么时候闭。
 *
 * 按时间戳算相位，而不是「闭眼定时器里再挂一个睁眼定时器」：后台/被遮挡的窗
 * 会被 Chromium 节流，链式定时器里的睁眼那一下一旦迟到，眼皮就永远停在
 * opacity:1。相位推进用单调时钟，任何一次 tick 迟到都会在下个 tick 补回睁眼。
 *
 * `keptClosed`（睡着）时常闭；醒来（值翻回 false）自动恢复自发节律。
 */
import { useEffect, useState } from 'react'

export const BLINK_MIN_MS = 2400
export const BLINK_MAX_MS = 6000
export const BLINK_CLOSED_MS = 140
const TICK_MS = 40

export interface BlinkPhase {
  /** 最近一次闭眼的结束时刻；0 = 还没眨过 */
  openAt: number
  /** 下一次开始闭眼的时刻 */
  nextAt: number
}

export function initialBlinkPhase(now: number, rand = Math.random): BlinkPhase {
  return { openAt: 0, nextAt: now + BLINK_MIN_MS + rand() * (BLINK_MAX_MS - BLINK_MIN_MS) }
}

/** 推进到 now 并给出此刻是否该闭眼。跳过的眨眼周期不补播，直接对齐当下。 */
export function advanceBlinkPhase(phase: BlinkPhase, now: number, rand = Math.random): {
  phase: BlinkPhase
  closed: boolean
} {
  // 窗口挂起/被节流很久后，历史周期逐条补算没有意义，直接重开一轮。
  if (now - phase.nextAt > BLINK_MAX_MS + BLINK_CLOSED_MS) {
    return { phase: initialBlinkPhase(now, rand), closed: false }
  }
  let { openAt, nextAt } = phase
  while (now >= nextAt) {
    openAt = nextAt + BLINK_CLOSED_MS
    nextAt = openAt + BLINK_MIN_MS + rand() * (BLINK_MAX_MS - BLINK_MIN_MS)
  }
  return { phase: { openAt, nextAt }, closed: now < openAt }
}

export function usePetBlink(keptClosed = false): boolean {
  const [closed, setClosed] = useState(keptClosed)
  useEffect(() => {
    if (keptClosed) {
      setClosed(true)
      return
    }
    setClosed(false)
    let phase = initialBlinkPhase(performance.now())
    const id = window.setInterval(() => {
      const now = performance.now()
      const next = advanceBlinkPhase(phase, now)
      phase = next.phase
      setClosed(next.closed)
    }, TICK_MS)
    return () => window.clearInterval(id)
  }, [keptClosed])
  return closed
}
