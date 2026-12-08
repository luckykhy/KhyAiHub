'use strict';
// Locks the NDJSON streaming bridge for OpenCode (`opencode run --format json`).
//
// 事故:会话 467b14db 的 khy 回合里,OpenCode 走的是 invokeToolAsync(非流式):
// 子进程退出前没有任何 token 到达 REPL,用户只看得到「突然冒出一大段,没有任何
// 流式输出」。本测试用真子进程逐行吐 NDJSON,锁住:
//   1) text 事件按增量转发为 onChunk({type:'text'}),且在进程退出前就已到达;
//   2) reasoning 事件桥成 thinking;
//   3) tool_use 事件桥成 tool_use + tool_result;
//   4) 最终 content 是增量拼接结果(去首尾空白),与既有成功契约一致;
//   5) error 事件让调用以错误结束(不静默当成成功答复)。
const test = require('node:test');
const assert = require('node:assert');
const {
  __test__: { invokeNdjsonStreamingTool },
} = require('../../src/services/gateway/adapters/cliToolAdapter');

/** 造一个「cmd 就是当前 node」的假工具,脚本由 buildArgs 注入。 */
function fakeTool(script) {
  return {
    name: 'OpenCode',
    cmd: process.execPath,
    useStdin: true,
    ndjsonStream: true,
    buildArgs: () => ['-e', script],
  };
}

test('text/reasoning/tool 事件按增量转发,且首段文本在进程退出前到达', async () => {
  const script = `
    const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    out({ type: 'step_start', part: {} });
    out({ type: 'text', part: { id: 'p1', text: '你' } });
    setTimeout(() => {
      out({ type: 'text', part: { id: 'p1', text: '好' } });
      out({ type: 'reasoning', part: { id: 'r1', text: '想一想' } });
      out({
        type: 'tool_use',
        part: {
          id: 't1',
          tool: 'Read',
          state: { status: 'completed', input: { file: 'a.js' }, output: 'ok' },
        },
      });
      out({ type: 'text', part: { id: 'p2', text: '！' } });
      out({ type: 'step_finish', part: {} });
    }, 400);
  `;

  const chunks = [];
  let firstTextAt = 0;
  const content = await invokeNdjsonStreamingTool(fakeTool(script), 'hi', (chunk) => {
    if (chunk.type === 'text' && !firstTextAt) {
      firstTextAt = Date.now();
    }
    chunks.push(chunk);
  });
  const resolvedAt = Date.now();

  assert.strictEqual(content, '你好！');
  const text = chunks
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('');
  assert.strictEqual(text, '你好！', 'text deltas must be forwarded verbatim');
  assert.deepStrictEqual(
    chunks.filter((c) => c.type === 'thinking').map((c) => c.text),
    ['想一想'],
    'reasoning parts bridge to thinking'
  );
  const toolUse = chunks.find((c) => c.type === 'tool_use');
  assert.ok(toolUse && toolUse.tool === 'Read', 'tool_use part carries the tool name');
  const toolResult = chunks.find((c) => c.type === 'tool_result');
  assert.ok(toolResult && toolResult.success === true && toolResult.content === 'ok');

  // 真流式:首段文本必须在子进程退出(400ms 后)之前到达,而不是一次性在结尾。
  assert.ok(firstTextAt > 0, 'first text chunk must arrive');
  assert.ok(
    firstTextAt < resolvedAt - 250,
    'first text chunk must precede the delayed tail (live streaming, not one final block)'
  );
});

test('error 事件 → 以错误结束,绝不把错误当成功答复', async () => {
  const script = `
    const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    out({ type: 'error', error: { type: 'unknown', message: 'FreeUsageLimitError: quota' } });
  `;
  await assert.rejects(
    () => invokeNdjsonStreamingTool(fakeTool(script), 'hi', () => {}),
    /FreeUsageLimitError/
  );
});

test('非 JSON 噪音行被忽略,不污染答复正文', async () => {
  const script = `
    process.stdout.write('WARN some log line\\n');
    process.stdout.write(JSON.stringify({ type: 'text', part: { id: 'p1', text: 'ok' } }) + '\\n');
  `;
  const content = await invokeNdjsonStreamingTool(fakeTool(script), 'hi', () => {});
  assert.strictEqual(content, 'ok');
});
