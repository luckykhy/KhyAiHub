'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const pw = require('../../src/services/processWorkflow');

const FIXED_CASES = ['评价今年考研408', 'React 19 有什么新特性', '北京明天天气'];

test('fixed factual/timeliness cases are classified as process-workflow queries', () => {
  for (const q of FIXED_CASES) {
    assert.equal(pw.isFactualTimelinessQuery(q), true, q);
  }
  assert.equal(pw.isFactualTimelinessQuery('修复这个文件里的语法错误'), false);
});

test('process workflow directive covers all four rules and the tag protocol for non-reasoning tiers', () => {
  const native = pw.buildProcessWorkflowDirective({ nativeReasoning: true });
  const noReason = pw.buildProcessWorkflowDirective({ nativeReasoning: false });
  for (const text of [native, noReason]) {
    assert.match(text, /web_search/);
    assert.match(text, /旁白/);
    assert.match(text, /评估/);
    assert.match(text, /2~4 段/);
  }
  assert.match(noReason, /<think-proc>/);
  assert.match(noReason, /<answer>/);
  assert.doesNotMatch(native, /<think-proc>/);
});

test('streaming parser splits think-proc / answer tags across chunk boundaries', () => {
  const parser = pw.createProcessProtocolParser();
  const out = [];
  for (const chunk of ['<think-pr', 'oc>先查今年的考试\n需要搜索</think-proc>我先搜索。', '<ans', 'wer>第一段\n\n', '第二段</answer>']) {
    out.push(...parser.feed(chunk));
  }
  out.push(...parser.flush());
  const kinds = out.map((piece) => piece.kind);
  assert.deepEqual(kinds, ['thinking', 'text', 'answer', 'answer']);
  assert.equal(out[0].text.includes('先查今年的考试'), true);
  assert.equal(out[1].text, '我先搜索。');
  assert.equal(out[2].text, '第一段\n\n');
  assert.equal(out[3].text, '第二段');
});

test('evaluation narration is flagged, ordinary narration is not', () => {
  assert.equal(pw.isEvaluationNarration('已有信息不够，再查一次补充。'), true);
  assert.equal(pw.isEvaluationNarration('评测结果缺少最新大纲，换关键词再搜'), true);
  assert.equal(pw.isEvaluationNarration('我先搜索 2026 考研408 大纲。'), false);
});

test('search tool names include web search / fetch / browser, not local search', () => {
  assert.equal(pw.isSearchToolName('web_search'), true);
  assert.equal(pw.isSearchToolName('WebSearch'), true);
  assert.equal(pw.isSearchToolName('WebFetch'), true);
  assert.equal(pw.isSearchToolName('browser'), true);
  assert.equal(pw.isSearchToolName('Read'), false);
});

test('0-search long answer interception decision (max 1 retry)', () => {
  const longReply = '这是一段没有调用任何搜索工具就直接输出的长回答。'.repeat(8);
  assert.equal(
    pw.shouldRedoUnverifiedAnswer({ userMessage: '评价今年考研408', reply: longReply, searchCount: 0, redoUsed: 0 }),
    true
  );
  assert.equal(
    pw.shouldRedoUnverifiedAnswer({ userMessage: '评价今年考研408', reply: longReply, searchCount: 0, redoUsed: 1 }),
    false
  );
  assert.equal(
    pw.shouldRedoUnverifiedAnswer({ userMessage: '评价今年考研408', reply: longReply, searchCount: 1, redoUsed: 0 }),
    false
  );
  assert.equal(
    pw.shouldRedoUnverifiedAnswer({ userMessage: '评价今年考研408', reply: '短回答', searchCount: 0, redoUsed: 0 }),
    false
  );
  assert.equal(pw.isUnverifiedNoSearch({ userMessage: '评价今年考研408', searchCount: 0 }), true);
  assert.equal(pw.isUnverifiedNoSearch({ userMessage: '评价今年考研408', searchCount: 2 }), false);
});

test('no-search reminder and evaluation prompt are explicit user-role guidance', () => {
  const reminder = pw.buildNoSearchReminder('评价今年考研408');
  assert.match(reminder, /未检索直接作答/);
  assert.match(reminder, /web_search/);
  assert.match(reminder, /2~4 段/);
  const evalPrompt = pw.buildEvaluationCheckPrompt();
  assert.match(evalPrompt, /一句话评估/);
  assert.match(evalPrompt, /最多 3 轮/);
});

test('collectToolUrls extracts unique URLs from tool results', () => {
  const urls = pw.collectToolUrls([
    { kind: 'tool', result: 'see https://example.com/a and https://example.com/a' },
    { kind: 'tool', error: 'https://example.com/b' },
    { kind: 'answer', text: 'https://example.com/c' },
  ]);
  assert.deepEqual(urls, ['https://example.com/a', 'https://example.com/b']);
});

test('write/edit/delete tools and shell mutations are classified for process workflow', () => {
  assert.equal(pw.classifyToolCall('Write', { file_path: 'a.md' }), 'write');
  assert.equal(pw.classifyToolCall('Edit', { file_path: 'a.md' }), 'edit');
  assert.equal(pw.classifyToolCall('MultiEdit', { file_path: 'a.md' }), 'edit');
  assert.equal(pw.classifyToolCall('apply_patch', {}), 'edit');
  assert.equal(pw.classifyToolCall('delete_file', { path: 'a.md' }), 'delete');
  assert.equal(pw.classifyToolCall('Bash', { command: 'rm -f a.md' }), 'delete');
  assert.equal(pw.classifyToolCall('Bash', { command: 'sed -i s/a/b/ a.md' }), 'write');
  assert.equal(pw.classifyToolCall('Bash', { command: 'mv a.md b.md' }), 'edit');
  assert.equal(pw.classifyToolCall('Bash', { command: 'ls -la' }), 'other');
  assert.equal(pw.classifyToolCall('web_search', { query: 'x' }), 'search');
  assert.equal(pw.isMutationToolCall('Write', {}), true);
  assert.equal(pw.isMutationToolCall('Read', {}), false);
});

test('file-operation queries require the mutation workflow; search and mutation gates stay separate', () => {
  for (const q of ['创建 note.md 写入三行内容', '编辑这个文件把标题改掉', '删除 tmp.md', '写入一个脚本']) {
    assert.equal(pw.isFileOperationQuery(q), true, q);
    assert.equal(pw.requiresMutationWorkflow(q, { env: {} }), true, q);
    assert.equal(pw.requiresSearchWorkflow(q, { env: {} }), false, q);
  }
  assert.equal(pw.isFileOperationQuery('评价今年考研408'), false);
  assert.equal(pw.requiresSearchWorkflow('评价今年考研408', { env: {} }), true);
  assert.equal(pw.requiresMutationWorkflow('评价今年考研408', { env: {} }), false);
});

test('0-mutation long answer triggers redo, with its own mark and reminder', () => {
  const longReply = '我会先分析需求，然后说明如何修改文件，但我还没有真正调用任何文件工具。'.repeat(6);
  assert.equal(
    pw.shouldRedoUnverifiedMutation({
      userMessage: '编辑这个文件把标题改掉',
      reply: longReply,
      mutationCount: 0,
      redoUsed: 0,
      env: {},
    }),
    true
  );
  assert.equal(
    pw.shouldRedoUnverifiedMutation({
      userMessage: '编辑这个文件把标题改掉',
      reply: longReply,
      mutationCount: 0,
      redoUsed: 1,
      env: {},
    }),
    false
  );
  assert.equal(
    pw.shouldRedoUnverifiedMutation({
      userMessage: '编辑这个文件把标题改掉',
      reply: longReply,
      mutationCount: 1,
      redoUsed: 0,
      env: {},
    }),
    false
  );
  assert.equal(pw.isUnverifiedNoMutation({ userMessage: '删除 tmp.md', mutationCount: 0, env: {} }), true);
  assert.equal(pw.isUnverifiedNoMutation({ userMessage: '删除 tmp.md', mutationCount: 1, env: {} }), false);
  const reminder = pw.buildNoMutationReminder('编辑这个文件把标题改掉');
  assert.match(reminder, /未执行文件操作直接作答/);
  assert.match(reminder, /Write \/ Edit/);
  assert.match(pw.PROCESS_UNVERIFIED_MUTATION_MARK, /未执行文件操作直接作答/);
  const evalMutation = pw.buildEvaluationCheckPrompt('mutation');
  assert.match(evalMutation, /文件操作结果/);
  assert.match(evalMutation, /目标路径/);
});

test('process protocol parser suppresses repeated confirmation thinking with PlanState', () => {
  const ps = require('../../src/services/agentPlanState');
  const planState = ps.createPlanState({ confirmed_facts: ['修复解析器 bug'], at: 1000 });
  const parser = pw.createProcessProtocolParser({ planState });

  const first = parser.feed('<think-proc>好的，用户已明确要修复解析器问题</think-proc>');
  assert.equal(first.some((e) => e.kind === 'thinking'), false, 'confirm-only thinking is suppressed');
  const second = parser.feed('<think-proc>定位 parser 入口函数</think-proc>');
  const thoughts = second.filter((e) => e.kind === 'thinking').map((e) => e.text).join('');
  assert.match(thoughts, /定位 parser 入口函数/);
  const third = parser.feed('<think-proc>定位 parser 入口函数</think-proc>');
  assert.equal(third.some((e) => e.kind === 'thinking'), false, 'duplicate thinking is suppressed');
  const errs = parser.flush();
  assert.equal(errs.some((e) => e.kind === 'thinking'), false);
  assert.ok(parser.getPlanState().suppressed_count >= 2);
});
