'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const ts = require('../../src/services/timeline/timelineStore');

test('single timeline keeps arrival order: thinking → narration → tool → evaluation → answer', () => {
  const store = ts.createTimelineStore({ turnId: 't1' });
  ts.pushTimelineEvent(store, { type: 'text', text: '<think-proc>先查今年的考试信息\n需要搜索</think-proc>我先搜索 2026 考研408 大纲。' });
  ts.pushTimelineEvent(store, { type: 'tool_use', id: 'c1', name: 'web_search', input: { query: '2026 考研408 大纲' } });
  ts.pushTimelineEvent(store, { type: 'tool_result', id: 'c1', name: 'web_search', result: '{"results":[{"url":"https://example.com/a"},{"url":"https://example.com/b"}]}' });
  ts.pushTimelineEvent(store, { type: 'text', text: '<think-proc>结果不够，再搜一次</think-proc>已有信息不够，再查一次补充。' });
  ts.pushTimelineEvent(store, { type: 'tool_use', id: 'c2', name: 'web_search', input: { query: '408 大纲 2026 变化' } });
  ts.pushTimelineEvent(store, { type: 'tool_result', id: 'c2', name: 'web_search', result: '{"items":[{"url":"https://example.com/c"}]}' });
  ts.pushTimelineEvent(store, { type: 'text', text: '<answer>结论摘要\n\n分点展开\n\n来源与局限</answer>' });
  ts.finalizeTimeline(store, {});

  const proj = ts.projectTimeline(store);
  const kinds = proj.items.map((item) => item.kind);
  assert.deepEqual(kinds, ['thinking', 'narration', 'tool', 'thinking', 'narration', 'tool', 'answer', 'answer', 'answer']);
  assert.equal(proj.items[0].state, 'complete');
  assert.equal(proj.items[1].text, '我先搜索 2026 考研408 大纲。');
  assert.equal(proj.items[4].evaluation, true);
  assert.equal(proj.tools.length, 2);
  assert.equal(proj.tools[0].status, 'success');
  assert.equal(proj.searchCount, 2);
  assert.equal(proj.items.filter((item) => item.kind === 'answer').length, 3);
  assert.deepEqual(
    require('../../src/services/processWorkflow').collectToolUrls(proj.items),
    ['https://example.com/a', 'https://example.com/b', 'https://example.com/c']
  );
});

test('text before a tool start becomes narration; text at turn end becomes answer', () => {
  const store = ts.createTimelineStore({ turnId: 't2' });
  ts.pushTimelineEvent(store, { type: 'text', text: '我先看一下文件。' });
  assert.equal(store.items[0].kind, 'pending');
  ts.pushTimelineEvent(store, { type: 'tool_use', id: 'c1', name: 'Read', input: { path: 'a.js' } });
  assert.equal(store.items[0].kind, 'narration');
  ts.pushTimelineEvent(store, { type: 'tool_result', id: 'c1', name: 'Read', result: 'ok', elapsed: 120 });
  assert.equal(store.items[1].status, 'success');
  assert.equal(store.items[1].elapsedMs, 120);
  ts.pushTimelineEvent(store, { type: 'text', text: '第一段答案。\n\n第二段答案。' });
  ts.finalizeTimeline(store, {});
  const answers = store.items.filter((item) => item.kind === 'answer');
  assert.equal(answers.length, 2);
  assert.equal(answers[0].text, '第一段答案。');
  assert.equal(answers[1].text, '第二段答案。');
  assert.equal(store.items.filter((item) => item.kind === 'tool').length, 1);
});

test('thinking deltas over 3 lines split into multiple 3-line thinking items', () => {
  const store = ts.createTimelineStore({ turnId: 't3' });
  ts.pushTimelineEvent(store, { type: 'thinking', text: '1\n2\n3\n4\n5' });
  const thinking = store.items.filter((item) => item.kind === 'thinking');
  assert.equal(thinking.length, 2);
  assert.equal(thinking[0].text, '1\n2\n3');
  assert.equal(thinking[1].text, '4\n5');
});

test('reset retracts draft answers but keeps thinking and completed tools', () => {
  const store = ts.createTimelineStore({ turnId: 't4' });
  ts.pushTimelineEvent(store, { type: 'thinking', text: '先想一下' });
  ts.pushTimelineEvent(store, { type: 'tool_use', id: 'c1', name: 'web_search', input: {} });
  ts.pushTimelineEvent(store, { type: 'tool_result', id: 'c1', name: 'web_search', result: 'ok' });
  ts.pushTimelineEvent(store, { type: 'text', text: '草稿答案' });
  ts.pushTimelineEvent(store, { type: 'reset', reason: 'unverified-no-search' });
  assert.equal(store.items.some((item) => item.kind === 'answer' || item.kind === 'pending'), false);
  assert.equal(store.items.filter((item) => item.kind === 'tool').length, 1);
  assert.equal(store.items.filter((item) => item.kind === 'thinking').length, 1);
  ts.pushTimelineEvent(store, { type: 'text', text: '重做后的答案' });
  ts.finalizeTimeline(store, {});
  assert.equal(store.items.filter((item) => item.kind === 'answer')[0].text, '重做后的答案');
});

test('write/edit/delete tools stay ordered and are counted separately from search', () => {
  const store = ts.createTimelineStore({ turnId: 't6' });
  ts.pushTimelineEvent(store, { type: 'text', text: '先创建文件，再改标题，最后删除。' });
  ts.pushTimelineEvent(store, { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'note.md', content: 'a\nb\nc' } });
  ts.pushTimelineEvent(store, { type: 'tool_result', id: 'w1', name: 'Write', result: '已写入 3 行' });
  ts.pushTimelineEvent(store, { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'note.md', old_string: 'a', new_string: 'x' } });
  ts.pushTimelineEvent(store, { type: 'tool_result', id: 'e1', name: 'Edit', result: '已修改' });
  ts.pushTimelineEvent(store, { type: 'tool_use', id: 'd1', name: 'Bash', input: { command: 'rm -f note.md' } });
  ts.pushTimelineEvent(store, { type: 'tool_result', id: 'd1', name: 'Bash', result: { success: true, deleted: true } });
  ts.finalizeTimeline(store, {});
  const proj = ts.projectTimeline(store);
  const tools = proj.items.filter((item) => item.kind === 'tool');
  assert.deepEqual(tools.map((t) => t.toolKind), ['write', 'edit', 'delete']);
  assert.equal(proj.writeCount, 1);
  assert.equal(proj.editCount, 1);
  assert.equal(proj.deleteCount, 1);
  assert.equal(proj.mutationCount, 3);
  assert.equal(proj.searchCount, 0);
  assert.deepEqual(proj.items.map((i) => i.kind), ['narration', 'tool', 'tool', 'tool']);
  assert.equal(proj.items[0].text, '先创建文件，再改标题，最后删除。');
  const writeTool = proj.items.find((i) => i.toolKind === 'write');
  const editTool = proj.items.find((i) => i.toolKind === 'edit');
  const delTool = proj.items.find((i) => i.toolKind === 'delete');
  assert.equal(writeTool.artifacts[0].path, 'note.md');
  assert.equal(writeTool.artifacts[0].action, 'write');
  assert.equal(writeTool.artifacts[0].lines, 3);
  assert.equal(editTool.artifacts[0].path, 'note.md');
  assert.equal(delTool.artifacts[0].path, 'note.md');
  assert.equal(delTool.artifacts[0].action, 'delete');
});

test('JSON tool results keep a structured payload alongside the text projection', () => {
  const store = ts.createTimelineStore({ turnId: 't7' });
  ts.pushTimelineEvent(store, {
    type: 'tool_use',
    id: 's1',
    name: 'web_search',
    input: '{"query":"408 大纲","limit":5}',
  });
  ts.pushTimelineEvent(store, {
    type: 'tool_result',
    id: 's1',
    name: 'web_search',
    result: '{"results":[{"url":"https://example.com/a"}],"total":1}',
  });
  ts.finalizeTimeline(store, {});
  const proj = ts.projectTimeline(store);
  const tool = proj.items.find((i) => i.kind === 'tool');
  assert.equal(tool.input.query, '408 大纲');
  assert.equal(tool.input.limit, 5);
  assert.deepEqual(tool.structuredResult, { results: [{ url: 'https://example.com/a' }], total: 1 });
  assert.equal(tool.result, '{"results":[{"url":"https://example.com/a"}],"total":1}');
  assert.equal(proj.tools[0].structuredResult.total, 1);
});

test('mid-turn interjection is kept in arrival order and survives a draft reset', () => {
  const store = ts.createTimelineStore({ turnId: 't8' });
  ts.pushTimelineEvent(store, { type: 'thinking', text: '先查一下' });
  ts.pushTimelineEvent(store, { type: 'interjection', text: '改用表格回答' });
  ts.pushTimelineEvent(store, { type: 'text', text: '草稿答案' });
  ts.pushTimelineEvent(store, { type: 'reset', reason: 'interjection-preempt' });
  ts.pushTimelineEvent(store, { type: 'text', text: '按表格重做后的答案' });
  ts.finalizeTimeline(store, {});
  const kinds = store.items.map((item) => item.kind);
  assert.deepEqual(kinds, ['thinking', 'interjection', 'answer']);
  assert.equal(store.items[1].text, '改用表格回答');
  assert.equal(store.items[2].text, '按表格重做后的答案');
});

test('replayTranscriptEvents rebuilds the ordered timeline from persisted events', () => {
  const events = [
    { kind: 'thinking', text: '先思考' },
    { kind: 'text', text: '我先搜一下。' },
    { kind: 'tool', toolCallId: 'c1', name: 'web_search', input: { query: 'x' }, status: 'running', startedAt: 100 },
    { kind: 'tool', toolCallId: 'c1', name: 'web_search', input: { query: 'x' }, status: 'success', result: 'ok', startedAt: 100, completedAt: 300 },
    { kind: 'text', text: '<answer>第一段\n\n第二段</answer>' },
    { kind: 'finalize', ok: true, text: '' },
  ];
  const store = ts.replayTranscriptEvents(events, { turnId: 't5' });
  const proj = ts.projectTimeline(store);
  assert.deepEqual(proj.items.map((item) => item.kind), ['thinking', 'narration', 'tool', 'answer', 'answer']);
  assert.equal(proj.searchCount, 1);
  assert.equal(proj.tools[0].elapsedMs, 200);
});
