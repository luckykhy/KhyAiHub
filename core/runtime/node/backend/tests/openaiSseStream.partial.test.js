'use strict';

/**
 * openaiSseStream.partial.test.js — regression for the "未返回有效回复 / 半截话"
 * cluster reported from the live deepseek-v4 channel.
 *
 * Three root causes covered:
 *   #1 reasoning-only turn: the parser must ACCUMULATE and RETURN reasoning_content
 *      (previously emitted as a chunk then dropped → empty reply → "未返回有效回复").
 *   #1b clean stream end without finish_reason: after the relay-proxy fix, a clean
 *      end without interruption is NOT forced to 'length' — relay proxies may strip
 *      terminal markers for complete responses. Only ACTIVE interruption (error,
 *      abort, stall) forces truncation.
 *   #2 transient channel interruption: stream errors mid-answer with content already
 *      accumulated → must RESOLVE the partial (interrupted) instead of
 *      rejecting and discarding the work. A genuine abort still rejects.
 */

const { EventEmitter } = require('events');
const { parseOpenAISseStream } = require('../src/services/gateway/adapters/_openaiSseStream');

/**
 * Minimal duplex-ish fake: parseOpenAISseStream only uses .on('data'|'error'|'end')
 * and .destroy(). We emit the scripted events on the next tick so the parser's
 * listeners are already attached.
 */
function fakeStream(script) {
  const ee = new EventEmitter();
  ee.destroy = () => { ee.emit('close'); };
  setImmediate(() => {
    for (const step of script) {
      if (step.data !== undefined) ee.emit('data', Buffer.from(step.data));
      else if (step.error !== undefined) ee.emit('error', step.error);
      else if (step.end) ee.emit('end');
    }
  });
  return ee;
}

function sse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

describe('parseOpenAISseStream — reasoning + interruption salvage', () => {
  test('#1 accumulates reasoning_content and returns it (empty content does not lose the reasoning)', async () => {
    const chunks = [];
    const stream = fakeStream([
      { data: sse({ choices: [{ delta: { reasoning_content: 'let me think ' } }] }) },
      { data: sse({ choices: [{ delta: { reasoning_content: 'about it.' } }] }) },
      { data: 'data: [DONE]\n\n' },
      { end: true },
    ]);

    const result = await parseOpenAISseStream(stream, (c) => chunks.push(c));

    expect(result.content).toBe('');
    expect(result.thinking).toBe('let me think about it.');
    // thinking chunks were still streamed to the UI
    expect(chunks.filter((c) => c.type === 'thinking')).toHaveLength(2);
  });

  test('#1b stream ends cleanly without finish_reason → NOT forced to length (relay proxy may strip terminal markers)', async () => {
    const stream = fakeStream([
      { data: sse({ choices: [{ delta: { content: 'partial answer' } }] }) },
      { end: true },
    ]);

    const result = await parseOpenAISseStream(stream, () => {});

    expect(result.content).toBe('partial answer');
    // Clean end without interruption: relay proxies strip terminal markers for
    // complete responses, so we must NOT force 'length' here.
    expect(result.finishReason).toBeNull();
  });

  test('#1b explicit finish_reason is preserved (no false length override)', async () => {
    const stream = fakeStream([
      { data: sse({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }) },
      { data: 'data: [DONE]\n\n' },
      { end: true },
    ]);

    const result = await parseOpenAISseStream(stream, () => {});

    expect(result.content).toBe('done');
    expect(result.finishReason).toBe('stop');
  });

  test('#2 mid-stream error with accumulated content resolves a salvaged partial (not reject)', async () => {
    const stream = fakeStream([
      { data: sse({ choices: [{ delta: { content: 'half of the ' } }] }) },
      { data: sse({ choices: [{ delta: { content: 'answer' } }] }) },
      { error: new Error('socket hang up') },
    ]);

    const result = await parseOpenAISseStream(stream, () => {});

    expect(result.content).toBe('half of the answer');
    expect(result.interrupted).toBe(true);
    expect(result.finishReason).toBe('interrupted');
    expect(result.interruptError).toMatch(/socket hang up/);
  });

  test('#2 error with zero progress still rejects (nothing to salvage)', async () => {
    const stream = fakeStream([
      { error: new Error('connection refused') },
    ]);

    await expect(parseOpenAISseStream(stream, () => {})).rejects.toThrow(/connection refused/);
  });

  test('#2 explicit abort rejects even if content was streamed', async () => {
    const controller = new AbortController();
    const stream = fakeStream([
      { data: sse({ choices: [{ delta: { content: 'streamed text' } }] }) },
      { error: Object.assign(new Error('Aborted'), { name: 'AbortError' }) },
    ]);

    await expect(
      parseOpenAISseStream(stream, () => {}, { signal: controller.signal })
    ).rejects.toThrow();
  });
});

describe('parseOpenAISseStream — 畸形工具参数诊断（2026-12-08 弱模型工作流死循环修复）', () => {
  const DIAG_TOOL = 'mcp__khy__audit_workflow';

  function toolCallStream(rawArguments) {
    return fakeStream([
      {
        data: sse({
          choices: [
            { delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: DIAG_TOOL, arguments: rawArguments } }] } },
          ],
        }),
      },
      { data: 'data: [DONE]\n\n' },
      { end: true },
    ]);
  }

  test('unrepairable truncated arguments → diagnosis text instead of a broken tool_use', async () => {
    const chunks = [];
    const raw = '{"script":'; // 修不好：键后无值（safeJsonParse 兜底成 {}）
    const result = await parseOpenAISseStream(toolCallStream(raw), (c) => chunks.push(c));

    expect(result.toolUseBlocks).toHaveLength(0);
    expect(result.content).toContain(DIAG_TOOL);
    expect(result.content).toContain('不是合法 JSON');
    expect(result.content).toContain('拆小');
    const textDeltas = chunks.filter((c) => c.type === 'text');
    expect(textDeltas.length).toBeGreaterThan(0);
    expect(textDeltas.at(-1).text).toContain('不要原样重发');
  });

  test('gate KHY_TOOL_ARGS_DIAGNOSIS=off → byte-identical legacy fallback (tool_use with {})', async () => {
    const previous = process.env.KHY_TOOL_ARGS_DIAGNOSIS;
    process.env.KHY_TOOL_ARGS_DIAGNOSIS = 'off';
    try {
      const chunks = [];
      const raw = '{"script":';
      const result = await parseOpenAISseStream(toolCallStream(raw), (c) => chunks.push(c));

      expect(result.toolUseBlocks).toHaveLength(1);
      expect(result.toolUseBlocks[0]).toMatchObject({ type: 'tool_use', name: DIAG_TOOL, input: {} });
      expect(result.content).not.toContain('不是合法 JSON');
      expect(chunks.filter((c) => c.type === 'text')).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.KHY_TOOL_ARGS_DIAGNOSIS;
      else process.env.KHY_TOOL_ARGS_DIAGNOSIS = previous;
    }
  });

  test('valid arguments → tool_use unchanged, no diagnosis noise', async () => {
    const chunks = [];
    const result = await parseOpenAISseStream(
      toolCallStream(JSON.stringify({ script: 'short' })),
      (c) => chunks.push(c)
    );

    expect(result.toolUseBlocks).toHaveLength(1);
    expect(result.toolUseBlocks[0].input).toEqual({ script: 'short' });
    expect(result.content).not.toContain('不是合法 JSON');
  });

  test('tool_use is emitted only after all argument deltas have arrived', async () => {
    const chunks = [];
    const stream = fakeStream([
      { data: sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'PowerShell' } }] } }] }) },
      { data: sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"command":' } }] } }] }) },
      { data: sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Get-Date"}' } }] } }] }) },
      { data: sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) },
      { end: true },
    ]);

    const result = await parseOpenAISseStream(stream, (chunk) => chunks.push(chunk));
    const toolChunks = chunks.filter((chunk) => chunk.type === 'tool_use');

    expect(toolChunks).toHaveLength(1);
    expect(toolChunks[0]).toMatchObject({
      id: 'call_1',
      name: 'PowerShell',
      input: { command: 'Get-Date' },
    });
    expect(result.toolUseBlocks).toEqual(toolChunks);
  });
});
