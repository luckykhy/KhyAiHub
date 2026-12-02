'use strict';

/**
 * buildResumedTranscript — unit coverage for the `khy resume <id>` visible-window
 * replay. When a session is resumed, the transcript was already restored into
 * ai._messages at the process level; this PURE helper projects those messages
 * into the <Static> items the Ink TUI renders, so the user actually SEES the
 * previous conversation instead of an empty shell (the reported bug: resume
 * printed "已恢复" then dropped back to the shell prompt with no window).
 *
 * Only user/assistant turns with plain-string content survive — tool-block /
 * system entries don't render cleanly and aren't needed for the visible replay,
 * because the model context already lives in _messages.
 *
 * Runnable under both jest (describe/test/expect) and `node --test` via the tiny
 * shim below, because this checkout ships no jest binary.
 */

const { buildResumedTranscript } = require('../../src/cli/tui/hooks/useQueryBridge');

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

  _test('drops tool-block (array content), system, and blank entries', () => {
    const out = buildResumedTranscript([
      { role: 'system', content: 'you are a helpful assistant' },
      { role: 'user', content: '  ' }, // whitespace-only → dropped
      { role: 'assistant', content: [{ type: 'tool_use', name: 'shellCommand' }] }, // array → dropped
      { role: 'user', content: '真正的问题' }, // kept
      { role: 'tool', content: '[Tool Result] ...' }, // non user/assistant → dropped
    ], 7);
    _expect(out).toEqual([
      { role: 'user', content: '真正的问题', timestamp: 7, restored: true },
    ]);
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
