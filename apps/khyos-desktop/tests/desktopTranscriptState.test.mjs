import { test } from 'node:test'
import assert from 'node:assert/strict'
import reducer, {
  addMessage,
  applyDesktopTranscriptEvent,
  finalizeDesktopTranscriptTurn,
  setDesktopTranscriptSessionId,
} from '../src/renderer/state/messageSlice.ts'
import { createDesktopTurnTranscript } from '../src/shared/desktopTranscript.ts'

test('message transcript projection preserves stream on empty final result', () => {
  let state = reducer(undefined, { type: 'init' })
  const transcript = createDesktopTurnTranscript({ turnId: 'a1', sessionId: '' })
  state = reducer(state, addMessage({
    id: 'a1', role: 'assistant', content: '', timestamp: 1, status: 'streaming', transcript,
  }))
  state = reducer(state, applyDesktopTranscriptEvent({
    id: 'a1',
    event: { id: 'a1:1', turnId: 'a1', seq: 1, at: 1, kind: 'text', text: 'streamed' },
  }))
  state = reducer(state, finalizeDesktopTranscriptTurn({
    id: 'a1', result: { ok: true, text: '' }, sessionId: 's1',
  }))
  assert.equal(state.messages[0].content, 'streamed')
  assert.equal(state.messages[0].transcript.sessionId, 's1')
})

test('message transcript finalizer appends only the missing suffix', () => {
  let state = reducer(undefined, { type: 'init' })
  const transcript = createDesktopTurnTranscript({ turnId: 'a1', sessionId: 's1' })
  state = reducer(state, addMessage({
    id: 'a1', role: 'assistant', content: '', timestamp: 1, status: 'streaming', transcript,
  }))
  state = reducer(state, applyDesktopTranscriptEvent({
    id: 'a1',
    event: { id: 'a1:1', turnId: 'a1', seq: 1, at: 1, kind: 'text', text: 'hello' },
  }))
  state = reducer(state, finalizeDesktopTranscriptTurn({
    id: 'a1', result: { ok: true, text: 'hello world' },
  }))
  assert.equal(state.messages[0].content, 'hello world')
})

test('message transcript finalizer replaces a divergent no-tool draft with the final response', () => {
  let state = reducer(undefined, { type: 'init' })
  const transcript = createDesktopTurnTranscript({ turnId: 'a1', sessionId: 's1' })
  state = reducer(state, addMessage({
    id: 'a1', role: 'assistant', content: '', timestamp: 1, status: 'streaming', transcript,
  }))
  state = reducer(state, applyDesktopTranscriptEvent({
    id: 'a1',
    event: { id: 'a1:1', turnId: 'a1', seq: 1, at: 1, kind: 'text', text: '流式草稿' },
  }))
  state = reducer(state, finalizeDesktopTranscriptTurn({
    id: 'a1', result: { ok: true, text: '最终回复' },
  }))
  assert.equal(state.messages[0].content, '最终回复')
})

test('session id can be attached after a new host session is created', () => {
  let state = reducer(undefined, { type: 'init' })
  const transcript = createDesktopTurnTranscript({ turnId: 'a1', sessionId: '' })
  state = reducer(state, addMessage({
    id: 'a1', role: 'assistant', content: '', timestamp: 1, status: 'streaming', transcript,
  }))
  state = reducer(state, setDesktopTranscriptSessionId({ id: 'a1', sessionId: 's-new' }))
  assert.equal(state.messages[0].transcript.sessionId, 's-new')
})
