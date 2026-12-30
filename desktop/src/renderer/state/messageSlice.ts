﻿// khy-canary: Khy-20261102-344-YW3R43FS
import { createSlice } from '@reduxjs/toolkit'
import type { PayloadAction } from '@reduxjs/toolkit'
import {
  createDesktopTurnTranscript,
  finalizeDesktopTranscript,
  projectDesktopTranscript,
  reduceDesktopTranscriptEvent,
} from '../../shared/desktopTranscript.ts'
import type {
  DesktopFinalizeInput,
  DesktopTimelineItem,
  DesktopTranscriptEvent,
  DesktopTurnTranscript,
} from '../../shared/desktopTranscript.ts'

export type MessageRole = 'user' | 'assistant' | 'system'
export type MessageStatus = 'sending' | 'streaming' | 'complete' | 'error'

/**
 * 用户轮附件快照（回显用）。发送时由 Composer 从输入框的附件列表拍下：
 * 图片带 dataUrl（与进网关 options.images 的同一份 base64，仅本轮内存持有，
 * 不落会话库——重载历史会话后没有回显，这是当前诚实边界）。
 */
export interface MessageAttachment {
  id: string
  name: string
  /** 落盘后的真实路径，与发送给后端的是同一个 */
  path: string
  /** attachmentKind 的值（'image' | 'pdf' | …），用 string 避免状态层反向依赖组件目录 */
  kind: string
  /** 图片的数据 URL；非图片附件恒缺省 */
  dataUrl?: string
}

export interface Message {
  id: string
  role: MessageRole
  content: string
  timestamp: number
  status: MessageStatus
  /**
   * Full reasoning text (assistant messages only). Accumulated chunk by chunk
   * during streaming via appendMessageReasoning; the finishing paths
   * (updateMessage / setMessageStatus) never write this field, so a reasoning
   * chain is never wholesale overwritten by res.text. Empty string / undefined
   * = this message has no reasoning chain, UI renders no block.
   * Never set on user messages.
   */
  reasoning?: string
  /** Canonical live/resumed process evidence; content/reasoning are projections. */
  transcript?: DesktopTurnTranscript
  /** Ordered arrival timeline (thinking/narration/tool/answer) shared with the TUI. */
  timeline?: DesktopTimelineItem[]
  error?: string
  /** 用户轮附件快照（仅 live 内存；会话重载后为空，见 MessageAttachment 注释）。 */
  attachments?: MessageAttachment[]
}

/** 一次会话加载失败：针对哪个会话、什么原因（用户可见原文）。 */
export interface SessionLoadFailure {
  /** 加载失败针对的会话 id。 */
  sessionId: string
  /** 失败原因原文。 */
  reason: string
}

/**
 * 当前回合的阶段快照。字段与 host `ai.turn` 广播逐字对应，最终来源是后端
 * turnPhaseTracker.snapshot()（16 态冻结中文词表的可显示子集）。
 */
export interface TurnPhase {
  phase: string
  label: string
  iteration: number
  maxIterations: number
  toolCalls: number
  toolResults: number
}

interface MessageState {
  messages: Message[]
  currentSessionId: string | null
  isStreaming: boolean
  // Wall-clock time of the in-flight request start (null at rest) — lets any
  // component show an elapsed counter without owning the send itself.
  streamingSince: number | null
  // 当前回合阶段（[DESIGN-ARCH-225] S1）。单一真源是后端 turnPhaseTracker 的
  // snapshot()，经 host ai.turn 广播到这里。六处「在跑」表达（WaitingCard /
  // Composer 在途条 / 工具面板头 / agentbus / 秘书 / env）都读这一个字段，
  // 不再各自推断 —— 之前那六处正是没有单一阶段源的直接症状。
  // null = 当前没有进行中的回合。
  turnPhase: TurnPhase | null
  error: string | null
  // 会话内容加载：唯一真源。发起加载时置位，成功与失败两条路径都复位。
  // 之前消息区的骨架屏靠「指针交互时间戳 + 5 秒兜底」推断加载态（见
  // components/message/sessionLoad.ts 的历史注释），失败分支不写任何状态，
  // 结果是「失败后骨架挂满 5 秒再无声切回空态」。加载态必须由发起方
  // 显式置位/复位，不能由消费方猜。
  isLoadingSession: boolean
  // 最近一次会话加载失败的信息（null = 当前没有失败）。用于消息区的
  // 显式错误态：失败必须让用户看得见，不能只剩空态。
  sessionLoadError: SessionLoadFailure | null
  // 当前 messages 数组属于哪个会话（null = 没有会话内容，如新任务首页）。
  // 用来区分「重载本会话失败」（屏幕上的内容仍然有效，应保留）与
  // 「切换到别的会话失败」（屏幕上是上一个会话的陈旧内容，应隐藏）。
  messagesSessionId: string | null
  // Last prompt the user actually sent (retry source) and a monotonically
  // increasing seq the Composer watches to consume retry requests exactly once.
  lastPrompt: string
  retry: { prompt: string; seq: number } | null
}

const initialState: MessageState = {
  messages: [],
  currentSessionId: null,
  isStreaming: false,
  streamingSince: null,
  turnPhase: null,
  error: null,
  isLoadingSession: false,
  sessionLoadError: null,
  messagesSessionId: null,
  lastPrompt: '',
  retry: null,
}

function syncMessageProjection(message: Message | undefined): void {
  if (!message?.transcript) return
  const projection = projectDesktopTranscript(message.transcript)
  message.content = projection.content
  message.reasoning = projection.reasoning
}

const messageSlice = createSlice({
  name: 'message',
  initialState,
  reducers: {
    addMessage: (state, action: PayloadAction<Message>) => {
      state.messages.push(action.payload)
    },
    updateMessage: (state, action: PayloadAction<{ id: string; updates: Partial<Message> }>) => {
      const { id, updates } = action.payload
      const message = state.messages.find(m => m.id === id)
      if (message) Object.assign(message, updates)
    },
    appendMessageContent: (state, action: PayloadAction<{ id: string; content: string }>) => {
      const { id, content } = action.payload
      const message = state.messages.find(m => m.id === id)
      if (message) message.content += content
    },
    // Thinking chunks ride their own field so they never land in `content`
    // (the finishing path overwrites content with res.text). `?? ''` is
    // required: Composer creates the assistant message without a reasoning
    // field, and without it the first chunk would splice in "undefined...".
    // Unknown id → silent no-op (identical lookup to appendMessageContent).
    appendMessageReasoning: (state, action: PayloadAction<{ id: string; text: string }>) => {
      const { id, text } = action.payload
      const message = state.messages.find(m => m.id === id)
      if (message) message.reasoning = (message.reasoning ?? '') + text
    },
    applyDesktopTranscriptEvent: (state, action: PayloadAction<{ id: string; event: DesktopTranscriptEvent; sessionId?: string }>) => {
      const { id, event, sessionId } = action.payload
      const message = state.messages.find(m => m.id === id)
      if (!message) return
      if (!message.transcript) {
        message.transcript = createDesktopTurnTranscript({
          turnId: event.turnId,
          sessionId: sessionId || state.currentSessionId || '',
        })
      }
      if (sessionId && !message.transcript.sessionId) message.transcript.sessionId = sessionId
      reduceDesktopTranscriptEvent(message.transcript, event)
      syncMessageProjection(message)
    },
    finalizeDesktopTranscriptTurn: (state, action: PayloadAction<{ id: string; result: DesktopFinalizeInput; sessionId?: string }>) => {
      const { id, result, sessionId } = action.payload
      const message = state.messages.find(m => m.id === id)
      if (!message) return
      if (!message.transcript) {
        message.transcript = createDesktopTurnTranscript({
          turnId: id,
          sessionId: sessionId || state.currentSessionId || '',
        })
      }
      if (sessionId) message.transcript.sessionId = sessionId
      finalizeDesktopTranscript(message.transcript, result)
      syncMessageProjection(message)
    },
    setDesktopTranscriptSessionId: (state, action: PayloadAction<{ id: string; sessionId: string }>) => {
      const message = state.messages.find(m => m.id === action.payload.id)
      if (message?.transcript) message.transcript.sessionId = action.payload.sessionId
    },
    setMessageTimeline: (state, action: PayloadAction<{ id: string; timeline: DesktopTimelineItem[] }>) => {
      const message = state.messages.find(m => m.id === action.payload.id)
      if (message) message.timeline = action.payload.timeline
    },
    setMessageStatus: (state, action: PayloadAction<{ id: string; status: MessageStatus }>) => {
      const { id, status } = action.payload
      const message = state.messages.find(m => m.id === id)
      if (message) message.status = status
    },
    setStreaming: (state, action: PayloadAction<boolean>) => {
      state.isStreaming = action.payload
      state.streamingSince = action.payload ? Date.now() : null
    },
    recordLastPrompt: (state, action: PayloadAction<string>) => {
      state.lastPrompt = action.payload
    },
    requestRetry: (state, action: PayloadAction<string>) => {
      state.retry = { prompt: action.payload, seq: (state.retry?.seq ?? 0) + 1 }
    },
    // 回合阶段：整包替换（快照语义，不做字段级 merge —— 半新半旧的阶段比没有
    // 阶段更糟）。clearTurnPhase 只在会话级复位时用，单轮结束不清：终态
    // （已完成 / 已中断）要留在屏幕上，直到下一轮把它覆盖掉。
    setTurnPhase: (state, action: PayloadAction<TurnPhase>) => {
      state.turnPhase = action.payload
    },
    clearTurnPhase: (state) => {
      state.turnPhase = null
    },
    setError: (state, action: PayloadAction<string | null>) => {
      state.error = action.payload
    },
    clearMessages: (state) => {
      state.messages = []
      state.isStreaming = false
      state.streamingSince = null
      state.turnPhase = null
      state.error = null
      state.isLoadingSession = false
      state.sessionLoadError = null
      state.messagesSessionId = null
      state.lastPrompt = ''
      state.retry = null
    },
    // Replace the whole stream at once — used when a persisted session is
    // loaded (sidebar task click / 重载会话). Keeps streaming flags at rest so
    // a load never looks like an in-flight generation.
    // 带会话 id：消息区要靠它判断「屏幕上的内容属于哪个会话」（失败态下决定
    // 该不该保留这批内容）。
    setMessages: (state, action: PayloadAction<{ sessionId: string; messages: Message[] }>) => {
      state.messages = action.payload.messages
      state.messagesSessionId = action.payload.sessionId
      state.isStreaming = false
      state.streamingSince = null
      state.turnPhase = null
      state.error = null
    },
    setCurrentSession: (state, action: PayloadAction<string>) => {
      state.currentSessionId = action.payload
    },
    // 会话加载生命周期：发起 → 成功 / 失败。两条落地路径都必须复位
    // isLoadingSession，否则消息区会永久停在骨架屏（失败路径尤其致命：
    // 骨架消失后只剩空态，用户完全看不出「加载失败过」）。
    sessionLoadStarted: (state) => {
      state.isLoadingSession = true
      // 新一轮加载开始 → 上一轮的失败原因作废（否则旧错误会和新骨架并存）
      state.sessionLoadError = null
    },
    sessionLoadSucceeded: (state) => {
      state.isLoadingSession = false
      state.sessionLoadError = null
    },
    sessionLoadFailed: (state, action: PayloadAction<SessionLoadFailure>) => {
      state.isLoadingSession = false
      state.sessionLoadError = {
        sessionId: action.payload.sessionId,
        reason: action.payload.reason || '会话内容加载失败',
      }
    },
    // 用户已开始新动作（发送消息）→ 上一次加载失败的原因作废。
    // 否则错误态（优先级高于列表）会把新发出的用户泡与流式回复一起挡住，
    // 或在同会话重载失败时让陈旧横幅一直压在活跃对话上方。
    clearSessionLoadError: (state) => {
      state.sessionLoadError = null
    },
  },
})

export const {
  addMessage, updateMessage, appendMessageContent, appendMessageReasoning, setMessageStatus,
  applyDesktopTranscriptEvent, finalizeDesktopTranscriptTurn, setDesktopTranscriptSessionId,
  setMessageTimeline, setStreaming, setError,
  setTurnPhase, clearTurnPhase,
  clearMessages, setCurrentSession, setMessages,
  recordLastPrompt, requestRetry,
  sessionLoadStarted, sessionLoadSucceeded, sessionLoadFailed, clearSessionLoadError,
} = messageSlice.actions

/** Reasoning chain of one message ('' when it has none). Pure, no dependencies. */
export const selectMessageReasoning = (
  state: { message: { messages: Message[] } },
  id: string,
): string => state.message.messages.find((m) => m.id === id)?.reasoning ?? ''

export default messageSlice.reducer
