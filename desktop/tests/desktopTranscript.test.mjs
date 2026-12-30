import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  compactDesktopTranscript,
  createDesktopTurnTranscript,
  desktopTranscriptHiddenIndices,
  desktopTranscriptToLegacyArtifacts,
  finalizeDesktopTranscript,
  isMachineOnlyDesktopMessage,
  normalizeDesktopChunk,
  projectDesktopTranscript,
  reduceDesktopTranscriptEvent,
  sanitizeDesktopContextMetadata,
} from '../src/shared/desktopTranscript.ts'

const ctx = (seq, extra = {}) => ({ turnId: 't1', seq, at: seq * 10, ...extra })
const append = (transcript, chunk, extra) => {
  const event = normalizeDesktopChunk(chunk, ctx(transcript.events.length + 1, extra))
  if (event) reduceDesktopTranscriptEvent(transcript, event)
  return event
}

test('normalizes text/thinking/narration and keeps process evidence out of content', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'thinking', text: '想一下' })
  append(transcript, { type: 'status', text: '正在读取文件', narrationSource: 'tool_progress' })
  append(transcript, { type: 'assistant_preface', text: '我先检查实现' })
  append(transcript, { type: 'text', text: '答案' })
  const projection = projectDesktopTranscript(transcript)
  assert.equal(projection.content, '答案')
  assert.equal(projection.reasoning, '想一下')
  assert.deepEqual(projection.narration.map((entry) => entry.source), ['tool_progress', 'assistant_preface'])
})

test('context metadata allowlist drops raw prompt and unknown fields', () => {
  const metadata = sanitizeDesktopContextMetadata({
    model: 'step-5-preview',
    systemPromptPresent: true,
    systemPrompt: 'SECRET RAW PROMPT',
    categories: [{ name: 'System prompt', tokens: 123 }],
    sources: [{ kind: 'system_prompt', present: true, tokens: 123 }],
  })
  assert.equal(metadata.model, 'step-5-preview')
  assert.equal(metadata.systemPromptPresent, true)
  assert.equal('systemPrompt' in metadata, false)
  assert.equal(JSON.stringify(metadata).includes('SECRET RAW PROMPT'), false)
})

test('reset clears draft projections but preserves process evidence', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'text', text: '废稿' })
  append(transcript, { type: 'thinking', text: '旧思考' })
  append(transcript, { type: 'status', text: '切换通道' })
  append(transcript, { type: 'reset', reason: 'fallback' })
  append(transcript, { type: 'text', text: '新答案' })
  const projection = projectDesktopTranscript(transcript)
  assert.equal(projection.content, '新答案')
  assert.equal(projection.reasoning, '')
  assert.equal(projection.narration.length, 1)
})

test('finalization preserves stream on empty final result and extends a streamed prefix', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'text', text: '你好' })
  append(transcript, { type: 'status', text: '完成' })
  finalizeDesktopTranscript(transcript, { ok: true, text: '你好，世界', terminalNotice: '完成' })
  const projection = projectDesktopTranscript(transcript)
  assert.equal(projection.content, '你好，世界')
  assert.equal(projection.narration.filter((entry) => entry.text === '完成').length, 1)
})

test('no-tool final response replaces a divergent streamed draft', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'text', text: '你好！有什么我可以帮你的吗？' })
  finalizeDesktopTranscript(transcript, {
    ok: true,
    text: '你好，我在。当前没有待处理的任务，你需要我帮你做什么？',
  })
  assert.equal(
    projectDesktopTranscript(transcript).content,
    '你好，我在。当前没有待处理的任务，你需要我帮你做什么？',
  )
})

test('no-tool final response collapses repeated streamed text', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'text', text: '最终回复' })
  append(transcript, { type: 'text', text: '最终回复' })
  finalizeDesktopTranscript(transcript, { ok: true, text: '最终回复' })
  assert.equal(projectDesktopTranscript(transcript).content, '最终回复')
})

test('tool turns preserve the streamed preamble alongside the final response', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'text', text: '我先读取文件。' })
  append(transcript, { type: 'tool_use', id: 'call-1', name: 'Read', input: { path: 'a.js' } })
  finalizeDesktopTranscript(transcript, { ok: true, text: '文件内容是 A。' })
  assert.equal(projectDesktopTranscript(transcript).content, '我先读取文件。\n\n文件内容是 A。')
})

test('reasoning turns keep pre-tool reasoning out of the answer body', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'thinking', text: '用户要求对比三个智能体，我需要先查资料。' })
  append(transcript, { type: 'text', text: '用户要求对比三个智能体，我需要先查资料。' })
  append(transcript, { type: 'tool_use', id: 'call-1', name: 'grep', input: { pattern: 'x' } })
  append(transcript, { type: 'tool_result', id: 'call-1', name: 'grep', result: 'timeout' })
  append(transcript, { type: 'text', text: '## 对比矩阵\n最终答案' })
  finalizeDesktopTranscript(transcript, { ok: true, text: '## 对比矩阵\n最终答案' })
  const projection = projectDesktopTranscript(transcript)
  assert.equal(projection.content, '## 对比矩阵\n最终答案', 'the answer body carries only post-tool text')
  assert.deepEqual(projection.narration.map((entry) => entry.source), ['assistant_preface'])
  assert.equal(projection.narration[0].text, '用户要求对比三个智能体，我需要先查资料。')
  assert.equal(projection.reasoning, '用户要求对比三个智能体，我需要先查资料。')
})

test('terminal notice equal to the final response is not duplicated in narration', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  finalizeDesktopTranscript(transcript, { ok: true, text: '最终回复', terminalNotice: '最终回复' })
  const projection = projectDesktopTranscript(transcript)
  assert.equal(projection.content, '最终回复')
  assert.equal(projection.narration.length, 0)
})

test('tool events upsert by id and authoritative callback wins', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'tool_use', id: 'call-1', name: 'Read', input: { path: 'a.js' } })
  append(transcript, { type: 'tool_use', id: 'call-1', name: 'Read', input: { path: 'a.js' } }, { authoritativeTool: true })
  append(transcript, { type: 'tool_result', id: 'call-1', name: 'Read', result: { success: true, content: 'ok' } })
  const projection = projectDesktopTranscript(transcript)
  assert.equal(projection.tools.length, 1)
  assert.equal(projection.tools[0].status, 'success')
  assert.equal(projection.tools[0].result, '{\n  "success": true,\n  "content": "ok"\n}')
})

test('tool diffs survive the transcript round-trip without full file contents', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'tool_use', id: 'call-1', name: 'Edit', input: { file_path: 'a.js', old_string: 'a', new_string: 'b' } })
  append(transcript, {
    type: 'tool_result',
    id: 'call-1',
    name: 'Edit',
    result: 'ok',
    diff: {
      filePath: 'a.js',
      rows: [
        { kind: 'del', num: 1, text: 'a' },
        { kind: 'add', num: 1, numNew: 1, text: 'b' },
      ],
      added: 1,
      removed: 1,
      truncated: false,
      beforeContent: 'a',
      afterContent: 'b',
    },
  })
  const projection = projectDesktopTranscript(transcript)
  assert.equal(projection.tools.length, 1)
  assert.equal(projection.tools[0].diff?.rows.length, 2)
  // 全文留在实时通道：转录只回放 rows，before/after 被净化掉。
  assert.equal(projection.tools[0].diff?.beforeContent, undefined)
  assert.equal(projection.tools[0].diff?.afterContent, undefined)
})

test('sanitizeToolDiff caps rows and keeps contents only when asked', async () => {
  const { sanitizeToolDiff, MAX_DIFF_ROWS } = await import('../src/shared/toolDiff.ts')
  const rows = Array.from({ length: MAX_DIFF_ROWS + 10 }, (_, i) => ({ kind: 'ctx', text: `line ${i}` }))
  const diff = sanitizeToolDiff(
    { filePath: 'a.js', rows, added: 0, removed: 0, truncated: false, beforeContent: 'x', afterContent: 'y' },
    { keepContent: true },
  )
  assert.equal(diff?.rows.length, MAX_DIFF_ROWS)
  assert.equal(diff?.beforeContent, 'x')
  const persisted = sanitizeToolDiff(diff)
  assert.equal(persisted?.beforeContent, undefined)
})

test('legacy artifacts exclude desktop-only narration/context types', () => {
  const transcript = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  append(transcript, { type: 'context', context: { systemPromptPresent: true } })
  append(transcript, { type: 'status', text: 'working' })
  append(transcript, { type: 'text', text: 'answer' })
  const artifacts = desktopTranscriptToLegacyArtifacts(compactDesktopTranscript(transcript))
  assert.deepEqual(artifacts._timeline, [{ type: 'text', text: 'answer' }])
  assert.equal(artifacts._desktopTranscript, undefined)
})

test('machine-only tool result rows are hidden and canonical turns collapse intermediate rows', () => {
  const toolResult = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] }
  assert.equal(isMachineOnlyDesktopMessage(toolResult), true)
  const messages = [
    { role: 'user', content: 'do it' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: {} }] },
    toolResult,
    { role: 'assistant', content: 'done', _desktopTranscript: { version: 1 } },
  ]
  assert.deepEqual([...desktopTranscriptHiddenIndices(messages)].sort(), [1, 2])
})
