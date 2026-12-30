import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DesktopTranscriptCollector } from '../src/host/desktopTranscript.ts'
import { projectDesktopTranscript } from '../src/shared/desktopTranscript.ts'

test('collector records ordered process evidence and final artifacts', () => {
  const collector = new DesktopTranscriptCollector({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  collector.appendChunk({ type: 'context', context: { systemPromptPresent: true } })
  collector.appendNarration('decision', '准备读取文件')
  collector.appendToolCall({ callId: 'c1', name: 'Read', params: { path: 'a.js' } })
  collector.appendToolResult({ callId: 'c1', name: 'Read', params: { path: 'a.js' }, result: { success: true }, elapsed: 5 })
  collector.appendChunk({ type: 'text', text: 'done' })
  collector.finalize({ ok: true, text: 'done', terminalNotice: '任务完成' })
  const projection = projectDesktopTranscript(collector.transcript)
  assert.equal(projection.content, 'done')
  assert.equal(projection.tools[0].status, 'success')
  assert.deepEqual(projection.narration.map((entry) => entry.text), ['准备读取文件', '任务完成'])
  const artifacts = collector.artifacts()
  assert.equal(artifacts._desktopTranscript.version, 1)
  assert.equal(artifacts._toolCalls.length, 1)
  assert.equal(artifacts._timeline.some((entry) => entry.type === 'narration' || entry.type === 'context'), false)
})
