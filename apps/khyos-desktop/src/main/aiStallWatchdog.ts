// aiStallWatchdog — 「请求静默」看门狗：把无限转圈变成有时限的诚实失败。
//
// 为什么需要它（2026-12-10 实测）：桌面端一轮 ai.generate 的失败时限是**墙钟
// 300s**（AI_REQUEST_TIMEOUT_MS），网关自己的首包超时默认也是 300s（normal 档）。
// 两条都在 5 分钟量级，且中间**没有任何事件**：网关在通道之间静默重试时不发
// notice，host 也不会替「上游一直不吐字节」发心跳。于是用户看到的是输入条一直
// 显示「等待响应 + 已等 Ns」，5 分钟里没有任何反馈——这就是「模型总是没响应」。
//
// 本看门狗只做一件事：按**阶段**给静默时长定上限，到点立刻让请求有一次明确的
// 失败（带原因、可重试），而不是继续等。
//
//   · waiting_first_token —— 从起手到「第一段真实模型内容」之间的静默上限
//     （默认 120s，KHY_DESKTOP_FIRST_TOKEN_TIMEOUT_MS）。正常请求首 token 在
//     数秒内到；需要长思考的推理模型也极少超过 60s。超过 120s 的静默几乎必然
//     是上游挂住 / 通道在空转，不该让用户继续等。
//   · streaming —— 已经开始输出之后的**空闲**上限（默认 180s，
//     KHY_DESKTOP_STREAM_IDLE_TIMEOUT_MS）。每次正文/思考/工具事件都会重置；
//     它只兜「吐了一半再无声」的病态回合，不会打断正常的长回答。
//
// 三条纪律：
//   1) **只观察，不发明进度。** 重置计时只认真实交付事件（ai.chunk / ai.toolCall /
//      ai.toolResult），heartbeat/notice 不算，**ai.turn 也不算**——turn 是工具循环
//      自己发的阶段提示（起手就会发「等待模型响应」一帧），拿它续命等于让一个
//      一个字节都没吐的上游无限期挂着。同理，网关的通道切换文案也不续命。
//   2) **人类决策停表。** ai.sessionState 进 requires_action（等批准/等回答）时
//      hold()，不再计时；决策收口 resume() 后重新计一整段。否则会掐掉正在等用户
//      点「允许」的回合，那是误杀而不是保护。
//   3) **关得掉。** KHY_DESKTOP_STALL_WATCHDOG=0/false/off/no → 全部方法退化为
//      空操作，逐字节回到今日「只等 300s 墙钟」的行为。
//
// 分工：本模块纯决策 + 计时器（时钟与定时器注入，测试可确定性地推进时间），
// 真正的「中断上游 + 结算请求」留在 main（onStall 回调），不在这里碰 IPC。
//
// @module main/aiStallWatchdog

export type StallPhase = 'waiting_first_token' | 'streaming'

export type StallContext = {
  /**
   * 本轮钉选的通道（options.preferredAdapter）。有值时错误文案要说明「严格钉选
   * 不会自动切到别的通道」——这是「换了个模型就再也不回话」最常见的一种：
   * 钉选的通道不通，而钉选语义本身禁止级联，于是只能一直等。
   */
  pinnedAdapter?: string
}

export type StallFire = {
  id: string
  phase: StallPhase
  /** 距离最后一次真实活动的毫秒数（= 触发时所处的静默段长度）。 */
  silentMs: number
  /** 该阶段允许的静默上限，便于日志与测试断言。 */
  budgetMs: number
  /** 起手时登记的上下文（钉选通道等），可能为空。 */
  context?: StallContext
}

export type StallTimers = {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

export type AiStallWatchdogOptions = {
  /**
   * 到点回调。调用方（main）负责 abort 上游并结算请求；本模块在回调**之前**
   * 已把该 id 从表里摘掉，回调里不必再 disarm。
   */
  onStall: (fire: StallFire) => void
  env?: Record<string, string | undefined>
  now?: () => number
  timers?: StallTimers
  /** 覆盖默认首 token 预算（毫秒）。测试与实验用。 */
  firstTokenMs?: number
  /** 覆盖默认流空闲预算（毫秒）。测试与实验用。 */
  idleMs?: number
  log?: (line: string) => void
}

export type StallSnapshot = {
  enabled: boolean
  firstTokenMs: number
  idleMs: number
  tracked: Array<{ id: string; phase: StallPhase; silentMs: number; held: boolean }>
}

export const STALL_WATCHDOG_ENV = 'KHY_DESKTOP_STALL_WATCHDOG'
export const STALL_FIRST_TOKEN_ENV = 'KHY_DESKTOP_FIRST_TOKEN_TIMEOUT_MS'
export const STALL_IDLE_ENV = 'KHY_DESKTOP_STREAM_IDLE_TIMEOUT_MS'
/** 默认首 token 预算：120s。网关自己的首包上限是 300s，短于此才有意义。 */
export const STALL_DEFAULT_FIRST_TOKEN_MS = 120_000
/** 默认流空闲预算：180s。只在「已开始输出又静默」时兜底。 */
export const STALL_DEFAULT_IDLE_MS = 180_000

const STALL_MIN_BUDGET_MS = 5_000
const STALL_MAX_BUDGET_MS = 1_800_000
const OFF_VALUES = ['0', 'false', 'off', 'no']

function isOff(value: string | undefined): boolean {
  return OFF_VALUES.includes(String(value ?? '').trim().toLowerCase())
}

function clampBudget(value: unknown): number | null {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n < STALL_MIN_BUDGET_MS) return STALL_MIN_BUDGET_MS
  if (n > STALL_MAX_BUDGET_MS) return STALL_MAX_BUDGET_MS
  return n
}

type Entry = {
  phase: StallPhase
  lastActivityAt: number
  held: boolean
  timer: unknown
  context: StallContext | null
}

export class AiStallWatchdog {
  private readonly onStall: (fire: StallFire) => void
  private readonly now: () => number
  private readonly timers: StallTimers
  private readonly log: (line: string) => void
  private readonly entries = new Map<string, Entry>()
  readonly enabled: boolean
  readonly firstTokenMs: number
  readonly idleMs: number

  constructor(options: AiStallWatchdogOptions) {
    const env = options.env ?? (process.env as Record<string, string | undefined>)
    this.onStall = options.onStall
    this.now = options.now ?? (() => Date.now())
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
    this.log = options.log ?? ((line) => console.log(line))
    this.enabled = !isOff(env[STALL_WATCHDOG_ENV])
    this.firstTokenMs =
      clampBudget(options.firstTokenMs) ??
      clampBudget(env[STALL_FIRST_TOKEN_ENV]) ??
      STALL_DEFAULT_FIRST_TOKEN_MS
    this.idleMs =
      clampBudget(options.idleMs) ??
      clampBudget(env[STALL_IDLE_ENV]) ??
      STALL_DEFAULT_IDLE_MS
  }

  /** 请求起手：开一段「首 token」计时。重复 arm 同一 id 等同一次 touch。 */
  arm(id: string, context?: StallContext): boolean {
    if (!this.enabled || !id) return false
    const existing = this.entries.get(id)
    if (existing) return this.touch(id)
    this.entries.set(id, {
      phase: 'waiting_first_token',
      lastActivityAt: this.now(),
      held: false,
      timer: null,
      context: context && context.pinnedAdapter ? { pinnedAdapter: context.pinnedAdapter } : null,
    })
    this.rearm(id)
    return true
  }

  /**
   * 真实流事件到达：重置计时；第一次真实内容到达时把阶段推进到 streaming。
   * 未登记的 id（自动化跑批、非桌面请求）一律忽略。
   */
  touch(id: string): boolean {
    if (!this.enabled) return false
    const entry = this.entries.get(id)
    if (!entry) return false
    entry.lastActivityAt = this.now()
    if (entry.phase === 'waiting_first_token') entry.phase = 'streaming'
    // 等人类决策期间不重启计时：决策一到，resume() 会给一整段新预算。
    if (!entry.held) this.rearm(id)
    return true
  }

  /** 有人在等用户拍板：停表（不清阶段，回来时 resume 按同一阶段续）。 */
  hold(id: string): boolean {
    if (!this.enabled) return false
    const entry = this.entries.get(id)
    if (!entry) return false
    entry.held = true
    this.clearTimer(entry)
    return true
  }

  /** 决策收口：重新计一整段该阶段的预算。 */
  resume(id: string): boolean {
    if (!this.enabled) return false
    const entry = this.entries.get(id)
    if (!entry) return false
    entry.held = false
    entry.lastActivityAt = this.now()
    this.rearm(id)
    return true
  }

  /** 请求结算（成功/失败/中断/超时）：无条件摘表。 */
  disarm(id: string): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    this.clearTimer(entry)
    this.entries.delete(id)
    return true
  }

  /** 批量清理：只留仍然在途的 id，用于 host 退出/窗口关闭之后的对账。 */
  retainOnly(keep: (id: string) => boolean): number {
    let dropped = 0
    for (const id of Array.from(this.entries.keys())) {
      if (!keep(id) && this.disarm(id)) dropped += 1
    }
    return dropped
  }

  ids(): string[] {
    return Array.from(this.entries.keys())
  }

  size(): number {
    return this.entries.size
  }

  snapshot(): StallSnapshot {
    const now = this.now()
    return {
      enabled: this.enabled,
      firstTokenMs: this.firstTokenMs,
      idleMs: this.idleMs,
      tracked: Array.from(this.entries.entries()).map(([id, entry]) => ({
        id,
        phase: entry.phase,
        silentMs: Math.max(0, now - entry.lastActivityAt),
        held: entry.held,
      })),
    }
  }

  private budgetFor(phase: StallPhase): number {
    return phase === 'waiting_first_token' ? this.firstTokenMs : this.idleMs
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer === null) return
    this.timers.clearTimeout(entry.timer)
    entry.timer = null
  }

  private rearm(id: string): void {
    const entry = this.entries.get(id)
    if (!entry || entry.held) return
    this.clearTimer(entry)
    const phase = entry.phase
    const budgetMs = this.budgetFor(phase)
    entry.timer = this.timers.setTimeout(() => this.fire(id, entry, phase, budgetMs), budgetMs)
  }

  private fire(id: string, entry: Entry, phase: StallPhase, budgetMs: number): void {
    // 计时器句柄被换掉/被摘表之后，旧回调仍可能排到事件循环——按引用核对身份。
    if (this.entries.get(id) !== entry) return
    entry.timer = null
    const silentMs = Math.max(0, this.now() - entry.lastActivityAt)
    this.entries.delete(id)
    this.log(
      `[stall] 请求静默超限 id=${id} phase=${phase} silent=${silentMs}ms budget=${budgetMs}ms` +
        (entry.context?.pinnedAdapter ? ` pinned=${entry.context.pinnedAdapter}` : '') +
        (phase === 'waiting_first_token' ? '（等待首 token）' : '（流空闲）'),
    )
    try {
      this.onStall({
        id,
        phase,
        silentMs,
        budgetMs,
        ...(entry.context ? { context: entry.context } : {}),
      })
    } catch (error) {
      // 看门狗自己不能把主进程搞崩：回调里的失败只记录。
      this.log(`[stall] onStall 回调失败 id=${id}: ${String((error as Error)?.message || error)}`)
    }
  }
}

export function createAiStallWatchdog(options: AiStallWatchdogOptions): AiStallWatchdog {
  return new AiStallWatchdog(options)
}

/**
 * 静默超限的用户可读文案（问题 + 原因 + 修法），main 结算请求时直接用。
 * 分两套是因为「一直没开始」和「吐了一半停住」的修法不同。
 */
export function stallErrorMessage(fire: StallFire): string {
  const sec = Math.round(fire.silentMs / 1000)
  const budgetSec = Math.round(fire.budgetMs / 1000)
  // 钉选通道是本轮最常见的「一直不回话」成因：桌面把选中模型钉成
  // userPinnedAdapter（绝不级联），通道一坏就只能干等。文案必须把这条说透，
  // 否则用户只能反复重试同一个坏通道。
  const pinned = fire.context?.pinnedAdapter
  const pinHint = pinned
    ? `本轮已钉选通道「${pinned}」且钉选时不自动切到其它通道：请在「模型管理」换一个通道/模型（或改用 Auto）后重发`
    : '在「模型管理」换一个通道/模型后重发'
  if (fire.phase === 'waiting_first_token') {
    return (
      `上游 ${sec} 秒没有任何响应（首 token 超时，阈值 ${budgetSec}s）：已中止本轮请求，` +
      `模型通道可能挂住、密钥额度耗尽或该模型名不可用。可点「重试」，或${pinHint}`
    )
  }
  return (
    `模型输出中断 ${sec} 秒没有新内容（流空闲超时，阈值 ${budgetSec}s）：已中止本轮请求，` +
    `通常是上游连接被掐断。可点「重试」重新生成这一段；若反复如此，${pinHint}`
  )
}

/** 结算码：与既有 code（timeout / cancelled / host_exit / request_failed）同族。 */
export function stallErrorCode(fire: StallFire): string {
  return fire.phase === 'waiting_first_token' ? 'first_token_timeout' : 'stream_idle_timeout'
}
