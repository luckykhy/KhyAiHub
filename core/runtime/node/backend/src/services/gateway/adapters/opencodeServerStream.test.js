'use strict';
// Locks the pure pieces of the opencode server/SSE transport.
//
// 事故:本地 OpenCode 通道(`opencode run --format json`)在 v2.4.1 只在文本段**结束**
// 时发一次事件,整轮没有 token 增量 → 「突然冒出一大段,没有任何流式输出」。真 token
// 流只在 opencode 服务端的 `/api/event` SSE 上。本测试锁住该客户端的无 IO 部分:
//   1) 门控 KHY_OPENCODE_SERVER_STREAM 默认开、显式 0/false/off/no 关;
//   2) `provider/model` 解析(model 可含 `/`);
//   3) SSE 逐块解析:跨 chunk 断行、\r\n、注释行、[DONE]、坏 JSON 都不崩;
//   4) Windows shim 解析与 cliToolAdapter 同款(绝对路径/带扩展名透传)——
//      平台相关,仅在 win32 断言。
const test = require('node:test');
const assert = require('node:assert');

const sse = require('./opencodeServerStream');

test('isEnabled: 默认开,仅显式 0/false/off/no 关闭', () => {
  assert.strictEqual(sse.isEnabled({}), true);
  assert.strictEqual(sse.isEnabled({ KHY_OPENCODE_SERVER_STREAM: '1' }), true);
  assert.strictEqual(sse.isEnabled({ KHY_OPENCODE_SERVER_STREAM: 'true' }), true);
  for (const off of ['0', 'false', 'off', 'no', ' OFF ']) {
    assert.strictEqual(sse.isEnabled({ KHY_OPENCODE_SERVER_STREAM: off }), false, off);
  }
});

test('parseModel: provider/model,model 本身可含 /', () => {
  assert.deepStrictEqual(sse.parseModel('opencode/subq-savant-1.4-free'), {
    providerID: 'opencode',
    id: 'subq-savant-1.4-free',
  });
  assert.deepStrictEqual(sse.parseModel('openrouter/z-ai/glm-5.2:free'), {
    providerID: 'openrouter',
    id: 'z-ai/glm-5.2:free',
  });
  assert.strictEqual(sse.parseModel(''), null);
  assert.strictEqual(sse.parseModel(null), null);
  assert.strictEqual(sse.parseModel('no-slash'), null);
  assert.strictEqual(sse.parseModel('/leading'), null);
  assert.strictEqual(sse.parseModel('trailing/'), null);
});

/** 把若干字符串块做成一个 ReadableStream(body of fetch)。 */
function streamOf(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
      }
      controller.close();
    },
  });
}

test('pumpSse: 跨 chunk 断行 / \\r\\n / 注释与 [DONE] / 坏 JSON 均正确处理', async () => {
  const events = [];
  await sse.pumpSse(
    streamOf([
      ': keep-alive\n\n',
      'data: {"type":"session.text.delta","data":{"delta":"你"}}\n',
      '\n',
      'data: {"type":"session.text.delta","data":{"delta":"好"}}\r\n\r\ndata: [DONE]\n\n',
      'data: {broken json}\n\n',
      'data:{"type":"session.execution.succeeded","data":{}}\n\n',
    ]),
    (evt) => events.push(evt)
  );

  const deltas = events
    .filter((e) => e.type === 'session.text.delta')
    .map((e) => e.data.delta);
  assert.deepStrictEqual(deltas, ['你', '好'], 'deltas split across chunks must survive');
  assert.ok(
    events.some((e) => e.type === 'session.execution.succeeded'),
    'terminal event must be delivered'
  );
  assert.ok(
    events.every((e) => e && typeof e === 'object' && typeof e.type === 'string'),
    'bad JSON and [DONE]/comments must never surface as pseudo-events'
  );
});

test('_spawnTarget: Windows 上裸命令经 cmd.exe,绝对路径/带扩展名透传', () => {
  const { cmd, args } = sse._spawnTarget('opencode', ['serve']);
  if (process.platform === 'win32') {
    assert.match(cmd, /cmd(\.exe)?$/i);
    assert.deepStrictEqual(args.slice(-2), ['opencode', 'serve']);
  } else {
    assert.strictEqual(cmd, 'opencode');
    assert.deepStrictEqual(args, ['serve']);
  }
  // 绝对路径 / 带扩展名:任何平台都原样。
  const abs = sse._spawnTarget('C:\\tools\\opencode.exe', ['serve']);
  assert.strictEqual(abs.cmd, 'C:\\tools\\opencode.exe');
  assert.deepStrictEqual(abs.args, ['serve']);
});
