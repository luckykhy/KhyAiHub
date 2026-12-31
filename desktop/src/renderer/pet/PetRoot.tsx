/**
 * PetRoot —— 独立桌宠窗的渲染侧壳。只做四件事：
 *   1. 画（两张立绘按状态交叉淡入 + 程序化姿态 + 表情层）；
 *   2. 判定命中（像素 alpha）并把「要不要穿透」告诉主进程；
 *   3. 把指针意图（按下＝拖、双击＝跑、点一下＝摸摸头）发给主进程或自己排期；
 *   4. 收主进程的位移事实，喂给状态机。
 *
 * 位置、速度、落点一概不在这里算 —— 主进程持有窗口，运动的真源必须跟窗口一致。
 * 表演态（挥手/伸懒腰/蹦/转圈/跳舞/害羞/坐着/睡着）反过来：主进程不管，
 * 由这里按 `durationOf` 与两个自发节律排期，主进程的 idle 广播也要让路。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import {
  ACTION_SPACING_MS,
  IDLE_DOZE_MS,
  IDLE_SIT_AFTER_MS,
  POSE_BLEND_MS,
  WAVE_HOVER_COOLDOWN_MS,
  WAVE_HOVER_PROBABILITY,
  canEnter,
  durationOf,
  isSelfDriven,
  lerpPose,
  makePetVariation,
  nextIdleActionDelay,
  nextWaveDelay,
  pickAmbientAction,
  poseToTransform,
  samplePose,
  smoothstep,
  targetStateOfMotion,
  type PetState,
  type PetVariation,
  type Pose,
} from './petAnimation'
import { emoteOf, type EmoteSpec } from './petEmote'
import { PetFace } from './PetFace'
import { buildAlphaMask, hitTest, toNormalized, type AlphaMask } from './petHitMask'
import { hasClips, loadSprites, type PetSprites } from './petSprite'
import { pickLine, type PetCharacterId, type PetFortuneData } from '../components/pet/petFortune'
import { pickPetCharacter } from './petCharacter'
import fortuneJson from '@/assets/pet/pet-fortune.json'
import './pet.css'

interface PetBridge {
  sync?: () => Promise<{ x: number; y: number; state: string; facing: 1 | -1 }>
  setInteractive?: (interactive: boolean) => Promise<unknown>
  dragStart?: () => Promise<unknown>
  dragEnd?: () => Promise<unknown>
  runRandom?: () => Promise<unknown>
  onMotion?: (callback: (payload: { kind: string; facing: 1 | -1 }) => void) => () => void
  /** 托盘菜单点名的表演（主进程 → 渲染层的单向广播） */
  onAct?: (callback: (payload: { action: string }) => void) => () => void
  getSettings?: () => Promise<Record<string, unknown>>
}

/** 30fps 就够的状态：呼吸、挥手、坐着、睡着这类慢动作。蹦/转/舞要 60fps。 */
const SLOW_STATES = new Set<PetState>(['idle', 'wave', 'sit', 'sleep', 'shy'])

/** 点击判定：按下到抬起的位移不超过 4px 才算「摸了一下」，否则就是在拖她。 */
const CLICK_SLOP_PX = 4
const CLICK_MAX_MS = 420
/** 气泡挂多久。比挥手短一点，话说完了就该收，别一直顶在头顶。 */
const BUBBLE_MS = 2400

function bridge(): PetBridge | undefined {
  return (window as unknown as { __KHYOS__?: { pet?: PetBridge; getSettings?: PetBridge['getSettings'] } }).__KHYOS__
    ?.pet
}

function settingsApi(): PetBridge['getSettings'] {
  return (window as unknown as { __KHYOS__?: { getSettings?: PetBridge['getSettings'] } }).__KHYOS__?.getSettings
}

/** 跑步时的速度线：纯装饰，三条横杆由 CSS 动画驱动。 */
function SpeedLines() {
  return (
    <div className="pet-speed" aria-hidden="true">
      <span />
      <span />
      <span />
    </div>
  )
}

export function PetRoot() {
  const fortune = useMemo(() => fortuneJson as unknown as PetFortuneData, [])
  const [character, setCharacter] = useState<PetCharacterId>('female')
  const [sprites, setSprites] = useState<PetSprites | null>(null)
  const clipMode = hasClips(sprites)

  const [state, setState] = useState<PetState>('idle')
  const [emote, setEmote] = useState<EmoteSpec>(emoteOf('idle'))
  const [bubble, setBubble] = useState<string | null>(null)
  const [interactive, setInteractiveFlag] = useState(false)

  const stateRef = useRef<PetState>('idle')
  const enterRef = useRef<(next: PetState) => void>(() => {})
  const enteredAtRef = useRef(0)
  const variationRef = useRef<PetVariation>({ seed: 0.5 })
  const lastPoseRef = useRef<Pose>({ translateY: 0, rotate: 0, scaleX: 1, scaleY: 1 })
  const blendRef = useRef<{ from: Pose; start: number } | null>(null)
  const facingRef = useRef<1 | -1>(1)
  const maskRef = useRef<AlphaMask | null>(null)
  const actorRef = useRef<HTMLDivElement | null>(null)
  const spriteRef = useRef<HTMLImageElement | null>(null)
  const frameRef = useRef<HTMLImageElement | null>(null)
  const interactiveRef = useRef(false)
  const hoverInsideRef = useRef(false)
  const lastHoverWaveRef = useRef(0)
  /** 最后一次「有人在跟她互动」的时刻。自发动作不刷这个值 —— 否则她永远睡不着。 */
  const lastTouchRef = useRef(0)
  /** 睡着/坐着/跑动中时被托盘点名的动作：等回到待机再接上。 */
  const pendingActRef = useRef<PetState | null>(null)
  const stateTimerRef = useRef<number | null>(null)
  const waveTimerRef = useRef<number | null>(null)
  const ambientTimerRef = useRef<number | null>(null)
  const bubbleTimerRef = useRef<number | null>(null)
  const lastLineRef = useRef<string | null>(null)
  const pressRef = useRef<{ x: number; y: number; at: number } | null>(null)

  const say = useCallback((text: string) => {
    setBubble(text)
    if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current)
    bubbleTimerRef.current = window.setTimeout(() => {
      setBubble(null)
      bubbleTimerRef.current = null
    }, BUBBLE_MS)
  }, [])

  const clearTimers = useCallback(() => {
    for (const ref of [stateTimerRef, waveTimerRef, ambientTimerRef]) {
      if (ref.current !== null) {
        window.clearTimeout(ref.current)
        ref.current = null
      }
    }
  }, [])

  /** 待机时的两个自发节律：挥手 30–60s、小动作 35–75s，两者至少隔 9s。
   *  两个完全独立的定时器偶尔会挨在一起，演成「挥完手立刻跳舞」，太赶。 */
  const scheduleIdleBeats = useCallback(() => {
    const waveDelay = nextWaveDelay()
    let ambientDelay = nextIdleActionDelay()
    if (Math.abs(ambientDelay - waveDelay) < ACTION_SPACING_MS) {
      ambientDelay = waveDelay + ACTION_SPACING_MS + Math.round(Math.random() * 10_000)
    }
    waveTimerRef.current = window.setTimeout(() => {
      waveTimerRef.current = null
      if (stateRef.current === 'idle') enterRef.current('wave')
    }, waveDelay)
    ambientTimerRef.current = window.setTimeout(() => {
      ambientTimerRef.current = null
      if (stateRef.current === 'idle') enterRef.current(pickAmbientAction())
    }, ambientDelay)
  }, [])

  /**
   * 唯一的状态迁移入口。非法迁移（比如跑步中挥手）在这里被挡掉。
   *
   * 收尾计时器与两个自发节律都挂在「当前状态」上，所以换状态先全清 ——
   * 否则坐着时的睡觉倒计时会被带进跑步里，跑着跑着突然坐下。
   */
  const enter = useCallback(
    (next: PetState) => {
      const current = stateRef.current
      if (next === current) return
      if (!canEnter(current, next)) return
      stateRef.current = next
      enteredAtRef.current = performance.now()
      variationRef.current = makePetVariation(next)
      blendRef.current = { from: lastPoseRef.current, start: enteredAtRef.current }
      setState(next)
      setEmote(emoteOf(next))
      clearTimers()

      const duration = durationOf(next, variationRef.current)
      if (duration > 0) {
        stateTimerRef.current = window.setTimeout(() => {
          stateTimerRef.current = null
          enterRef.current('idle')
        }, duration)
        return
      }
      if (next !== 'idle') return

      scheduleIdleBeats()
      // 攒着的那个动作：给醒神/起身动画留 90ms，不然两帧打在一起看不出在干嘛
      const pending = pendingActRef.current
      if (pending) {
        pendingActRef.current = null
        stateTimerRef.current = window.setTimeout(() => {
          stateTimerRef.current = null
          enterRef.current(pending)
        }, 90)
      }
    },
    [clearTimers, scheduleIdleBeats],
  )

  useEffect(() => {
    enterRef.current = enter
  }, [enter])

  // 「留意」反应（dsh-go 方案阶段 4）：回合收尾（正常结束/出错/中断）广播
  // khy:turn-settled，桌宠短暂切一个 emote 再回当前状态的 emote。显示层
  // 反应，不动状态机（不打断自发节律与时长计时）。
  useEffect(() => {
    const onTurnSettled = () => {
      setEmote({ emote: 'heart', blush: 0 } as EmoteSpec)
      window.setTimeout(() => {
        setEmote(emoteOf(stateRef.current))
      }, 2500)
    }
    window.addEventListener('khy:turn-settled', onTurnSettled)
    return () => window.removeEventListener('khy:turn-settled', onTurnSettled)
  }, [])

  const idleLineFor = useCallback(() => {
    const lines = fortune.characters[character]?.idle ?? []
    const line = pickLine(lines, lastLineRef.current)
    lastLineRef.current = line
    return line
  }, [character, fortune])

  // 角色来自 settings.json（与主窗口内卡片、设置页同一个键）。
  useEffect(() => {
    const getSettings = settingsApi()
    if (!getSettings) return
    let alive = true
    void getSettings()
      .then((settings) => {
        if (!alive) return
        setCharacter(pickPetCharacter(settings?.desktopPetCharacter))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  // 立绘按角色按需加载（一张 350–430 kB）。没加载完就什么都不画 ——
  // 窗本身是透明的，等于「还没出现」，不会白闪。
  useEffect(() => {
    let alive = true
    void loadSprites(character)
      .then((next) => {
        if (alive) setSprites(next)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [character])

  // 主进程的位移事实 → 状态机。
  useEffect(() => {
    const api = bridge()
    if (!api?.onMotion) return
    const apply = (kind: string, facing: number) => {
      facingRef.current = facing === -1 ? -1 : 1
      const next = targetStateOfMotion(kind)
      if (!next) return
      // 主进程的 idle 只说明「位移停了」，不代表表演该收场：点一下她的头，
      // 害羞刚起手就会被这条广播顶回待机。
      if (next === 'idle' && isSelfDriven(stateRef.current)) return
      enter(next)
    }
    const off = api.onMotion(({ kind, facing }) => apply(kind, facing))
    void api.sync?.().then((snapshot) => {
      if (snapshot) apply(snapshot.state, snapshot.facing)
    })
    return () => {
      off?.()
    }
  }, [enter])

  // 托盘点名的表演。当下进不去（正在跑/正坐着/正睡着）就攒着，等回待机能进去时接上；
  // 睡着和坐着还要先叫醒，不然点了半天没反应。
  useEffect(() => {
    const api = bridge()
    if (!api?.onAct) return
    const off = api.onAct(({ action }) => {
      lastTouchRef.current = performance.now()
      const target = (action === 'random' ? pickAmbientAction() : action) as PetState
      const current = stateRef.current
      if (target !== current && canEnter(current, target)) {
        enter(target)
        return
      }
      pendingActRef.current = target
      if (current === 'sleep' || current === 'sit') enter('wake')
    })
    return () => {
      off?.()
    }
  }, [enter])

  // 没人理她时的退化：待机久了先坐下，坐久了睡着。5 秒一跳，成本可忽略。
  useEffect(() => {
    lastTouchRef.current = performance.now()
    const timer = window.setInterval(() => {
      const quiet = performance.now() - lastTouchRef.current
      const current = stateRef.current
      if (current === 'idle' && quiet >= IDLE_SIT_AFTER_MS) enterRef.current('sit')
      else if (current === 'sit' && quiet >= IDLE_SIT_AFTER_MS + IDLE_DOZE_MS) enterRef.current('sleep')
    }, 5000)
    return () => window.clearInterval(timer)
  }, [])

  // 姿态循环：写 style.transform，不触发 React 渲染。慢动作降到 ~30fps，
  // 蹦跳/转圈/跳舞/跑动/拖拽按 60fps —— 需求里的「idle 可降帧」就落在这一个判断上。
  useEffect(() => {
    let raf = 0
    let lastPainted = 0
    const loop = (now: number) => {
      raf = window.requestAnimationFrame(loop)
      const current = stateRef.current
      const minGap = SLOW_STATES.has(current) ? 32 : 15
      if (now - lastPainted < minGap) return
      lastPainted = now
      const elapsed = now - enteredAtRef.current
      let pose = samplePose(current, elapsed, facingRef.current, variationRef.current)
      const blend = blendRef.current
      if (blend) {
        const k = smoothstep((now - blend.start) / POSE_BLEND_MS)
        pose = k >= 1 ? (blendRef.current = null, pose) : lerpPose(blend.from, pose, k)
      }
      lastPoseRef.current = pose
      const actor = actorRef.current
      if (actor) actor.style.transform = poseToTransform(pose)
      const clip = sprites?.clips[current === 'wave' ? 'wave' : current === 'run' ? 'run' : 'idle'] ?? null
      const frameEl = frameRef.current
      if (clip && frameEl) {
        const index = Math.floor((elapsed / 1000) * clip.fps) % clip.frames.length
        const next = clip.frames[index]
        if (next && frameEl.src !== next) frameEl.src = next
      }
    }
    raf = window.requestAnimationFrame(loop)
    return () => window.cancelAnimationFrame(raf)
  }, [sprites])

  // 命中掩码：立绘加载完立刻建一份 64×64 的 alpha 表。
  useEffect(() => {
    const image = spriteRef.current
    if (!image) return
    const build = () => {
      maskRef.current = buildAlphaMask(image)
    }
    if (image.complete && image.naturalWidth > 0) build()
    else image.addEventListener('load', build, { once: true })
    return () => image.removeEventListener('load', build)
  }, [sprites?.idle])

  // 挂载时她已经是 idle，而 enter 对「idle → idle」是空操作，所以第一轮节律
  // 必须在这里单独起 —— 否则要等她先被摸一下才会开始自己挥手。
  useEffect(() => {
    scheduleIdleBeats()
    return clearTimers
  }, [clearTimers, scheduleIdleBeats])

  useEffect(() => {
    return () => {
      if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current)
    }
  }, [])

  /** 只有「穿透要不要关」发生变化时才走 IPC，mousemove 高频路径不做无效调用。 */
  const applyInteractive = useCallback((next: boolean) => {
    if (interactiveRef.current === next) return
    interactiveRef.current = next
    setInteractiveFlag(next)
    void bridge()?.setInteractive?.(next)
  }, [])

  const isOnCharacter = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const image = spriteRef.current
    if (!image) return false
    const rect = image.getBoundingClientRect()
    const { u, v } = toNormalized(rect, event.clientX, event.clientY)
    return hitTest(maskRef.current, u, v)
  }, [])

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      // 拖动中主进程在跟光标，别在这里抢方向盘（也别反复切穿透：那会让
      // 正在拖的窗口丢鼠标捕获）。
      if (stateRef.current === 'drag') return
      const inside = isOnCharacter(event)
      applyInteractive(inside)
      if (inside === hoverInsideRef.current) return
      hoverInsideRef.current = inside
      if (inside) {
        lastTouchRef.current = performance.now()
        const now = performance.now()
        if (Math.random() < WAVE_HOVER_PROBABILITY && now - lastHoverWaveRef.current > WAVE_HOVER_COOLDOWN_MS) {
          lastHoverWaveRef.current = now
          if (stateRef.current === 'idle') {
            say(idleLineFor())
            enter('wave')
          }
        }
      } else if (stateRef.current === 'wave') {
        enter('idle')
      }
    },
    [applyInteractive, enter, idleLineFor, isOnCharacter, say],
  )

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return
      if (!isOnCharacter(event)) return
      lastTouchRef.current = performance.now()
      pressRef.current = { x: event.clientX, y: event.clientY, at: performance.now() }
      applyInteractive(true)
      void bridge()?.dragStart?.()
    },
    [applyInteractive, isOnCharacter],
  )

  /** 点一下她的头：睡着就叫醒，醒着就害羞一下。 */
  const pat = useCallback(() => {
    lastTouchRef.current = performance.now()
    const current = stateRef.current
    if (current === 'sleep') {
      say(idleLineFor())
      enter('wake')
      return
    }
    if (current === 'idle' || current === 'wave' || current === 'sit') {
      say(idleLineFor())
      enter('shy')
    }
  }, [enter, idleLineFor, say])

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      void bridge()?.dragEnd?.()
      // 松手后指针可能停在透明区：这里立刻复判一次，否则窗口会一直保持「可点」，
      // 把桌面上那一小块点击吃掉，直到用户下次移动鼠标。
      applyInteractive(isOnCharacter(event))
      const press = pressRef.current
      pressRef.current = null
      if (!press) return
      const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y)
      // 按下去没挪动 = 摸头（双击的第二下也会走这里，多害羞一次不碍事）
      if (moved <= CLICK_SLOP_PX && performance.now() - press.at <= CLICK_MAX_MS) pat()
    },
    [applyInteractive, isOnCharacter, pat],
  )

  const handlePointerLeave = useCallback(() => {
    hoverInsideRef.current = false
    if (stateRef.current !== 'drag') applyInteractive(false)
  }, [applyInteractive])

  const handleDoubleClick = useCallback(() => {
    lastTouchRef.current = performance.now()
    // 双击是要她跑，攒着的表演就别再抢戏了
    pendingActRef.current = null
    setBubble(null)
    void bridge()?.runRandom?.()
  }, [])

  // 素材还没到：这个窗此刻是空的（透明），不做任何布局计算。
  if (!sprites) return null

  const waveVisible = state === 'wave' && sprites.wave !== sprites.idle

  return (
    <div
      className="pet-stage"
      data-testid="khy-pet-window"
      data-state={state}
      data-emote={emote.emote}
      data-sleep={state === 'sleep' ? 'true' : 'false'}
      data-interactive={interactive ? 'true' : 'false'}
      data-clips={clipMode ? 'true' : 'false'}
      data-wave-frame={waveVisible ? 'true' : 'false'}
      onPointerMove={handlePointerMove}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onPointerLeave={handlePointerLeave}
      onDoubleClick={handleDoubleClick}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="pet-actor" ref={actorRef}>
        <img
          ref={spriteRef}
          className="pet-sprite pet-sprite--still pet-sprite--idle"
          src={sprites.idle}
          alt=""
          draggable={false}
        />
        {/* 挥手帧与 idle 帧同一画幅、同一脚底基线（D1 抠图时按包围盒对齐过），
            所以交叉淡入不会有位移跳变。 */}
        <img
          className="pet-sprite pet-sprite--still pet-sprite--wave"
          src={sprites.wave}
          alt=""
          draggable={false}
          style={{ opacity: waveVisible ? undefined : 0 }}
        />
        {clipMode && <img ref={frameRef} className="pet-sprite pet-sprite--frame" alt="" draggable={false} />}
        <PetFace character={character} emote={emote.emote} blush={emote.blush} closed={state === 'sleep'} />
      </div>
      <SpeedLines />
      {state === 'sleep' && (
        <div className="pet-sleep-tag" role="status">
          睡眠中 · 点一下唤醒
        </div>
      )}
      {bubble && (
        <div className="pet-bubble" role="status">
          {bubble}
        </div>
      )}
    </div>
  )
}
