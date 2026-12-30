'use strict';

/**
 * buildResumedTranscript — `khy resume` 的可见重放。恢复后的对话早已在
 * ai._messages（模型上下文）里；本纯函数把同一份消息投影成 Ink TUI 渲染的
 * transcript items，让用户也看见上一场会话 —— 不只是答复文本，**过程（思考 /
 * 工具调用 / 工具结果 / 回合统计）也要一起还原**（2026-12-06 用户报「过程也需要」）。
 *
 * 过程来源两路，按保真度取：`_timeline`+`_toolCalls`（TUI 回合产物，真实顺序 /
 * 状态 / 耗时）优先；缺失时从 content blocks（text/thinking/tool_use + 配对
 * tool_result）重建。纯文本消息的行为保持不变。
 *
 * Runnable under both jest (describe/test/expect) and `node --test` via the tiny
 * shim below, because this checkout ships no jest binary.
 */

const { buildResumedTranscript } = require('../../../../../../terminal/src/cli/tui/hooks/useQueryBridge');

/* ── jest-or-node:test shim ─────────────────────────────────────────────── */
let _describe = global.describe;
let _test = global.test || global.it;
let _expect = global.expect;
if (typeof _describe !== 'function' || typeof _expect !== 'function') {
  const assert = require('assert');
  const nt = require('node:test');
  _describe = nt.describe;
  _test = nt.test;
  _expect = (actual) => ({
    toBe: (e) => assert.strictEqual(actual, e),
    toEqual: (e) => assert.deepStrictEqual(actual, e),
    toBeNull: () => assert.strictEqual(actual, null),
    toBeTruthy: () => assert.ok(actual),
    toContain: (e) => assert.ok(String(actual).includes(e), `missing ${JSON.stringify(e)} in ${JSON.stringify(actual)}`),
    notToContain: (e) => assert.ok(!String(actual).includes(e), `unexpected ${JSON.stringify(e)} in ${JSON.stringify(actual)}`),
  });
}

_describe('buildResumedTranscript', () => {
  _test('returns [] for a non-array / empty input', () => {
    _expect(buildResumedTranscript(null)).toEqual([]);
    _expect(buildResumedTranscript(undefined)).toEqual([]);
    _expect(buildResumedTranscript([])).toEqual([]);
  });

  _test('keeps user + assistant string turns, stamping a fixed timestamp', () => {
    const out = buildResumedTranscript(
      [
        { role: 'user', content: '清理一下 pip 缓存' },
        { role: 'assistant', content: '已执行 pip cache purge，移除 573 个文件。' },
      ],
      1234,
    );
    _expect(out).toEqual([
      { role: 'user', content: '清理一下 pip 缓存', timestamp: 1234, restored: true },
      { role: 'assistant', content: '已执行 pip cache purge，移除 573 个文件。', timestamp: 1234, restored: true },
    ]);
  });

  _test('drops system / blank / non-chat entries; tool-only assistant survives as process', () => {
    const out = buildResumedTranscript([
      { role: 'system', content: 'you are a helpful assistant' },
      { role: 'user', content: '  ' }, // whitespace-only → dropped
      { role: 'assistant', content: [{ type: 'tool_use', name: 'shellCommand' }] }, // process kept
      { role: 'user', content: '真正的问题' }, // kept
      { role: 'tool', content: '[Tool Result] ...' }, // non user/assistant → dropped
    ], 7);
    _expect(out.length).toBe(2);
    _expect(out[0].role).toBe('assistant');
    _expect(out[0].content).toBe('');
    _expect(out[0].timeline).toEqual([{ type: 'tool', tool: { name: 'shellCommand' } }]);
    _expect(out[1]).toEqual({ role: 'user', content: '真正的问题', timestamp: 7, restored: true });
  });

  // ── 过程还原（2026-12-06「过程也需要」）──────────────────────────────────
  // 老会话只剩 content blocks 时，仍要还原 thinking / tool_use / tool_result。
  _test('content blocks: thinking + text + tool_use + tool_result → 完整过程行', () => {
    const out = buildResumedTranscript(
      [
        { role: 'user', content: '读一下 a.js' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '先读文件' },
            { type: 'text', text: '我先看看。' },
            { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.js' } },
          ],
        },
        // tool_result 载体的 user 消息：只有结构化块 → 不进用户气泡。
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] },
        { role: 'assistant', content: '读完了，没问题。' },
      ],
      42,
    );
    _expect(out.length).toBe(3);
    _expect(out[0]).toEqual({ role: 'user', content: '读一下 a.js', timestamp: 42, restored: true });
    _expect(out[1].content).toBe('我先看看。');
    _expect(out[1].timeline).toEqual([
      { type: 'thinking', text: '先读文件' },
      { type: 'text', text: '我先看看。' },
      {
        type: 'tool',
        tool: {
          name: 'Read',
          input: { path: 'a.js' },
          result: { success: true, output: 'x' },
        },
      },
    ]);
    _expect(out[2].content).toBe('读完了，没问题。');
  });

  _test('persisted _timeline/_toolCalls 优先：真实顺序、状态、耗时都保住', () => {
    const out = buildResumedTranscript(
      [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '开始。' },
            { type: 'tool_use', id: 'x1', name: 'Bash', input: { command: 'ls' } },
          ],
          _timeline: [
            { type: 'text', text: '开始。' },
            { type: 'tools', tools: [{ name: 'Bash', paramsSummary: 'ls', status: 'done' }] },
          ],
          _toolCalls: [{ seq: 1, name: 'Bash', durationMs: 120, status: 'done' }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'x1', content: 'a.txt\nb.txt' }],
        },
      ],
      9,
    );
    _expect(out.length).toBe(1);
    const tl = out[0].timeline;
    _expect(tl[0]).toEqual({ type: 'text', text: '开始。' });
    _expect(tl[1].type).toBe('tool');
    _expect(tl[1].tool.name).toBe('Bash');
    _expect(tl[1].tool.durationMs).toBe(120);
    _expect(tl[1].tool.result.success).toBe(true);
    // 结果正文来自 content blocks（_timeline 只存摘要）。
    _expect(tl[1].tool.result.output).toBe('a.txt\nb.txt');
  });

  _test('_turnStats → 回合统计行随恢复一并回放', () => {
    const out = buildResumedTranscript(
      [
        {
          role: 'assistant',
          content: 'done',
          _turnStats: { elapsedMs: 90000, tokens: 1200, toolCount: 3 },
        },
      ],
      5,
    );
    _expect(out.length).toBe(2);
    _expect(out[1].role).toBe('turn-stats');
    _expect(out[1].content).toContain('3 工具');
    _expect(out[1].restored).toBe(true);
  });

  _test('marks every item restored:true so the renderer can distinguish replay', () => {
    const out = buildResumedTranscript([{ role: 'user', content: 'hi' }], 1);
    _expect(out.length).toBe(1);
    _expect(out[0].restored).toBe(true);
  });

  // ── 2026-11-30 回归：resume 后两样东西不许上屏 ───────────────────────────
  // 实测会话 43ce1f83：① change-watch 判据指令被拼进用户自己的 prompt 一起落盘，
  // resume 原样回放 → 「系统提示词泄露」；② 熔断器强制的禁用工具收尾轮把
  // aiResult.reply 原样入 history，下一轮内嵌的调用按设计被丢 → 会话里留下一条
  // 从未执行的完整 tool_call 纯文本 → 「调用过程丢失」+ 裸露标签。
  // 两样都有既有 SSOT(stripInternalControlText / _stripToolCalls)，只是从没接到
  // resume 回放这条路上。
  _test('strips an internal control directive concatenated into the user prompt', () => {
    const out = buildResumedTranscript(
      [
        {
          role: 'user',
          content:
            '自己和竞品做个对比 [SYSTEM: 我注意到 khy 被改动了,但没有找到可校验的源码改动' +
            '(改动可能全是文档 / 二进制 / 超出校验集),暂时**无法判断对错**。请勿据此认定改动一定正确;' +
            '如有疑虑请人工确认或重跑校验。]',
        },
      ],
      9,
    );
    _expect(out.length).toBe(1);
    _expect(out[0].content).toBe('自己和竞品做个对比');
  });

  _test('drops a message that is nothing but internal control text', () => {
    const out = buildResumedTranscript(
      [
        { role: 'user', content: '[SYSTEM: Tool results above. Continue the task: Remaining iterations: 97]' },
        { role: 'user', content: '真正的问题' },
      ],
      3,
    );
    _expect(out).toEqual([
      { role: 'user', content: '真正的问题', timestamp: 3, restored: true },
    ]);
  });

  _test('strips raw tool-call markup left by the forced tools-free turn', () => {
    // Tag literals are assembled so this file never contains a whole call block
    // (which would itself be a parser fixture).
    const LT = String.fromCharCode(60);
    const GT = String.fromCharCode(62);
    const open = (n, a) => LT + n + (a || '') + GT;
    const shut = (n) => LT + '/' + n + GT;
    const par = (k, v) => open('parameter', '=' + k) + '\n' + v + '\n' + shut('parameter');

    const leaked =
      'Claude Code / OpenCode / Cursor 的官方资料都拿到了，再补 Codex CLI 这一家，然后出对比。' +
      open('tool_call') + '\n' + open('function', '=WebFetch') + '\n' +
      par('prompt', 'Summarize OpenAI Codex CLI.') + '\n' + par('url', 'https://x.dev/cli') + '\n' +
      shut('function') + '\n' + shut('tool_call');

    const out = buildResumedTranscript([{ role: 'assistant', content: leaked }], 5);
    _expect(out.length).toBe(1);
    _expect(out[0].content).notToContain('tool_call');
    _expect(out[0].content).notToContain('function=');
    _expect(out[0].content).notToContain('parameter=');
    // The prose the model DID write survives.
    _expect(out[0].content).toContain('再补 Codex CLI 这一家，然后出对比。');
  });

  _test('leaves ordinary prose byte-identical', () => {
    const prose = '第一行。\n第二行带 [方括号] 和 <尖括号>，但不是控制指令。';
    const out = buildResumedTranscript([{ role: 'user', content: prose }], 1);
    _expect(out[0].content).toBe(prose);
  });
});
