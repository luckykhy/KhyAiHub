// khy-canary: Khy-20261201-DESKTOP-TRANSCRIPT
/**
 * Canonical desktop turn transcript shared by host, renderer and persistence.
 *
 * Display-only contract: context events are metadata allowlists. Raw system
 * prompts, tool schemas, memory bodies and retrieved content never enter here.
 */

import {
  classifyDesktopUserMessage,
  sanitizeDesktopToolInput,
  sanitizeDesktopToolResultText,
  stripModelOnlyControlTags,
  stripModelOnlyControlText,
} from './desktopDisplaySafety.ts'
import { sanitizeToolDiff, type ToolDiff } from './toolDiff.ts'

export const DESKTOP_TRANSCRIPT_VERSION = 1 as const

export type DesktopNarrationSource =
  | 'status'
  | 'assistant_preface'
  | 'assistant_message'
  | 'decision'
  | 'iteration_summary'
  | 'compaction'
  | 'key_finding'
  | 'tool_progress'
  | 'task'
  | 'error'

export type DesktopToolStatus = 'running' | 'success' | 'error' | 'cancelled'

export interface DesktopTokenUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadInputTokens?: number
  cacheWriteInputTokens?: number
}

export interface DesktopContextMetadata {
  model?: string
  /** 模型来源（池/适配器名），与裸名 model 分列，避免前缀混进模型名。 */
  modelSource?: string
  /** 用户选择的模型别名（ModelIdentity.alias） */
  modelAlias?: string
  /** 网关实际路由到的模型（ModelIdentity.resolvedModel），可与别名不同 */
  resolvedModel?: string
  /** 能力档（strong/medium/flash/weak） */
  tier?: string
  /** 本次响应实际应答的模型（网关 served model，来自回合 finalize） */
  servedModel?: string
  /** 选择器处于 Auto（允许网关自动切换模型）；实际模型看 servedModel */
  autoModel?: boolean
  provider?: string
  adapter?: string
  contextWindow?: number
  contextBudget?: number
  autoCompactAt?: number
  systemPromptPresent?: boolean
  categories?: Array<{ name: string; tokens: number; isDeferred?: boolean }>
  sources?: Array<{
    kind: 'system_prompt' | 'tools' | 'messages' | 'memory' | 'rag' | 'codebase' | 'skills'
    present: boolean
    count?: number
    tokens?: number
  }>
  usage?: DesktopTokenUsage
}

interface DesktopEventBase {
  id: string
  turnId: string
  seq: number
  at: number
}

export type DesktopTranscriptEvent =
  | (DesktopEventBase & { kind: 'text'; text: string })
  | (DesktopEventBase & { kind: 'thinking'; text: string })
  | (DesktopEventBase & { kind: 'reset'; target: 'content'; reason?: string })
  | (DesktopEventBase & {
      kind: 'narration'
      source: DesktopNarrationSource
      text: string
      phase?: string
      toolCallId?: string
      taskId?: string
      ok?: boolean
      detail?: string
      summary?: string
    })
  | (DesktopEventBase & {
      kind: 'tool'
      toolCallId: string
      name: string
      input: unknown
      status: DesktopToolStatus
      result?: string
      error?: string
      startedAt: number
      completedAt?: number
      authoritative?: boolean
      /** 写入类工具的红绿改动。转录里只留 rows（全文由 sanitize 丢弃），回放可用。 */
      diff?: ToolDiff
    })
  | (DesktopEventBase & { kind: 'context'; context: DesktopContextMetadata })
  | (DesktopEventBase & {
      kind: 'turn_phase'
      phase: string
      label: string
      iteration?: number
      maxIterations?: number
      toolCalls?: number
      toolResults?: number
    })
  | (DesktopEventBase & {
      kind: 'finalize'
      ok: boolean
      text: string
      terminalNotice?: string
      error?: string
      usage?: DesktopTokenUsage
      model?: string
      provider?: string
      adapter?: string
    })

export interface DesktopTurnTranscript {
  version: typeof DESKTOP_TRANSCRIPT_VERSION
  turnId: string
  sessionId: string
  startedAt: number
  endedAt?: number
  sourceMessageUuids?: string[]
  events: DesktopTranscriptEvent[]
}

/** One ordered timeline item produced by the shared backend TimelineStore. */
export interface DesktopTimelineItem {
  id: number | string
  kind: 'thinking' | 'narration' | 'tool' | 'answer' | 'pending' | 'permission' | 'failover' | 'round_meta' | 'interjection'
  seq?: number
  at?: number
  text?: string
  state?: 'streaming' | 'complete'
  source?: string
  evaluation?: boolean
  phase?: string
  toolCallId?: string
  name?: string
  input?: unknown
  /** 工具动作分类（search/write/edit/delete/read/other），由 TimelineStore 给出。 */
  toolKind?: string
  status?: 'running' | 'success' | 'error' | 'cancelled'
  result?: string
  error?: string
  /** Parsed JSON payload when the tool result carried structured JSON. */
  structuredResult?: unknown
  /** Files/artifacts created, edited, deleted by this tool call. */
  artifacts?: Array<{
    kind?: string
    action?: string
    path: string
    lines?: number
    added?: number
    removed?: number
    via?: string
  }>
  /** Diff summary for write/edit tools (rows capped by host/store). */
  diff?: {
    filePath?: string
    rows?: Array<{ kind?: string; num?: number; numNew?: number; text?: string }>
    added?: number
    removed?: number
    truncated?: boolean
  }
  startedAt?: number
  completedAt?: number
  elapsedMs?: number
}

export function isMachineOnlyDesktopMessage(message: unknown): boolean {
  const kind = classifyDesktopUserMessage(message)
  return kind === 'tool' || kind === 'compact-summary' || kind === 'control'
}

/** Revalidate and sanitize a persisted transcript before it crosses the display IPC boundary. */
export function sanitizeDesktopTranscriptForDisplay(value: unknown): DesktopTurnTranscript | null {
  const rec = asRecord(value)
  if (!rec || rec.version !== DESKTOP_TRANSCRIPT_VERSION || !Array.isArray(rec.events)) return null
  const turnId = typeof rec.turnId === 'string' ? rec.turnId : ''
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : ''
  if (!turnId) return null
  const events: DesktopTranscriptEvent[] = []
  for (const raw of rec.events) {
    const event = asRecord(raw)
    if (!event || typeof event.kind !== 'string') continue
    const base = {
      id: typeof event.id === 'string' ? event.id : `${turnId}:${events.length + 1}`,
      turnId,
      seq: numberOrUndefined(event.seq) ?? events.length + 1,
      at: numberOrUndefined(event.at) ?? 0,
    }
    if (event.kind === 'text' || event.kind === 'thinking') {
      // Edges of a streamed event carry the whitespace between neighbouring deltas,
      // so only control blocks are stripped here; the projection trims the ends.
      const text = stripModelOnlyControlTags(event.text)
      if (text) events.push({ ...base, kind: event.kind, text })
    } else if (event.kind === 'reset') {
      events.push({ ...base, kind: 'reset', target: 'content', ...(event.reason ? { reason: cleanDisplayText(event.reason) } : {}) })
    } else if (event.kind === 'narration' && NARRATION_SOURCES.has(event.source as DesktopNarrationSource)) {
      const text = cleanDisplayText(event.text)
      if (text) {
        events.push({
          ...base,
          kind: 'narration',
          source: event.source as DesktopNarrationSource,
          text: clip(text, NARRATION_TEXT_MAX),
          ...(event.phase ? { phase: cleanDisplayText(event.phase) } : {}),
          ...(event.toolCallId ? { toolCallId: cleanDisplayText(event.toolCallId) } : {}),
          ...(event.taskId ? { taskId: cleanDisplayText(event.taskId) } : {}),
          ...(typeof event.ok === 'boolean' ? { ok: event.ok } : {}),
        })
      }
    } else if (event.kind === 'tool' && typeof event.toolCallId === 'string' && typeof event.name === 'string') {
      const diff = sanitizeToolDiff(event.diff, { keepContent: false })
      events.push({
        ...base,
        kind: 'tool',
        toolCallId: cleanDisplayText(event.toolCallId),
        name: cleanDisplayText(event.name) || '工具',
        input: sanitizeDesktopToolInput(event.name, event.input),
        status: ['running', 'success', 'error', 'cancelled'].includes(String(event.status))
          ? event.status as DesktopToolStatus
          : 'cancelled',
        ...(event.result ? { result: clip(sanitizeDesktopToolResultText(event.result), TOOL_RESULT_MAX) } : {}),
        ...(event.error ? { error: clip(sanitizeDesktopToolResultText(event.error), TOOL_ERROR_MAX) } : {}),
        ...(diff ? { diff } : {}),
        startedAt: numberOrUndefined(event.startedAt) ?? base.at,
        ...(numberOrUndefined(event.completedAt) !== undefined ? { completedAt: numberOrUndefined(event.completedAt) } : {}),
      })
    } else if (event.kind === 'context') {
      const context = sanitizeDesktopContextMetadata(event.context)
      if (context) events.push({ ...base, kind: 'context', context })
    } else if (event.kind === 'turn_phase' && typeof event.phase === 'string' && typeof event.label === 'string') {
      events.push({
        ...base,
        kind: 'turn_phase',
        phase: cleanDisplayText(event.phase),
        label: cleanDisplayText(event.label),
        ...(numberOrUndefined(event.iteration) !== undefined ? { iteration: numberOrUndefined(event.iteration) } : {}),
        ...(numberOrUndefined(event.maxIterations) !== undefined ? { maxIterations: numberOrUndefined(event.maxIterations) } : {}),
        ...(numberOrUndefined(event.toolCalls) !== undefined ? { toolCalls: numberOrUndefined(event.toolCalls) } : {}),
        ...(numberOrUndefined(event.toolResults) !== undefined ? { toolResults: numberOrUndefined(event.toolResults) } : {}),
      })
    } else if (event.kind === 'finalize') {
      events.push({
        ...base,
        kind: 'finalize',
        ok: event.ok !== false,
        text: cleanDisplayText(event.text),
        ...(event.terminalNotice ? { terminalNotice: clip(cleanDisplayText(event.terminalNotice), NARRATION_TEXT_MAX) } : {}),
        ...(event.error ? { error: clip(cleanDisplayText(event.error), TOOL_ERROR_MAX) } : {}),
      })
    }
  }
  return {
    version: DESKTOP_TRANSCRIPT_VERSION,
    turnId,
    sessionId,
    startedAt: numberOrUndefined(rec.startedAt) ?? 0,
    ...(numberOrUndefined(rec.endedAt) !== undefined ? { endedAt: numberOrUndefined(rec.endedAt) } : {}),
    events,
  }
}

/** Intermediate assistant/tool rows already represented by a canonical turn transcript. */
export function desktopTranscriptHiddenIndices(messages: unknown[]): Set<number> {
  const hidden = new Set<number>()
  for (let i = 0; i < messages.length; i += 1) {
    const rec = asRecord(messages[i])
    if (!rec || !rec._desktopTranscript || typeof rec._desktopTranscript !== 'object') continue
    let userIndex = -1
    for (let j = i - 1; j >= 0; j -= 1) {
      const candidate = asRecord(messages[j])
      if (!candidate || candidate.role !== 'user' || isMachineOnlyDesktopMessage(candidate)) continue
      userIndex = j
      break
    }
    for (let k = userIndex + 1; k < i; k += 1) {
      const candidate = asRecord(messages[k])
      if (!candidate) continue
      if (candidate.role === 'assistant' || isMachineOnlyDesktopMessage(candidate)) hidden.add(k)
    }
  }
  return hidden
}

export interface DesktopTranscriptProjection {
  content: string
  reasoning: string
  context?: DesktopContextMetadata
  narration: Array<{
    id: string
    source: DesktopNarrationSource
    text: string
    at: number
    phase?: string
    toolCallId?: string
    taskId?: string
  }>
  tools: Array<{
    id: string
    name: string
    input: unknown
    status: DesktopToolStatus
    result?: string
    error?: string
    startedAt: number
    completedAt?: number
    diff?: ToolDiff
  }>
}

export interface DesktopFinalizeInput {
  ok: boolean
  text?: string
  terminalNotice?: string
  error?: string
  usage?: DesktopTokenUsage
  model?: string
  provider?: string
  adapter?: string
}

const NARRATION_MAX = 240
const NARRATION_DISPLAY_MAX = 80
const NARRATION_TEXT_MAX = 2000
const TOOL_RESULT_MAX = 4000
const TOOL_ERROR_MAX = 600
const CONTEXT_SOURCE_KINDS = new Set([
  'system_prompt',
  'tools',
  'messages',
  'memory',
  'rag',
  'codebase',
  'skills',
])
const NARRATION_SOURCES = new Set<DesktopNarrationSource>([
  'status',
  'assistant_preface',
  'assistant_message',
  'decision',
  'iteration_summary',
  'compaction',
  'key_finding',
  'tool_progress',
  'task',
  'error',
])

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function cleanDisplayText(value: unknown): string {
  return stripModelOnlyControlText(value)
}

const squashWhitespace = (value: string) => value.replace(/\s+/g, '')

// Below this many characters a finished copy cannot be told from a repeated token.
const RESTATED_COPY_MIN_CHARS = 12

/**
 * Text streamed for the message being written: the events of one kind back to
 * the last tool call or reset. Status lines in between do not split a message.
 */
function streamedMessageText(events: DesktopTranscriptEvent[], kind: 'text' | 'thinking'): string {
  let text = ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event.kind === kind) text = event.text + text
    else if (event.kind !== 'narration' && event.kind !== 'context' && event.kind !== 'turn_phase') break
  }
  return text
}

/**
 * True when an incoming event repeats the text streamed so far instead of
 * continuing it: the finished copy of a message follows its deltas and starts
 * with everything they produced. Copy and deltas must stay separate events so
 * the projection can drop one of them; merging them glued the two into a
 * sentence nobody wrote.
 */
function restatesStreamedText(streamed: string, incoming: string): boolean {
  const next = squashWhitespace(incoming)
  if (next.length < RESTATED_COPY_MIN_CHARS) return false
  const have = squashWhitespace(streamed)
  return have.length >= RESTATED_COPY_MIN_CHARS && next.startsWith(have)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function numberOrUndefined(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function sanitizeUsage(value: unknown): DesktopTokenUsage | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const out: DesktopTokenUsage = {}
  for (const key of [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'cacheReadInputTokens',
    'cacheWriteInputTokens',
  ] as const) {
    const n = numberOrUndefined(rec[key])
    if (n !== undefined) out[key] = n
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Allowlist projector: unknown fields (including prompt bodies) are discarded. */
export function sanitizeDesktopContextMetadata(value: unknown): DesktopContextMetadata | null {
  const rec = asRecord(value)
  if (!rec) return null
  const out: DesktopContextMetadata = {}
  for (const key of ['model', 'modelSource', 'modelAlias', 'resolvedModel', 'servedModel', 'tier', 'provider', 'adapter'] as const) {
    const s = stringOrUndefined(cleanDisplayText(rec[key]))
    if (s) out[key] = s
  }
  if (typeof rec.autoModel === 'boolean') {
    out.autoModel = rec.autoModel
  }
  for (const key of ['contextWindow', 'contextBudget', 'autoCompactAt'] as const) {
    const n = numberOrUndefined(rec[key])
    if (n !== undefined) out[key] = n
  }
  if (typeof rec.systemPromptPresent === 'boolean') {
    out.systemPromptPresent = rec.systemPromptPresent
  }
  if (Array.isArray(rec.categories)) {
    const categories: NonNullable<DesktopContextMetadata['categories']> = []
    for (const item of rec.categories) {
      const c = asRecord(item)
      const name = stringOrUndefined(cleanDisplayText(c?.name))
      const tokens = numberOrUndefined(c?.tokens)
      if (!name || tokens === undefined) continue
      categories.push({ name, tokens, ...(c?.isDeferred === true ? { isDeferred: true } : {}) })
    }
    if (categories.length > 0) out.categories = categories
  }
  if (Array.isArray(rec.sources)) {
    const sources: NonNullable<DesktopContextMetadata['sources']> = []
    for (const item of rec.sources) {
      const s = asRecord(item)
      const kind = stringOrUndefined(s?.kind)
      if (!kind || !CONTEXT_SOURCE_KINDS.has(kind) || typeof s?.present !== 'boolean') continue
      const count = numberOrUndefined(s.count)
      const tokens = numberOrUndefined(s.tokens)
      sources.push({
        kind: kind as NonNullable<DesktopContextMetadata['sources']>[number]['kind'],
        present: s.present as boolean,
        ...(count !== undefined ? { count } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
      })
    }
    if (sources.length > 0) out.sources = sources
  }
  const usage = sanitizeUsage(rec.usage)
  if (usage) out.usage = usage
  return Object.keys(out).length > 0 ? out : null
}

function resultText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function toolFailed(value: unknown): boolean {
  const rec = asRecord(value)
  if (!rec) return false
  return rec.success === false || rec.isError === true || rec.is_error === true
}

export function createDesktopEventBase(
  turnId: string,
  seq: number,
  at: number,
): DesktopEventBase {
  return { id: `${turnId}:${seq}`, turnId, seq, at }
}

function baseEvent(
  turnId: string,
  seq: number,
  at: number,
): DesktopEventBase {
  return createDesktopEventBase(turnId, seq, at)
}

export interface NormalizeDesktopChunkContext {
  turnId: string
  seq: number
  at: number
  authoritativeTool?: boolean
}

/** Normalize one backend/host chunk into the canonical display event. */
export function normalizeDesktopChunk(
  chunk: unknown,
  ctx: NormalizeDesktopChunkContext,
): DesktopTranscriptEvent | null {
  const base = baseEvent(ctx.turnId, ctx.seq, ctx.at)
  if (typeof chunk === 'string') {
    const text = stripModelOnlyControlTags(chunk)
    return text ? { ...base, kind: 'text', text } : null
  }
  const rec = asRecord(chunk)
  if (!rec) return null
  const type = String(rec.type || '').trim().toLowerCase()

  if (type === 'text' || (!type && typeof rec.text === 'string')) {
    const text = stripModelOnlyControlTags(rec.text)
    return text ? { ...base, kind: 'text', text } : null
  }
  if (type === 'thinking') {
    const text = typeof rec.text === 'string' ? rec.text : String(rec.thinking || '')
    const clean = stripModelOnlyControlTags(text)
    return clean ? { ...base, kind: 'thinking', text: clean } : null
  }
  if (type === 'reset') {
    return {
      ...base,
      kind: 'reset',
      target: 'content',
      ...(typeof rec.reason === 'string' ? { reason: rec.reason } : {}),
    }
  }
  if (type === 'context' || (type === 'status' && rec.phase === 'context-metadata')) {
    const context = sanitizeDesktopContextMetadata(rec.context || rec)
    return context ? { ...base, kind: 'context', context } : null
  }
  if (type === 'model') {
    const context = sanitizeDesktopContextMetadata({
      model: rec.model,
      provider: rec.provider,
      adapter: rec.adapter,
    })
    return context ? { ...base, kind: 'context', context } : null
  }
  if (type === 'turn_phase') {
    const phase = stringOrUndefined(rec.phase)
    const label = stringOrUndefined(rec.label)
    if (!phase || !label) return null
    return {
      ...base,
      kind: 'turn_phase',
      phase,
      label,
      iteration: numberOrUndefined(rec.iteration),
      maxIterations: numberOrUndefined(rec.maxIterations),
      toolCalls: numberOrUndefined(rec.toolCalls),
      toolResults: numberOrUndefined(rec.toolResults),
    }
  }
  if (type === 'cost') {
    const context = sanitizeDesktopContextMetadata({ usage: rec.usage || rec })
    return context ? { ...base, kind: 'context', context } : null
  }
  if (type === 'tool_use' || type === 'tool_use_end') {
    const toolCallId = stringOrUndefined(rec.id) || stringOrUndefined(rec.toolUseId)
    const name = stringOrUndefined(rec.name) || stringOrUndefined(rec.tool)
    if (!toolCallId || !name) return null
    return {
      ...base,
      kind: 'tool',
      toolCallId,
      name,
      input: sanitizeDesktopToolInput(name, rec.input ?? rec.params ?? {}),
      status: 'running',
      startedAt: ctx.at,
      ...(ctx.authoritativeTool ? { authoritative: true } : {}),
    }
  }
  if (type === 'tool_result') {
    const toolCallId = stringOrUndefined(rec.id) || stringOrUndefined(rec.toolUseId)
    const name = stringOrUndefined(rec.name) || stringOrUndefined(rec.tool)
    if (!toolCallId || !name) return null
    const failed = toolFailed(rec) || toolFailed(rec.result)
    const text = sanitizeDesktopToolResultText(rec.result ?? rec.content ?? rec.error)
    // 全文不进转录：rows 足够回放红绿视图，before/after 内容留在实时通道。
    const diff = sanitizeToolDiff(rec.diff, { keepContent: false })
    return {
      ...base,
      kind: 'tool',
      toolCallId,
      name,
      input: sanitizeDesktopToolInput(name, rec.input ?? rec.params ?? {}),
      status: failed ? 'error' : 'success',
      startedAt: numberOrUndefined(rec.startedAt) ?? ctx.at,
      completedAt: ctx.at,
      ...(failed ? { error: clip(text, TOOL_ERROR_MAX) } : { result: clip(text, TOOL_RESULT_MAX) }),
      ...(diff ? { diff } : {}),
      ...(ctx.authoritativeTool ? { authoritative: true } : {}),
    }
  }

  const requestedNarrationSource = stringOrUndefined(rec.narrationSource)
  const narrationSource: DesktopNarrationSource | null =
    requestedNarrationSource && NARRATION_SOURCES.has(requestedNarrationSource as DesktopNarrationSource)
      ? (requestedNarrationSource as DesktopNarrationSource)
      : type === 'status'
        ? 'status'
        : type === 'assistant_preface'
          ? 'assistant_preface'
          : type === 'assistant_message'
            ? 'assistant_message'
            : type === 'tool_progress'
              ? 'tool_progress'
              : type === 'task_started' || type === 'task_progress' || type === 'task_notification'
                ? 'task'
                : type === 'error'
                  ? 'error'
                  : null
  if (narrationSource) {
    const text = cleanDisplayText(
      rec.text || rec.message || rec.content || rec.detail || rec.summary || rec.action,
    )
    if (!text) return null
    return {
      ...base,
      kind: 'narration',
      source: narrationSource,
      text: clip(text, NARRATION_TEXT_MAX),
      ...(typeof rec.phase === 'string' ? { phase: rec.phase } : {}),
      ...(typeof rec.toolCallId === 'string' ? { toolCallId: rec.toolCallId } : {}),
      ...(typeof rec.taskId === 'string' ? { taskId: rec.taskId } : {}),
      ...(typeof rec.ok === 'boolean' ? { ok: rec.ok } : {}),
      ...(typeof rec.detail === 'string' ? { detail: cleanDisplayText(rec.detail) } : {}),
      ...(typeof rec.summary === 'string' ? { summary: cleanDisplayText(rec.summary) } : {}),
    }
  }
  return null
}

export function createDesktopTurnTranscript(input: {
  turnId: string
  sessionId: string
  startedAt?: number
}): DesktopTurnTranscript {
  return {
    version: DESKTOP_TRANSCRIPT_VERSION,
    turnId: input.turnId,
    sessionId: input.sessionId,
    startedAt: input.startedAt ?? Date.now(),
    events: [],
  }
}

function mergeContext(
  current: DesktopContextMetadata | undefined,
  next: DesktopContextMetadata,
): DesktopContextMetadata {
  return {
    ...(current || {}),
    ...(next || {}),
    ...(next.categories ? { categories: next.categories } : {}),
    ...(next.sources ? { sources: next.sources } : {}),
    ...(next.usage ? { usage: { ...(current?.usage || {}), ...next.usage } } : {}),
  }
}

/** Mutating reducer for Redux drafts and plain objects. */
export function reduceDesktopTranscriptEvent(
  transcript: DesktopTurnTranscript,
  event: DesktopTranscriptEvent,
): DesktopTurnTranscript {
  if (event.kind === 'text' || event.kind === 'thinking') {
    const last = transcript.events[transcript.events.length - 1]
    if (
      last &&
      last.kind === event.kind &&
      last.turnId === event.turnId &&
      !restatesStreamedText(streamedMessageText(transcript.events, event.kind), event.text)
    ) {
      last.text += event.text
      return transcript
    }
  }
  if (event.kind === 'tool') {
    const existing = [...transcript.events]
      .reverse()
      .find((e) => e.kind === 'tool' && e.toolCallId === event.toolCallId)
    if (existing && existing.kind === 'tool') {
      if (event.authoritative === true) existing.authoritative = true
      if (event.input !== undefined) existing.input = event.input
      if (event.status !== 'running') existing.status = event.status
      if (event.result !== undefined) existing.result = event.result
      if (event.error !== undefined) existing.error = event.error
      if (event.completedAt !== undefined) existing.completedAt = event.completedAt
      if (event.diff !== undefined) existing.diff = event.diff
      return transcript
    }
  }
  if (event.kind === 'context') {
    const existing = [...transcript.events].reverse().find((e) => e.kind === 'context')
    if (existing && existing.kind === 'context') {
      existing.context = mergeContext(existing.context, event.context)
      return transcript
    }
  }
  if (event.kind === 'narration') {
    const last = transcript.events[transcript.events.length - 1]
    if (
      last &&
      last.kind === 'narration' &&
      last.source === event.source &&
      last.text === event.text
    ) {
      return transcript
    }
  }
  transcript.events.push(event)
  if (event.kind === 'narration') {
    let count = 0
    for (let i = transcript.events.length - 1; i >= 0; i -= 1) {
      if (transcript.events[i].kind !== 'narration') continue
      count += 1
      if (count > NARRATION_MAX) {
        transcript.events.splice(i, 1)
        break
      }
    }
  }
  return transcript
}

function normalizeNarrationText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function narrationPriority(source: DesktopNarrationSource): number {
  if (source === 'error' || source === 'key_finding') return 0
  if (source === 'decision' || source === 'iteration_summary' || source === 'assistant_message' || source === 'assistant_preface') return 1
  if (source === 'compaction') return 2
  if (source === 'tool_progress' || source === 'task') return 3
  return 4
}

function shouldKeepNarration(
  entry: DesktopTranscriptProjection['narration'][number],
  content: string,
): boolean {
  const text = entry.text.trim()
  if (!text) return false
  const normalized = normalizeNarrationText(text)
  const normalizedContent = normalizeNarrationText(content)
  if (normalizedContent && (normalized === normalizedContent || normalizedContent.includes(normalized))) {
    return false
  }
  if (entry.source === 'error' || entry.source === 'key_finding') return true
  if (entry.source === 'decision') {
    return !/^第\s*\d+\s*轮[：:]\s*\d+\s*个工具调用/.test(text)
  }
  if (entry.source === 'iteration_summary') {
    return /失败\s*[1-9]\d*|拒绝\s*[1-9]\d*|去重|dedup|修改|写入|写盘|modified|write|停滞|空转|未推进|stall/i.test(text)
  }
  if (entry.source === 'compaction') {
    return entry.phase === 'compacted' || /已|完成|result|done/i.test(text)
  }
  if (entry.source === 'tool_progress' || entry.source === 'task') {
    return /失败|错误|取消|阻止|拒绝|完成|终态|failed|error|cancel|blocked|denied|done|terminal/i.test(text)
  }
  if (entry.source === 'status') {
    return /失败|错误|重试|回退|取消|阻止|拒绝|异常|超时|恢复|failed|error|retry|fallback|cancel|blocked|denied|timeout|recover/i.test(text)
  }
  return true
}

function curateNarration(
  entries: DesktopTranscriptProjection['narration'],
  content: string,
): DesktopTranscriptProjection['narration'] {
  const seen = new Set<string>()
  const kept = entries.filter((entry) => {
    const key = normalizeNarrationText(entry.text)
    if (!key || seen.has(key) || !shouldKeepNarration(entry, content)) return false
    seen.add(key)
    return true
  })
  while (kept.length > NARRATION_DISPLAY_MAX) {
    let lowestPriority = -1
    let dropIndex = -1
    for (let i = 0; i < kept.length; i += 1) {
      const priority = narrationPriority(kept[i].source)
      if (priority > lowestPriority) {
        lowestPriority = priority
        dropIndex = i
      }
    }
    if (dropIndex < 0) break
    kept.splice(dropIndex, 1)
  }
  return kept
}

/**
 * Fold one streamed text event into the visible text of the assistant message
 * being streamed. The finished copy of a message arrives after its deltas and
 * repeats them (whitespace aside), so it supersedes the streamed text; anything
 * else continues it.
 */
function mergeStreamedText(current: string, incoming: string): string {
  if (!current) return incoming
  const have = squashWhitespace(current)
  const next = squashWhitespace(incoming)
  if (!next) return current + incoming
  if (have.length >= RESTATED_COPY_MIN_CHARS && next.startsWith(have)) return incoming
  if (next.length >= 20 && have.includes(next)) return current
  return current + incoming
}

function joinParagraphs(head: string, tail: string): string {
  const body = tail.trim()
  if (!body) return head
  return head ? `${head.trimEnd()}\n\n${body}` : body
}

export function projectDesktopTranscript(
  transcript: DesktopTurnTranscript,
): DesktopTranscriptProjection {
  // `tail` is the visible text of the assistant message being streamed; a tool
  // call ends that message, so the text ahead of it moves into `content`.
  let content = ''
  let tail = ''
  let reasoning = ''
  let context: DesktopContextMetadata | undefined
  const narration: DesktopTranscriptProjection['narration'] = []
  const tools = new Map<string, DesktopTranscriptProjection['tools'][number]>()
  let finalText = ''
  let terminalNotice = ''
  let previousKind: DesktopTranscriptEvent['kind'] | null = null
  // A turn that exposes a reasoning channel has already shown its process. Text
  // streamed before a tool call is that same process (models routinely restate
  // their plan in `content` before emitting tool_use), not the answer — the
  // answer is what streams after the last tool result. Pre-tool text is held
  // aside here and folded into `assistant_preface` at the end when the turn did
  // expose a reasoning channel; a turn without one keeps the legacy behavior of
  // showing the preamble as part of the answer.
  const preToolText: Array<{ id: string; text: string; at: number }> = []

  for (const event of transcript.events) {
    if (event.kind === 'reset') {
      content = ''
      tail = ''
      reasoning = ''
      preToolText.length = 0
    } else if (event.kind === 'text') {
      tail = mergeStreamedText(tail, event.text)
    } else if (event.kind === 'thinking') {
      const incoming = stripModelOnlyControlTags(event.text)
      if (incoming) {
        const have = squashWhitespace(reasoning)
        const next = squashWhitespace(incoming)
        if (have.length >= RESTATED_COPY_MIN_CHARS && next.startsWith(have)) {
          reasoning = incoming
        } else if (!(next.length >= 20 && have.endsWith(next))) {
          if (reasoning && previousKind !== 'thinking' && !reasoning.endsWith('\n\n')) reasoning += '\n\n'
          reasoning += incoming
        }
      }
    } else if (event.kind === 'context') {
      const safeContext = sanitizeDesktopContextMetadata(event.context)
      if (safeContext) context = mergeContext(context, safeContext)
    } else if (event.kind === 'narration') {
      const text = cleanDisplayText(event.text)
      if (text) {
        narration.push({
          id: event.id,
          source: event.source,
          text: clip(text, NARRATION_TEXT_MAX),
          at: event.at,
          ...(event.phase ? { phase: event.phase } : {}),
          ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
          ...(event.taskId ? { taskId: event.taskId } : {}),
        })
      }
    } else if (event.kind === 'tool') {
      content = joinParagraphs(content, tail)
      tail = ''
      if (content.trim()) {
        preToolText.push({ id: `${event.id}:preface`, text: content, at: event.at })
        content = ''
      }
      const prior = tools.get(event.toolCallId)
      tools.set(event.toolCallId, {
        id: event.toolCallId,
        name: cleanDisplayText(event.name) || '工具',
        input: sanitizeDesktopToolInput(event.name, event.input),
        status: event.status,
        result: event.result ? clip(sanitizeDesktopToolResultText(event.result), TOOL_RESULT_MAX) : undefined,
        error: event.error ? clip(sanitizeDesktopToolResultText(event.error), TOOL_ERROR_MAX) : undefined,
        startedAt: event.startedAt,
        completedAt: event.completedAt,
        ...(event.diff ? { diff: event.diff } : {}),
      })
      if (prior?.status === 'running' && event.status !== 'running' && !event.completedAt) {
        const current = tools.get(event.toolCallId)
        if (current) current.completedAt = event.at
      }
    } else if (event.kind === 'finalize') {
      finalText = cleanDisplayText(event.text)
      terminalNotice = cleanDisplayText(event.terminalNotice)
      const safeContext = sanitizeDesktopContextMetadata({
        ...(event.model ? { model: event.model, servedModel: event.model } : {}),
        ...(event.provider ? { provider: event.provider } : {}),
        ...(event.adapter ? { adapter: event.adapter } : {}),
        ...(event.usage ? { usage: event.usage } : {}),
      })
      if (safeContext) context = mergeContext(context, safeContext)
    }
    previousKind = event.kind
  }

  if (preToolText.length > 0) {
    if (reasoning) {
      for (const entry of preToolText) {
        narration.push({
          id: entry.id,
          source: 'assistant_preface',
          text: clip(entry.text, NARRATION_TEXT_MAX),
          at: entry.at,
        })
      }
    } else {
      // No reasoning channel: the pre-tool text is ordinary assistant prose and
      // stays in the answer, byte-identical to the historical concatenation.
      content = `${preToolText.map((entry) => entry.text).join('')}${content}`
    }
  }

  if (finalText) {
    const finalWs = squashWhitespace(finalText)
    const tailWs = squashWhitespace(tail)
    // Body streamed so far, pre-tool paragraphs included: the finished copy may
    // restate the whole thing, not just the text after the last tool call.
    const bodyWs = squashWhitespace(content) + tailWs
    if (tools.size === 0) {
      // A no-tool turn has one authoritative answer. Streamed text may contain
      // an earlier draft or redrive response; keep it out of the final body.
      content = finalText
      tail = ''
    } else if (bodyWs && finalWs.startsWith(bodyWs)) {
      // The finished answer supersedes everything streamed for it, whitespace
      // differences included; keeping the old body would show it twice.
      content = finalText
      tail = ''
    } else if (!tailWs || finalWs.startsWith(tailWs)) {
      tail = finalText
    } else if (!bodyWs.includes(finalWs)) {
      content = joinParagraphs(content, tail)
      tail = finalText
    }
  }
  content = joinParagraphs(content, tail)
  if (
    terminalNotice &&
    terminalNotice !== finalText &&
    !narration.some((entry) => entry.text === terminalNotice)
  ) {
    narration.push({
      id: `${transcript.turnId}:terminal-notice`,
      source: 'status',
      text: terminalNotice,
      at: transcript.endedAt || Date.now(),
    })
  }

  return {
    content,
    reasoning: reasoning.trim(),
    context,
    narration: curateNarration(narration, content),
    tools: [...tools.values()],
  }
}

export function finalizeDesktopTranscript(
  transcript: DesktopTurnTranscript,
  input: DesktopFinalizeInput,
): DesktopTurnTranscript {
  const last = transcript.events[transcript.events.length - 1]
  if (last && last.kind === 'finalize') return transcript
  transcript.endedAt = Date.now()
  transcript.events.push({
    ...baseEvent(transcript.turnId, transcript.events.length + 1, transcript.endedAt),
    kind: 'finalize',
    ok: input.ok,
    text: cleanDisplayText(input.text),
    ...(input.terminalNotice ? { terminalNotice: clip(cleanDisplayText(input.terminalNotice), NARRATION_TEXT_MAX) } : {}),
    ...(input.error ? { error: clip(cleanDisplayText(input.error), TOOL_ERROR_MAX) } : {}),
    ...(input.usage ? { usage: input.usage } : {}),
    ...(input.model ? { model: cleanDisplayText(input.model) } : {}),
    ...(input.provider ? { provider: cleanDisplayText(input.provider) } : {}),
    ...(input.adapter ? { adapter: cleanDisplayText(input.adapter) } : {}),
  })
  return transcript
}

/** Compact adjacent deltas and cap evidence before persistence. */
export function compactDesktopTranscript(
  transcript: DesktopTurnTranscript,
): DesktopTurnTranscript {
  const events: DesktopTranscriptEvent[] = []
  for (const event of transcript.events) {
    const last = events[events.length - 1]
    if (
      (event.kind === 'text' || event.kind === 'thinking') &&
      last &&
      last.kind === event.kind &&
      !restatesStreamedText(streamedMessageText(events, event.kind), event.text)
    ) {
      last.text += event.text
      continue
    }
    events.push({ ...event } as DesktopTranscriptEvent)
  }
  return { ...transcript, events }
}

export function desktopTranscriptToLegacyArtifacts(transcript: DesktopTurnTranscript): {
  _timeline?: unknown[]
  _toolCalls?: unknown[]
  _turnStats?: { elapsedMs: number; toolCount: number }
} {
  const timeline: unknown[] = []
  const toolCalls: unknown[] = []
  for (const event of compactDesktopTranscript(transcript).events) {
    if (event.kind === 'text' || event.kind === 'thinking') {
      const text = cleanDisplayText(event.text)
      if (text) timeline.push({ type: event.kind, text })
    } else if (event.kind === 'tool') {
      const summary = {
        seq: toolCalls.length + 1,
        name: event.name,
        paramsSummary: clip(resultText(event.input), 200),
        status: event.status === 'running' ? 'running' : event.status === 'success' ? 'done' : event.status,
        ...(event.completedAt && event.completedAt > event.startedAt
          ? { durationMs: event.completedAt - event.startedAt }
          : {}),
        ...(event.error ? { error: clip(event.error, 200) } : {}),
      }
      toolCalls.push(summary)
      const last = timeline[timeline.length - 1] as { type?: string; tools?: unknown[] } | undefined
      if (last && last.type === 'tools' && Array.isArray(last.tools)) last.tools.push(summary)
      else timeline.push({ type: 'tools', tools: [summary] })
    }
  }
  const elapsedMs = Math.max(0, (transcript.endedAt || Date.now()) - transcript.startedAt)
  return {
    ...(timeline.length > 0 ? { _timeline: timeline } : {}),
    ...(toolCalls.length > 0 ? { _toolCalls: toolCalls } : {}),
    _turnStats: { elapsedMs, toolCount: toolCalls.length },
  }
}
