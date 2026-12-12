// khy-canary: Khy-20261201-DESKTOP-TRANSCRIPT-HOST
import {
  createDesktopEventBase,
  createDesktopTurnTranscript,
  desktopTranscriptToLegacyArtifacts,
  finalizeDesktopTranscript,
  normalizeDesktopChunk,
  reduceDesktopTranscriptEvent,
} from '../shared/desktopTranscript.ts'
import type {
  DesktopFinalizeInput,
  DesktopNarrationSource,
  DesktopTranscriptEvent,
  DesktopTurnTranscript,
} from '../shared/desktopTranscript.ts'
import type { ToolDiff } from '../shared/toolDiff.ts'

/** Collects display evidence only; it never executes tools or owns agent state. */
export class DesktopTranscriptCollector {
  readonly transcript: DesktopTurnTranscript
  private seq = 0

  constructor(input: { turnId: string; sessionId: string; startedAt?: number }) {
    this.transcript = createDesktopTurnTranscript(input)
  }

  private next(at = Date.now()): { turnId: string; seq: number; at: number } {
    this.seq += 1
    return { turnId: this.transcript.turnId, seq: this.seq, at }
  }

  appendChunk(chunk: unknown, authoritativeTool = false): DesktopTranscriptEvent | null {
    const event = normalizeDesktopChunk(chunk, {
      ...this.next(),
      authoritativeTool,
    })
    if (!event) return null
    reduceDesktopTranscriptEvent(this.transcript, event)
    return event
  }

  appendNarration(
    source: DesktopNarrationSource,
    text: unknown,
    extra: {
      phase?: string
      toolCallId?: string
      taskId?: string
      ok?: boolean
      detail?: string
      summary?: string
    } = {},
  ): DesktopTranscriptEvent | null {
    const event = normalizeDesktopChunk(
      { type: 'status', text, phase: extra.phase, toolCallId: extra.toolCallId, taskId: extra.taskId, ok: extra.ok, detail: extra.detail, summary: extra.summary },
      this.next(),
    )
    if (!event || event.kind !== 'narration') return null
    event.source = source
    reduceDesktopTranscriptEvent(this.transcript, event)
    return event
  }

  appendToolCall(input: {
    callId: string
    name: string
    params: unknown
    authoritative?: boolean
  }): DesktopTranscriptEvent | null {
    return this.appendChunk(
      {
        type: 'tool_use',
        id: input.callId,
        name: input.name,
        input: input.params,
      },
      input.authoritative !== false,
    )
  }

  appendToolResult(input: {
    callId: string
    name: string
    params: unknown
    result: unknown
    elapsed?: number
    authoritative?: boolean
    diff?: ToolDiff
  }): DesktopTranscriptEvent | null {
    const prior = [...this.transcript.events]
      .reverse()
      .find((e) => e.kind === 'tool' && e.toolCallId === input.callId)
    const startedAt = prior && prior.kind === 'tool' ? prior.startedAt : Date.now()
    const event = normalizeDesktopChunk(
      {
        type: 'tool_result',
        id: input.callId,
        name: input.name,
        input: input.params,
        result: input.result,
        startedAt,
        ...(input.diff ? { diff: input.diff } : {}),
      },
      { ...this.next(), authoritativeTool: input.authoritative !== false },
    )
    if (!event) return null
    if (event.kind === 'tool' && Number(input.elapsed) > 0) {
      event.completedAt = startedAt + Number(input.elapsed)
    }
    reduceDesktopTranscriptEvent(this.transcript, event)
    return event
  }

  appendTurnPhase(phase: {
    phase: string
    label: string
    iteration?: number
    maxIterations?: number
    toolCalls?: number
    toolResults?: number
  }): DesktopTranscriptEvent {
    const base = createDesktopEventBase(this.transcript.turnId, ++this.seq, Date.now())
    const event: DesktopTranscriptEvent = { ...base, kind: 'turn_phase', ...phase }
    reduceDesktopTranscriptEvent(this.transcript, event)
    return event
  }

  finalize(input: DesktopFinalizeInput): DesktopTurnTranscript {
    return finalizeDesktopTranscript(this.transcript, input)
  }

  artifacts(): ReturnType<typeof desktopTranscriptToLegacyArtifacts> & {
    _desktopTranscript: DesktopTurnTranscript
  } {
    return {
      ...desktopTranscriptToLegacyArtifacts(this.transcript),
      _desktopTranscript: this.transcript,
    }
  }
}
