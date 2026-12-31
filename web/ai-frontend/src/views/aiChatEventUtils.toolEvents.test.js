/**
 * Unit tests for the tool_use / tool_result event mappings that drive the
 * inline tool-call flow and the digital-human status orb. Zero deps — run with
 * the built-in Node test runner (apps/ai-frontend is type:module):
 *   npx vitest run src/views/aiChatEventUtils.toolEvents.test.js
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  describeToolEvent,
  resolveAiChatThinkingEvent,
  mapEventToOrbState,
  formatToolParams,
  maskSecretsForDisplay,
  summarizeToolProgress,
  toolResultOutcome,
  settleOrphanSteps,
  toPersistedMessage,
  hydrateMessageFromStore,
  buildPersistMessages,
  isPersistableMessage,
  describeProcessTruncation,
} from './aiChatEventUtils.js';

test('describeToolEvent maps a tool_use to a 工具调用 status log', () => {
  const ev = describeToolEvent({ type: 'tool_use', tool: 'web_search' });
  assert.equal(ev.type, 'status');
  assert.match(ev.text, /工具调用：web_search/);
});

test('describeToolEvent maps a successful tool_result to a status log with detail', () => {
  const ev = describeToolEvent({
    type: 'tool_result',
    tool: 'read_file',
    success: true,
    text: 'ok 12 lines',
  });
  assert.equal(ev.type, 'status');
  assert.match(ev.text, /工具结果：read_file 完成/);
  assert.match(ev.text, /ok 12 lines/);
});

test('describeToolEvent maps a failed tool_result to an error log', () => {
  const ev = describeToolEvent({
    type: 'tool_result',
    tool: 'run_cmd',
    success: false,
    text: 'denied',
  });
  assert.equal(ev.type, 'error');
  assert.match(ev.text, /工具结果：run_cmd 失败/);
});

test('describeToolEvent renders the _system_retry pseudo-tool as a clean status (no leaked name)', () => {
  // The backend pushes the network-fluctuation retry notice through the
  // tool_result channel with tool="_system_retry". It must NOT read
  // "工具结果：_system_retry 完成" — just the human status text.
  const ev = describeToolEvent({
    type: 'tool_result',
    tool: '_system_retry',
    success: true,
    text: '回复为空，疑似网络波动，正在重试（1/2）…',
  });
  assert.equal(ev.type, 'status');
  assert.match(ev.text, /正在重试（1\/2）/);
  assert.doesNotMatch(ev.text, /_system_retry/);
  assert.doesNotMatch(ev.text, /工具结果/);
});

test('describeToolEvent falls back to a label for an internal pseudo-tool with no detail', () => {
  const ev = describeToolEvent({ type: 'tool_result', tool: '_system_summarize', success: true });
  assert.equal(ev.type, 'status');
  assert.equal(ev.text, '正在生成总结…');
  assert.doesNotMatch(ev.text, /_system/);
});

test('describeToolEvent never marks an internal pseudo-tool as 失败 even when success=false', () => {
  // A pseudo-tool is a status carrier, not a tool that can "fail".
  const ev = describeToolEvent({
    type: 'tool_result',
    tool: '_task_notification',
    success: false,
    text: '后台任务已完成',
  });
  assert.equal(ev.type, 'status');
  assert.match(ev.text, /后台任务已完成/);
  assert.doesNotMatch(ev.text, /失败/);
});

test('describeToolEvent returns null for non-tool events', () => {
  assert.equal(describeToolEvent({ type: 'text' }), null);
  assert.equal(describeToolEvent({}), null);
});

test('describeToolEvent falls back to a generic tool name', () => {
  const ev = describeToolEvent({ type: 'tool_use' });
  assert.match(ev.text, /工具调用：tool/);
});

test('resolveAiChatThinkingEvent stream surfaces tool_use / tool_result / thinking', () => {
  assert.match(
    resolveAiChatThinkingEvent('stream', { type: 'tool_use', tool: 'grep' }).text,
    /工具调用：grep/
  );
  assert.equal(
    resolveAiChatThinkingEvent('stream', { type: 'tool_result', tool: 'grep', success: false })
      .type,
    'error'
  );
  assert.match(
    resolveAiChatThinkingEvent('stream', { type: 'thinking', text: '推理中' }).text,
    /推理中/
  );
});

test('resolveAiChatThinkingEvent ws surfaces tool_use / tool_result', () => {
  assert.match(
    resolveAiChatThinkingEvent('ws', { type: 'tool_use', tool: 'ls' }).text,
    /工具调用：ls/
  );
  assert.equal(
    resolveAiChatThinkingEvent('ws', { type: 'tool_result', tool: 'ls', success: true }).type,
    'status'
  );
});

test('mapEventToOrbState puts tool events into the thinking state on both transports', () => {
  assert.equal(mapEventToOrbState('stream', { type: 'tool_use' }), 'thinking');
  assert.equal(mapEventToOrbState('stream', { type: 'tool_result' }), 'thinking');
  assert.equal(mapEventToOrbState('ws', { type: 'tool_use' }), 'thinking');
  assert.equal(mapEventToOrbState('ws', { type: 'tool_result' }), 'thinking');
});

test('reset event maps to thinking orb state and a status log on both transports', () => {
  // 响应防抖抗拼接：丢弃废稿后回到 thinking 态，并给一条状态日志。
  assert.equal(mapEventToOrbState('stream', { type: 'reset' }), 'thinking');
  assert.equal(mapEventToOrbState('ws', { type: 'reset' }), 'thinking');
  const sLog = resolveAiChatThinkingEvent('stream', {
    type: 'reset',
    reason: 'bare-refusal-retry',
  });
  assert.equal(sLog.type, 'status');
  assert.match(sLog.text, /丢弃废稿并重试/);
  const wLog = resolveAiChatThinkingEvent('ws', { type: 'reset', reason: 'bare-refusal-retry' });
  assert.equal(wLog.type, 'status');
  assert.match(wLog.text, /丢弃废稿并重试/);
});

// ── #7 工具调用透明化：可展开卡片显示完整参数（非 120 字截断）───────────────

test('formatToolParams pretty-prints a full object (no 120-char truncation)', () => {
  const input = {
    path: '/home/user/project/src/services/aVeryLongModuleName/deeplyNestedFile.js',
    pattern: 'someVeryLongSearchPatternThatWouldExceedTheOldChipPreviewLimit',
    options: { recursive: true, caseInsensitive: false, maxResults: 200 },
  };
  const out = formatToolParams(input);
  // Whole content preserved, not clipped to 120 chars.
  assert.ok(out.length > 120);
  assert.match(out, /deeplyNestedFile\.js/);
  assert.match(out, /someVeryLongSearchPattern/);
  assert.match(out, /maxResults/);
  // Pretty-printed (indented multi-line), not a single JSON blob line.
  assert.match(out, /\n/);
});

test('formatToolParams passes a string through, trimmed', () => {
  assert.equal(formatToolParams('  ls -la /tmp  '), 'ls -la /tmp');
});

test('formatToolParams returns empty string for nullish / empty input', () => {
  assert.equal(formatToolParams(null), '');
  assert.equal(formatToolParams(undefined), '');
  assert.equal(formatToolParams(''), '');
  assert.equal(formatToolParams('   '), '');
  assert.equal(formatToolParams({}), '{}');
});

test('formatToolParams caps output at maxChars with a truncation note', () => {
  const big = 'x'.repeat(500);
  const out = formatToolParams(big, { maxChars: 100 });
  assert.ok(out.length < 200);
  assert.match(out, /已截断，共 500 字符/);
  assert.ok(out.startsWith('x'.repeat(100)));
});

test('formatToolParams masks credential-looking values (never leaks a full key)', () => {
  const out = formatToolParams({
    provider: 'openai',
    apiKey: 'sk-examplekey12345',
    model: 'gpt',
  });
  assert.doesNotMatch(out, /examplekey12345/);
  assert.match(out, /\*\*\*/);
  // Non-secret fields survive intact.
  assert.match(out, /openai/);
  assert.match(out, /gpt/);
});

test('maskSecretsForDisplay masks sk- literals embedded in a plain string', () => {
  const masked = maskSecretsForDisplay('use key sk-ABCDEFGH1234 for auth');
  assert.doesNotMatch(masked, /sk-ABCDEFGH1234/);
  assert.match(masked, /sk-\*\*\*1234/);
});

test('maskSecretsForDisplay recurses into arrays and nested objects without mutating input', () => {
  const input = { creds: [{ token: 'topsecretvalue99' }], keep: 'visible' };
  const out = maskSecretsForDisplay(input);
  assert.equal(input.creds[0].token, 'topsecretvalue99', 'original not mutated');
  assert.doesNotMatch(JSON.stringify(out), /topsecretvalue99/);
  assert.match(out.creds[0].token, /\*\*\*ue99/);
  assert.equal(out.keep, 'visible');
});

test('formatToolParams never throws on a circular structure', () => {
  const a = {};
  a.self = a;
  assert.doesNotThrow(() => formatToolParams(a));
});

// ── #6 一眼看清进度：从 steps 派生 at-a-glance 进度摘要 ─────────────────────

test('summarizeToolProgress returns null when there are no steps', () => {
  assert.equal(summarizeToolProgress([]), null);
  assert.equal(summarizeToolProgress(null), null);
  assert.equal(summarizeToolProgress(undefined), null);
});

test('summarizeToolProgress counts a run in progress (分段计数 + running)', () => {
  const p = summarizeToolProgress([{ status: 'ok' }, { status: 'ok' }, { status: 'running' }]);
  assert.equal(p.total, 3);
  assert.equal(p.done, 2);
  assert.equal(p.running, 1);
  assert.equal(p.failed, 0);
  assert.equal(p.active, true);
  // 刻意不写 done/total：total 会随新步骤到达而变大，分数读数会倒退。
  assert.equal(p.label, '已完成 2 个 · 1 个进行中');
});

test('summarizeToolProgress marks a fully settled run as inactive', () => {
  const p = summarizeToolProgress([{ status: 'ok' }, { status: 'ok' }]);
  assert.equal(p.done, 2);
  assert.equal(p.running, 0);
  assert.equal(p.active, false);
  assert.equal(p.label, '已完成 2 个');
});

test('summarizeToolProgress surfaces failures in the label and counts them apart from done', () => {
  const p = summarizeToolProgress([{ status: 'ok' }, { status: 'error' }, { status: 'running' }]);
  assert.equal(p.total, 3);
  assert.equal(p.done, 1); // 「已完成」只数 ok，失败另计 —— 两者混在一起会虚报完成数
  assert.equal(p.failed, 1);
  assert.equal(p.running, 1);
  assert.match(p.label, /1 个失败/);
  assert.match(p.label, /1 个进行中/);
});

test('summarizeToolProgress keeps the reading monotonic as steps arrive', () => {
  // total 是「已到达步骤数」，会变大；分数读数会从 1/1 退回 1/2 再到 2/3。
  const at = (n) => summarizeToolProgress(Array.from({ length: n }, (_, i) => ({ status: 'ok' })));
  assert.equal(at(1).label, '已完成 1 个');
  assert.equal(at(2).label, '已完成 2 个');
  assert.equal(at(5).label, '已完成 5 个');
});

test('summarizeToolProgress counts unknown steps as their own bucket, not as done', () => {
  const p = summarizeToolProgress([
    { status: 'ok' },
    { status: 'unknown' },
    { status: 'error' },
  ]);
  assert.equal(p.done, 1);
  assert.equal(p.unknown, 1);
  assert.equal(p.failed, 1);
  assert.equal(p.active, false);
  assert.equal(p.label, '已完成 1 个 · 1 个失败 · 1 个结果未返回');
});

test('summarizeToolProgress ignores malformed entries without throwing', () => {
  assert.doesNotThrow(() => summarizeToolProgress([null, 42, 'x', { status: 'ok' }]));
  const p = summarizeToolProgress([null, 42, { status: 'ok' }]);
  assert.equal(p.total, 1);
  assert.equal(p.done, 1);
});

// ── 结果三态：缺 success 就是「未返回」，不是「完成」 ─────────────────────────

test('toolResultOutcome only trusts an explicit boolean', () => {
  assert.equal(toolResultOutcome({ success: true }), 'ok');
  assert.equal(toolResultOutcome({ success: false }), 'error');
  // 旧写法 success !== false 会把这三种全判成成功。
  assert.equal(toolResultOutcome({}), 'unknown');
  assert.equal(toolResultOutcome({ success: undefined }), 'unknown');
  assert.equal(toolResultOutcome({ success: 'true' }), 'unknown'); // 真值不是 true
});

test('describeToolEvent renders a result without success as unknown, never as 完成', () => {
  const ev = describeToolEvent({ type: 'tool_result', tool: 'web_search', text: '' });
  assert.equal(ev.type, 'unknown'); // 不是 error（未被证伪），也不是 status（与 tool_use / 成功结果分档）
  assert.match(ev.text, /结果未返回/);
  assert.doesNotMatch(ev.text, /完成/);
});

// ── 交付结论三档：pass / warn / fail 与「事件缺失」必须各有一句 ───────────────

test('delivery_verdict differentiates pass, warn, fail and a missing verdict', () => {
  const pass = resolveAiChatThinkingEvent('stream', { type: 'delivery_verdict', verdict: 'pass' });
  assert.equal(pass.type, 'done');
  assert.match(pass.text, /交付已达成/);

  const fail = resolveAiChatThinkingEvent('stream', { type: 'delivery_verdict', verdict: 'fail' });
  assert.equal(fail.type, 'error');
  assert.equal(fail.text, '交付未达成：目标达成的证据不充分');

  const warn = resolveAiChatThinkingEvent('stream', { type: 'delivery_verdict', verdict: 'warn' });
  assert.equal(warn.type, 'status');
  assert.equal(warn.text, '交付需确认：存在待人工确认项');
  assert.notEqual(warn.text.replace('交付需确认：', ''), fail.text.replace('交付未达成：', ''));

  assert.equal(resolveAiChatThinkingEvent('stream', { type: 'delivery_verdict' }), null);
});

test('mapEventToOrbState settles a WS error to idle like the stream path', () => {
  assert.equal(mapEventToOrbState('stream', { type: 'error' }), 'idle');
  assert.equal(mapEventToOrbState('ws', { type: 'error' }), 'idle');
});

// ── 孤儿步骤收口 ────────────────────────────────────────────────────────────

test('settleOrphanSteps settles only the still-running steps and stamps the duration', () => {
  const steps = [
    { tool: 'a', status: 'ok', startedAt: 1000 },
    { tool: 'b', status: 'running', startedAt: 1000 },
    { tool: 'c', status: 'running', startedAt: 4000 },
  ];
  const n = settleOrphanSteps(steps, '结果未返回（可能因中断/超时）', 6000);
  assert.equal(n, 2);
  assert.equal(steps[0].status, 'ok'); // 已定的步骤不碰
  assert.equal(steps[1].status, 'unknown');
  assert.equal(steps[1].endedAt, 6000);
  assert.equal(steps[1].durationMs, 5000); // 从发出起算，不是从收到结果起算
  assert.match(steps[1].note, /可能因中断\/超时/);
  assert.equal(steps[2].durationMs, 2000);
});

test('settleOrphanSteps is idempotent — a second pass settles nothing', () => {
  const steps = [{ status: 'running', startedAt: 0 }];
  assert.equal(settleOrphanSteps(steps, undefined, 1000), 1);
  assert.equal(settleOrphanSteps(steps, undefined, 2000), 0);
  assert.equal(steps[0].durationMs, 1000); // 收口时间不会被第二次调用改写
  assert.equal(steps[0].endedAt, 1000);
});

test('settleOrphanSteps leaves durationMs null when the step never started', () => {
  const steps = [{ status: 'running' }];
  settleOrphanSteps(steps, undefined, 5000);
  assert.equal(steps[0].status, 'unknown');
  assert.equal(steps[0].durationMs, null);
});

test('settleOrphanSteps does not throw on malformed input', () => {
  assert.doesNotThrow(() => settleOrphanSteps([null, 42, 'x'], undefined, 1));
  assert.equal(settleOrphanSteps(null), 0);
  assert.equal(settleOrphanSteps(undefined), 0);
});

// ── 转录持久化投影 ────────────────────────────────────────────────────────
// 这一组是「重新打开过程记录仍然要可以查看」的回归防线。在那之前全仓没有任何
// 测试 import AIChat.vue 或断言 persistActiveOnce 的投影 map，所以 steps /
// thinking 被静默丢了好几个月而没人红——下面每条都直接对着那个契约断言。

const liveAssistant = () => ({
  id: 'm1',
  role: 'assistant',
  content: '改完了',
  model: 'm',
  steps: [
    {
      id: 's1',
      tool: 'write_file',
      status: 'ok',
      inputFull: 'x'.repeat(4000),
      result: 'wrote 12 lines, token=sk-abcdef123456',
      sections: [{ title: 'out', body: 'leaked sk-zzzz9999' }],
      diff: { file: 'a.js', rows: [{ kind: 'add', text: 'y'.repeat(9000) }] },
      startedAt: 1000,
      endedAt: 1500,
      durationMs: 500,
      expanded: true,
      key: 'k1',
    },
  ],
  thinking: ['先看文件', '再改'],
  thinkingExpanded: true,
  usePartsView: true,
  parts: [],
  error: null,
});

test('toPersistedMessage keeps the process fields the renderer needs', () => {
  const out = toPersistedMessage(liveAssistant());
  assert.equal(out.thinkingExpanded, true, '展开态要留着，否则重开后思考块是折叠的');
  assert.equal(out.usePartsView, true);
  assert.equal(out.steps.length, 1);
  assert.equal(out.steps[0].tool, 'write_file');
  assert.equal(out.steps[0].status, 'ok');
  assert.equal(out.steps[0].startedAt, 1000);
  assert.equal(out.steps[0].endedAt, 1500, 'endedAt 必须落库，否则重开算出的耗时随时机漂移');
  assert.equal(out.steps[0].durationMs, 500);
  assert.deepEqual(out.thinking, ['先看文件', '再改']);
});

test('toPersistedMessage never persists parts (it is derived, and would bypass the caps)', () => {
  const out = toPersistedMessage({ ...liveAssistant(), parts: [{ type: 'text', text: 'x' }] });
  assert.equal('parts' in out, false, 'parts 恒由 deriveParts 从 steps 重算，落库是死重量');
});

test('toPersistedMessage masks secrets in result and sections (R2)', () => {
  const out = toPersistedMessage(liveAssistant());
  assert.equal(out.steps[0].result.includes('sk-abcdef123456'), false, 'result 必须脱敏');
  assert.match(out.steps[0].result, /sk-\*\*\*3456/);
  // sections 是 result 的派生，不落库（重开时由 parseToolOutputSections 重算）。
  assert.equal('sections' in out.steps[0], false);
  const json = JSON.stringify(out);
  assert.equal(json.includes('sk-zzzz9999'), false, 'sections 里的密钥不许以任何形态落库');
});

test('toPersistedMessage drops UI-only / recomputable step fields', () => {
  const out = toPersistedMessage(liveAssistant());
  assert.equal('expanded' in out.steps[0], false);
  assert.equal('key' in out.steps[0], false);
  assert.equal('sections' in out.steps[0], false);
});

test('toPersistedMessage settles a running step before it reaches the store', () => {
  const out = toPersistedMessage({
    role: 'assistant',
    content: '',
    steps: [{ id: 's', tool: 't', status: 'running', startedAt: 1000 }],
  });
  assert.equal(out.steps[0].status, 'unknown', '卡在 running 的 step 落库后重开还在转圈');
  assert.equal(typeof out.steps[0].endedAt, 'number');
});

test('toPersistedMessage keeps the error card fields that survive a reopen', () => {
  const out = toPersistedMessage({
    role: 'assistant',
    content: '',
    error: {
      requestId: 'req-1',
      category: 'gateway',
      code: 'UPSTREAM_5XX',
      why: '上游 502',
      how: '重试',
      retryable: true,
      sensitive: false,
      _trace: [{ huge: 'x'.repeat(5000) }],
      _traceLoading: true,
    },
  });
  assert.equal(out.error.requestId, 'req-1');
  assert.equal(out.error.code, 'UPSTREAM_5XX');
  assert.equal(out.error.retryable, true);
  assert.equal('_trace' in out.error, false, '瞬时态不落库');
  assert.equal('_traceLoading' in out.error, false);
});

test('hydrateMessageFromStore supplies defaults so the template v-ifs can pass', () => {
  // 老行（2026-11-27 之前存的）没有这些字段。缺省值让经典视图的两个 v-if
  // （msg.thinking && msg.thinking.length / msg.steps && msg.steps.length）
  // 拿到可渲染的空数组而不是 undefined。
  const h = hydrateMessageFromStore({ id: 'm', role: 'assistant', content: 'hi' });
  assert.deepEqual(h.steps, []);
  assert.deepEqual(h.thinking, []);
  assert.deepEqual(h.parts, []);
  assert.equal(h.usePartsView, false);
  assert.equal(h.thinkingExpanded, false);

  // spread 在后：真读到值就不被默认值覆盖。
  const h2 = hydrateMessageFromStore({ id: 'm', usePartsView: true, thinkingExpanded: true });
  assert.equal(h2.usePartsView, true);
  assert.equal(h2.thinkingExpanded, true);
});

test('round-trip: persist → JSON → hydrate keeps steps and thinking renderable', () => {
  const persisted = toPersistedMessage(liveAssistant());
  // 后端 Conversation.messages 就是逐字 JSON.stringify/parse 整个数组。
  const fromStore = JSON.parse(JSON.stringify([persisted]))[0];
  const hydrated = hydrateMessageFromStore(fromStore);
  assert.equal(hydrated.steps.length, 1, '重开后工具卡片要还在');
  assert.equal(hydrated.thinking.length, 2, '重开后思考卡片要还在');
  assert.equal(hydrated.usePartsView, true);
  // 经典视图与结构化视图共用的两个判据。
  assert.ok(hydrated.steps && hydrated.steps.length);
  assert.ok(hydrated.thinking && hydrated.thinking.length);
  assert.equal(summarizeToolProgress(hydrated.steps) !== null, true, '进度条要有事可做');
});

test('isPersistableMessage keeps a tool-only turn that has no visible text', () => {
  assert.equal(
    isPersistableMessage({ role: 'assistant', content: '', steps: [{ tool: 't' }] }),
    true,
    '只调工具、没有文本的轮次不许整条消失'
  );
  assert.equal(
    isPersistableMessage({ role: 'assistant', content: '', thinking: ['想'] }),
    true
  );
  assert.equal(
    isPersistableMessage({ role: 'assistant', content: '', error: { code: 'X' } }),
    true,
    '失败卡也要留，否则重开后看不到 requestId 可追溯'
  );
  assert.equal(
    isPersistableMessage({ role: 'assistant', content: '', steps: [], thinking: [] }),
    false,
    '真空轮次仍然不建行'
  );
  assert.equal(isPersistableMessage({ role: 'user', content: '' }), true, '用户消息不过滤');
});

test('buildPersistMessages enforces a byte budget without ever failing the POST', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    ...liveAssistant(),
    id: 'm' + i,
    content: 'x'.repeat(20000),
  }));
  const built = buildPersistMessages(many, { maxBytes: 512 * 1024 });
  assert.ok(built.bytes <= 512 * 1024, `预算未守住：${built.bytes}`);
  assert.equal(built.truncated, true);
  assert.ok(built.messages.length >= 1, '绝不把整条 transcript 删空');
  for (const m of built.messages) {
    assert.equal(typeof m.content, 'string', '正文永不丢');
    assert.equal(m.content.length > 0, true);
  }
  // 被裁过的消息必须打标，让 UI 说「过程记录已压缩」而不是假装完整。
  assert.ok(built.messages.some((m) => m.processTruncated === true));
  // 没有 undefined 键漏进 JSON。
  assert.equal(JSON.stringify(built.messages).includes('"steps":null'), false);
});

test('buildPersistMessages is a no-op for a small transcript', () => {
  const built = buildPersistMessages([liveAssistant(), { id: 'u', role: 'user', content: 'hi' }]);
  assert.equal(built.truncated, false);
  assert.equal(built.dropped, 0);
  assert.equal(built.messages.length, 2);
  assert.equal(built.messages[0].steps.length, 1);
});

test('buildPersistMessages survives malformed input', () => {
  assert.doesNotThrow(() => buildPersistMessages(null));
  assert.doesNotThrow(() => buildPersistMessages([null, 42, 'x']));
  assert.doesNotThrow(() => buildPersistMessages([{ role: 'assistant', content: 'a', steps: 'nope' }]));
});

// ── 截断必须被说出来（A1/A2） ─────────────────────────────────────────────
// 这一组钉住「过程被砍时用户看得到」。在那之前 stepsTruncated / processTruncated
// 是写入侧单方面打的标，全仓没有一个 .vue 读它们——用户看到的是「看起来完整」
// 的过程，比不存更糟。

test('projectStep writes diff.truncated under the key ToolDiffView actually reads', () => {
  // ToolDiffView.vue:31 是 v-if="diff.truncated"；live 侧 AIChat.vue:2800 也写 truncated。
  // 持久化侧曾写成 rowsTruncated，于是重开路径上「改动过大，仅传输前 N 行」永不显示。
  const src = { role: 'assistant', content: '', steps: [{
    id: 's', tool: 'write_file', status: 'ok',
    diff: { file: 'a.js', truncated: false, rows: Array.from({ length: 500 }, (_, i) => ({ kind: 'add', text: 'l' + i })) },
  }] };
  const out = toPersistedMessage(src);
  assert.equal(out.steps[0].diff.truncated, true, '500 行 > diffRows(40) 必须标 truncated');
  assert.equal(out.steps[0].diff.rows.length, 40);
  // live 侧已标记过的，重放不许把它洗掉
  const already = toPersistedMessage({ role: 'assistant', content: '', steps: [{
    id: 's', tool: 't', status: 'ok', diff: { file: 'a.js', truncated: true, rows: [{ kind: 'add', text: 'x' }] },
  }] });
  assert.equal(already.steps[0].diff.truncated, true);
});

test('describeProcessTruncation: 部分保留时同时报 kept 与 lost', () => {
  const partial = describeProcessTruncation({
    role: 'assistant', processTruncated: true, stepsTruncated: 28,
    steps: [{}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}],
  });
  assert.match(partial, /仅保留 12 步工具调用/);
  assert.match(partial, /另有 28 项过程未保存/);

  const keptOnly = describeProcessTruncation({ role: 'assistant', processTruncated: true, steps: [{}] });
  assert.match(keptOnly, /仅保留 1 步工具调用/);
  assert.equal(keptOnly.includes('未保存'), false);
});

test('describeProcessTruncation: 一步都没保住时按步骤/思考分别报数', () => {
  const steps = describeProcessTruncation({ role: 'assistant', processTruncated: true, stepsTruncated: 40 });
  assert.match(steps, /40 步工具调用未保存/);
  assert.match(steps, /仅保留正文/);

  const think = describeProcessTruncation({ role: 'assistant', processTruncated: true, thinkingTruncated: 7 });
  assert.match(think, /7 段思考未保存/);

  const both = describeProcessTruncation({
    role: 'assistant', processTruncated: true, stepsTruncated: 9, thinkingTruncated: 3,
  });
  assert.match(both, /9 步工具调用、3 段思考未保存/);
});

test('describeProcessTruncation: 非 assistant / 未裁 / 自相矛盾都返回空串', () => {
  assert.equal(describeProcessTruncation({ role: 'user', content: 'hi', processTruncated: true }), '');
  assert.equal(describeProcessTruncation({ role: 'assistant', content: 'hi' }), '');
  assert.equal(describeProcessTruncation({ role: 'assistant', processTruncated: false, steps: [] }), '');
  // 标了 truncated 却没有任何可报告的量 → 不编数字，返回空
  assert.equal(describeProcessTruncation({ role: 'assistant', processTruncated: true }), '');
});

test('describeProcessTruncation: 每个非空文案都带数量（Rule 2 纪律）', () => {
  const copies = [
    describeProcessTruncation({ role: 'assistant', processTruncated: true, stepsTruncated: 28, steps: [{}, {}] }),
    describeProcessTruncation({ role: 'assistant', processTruncated: true, steps: [{}] }),
    describeProcessTruncation({ role: 'assistant', processTruncated: true, stepsTruncated: 40 }),
    describeProcessTruncation({ role: 'assistant', processTruncated: true, thinkingTruncated: 7 }),
  ];
  const bad = copies.filter((s) => !/\d/.test(s));
  assert.deepEqual(bad, [], '文案必须带数量，否则 check-agent-rules 判 no-opaque-status');
});

test('describeProcessTruncation 对畸形输入不抛', () => {
  assert.doesNotThrow(() => describeProcessTruncation(null));
  assert.doesNotThrow(() => describeProcessTruncation(undefined));
  assert.doesNotThrow(() => describeProcessTruncation({}));
  assert.equal(describeProcessTruncation(null), '');
});
