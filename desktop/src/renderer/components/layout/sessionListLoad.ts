// khy-canary: Khy-20261102-291-AZEEYHH3
// sessionListLoad.ts —— 侧栏会话列表的加载状态机（纯逻辑，可在无 DOM 环境下测）。
//
// 为什么要有这个文件：侧栏此前是「挂载时拉一次，拉不到就摆错误态」的写法 ——
// 一次失败就把整个侧栏变成死画面，既不重试也没有重试入口，用户只能重启应用
// （用户实测：会话列表总是加载失败）。消息区早就有同款状态机
// （components/message/sessionLoad.ts），侧栏这次补上同一套形状。
//
// 真源边界：
//   · 状态真源在 AppLayout 的 React state（tasks / sessionError / sessionLoading）；
//   · 本文件只放**判定与文案**（纯函数），保证这部分可被 node:test 直接钉住。
//
// 判定优先级（与 resolveMessageAreaView 同构）：
//   已有列表 > 加载中 > 错误 > 空态
// 「已有列表」排第一：刷新失败时**保留上一次的好列表**（用户还能看到会话），
// 只在错误态里提示「这次没刷上」，而不是把已知内容清空。

import { extractHumanUserText, sanitizeSessionTitle } from '../../../shared/desktopDisplaySafety'

/** 重试节奏：第 n 次尝试失败后，等待多久再试（毫秒）。null = 不再重试。 */
export const SESSION_LIST_RETRY_DELAYS_MS: readonly number[] = [1200, 4000, 9000]

/**
 * 渲染层安全网：preload 的 IPC 调用本身没有超时，host 挂死时 promise 永不
 * settle。与消息区同一思路 —— 这是兜底，不是正常路径的一环；成功与失败
 * 两条路径都会清掉它。
 *
 * **必须大于 main 侧单次预算**（main/index.ts 的 SESSION_LIST_TIMEOUT_MS =
 * 12s）。main 是 12s 不响就如实返回失败、并由这里接手退避重试；若安全网反过来
 * 更短，main 的真实失败原因永远到不了用户眼前，只会被一句「host 无响应」盖掉
 * （2026-12-09 的形态：main 串行重试把 settle 推到 40s，安全网 25s 抢先开火）。
 */
export const SESSION_LIST_TIMEOUT_MS = 20_000

/** 侧栏任务区当前该渲染什么。 */
export type SessionListView = 'loading' | 'error' | 'empty' | 'list'

export interface SessionListViewInput {
  /** 正在拉取会话列表 */
  loading: boolean
  /** 最近一次失败原因（null / '' = 没有失败） */
  error: string | null
  /** 当前已持有的会话条数 */
  taskCount: number
  /** 搜索框有内容（决定空态文案是「还没有任务」还是「没有匹配的任务」） */
  searching: boolean
}

/**
 * 视图判定（纯函数）。
 *
 * - 已经有列表 → 继续显示列表（刷新失败也不清空已知内容）
 * - 正在加载 → 骨架/加载态
 * - 有失败 → 显式错误态（必须给重试入口，不能只剩空态）
 * - 什么都没有 → 空态
 */
export function resolveSessionListView(input: SessionListViewInput): SessionListView {
  if (input.taskCount > 0) return 'list'
  if (input.loading) return 'loading'
  if (input.error) return 'error'
  if (input.searching) return 'empty'
  return 'empty'
}

/** 空态副标题：区分「没有会话」与「搜索没匹配上」。 */
export function describeSessionListEmpty(searching: boolean): string {
  return searching ? '尝试其它搜索词' : '点击上方「新建任务」或 Ctrl+N 创建新任务'
}

/**
 * 下一次重试该等多久（毫秒）。超出重试次数返回 null（不再自动重试，
 * 改由用户点「重试」）。
 */
export function nextRetryDelay(attempt: number): number | null {
  if (!Number.isFinite(attempt) || attempt < 0) return null
  const delays = SESSION_LIST_RETRY_DELAYS_MS
  if (attempt >= delays.length) return null
  return delays[attempt]
}

/**
 * 失败原因 → 用户可见的错误文案（纯函数）。
 *
 * 超时与普通失败分开措辞：前者是 host 无响应，后者是读取/通道失败 ——
 * 两者要的补救动作不一样（重试 vs 重启），不能混成一句话。
 */
export function describeSessionListError(raw: string | null): {
  title: string
  detail: string
  hint: string
} | null {
  if (!raw) return null
  const timedOut = /超时|无响应|timeout/i.test(raw)
  return {
    title: timedOut ? '会话列表加载超时' : '会话列表加载失败',
    detail: raw,
    hint: timedOut
      ? 'host 进程长时间没有返回会话列表（超时）。系统已自动重试过，可点「重试」再试一次；若持续失败请重启应用。'
      : '本次没有读到会话列表。系统已自动重试过，可点「重试」再试一次；若持续失败请重启应用。',
  }
}

/**
 * 标题兜底：会话标题为空或占位符时，用首条用户消息的前 40 字顶上
 * （与 AppLayout 的映射口径一致，抽出来是为了两处不会漂）。
 *
 * 回退出来的首条消息常常是整段提问，侧栏一行放不下 —— 统一截到 40 字，
 * 与 Composer 提及列表的 30 字口径同一个理由（都把长标题撑成一面墙）。
 */
export function resolveSessionTitle(session: {
  title?: string
  firstUserMessage?: string
}): string {
  const first = extractHumanUserText(session.firstUserMessage)
  const title = sanitizeSessionTitle(session.title, first)
  return title.length > 40 ? `${title.slice(0, 40)}…` : title
}

/**
 * 「正在进行的对话」那一行的占位 id。新会话的 id 要等 host 收尾才铸出来，
 * 在那之前侧栏用这个 id 把当前这轮聊的内容显示出来（不可点、不可拖）。
 */
export const IN_FLIGHT_TASK_ID = '__in_flight__'

/**
 * 一条会话在搜索词下是否命中。
 *
 * 为什么不止匹配标题：快照 title 常常不是用户真正问的那句话——它可能是
 * 「[结构化提示词] …」这类注入提示词、一句旧标题，或干脆是占位符。只匹配标题时，
 * 用户拿自己刚问的话去搜，找不到那条会话（2026-11-30 人报障「左边搜不到右侧的
 * 对话」）。首条用户消息才是这轮对话的主题，所以它是第二条命中路径。
 * 空搜索词命中全部（与旧的「不过滤」语义一致）。
 */
export function sessionMatchesQuery(
  session: { title?: string; firstUserMessage?: string },
  query: string
): boolean {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return true
  const title = extractHumanUserText(session.title).toLowerCase()
  const first = extractHumanUserText(session.firstUserMessage).toLowerCase()
  if (title.includes(q)) return true
  return first.includes(q)
}

/** 「正在进行的对话」那一行的输入：全部由调用方从活状态读出，本函数只做判定与派生。 */
export interface InFlightTaskInput {
  /** 是否正在流式（一轮对话在飞） */
  streaming: boolean
  /** 当轮提示词（用户真正发出去的那句话） */
  lastPrompt: string
  /** 消息区是否还有内容（新建任务会清空，那时不该留一行幽灵） */
  messageCount: number
  /** 当前会话 id；空串 = 本轮才会铸出来的新会话 */
  currentSessionId: string
  /** 列表里已有的会话 id（当前会话已经在列表里就不用补） */
  knownIds: readonly string[]
  /** 流式开始时刻；用作这一行的时间戳，保证同一轮内稳定（不吃 Date.now()） */
  streamingSince: number | null
}

/** 侧栏「正在进行的对话」行。 */
export interface InFlightTask {
  id: string
  title: string
  firstUserMessage: string
  createdAt: number
  updatedAt: number
  inFlight: true
}

/**
 * 侧栏要不要补「正在进行的对话」那一行。
 *
 * 新会话的快照要等这一轮收尾（host persistTurn）才落盘。在那之前列表里没有它：
 * 用户在左边搜「github」，右边聊的正是「github上自动选择模型的智能体有哪些」，
 * 结果是没有匹配的任务。这里用当轮提示词补一行，标题口径与真会话一致
 * （resolveSessionTitle 的首条用户消息回退），所以搜同样的词能命中；轮次收尾后
 * khy:sessions-changed 触发刷新，真会话进列表，这一行自然退场。
 *
 * 三种情况下不补：没在流式、消息区是空的（新建任务刚清空）、当前会话已经在
 * 列表里（续写老会话，那一行本来就在）。
 */
export function buildInFlightTask(input: InFlightTaskInput): InFlightTask | null {
  if (!input.streaming) return null
  const prompt = String(input.lastPrompt || '').trim()
  if (!prompt || input.messageCount <= 0) return null
  const sessionId = String(input.currentSessionId || '')
  if (sessionId && input.knownIds.includes(sessionId)) return null
  const at =
    typeof input.streamingSince === 'number' && input.streamingSince > 0 ? input.streamingSince : 0
  return {
    id: sessionId || IN_FLIGHT_TASK_ID,
    title: resolveSessionTitle({ firstUserMessage: prompt }),
    firstUserMessage: prompt,
    createdAt: at,
    updatedAt: at,
    inFlight: true,
  }
}
