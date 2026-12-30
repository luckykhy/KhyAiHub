/**
 * petAnimation —— 桌宠的状态机与姿态采样。**纯函数，不碰 DOM、不碰 IPC。**
 *
 * 状态机是唯一的裁决处：动画从哪来、到哪去，只看这里。两条硬规则来自需求：
 *   · 跑步中不许挥手（`run → wave` 直接非法）；
 *   · 挥手随时可以被跑步打断（用户双击就是要她跑，等她挥完才动＝不听话）。
 *
 * 姿态是**程序化**的（没有关节层素材）：整身的呼吸、前倾、颠簸、压缩。
 * 想换成逐帧精灵表时，只换 `frameOf()` 的返回，状态机与采样都不用动 ——
 * 这也是 D1 里「留好替换接口」的落点。
 *
 * 状态分两类，界线是「谁在驱动」：
 *   · **位移态**（run/drag/fall/land）由主进程广播，因为动的是窗口；
 *   · **表演态**（wave/stretch/hop/spin/dance/shy/wake 与持续态 sit/sleep）
 *     渲染层自己排期，主进程只会发 `idle` 说「我停稳了」。
 * 主进程的 idle **不许**掐掉表演态（见 `isSelfDriven`）—— 不然点一下她的头，
 * 害羞刚起手就被「落定」广播顶回待机。
 */

export type PetState =
  | 'idle'
  | 'wave'
  | 'run'
  | 'drag'
  | 'fall'
  | 'land'
  | 'stretch'
  | 'hop'
  | 'spin'
  | 'dance'
  | 'shy'
  | 'sit'
  | 'sleep'
  | 'wake'
export type PetFrame = 'idle' | 'wave'

/** 合法状态迁移。表里没有的就是非法（比如 run → wave）。 */
const ALLOWED: Record<PetState, readonly PetState[]> = {
  idle: ['wave', 'run', 'drag', 'fall', 'stretch', 'hop', 'spin', 'dance', 'shy', 'sit', 'sleep'],
  wave: ['idle', 'run', 'drag', 'fall'],
  run: ['idle', 'drag', 'fall', 'land'],
  drag: ['fall', 'idle', 'land'],
  fall: ['land', 'idle'],
  land: ['idle'],
  // 表演进行中被双击/被拎起来：一律让位给位移，用户的手比表演优先
  stretch: ['idle', 'run', 'drag', 'fall'],
  hop: ['idle', 'run', 'drag', 'fall'],
  spin: ['idle', 'run', 'drag', 'fall'],
  dance: ['idle', 'run', 'drag', 'fall'],
  shy: ['idle', 'run', 'drag', 'fall'],
  // 坐着还能挥手、被摸头、被叫起来；睡着只能被叫醒或被拎走
  sit: ['idle', 'sleep', 'wake', 'wave', 'shy', 'run', 'drag', 'fall'],
  sleep: ['wake', 'run', 'drag', 'fall'],
  wake: ['idle', 'shy', 'stretch', 'hop', 'spin', 'dance', 'run', 'drag', 'fall'],
}

/** 渲染层自己驱动、主进程不该插手的表演态。 */
const SELF_DRIVEN: readonly PetState[] = [
  'wave',
  'stretch',
  'hop',
  'spin',
  'dance',
  'shy',
  'sit',
  'sleep',
  'wake',
]

export function canEnter(from: PetState, to: PetState): boolean {
  if (from === to) return true
  return ALLOWED[from].includes(to)
}

/** 主进程的 `idle` 广播要不要吞掉：表演态正在演，就当她没听见。 */
export function isSelfDriven(state: PetState): boolean {
  return SELF_DRIVEN.includes(state)
}

/**
 * 主进程广播的位移事实 → 目标状态。
 * `idle` 在 fall/drag 之后意味着「已经停稳」，落地压缩由 `land` 单独播。
 */
export function targetStateOfMotion(kind: string): PetState | null {
  if (kind === 'run' || kind === 'drag' || kind === 'fall' || kind === 'land') return kind
  if (kind === 'idle') return 'idle'
  return null
}

/** 挥手时长：2–3 秒（需求），取 2.4s。 */
export const WAVE_DURATION_MS = 2400
/** 主动挥手的间隔区间：30–60 秒。 */
export const WAVE_IDLE_MIN_MS = 30_000
export const WAVE_IDLE_MAX_MS = 60_000
/** 悬停触发挥手的概率：不是每次碰到都挥，否则鼠标扫过去就抽一下。 */
export const WAVE_HOVER_PROBABILITY = 0.45
/** 两次挥手之间的最短间隔（悬停触发用），避免反复进出时连挥。 */
export const WAVE_HOVER_COOLDOWN_MS = 7_000
/** 跑步时每帧的 bob 频率（Hz）与幅度。 */
export const RUN_BOB_HZ = 3.4
export const RUN_BOB_PX = 2.6

/** 各表演态的时长。0/缺省 = 持续态（sit/sleep 靠外部打断）。 */
export const STRETCH_MS = 2200
export const HOP_MS = 900
export const SPIN_MS = 1200
export const DANCE_MS = 3200
export const SHY_MS = 1800
export const WAKE_MS = 700

const DURATIONS: Partial<Record<PetState, number>> = {
  wave: WAVE_DURATION_MS,
  stretch: STRETCH_MS,
  hop: HOP_MS,
  spin: SPIN_MS,
  dance: DANCE_MS,
  shy: SHY_MS,
  wake: WAKE_MS,
}

/** 这个状态有多少毫秒后自己结束；0 = 持续到被别的事件打断。 */
export function durationOf(state: PetState): number {
  return DURATIONS[state] ?? 0
}

/** 无人理时自己找事做的间隔。比挥手长 —— 两个定时器叠起来，别让她一刻不停。 */
export const IDLE_ACTION_MIN_MS = 35_000
export const IDLE_ACTION_MAX_MS = 75_000
/** 多久没人碰 → 坐下；坐下之后再坐多久 → 睡着。 */
export const IDLE_SIT_AFTER_MS = 150_000
export const IDLE_DOZE_MS = 45_000

/** 自发动作的候选。挥手有独立节律，不在这里。 */
export const AMBIENT_ACTIONS = ['stretch', 'spin', 'hop', 'dance'] as const

export interface Pose {
  /** 像素横向位移（正 = 向右）。只有跳舞这种「走步子」的动作会填。 */
  translateX?: number
  /** 像素纵向位移（正 = 向下） */
  translateY: number
  /** 角度（deg），正值 = 顺时针 */
  rotate: number
  scaleX: number
  scaleY: number
}

export const NEUTRAL_POSE: Pose = { translateY: 0, rotate: 0, scaleX: 1, scaleY: 1 }

/** 该状态画哪一帧素材（逐帧模式时用来选 clip）。 */
export function frameOf(state: PetState): PetFrame {
  return state === 'wave' ? 'wave' : 'idle'
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value)
/** 0→1→0 的拱形：单段动作的「起势—到达—回落」都用它，省得分段写。 */
const arch = (p: number): number => Math.sin(Math.PI * clamp01(p))
/** 三次缓出：下沉/起身用得着，线性会像电梯。 */
const easeOut = (p: number): number => 1 - Math.pow(1 - clamp01(p), 3)

/** 蹦跳的一个周期：滞空占 62%，剩下 38% 在地面上压缩。 */
const HOP_STEP_MS = 300
/** 跳舞的节拍（Hz）。1.9 ≈ 114 BPM，比心跳快一点才像在跳。 */
const DANCE_BEAT_HZ = 1.9

/**
 * 采样某一时刻的姿态。`elapsedMs` 是**进入当前状态的时长**（不是全局时钟），
 * 这样每个动作都从相位 0 起步，跑步的颠簸不会因为上次停在哪儿而错拍。
 */
export function samplePose(state: PetState, elapsedMs: number, facing: 1 | -1): Pose {
  const t = Math.max(0, elapsedMs) / 1000
  switch (state) {
    case 'idle': {
      // 呼吸 + 极轻的左右摆：2px 级别的位移在 176px 的窗里刚好「活着」又不晃眼。
      const breath = Math.sin(t * 1.7)
      return {
        translateY: -Math.round(breath * 1.2),
        rotate: Number((Math.sin(t * 0.9) * 0.6).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 + breath * 0.012).toFixed(4)),
      }
    }
    case 'wave': {
      // 抬手帧本身已是「举手」姿态，这里只补手腕频率的轻微摆与一点前倾。
      return {
        translateY: -1,
        rotate: Number((3 + Math.sin(t * 11) * 4.5).toFixed(2)),
        scaleX: 1,
        scaleY: 1,
      }
    }
    case 'run': {
      const bob = Math.sin(t * Math.PI * 2 * RUN_BOB_HZ)
      const squash = Math.cos(t * Math.PI * 2 * RUN_BOB_HZ * 2)
      return {
        translateY: Number((bob * RUN_BOB_PX).toFixed(2)),
        // 前倾 7°，再叠 2° 的颠簸摆动
        rotate: Number((-7 + Math.sin(t * Math.PI * 2 * RUN_BOB_HZ) * 2).toFixed(2)),
        scaleX: facing,
        scaleY: Number((1 + squash * 0.018).toFixed(4)),
      }
    }
    case 'drag': {
      // 被提起来：左右各 10° 的挣扎
      return {
        translateY: -2,
        rotate: Number((Math.sin(t * Math.PI * 2 * 2.2) * 10).toFixed(2)),
        scaleX: 1,
        scaleY: 1.01,
      }
    }
    case 'fall': {
      return { translateY: 0, rotate: Number((Math.sin(t * 9) * 3).toFixed(2)), scaleX: 1, scaleY: 0.94 }
    }
    case 'land': {
      // 落地压缩：压 → 弹过 → 回正（三段，总 180ms）
      const ms = elapsedMs
      if (ms < 60) {
        const k = ms / 60
        return { translateY: 0, rotate: 0, scaleX: 1, scaleY: Number((0.94 - 0.06 * k).toFixed(4)) }
      }
      if (ms < 140) {
        const k = (ms - 60) / 80
        return { translateY: 0, rotate: 0, scaleX: 1, scaleY: Number((0.88 + 0.18 * Math.sin(k * Math.PI)).toFixed(4)) }
      }
      return NEUTRAL_POSE
    }
    case 'stretch': {
      // 先蹲（0–30%）再往上够（30–100%）。只拉长不蹲，看着像被谁拎起来了。
      const p = clamp01(elapsedMs / STRETCH_MS)
      const crouch = p < 0.3 ? arch(p / 0.3) : 0
      const rise = p < 0.3 ? 0 : arch((p - 0.3) / 0.7)
      return {
        // 蹲下的位移只给 1.6px：脚底只剩 2px 余量，再多就被窗底裁掉；
        // 「蹲」的观感主要靠 scaleY 的压缩，不靠位移
        translateY: Number((1.6 * crouch - 6 * rise).toFixed(2)),
        rotate: Number((1.6 * Math.sin(p * Math.PI * 4) * rise).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 - 0.035 * crouch + 0.085 * rise).toFixed(4)),
      }
    }
    case 'hop': {
      const phase = (Math.max(0, elapsedMs) % HOP_STEP_MS) / HOP_STEP_MS
      const air = phase < 0.62 ? Math.sin((Math.PI * phase) / 0.62) : 0
      const land = phase < 0.62 ? 0 : Math.sin((Math.PI * (phase - 0.62)) / 0.38)
      return {
        translateY: Number((-7 * air).toFixed(2)),
        rotate: Number((1.5 * air).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 + 0.03 * air - 0.07 * land).toFixed(4)),
      }
    }
    case 'spin': {
      // 转一圈：scaleX 走 cos，自然会经过 0（正面 → 侧面 → 背面）。
      // 下限 0.08 不是为了「好看」，是避免整只被压成一条线时画面像闪了一下。
      const p = clamp01(elapsedMs / SPIN_MS)
      const cos = Math.cos(p * Math.PI * 2)
      const width = Math.abs(cos) < 0.08 ? (cos < 0 ? -0.08 : 0.08) : cos
      return {
        translateY: Number((-2.2 * arch(p)).toFixed(2)),
        rotate: 0,
        scaleX: Number(width.toFixed(3)),
        scaleY: 1,
      }
    }
    case 'dance': {
      const beat = Math.sin(t * Math.PI * 2 * DANCE_BEAT_HZ)
      return {
        // 左右各 4px 的踏步，频率是节拍的一半：两拍一个来回，才不会和上下颠簸打架
        translateX: Number((Math.sin(t * Math.PI * 2 * (DANCE_BEAT_HZ / 2)) * 4).toFixed(2)),
        translateY: Number((-Math.abs(beat) * 3.2).toFixed(2)),
        rotate: Number((beat * 7).toFixed(2)),
        scaleX: 1,
        // 踩拍子和呼吸同频会把两个动作糊在一起，所以用 cos 与位移错开
        scaleY: Number((1 + Math.cos(t * Math.PI * 2 * DANCE_BEAT_HZ) * 0.022).toFixed(4)),
      }
    }
    case 'shy': {
      // 低头歪向一侧。位移只有 1.8px —— 再多就开始穿窗底了（脚底只留 2px 余量）。
      const k = arch(clamp01(elapsedMs / SHY_MS) / 0.85)
      return {
        translateY: Number((1.8 * k).toFixed(2)),
        rotate: Number((3.5 * k).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 - 0.015 * k).toFixed(4)),
      }
    }
    case 'sit': {
      // 坐下只压 scaleY：transform-origin 在脚底，压下去头变矮而脚不动；
      // 加 translateY 会把她整个人推出窗底（会被 overflow 裁掉脚）。
      const down = easeOut(clamp01(elapsedMs / 320))
      return {
        translateY: 0,
        rotate: Number((0.6 * Math.sin(t * 0.7) * down).toFixed(2)),
        // 压矮的同时横向鼓一点：只压不鼓像「被压扁的图」，鼓出来才像人蹲下去
        scaleX: Number((1 + 0.05 * down).toFixed(4)),
        scaleY: Number((1 - 0.13 * down + 0.006 * Math.sin(t * 1.1) * down).toFixed(4)),
      }
    }
    case 'sleep': {
      const down = easeOut(clamp01(elapsedMs / 600))
      return {
        translateY: 0,
        rotate: Number(((1.8 + 0.5 * Math.sin(t * 0.45)) * down).toFixed(2)),
        scaleX: Number((1 + 0.07 * down).toFixed(4)),
        // 呼吸比 idle 慢一半、幅度更小：睡着的人不该还在喘气似地起伏
        scaleY: Number((1 - 0.19 * down + 0.007 * Math.sin(t * 0.8) * down).toFixed(4)),
      }
    }
    case 'wake': {
      // 一激灵：先弹起 overshoot，再落回带一点点回弹
      const p = clamp01(elapsedMs / WAKE_MS)
      const pop = arch(p / 0.45)
      const settle = p < 0.45 ? 0 : arch((p - 0.45) / 0.55)
      return {
        translateY: Number((-5 * pop).toFixed(2)),
        rotate: Number((-2.5 * pop).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 + 0.06 * pop - 0.02 * settle).toFixed(4)),
      }
    }
    default:
      return NEUTRAL_POSE
  }
}

/** 姿态 → CSS transform。`flip` 时把 scaleX 并进镜像（跑步朝向），
 *  原点固定在脚底，否则翻转会让底座横移出窗。 */
export function poseToTransform(pose: Pose): string {
  const flip = pose.scaleX < 0 ? -1 : 1
  const sx = Math.abs(pose.scaleX) === 0 ? 1 : Math.abs(pose.scaleX)
  // 横向步也要跟着朝向翻：向右跑的时候「往左踏」是反的
  const dx = Math.round((pose.translateX ?? 0) * flip)
  return `translate3d(${dx}px, ${pose.translateY}px, 0) rotate(${pose.rotate * flip}deg) scale(${(sx * flip).toFixed(4)}, ${pose.scaleY.toFixed(4)})`
}

/** 下一次自动挥手该等多久（30–60s 之间随机）。 */
export function nextWaveDelay(rng: () => number = Math.random): number {
  return WAVE_IDLE_MIN_MS + Math.round((WAVE_IDLE_MAX_MS - WAVE_IDLE_MIN_MS) * rng())
}

/** 下一次自发小动作该等多久（35–75s 之间随机）。 */
export function nextIdleActionDelay(rng: () => number = Math.random): number {
  return IDLE_ACTION_MIN_MS + Math.round((IDLE_ACTION_MAX_MS - IDLE_ACTION_MIN_MS) * rng())
}

/** 随机挑一个自发动作。越界/异常值一律退回伸懒腰（最不会打扰人的那个）。 */
export function pickAmbientAction(rng: () => number = Math.random): PetState {
  const index = Math.floor(clamp01(rng()) * AMBIENT_ACTIONS.length)
  return AMBIENT_ACTIONS[Math.min(index, AMBIENT_ACTIONS.length - 1)] ?? 'stretch'
}
