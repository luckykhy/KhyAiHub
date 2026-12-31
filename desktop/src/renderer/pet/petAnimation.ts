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
 *
 * 动作的自然度靠三件事，不靠逐帧素材：
 *   1. 起止包络：所有表演态在 0 与 duration 处都回到中性姿态，不会硬切；
 *   2. 非匀速相位：双谐波/缓入缓出/swing 拍，避免固定频率正弦的节拍器感；
 *   3. 每轮微差（PetVariation）：时长、幅度、方向、摆次按种子变化，同一动作不重播。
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

/** 挥手基准时长：2–3 秒（需求），均值 2.4s；每次实际时长在 2.1–2.7s 间浮动。 */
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

/** 各表演态的基准时长。0/缺省 = 持续态（sit/sleep 靠外部打断）。 */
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

/** 同一表演态每轮的参数微差；`seed` 由进入该状态时随机取一次，之后整轮固定。 */
export interface PetVariation {
  seed: number
  durationMs?: number
  beats?: number
}

export const DEFAULT_VARIATION: PetVariation = { seed: 0.5 }

/** 为一次表演生成时长与相位种子。持续态返回 0 时长。 */
export function makePetVariation(state: PetState, rng: () => number = Math.random): PetVariation {
  return {
    seed: rng(),
    durationMs: nextDurationOf(state, rng) || undefined,
  }
}

/** 这一轮实际演多久：基准 ±12.5%（挥手夹在需求 2–3s 内），其余 ±18%。 */
export function nextDurationOf(state: PetState, rng: () => number = Math.random): number {
  const base = DURATIONS[state]
  if (!base) return 0
  const spread = state === 'wave' ? 0.125 : 0.18
  const jittered = Math.round(base * (1 - spread + 2 * spread * rng()))
  return state === 'wave' ? Math.max(2000, Math.min(3000, jittered)) : jittered
}

/** 这个状态有多少毫秒后自己结束；0 = 持续到被别的事件打断。 */
export function durationOf(state: PetState, variation: PetVariation = DEFAULT_VARIATION): number {
  return variation.durationMs ?? DURATIONS[state] ?? 0
}

/** 无人理时自己找事做的间隔。比挥手长 —— 两个定时器叠起来，别让她一刻不停。 */
export const IDLE_ACTION_MIN_MS = 35_000
export const IDLE_ACTION_MAX_MS = 75_000
/** 两个自发节律之间的最短间距，免得「挥完手立刻又跳舞」。 */
export const ACTION_SPACING_MS = 9_000
/** 状态切换时姿态的过渡时长：消灭所有硬切，包括被指针中途打断的挥手。 */
export const POSE_BLEND_MS = 140
/** 多久没人碰 → 坐下；坐下之后再坐多久 → 睡着。 */
export const IDLE_SIT_AFTER_MS = 150_000
export const IDLE_DOZE_MS = 45_000

/** 自发动作的候选。挥手有独立节律，不在这里。 */
export const AMBIENT_ACTIONS = ['stretch', 'spin', 'hop', 'dance'] as const
/** 权重：伸懒腰最多、跳舞最少 —— 桌宠大部分时间该安静地待着。 */
const AMBIENT_WEIGHTS: readonly (readonly [PetState, number])[] = [
  ['stretch', 0.44],
  ['spin', 0.22],
  ['hop', 0.23],
  ['dance', 0.11],
]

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
/** 平滑起止：两端导数为 0，比线性淡入淡出 softer。 */
export const smoothstep = (p: number): number => {
  const x = clamp01(p)
  return x * x * (3 - 2 * x)
}
/** 表演态的起止包络：让第一个和最后一帧都回到中性姿态。 */
const envelope = (elapsed: number, duration: number, inMs: number, outMs: number): number =>
  duration > 0
    ? smoothstep(elapsed / inMs) * smoothstep((duration - elapsed) / outMs)
    : smoothstep(elapsed / inMs)

/** 从种子派生出 0..1 的稳定伪随机数（同一 seed 每轮结果一致，纯函数）。 */
const unit = (seed: number, k: number): number => {
  const x = Math.sin((seed + k * 0.371) * 78.233) * 43758.5453
  return x - Math.floor(x)
}

/** 姿态线性插值；用于状态切换的短时间过渡。 */
export function lerpPose(from: Pose, to: Pose, k: number): Pose {
  const mix = (a: number, b: number) => a + (b - a) * k
  const dx = from.translateX === undefined && to.translateX === undefined
    ? undefined
    : mix(from.translateX ?? 0, to.translateX ?? 0)
  return {
    ...(dx === undefined ? {} : { translateX: dx }),
    translateY: mix(from.translateY, to.translateY),
    rotate: mix(from.rotate, to.rotate),
    scaleX: mix(from.scaleX, to.scaleX),
    scaleY: mix(from.scaleY, to.scaleY),
  }
}

/** 蹦跳的一个周期：滞空占 62%，剩下 38% 在地面上压缩（保留给逐帧 clip）。 */
const HOP_STEP_MS = 300
/** 跳舞的节拍（Hz）。1.9 ≈ 114 BPM，比心跳快一点才像在跳。 */
const DANCE_BEAT_HZ = 1.9

/**
 * 采样某一时刻的姿态。`elapsedMs` 是**进入当前状态的时长**（不是全局时钟），
 * 这样每个动作都从相位 0 起步；`variation` 决定这一轮的节奏微差。
 */
export function samplePose(
  state: PetState,
  elapsedMs: number,
  facing: 1 | -1,
  variation: PetVariation = DEFAULT_VARIATION,
): Pose {
  const t = Math.max(0, elapsedMs) / 1000
  const seed = variation.seed
  const amp = 0.84 + 0.32 * unit(seed, 1)
  const phase = unit(seed, 2) * Math.PI * 2
  const dir = unit(seed, 3) < 0.5 ? -1 : 1
  const tempo = 0.9 + 0.2 * unit(seed, 4)
  const dur = durationOf(state, variation)

  switch (state) {
    case 'idle': {
      // 两个不成整数倍的慢波叠呼吸 + 极轻的左右摆：2px 级别在 176px 窗里
      // 刚好「活着」又不晃眼；不共振就不会出现可数的固定周期。
      const entry = smoothstep(elapsedMs / 260)
      const breath = 0.68 * Math.sin(t * 1.31 * tempo + phase) + 0.32 * Math.sin(t * 2.07 * tempo + 1.7)
      const sway = 0.65 * Math.sin(t * 0.47 * tempo + phase * 0.7) + 0.35 * Math.sin(t * 0.83 + 2.1)
      const dy = -breath * 1.2 * amp * entry
      return {
        // 亚像素位移，避免 1px 取整在 30fps 下变成一格一格跳
        translateY: dy === 0 ? 0 : Number(dy.toFixed(2)),
        rotate: Number((sway * 0.65 * amp * entry).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 + breath * 0.011 * amp * entry).toFixed(4)),
      }
    }
    case 'wave': {
      // 抬手帧本身已是「举手」姿态，这里补手腕摆动：起手快、收尾慢，
      // 摆次 2–4 组按种子变化，两端包络归零，指针中途移开也不硬切。
      const p = clamp01(elapsedMs / dur)
      const env = envelope(elapsedMs, dur, 240, 340)
      const beats = variation.beats ?? (2 + Math.round(unit(seed, 5) * 2))
      const swingPhase = Math.PI * 2 * beats * (1 - Math.pow(1 - p, 1.35))
      const swing = Math.sin(swingPhase) * env
      return {
        translateY: Number((-1.1 * env - 0.35 * Math.abs(swing)).toFixed(2)),
        rotate: Number(((2.6 + 0.8 * unit(seed, 6)) * env * dir + swing * 4.2 * amp).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 + 0.012 * env).toFixed(4)),
      }
    }
    case 'run': {
      const stride = t * Math.PI * 2 * RUN_BOB_HZ * tempo
      const bob = 0.82 * Math.sin(stride) + 0.18 * Math.sin(stride * 2 + 0.6)
      const squash = Math.cos(stride * 2 + 0.3)
      return {
        translateY: Number((bob * RUN_BOB_PX).toFixed(2)),
        // 前倾 7°，再叠 2° 的颠簸摆动；前倾从第一帧就有，避免起跑抽一下
        rotate: Number((-7 + Math.sin(stride) * 2).toFixed(2)),
        scaleX: facing,
        scaleY: Number((1 + squash * 0.018).toFixed(4)),
      }
    }
    case 'drag': {
      // 被提起来：挣扎是一阵一阵的（哗啦挣两下、歇一下），不是恒定摆动
      const burst = 0.55 + 0.45 * Math.pow(Math.max(0, Math.sin(t * Math.PI * 1.15 + 0.4)), 1.2)
      return {
        translateY: -2,
        rotate: Number((Math.sin(t * Math.PI * 2 * 2.1 * tempo + phase * 0.2) * 10 * burst).toFixed(2)),
        scaleX: 1,
        scaleY: 1.01,
      }
    }
    case 'fall': {
      return { translateY: 0, rotate: Number((Math.sin(t * 9 + phase * 0.3) * 3).toFixed(2)), scaleX: 1, scaleY: 0.94 }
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
      // 先蹲（0–26%）再往上够（26–78%），顶端缓停一下，最后 22% 松回中性
      const p = clamp01(elapsedMs / dur)
      const crouch = p < 0.26 ? arch(p / 0.26) : 0
      const peak = p < 0.26 ? 0 : p < 0.78 ? easeOut((p - 0.26) / 0.52) : 1 - smoothstep((p - 0.78) / 0.22)
      const lift = (5.5 + 1.2 * unit(seed, 7)) * amp
      return {
        // 蹲下的位移只给 1.6px：脚底只剩 2px 余量，再多就被窗底裁掉；
        // 「蹲」的观感主要靠 scaleY 的压缩，不靠位移
        translateY: Number((1.6 * crouch - lift * peak).toFixed(2)),
        rotate: Number(((dir * 1.8 + 0.7 * Math.sin(p * Math.PI * 3 + phase)) * peak).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 - 0.035 * crouch + 0.085 * peak * amp).toFixed(4)),
      }
    }
    case 'hop': {
      // 起跳前先压一下，跳 2–3 下且一下比一下矮，落地后回中性
      const p = clamp01(elapsedMs / dur)
      const prep = 0.12
      const tail = 0.14
      const count = variation.beats ?? (2 + Math.round(unit(seed, 8)))
      let lift = 0
      let squash = 0
      let crouch = 0
      if (p < prep) {
        crouch = arch(p / prep)
        squash = 0.03 * crouch
      } else if (p <= 1 - tail) {
        const q = ((p - prep) / (1 - prep - tail)) * count
        const local = q - Math.floor(q)
        const decay = 1 - (0.22 * Math.floor(q)) / count
        const air = local < 0.68 ? Math.sin((Math.PI * local) / 0.68) : 0
        const land = local < 0.68 ? 0 : Math.sin((Math.PI * (local - 0.68)) / 0.32)
        lift = (6.0 + 1.0 * unit(seed, 9)) * decay * air
        squash = 0.065 * decay * land
      }
      return {
        translateY: Number((1.2 * crouch - lift).toFixed(2)),
        rotate: Number((dir * 1.4 * (lift / 7)).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 + 0.025 * (lift / 7) - squash).toFixed(4)),
      }
    }
    case 'spin': {
      // 转一圈：先加速再收住（easeInOut），不再是匀速转盘；
      // scaleX 走 cos，经过 0 时夹到 ±0.08 避免画面闪成一条线。
      const p = clamp01(elapsedMs / dur)
      const eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2
      const cos = Math.cos(eased * Math.PI * 2 * dir)
      const width = Math.abs(cos) < 0.08 ? (cos < 0 ? -0.08 : 0.08) : cos
      return {
        translateY: Number((-2.2 * arch(p)).toFixed(2)),
        rotate: 0,
        scaleX: Number(width.toFixed(3)),
        scaleY: 1,
      }
    }
    case 'dance': {
      // 带 swing 的舞步：强弱拍不等长，起势/收势各留一段渐入渐出，
      // 不会像节拍器一样一进场就匀速抖到最后一毫秒。
      const p = clamp01(elapsedMs / dur)
      const env = envelope(elapsedMs, dur, 380, 520)
      const beatPhase =
        Math.PI * 2 * DANCE_BEAT_HZ * tempo * t + 0.22 * Math.sin(Math.PI * DANCE_BEAT_HZ * tempo * t)
      const beat = Math.sin(beatPhase) * env
      const step = Math.sin(beatPhase / 2 + phase) * env
      return {
        translateX: Number((step * (3.2 + 1.0 * unit(seed, 10)) * dir).toFixed(2)),
        translateY: Number((-Math.abs(beat) * (2.6 + 0.8 * unit(seed, 11))).toFixed(2)),
        rotate: Number((beat * 6.5 * amp).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 + Math.cos(beatPhase) * 0.018 * env).toFixed(4)),
      }
    }
    case 'shy': {
      // 低头歪向一侧，带一点躲闪的小晃动
      const p = clamp01(elapsedMs / dur)
      const k = arch(clamp01(p / 0.85))
      const wobble = 0.6 * Math.sin(p * Math.PI * 5 + phase) * k
      return {
        translateY: Number((1.6 * k).toFixed(2)),
        rotate: Number((dir * 3.2 * k + wobble).toFixed(2)),
        scaleX: 1,
        scaleY: Number((1 - 0.015 * k).toFixed(4)),
      }
    }
    case 'sit': {
      // 坐下只压 scaleY：transform-origin 在脚底，压下去头变矮而脚不动；
      // 坐稳后是缓慢的重心微移，不是持续左右摇。
      const down = easeOut(clamp01(elapsedMs / 340))
      const settle = smoothstep((elapsedMs - 340) / 400)
      const shift = 0.6 * Math.sin(t * 0.65 * tempo + phase) + 0.4 * Math.sin(t * 1.07 + 1.3)
      return {
        translateY: 0,
        rotate: Number((0.45 * shift * down * settle).toFixed(2)),
        scaleX: Number((1 + 0.05 * down).toFixed(4)),
        scaleY: Number((1 - 0.13 * down + 0.005 * shift * down * settle).toFixed(4)),
      }
    }
    case 'sleep': {
      const down = easeOut(clamp01(elapsedMs / 600))
      const breathe = 0.7 * Math.sin(t * 0.42 * tempo + phase) + 0.3 * Math.sin(t * 0.77 + 0.9)
      return {
        translateY: 0,
        rotate: Number(((1.8 + 0.35 * breathe) * down).toFixed(2)),
        scaleX: Number((1 + 0.07 * down).toFixed(4)),
        // 呼吸比 idle 慢一半、幅度更小：睡着的人不该还在喘气似地起伏
        scaleY: Number((1 - 0.19 * down + 0.006 * breathe * down).toFixed(4)),
      }
    }
    case 'wake': {
      // 一激灵：先弹起 overshoot，再落回带一点点回弹
      const p = clamp01(elapsedMs / dur)
      const pop = arch(p / 0.45)
      const settle = p < 0.45 ? 0 : arch((p - 0.45) / 0.55)
      return {
        translateY: Number((-5 * pop).toFixed(2)),
        rotate: Number(((-2.5 + 0.6 * dir) * pop).toFixed(2)),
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

/** 下一次自发小动作该等多久（35–75s 之间随机，偏长停顿）。 */
export function nextIdleActionDelay(rng: () => number = Math.random): number {
  const r = rng()
  // 约四分之一落在后段长间隔，避免均匀随机的「打卡」感
  const shaped = r < 0.25 ? 0.65 + 0.35 * (r / 0.25) : r
  return IDLE_ACTION_MIN_MS + Math.round((IDLE_ACTION_MAX_MS - IDLE_ACTION_MIN_MS) * shaped)
}

/** 随机挑一个自发动作；越界/异常值一律退回伸懒腰（最不会打扰人的那个）。 */
export function pickAmbientAction(rng: () => number = Math.random): PetState {
  const r = clamp01(rng())
  let acc = 0
  for (const [state, weight] of AMBIENT_WEIGHTS) {
    acc += weight
    if (r < acc) return state
  }
  return AMBIENT_ACTIONS[AMBIENT_ACTIONS.length - 1]
}
