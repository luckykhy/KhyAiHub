'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { projectCardTranscript } = require('./cardTranscript');
const { cjkWidth } = require('./wrapCjk');

const readMsg = {
  role: 'assistant',
  content: '',
  uuid: 'a1',
  timeline: [
    {
      type: 'thinking',
      text: '读取用户意图：打招呼\n\n判断无需调用工具\n\n组织回复（中文、简短）',
      durationMs: 3200,
    },
    {
      type: 'tool',
      tool: {
        name: 'Read',
        input: { file_path: 'src/a.js' },
        id: 't1',
        result: { success: true, text: 'ok', lines: 340 },
        durationMs: 200,
      },
    },
    { type: 'text', text: '你好，有什么可以帮你？' },
  ],
};

test('assistant message projects ThinkCard → tool cards → blank line → plain answer', () => {
  const rec = projectCardTranscript([readMsg], { cols: 80 });
  const flat = rec.lines.join('\n');
  assert.ok(flat.includes('╭ 思考 · 3 步 · 3.2s · 已完成'));
  assert.ok(flat.includes('[Tab 展开] [o 只显摘要]'));
  assert.ok(flat.includes('1. 读取用户意图：打招呼'));
  assert.ok(flat.includes('2. 判断无需调用工具'));
  assert.ok(flat.includes('│ ▸ 读取 src/a.js'));
  assert.ok(flat.includes('你好，有什么可以帮你？'));
  const toolIdx = rec.lines.findIndex((l) => l.includes('│ ▸ 读取'));
  const ansIdx = rec.lines.findIndex((l) => l.includes('你好，有什么可以帮你？'));
  assert.ok(ansIdx > toolIdx);
  assert.ok(rec.lines.slice(toolIdx, ansIdx).includes(''));
  // parallel arrays stay same length
  assert.equal(rec.roles.length, rec.lines.length);
  assert.equal(rec.folds.length, rec.lines.length);
  assert.equal(rec.zones.length, rec.lines.length);
  for (const ln of rec.lines) assert.ok(cjkWidth(ln) <= 80, `too wide: ${JSON.stringify(ln)}`);
});

test('no-thinking model shows the honest line; permission/decision become system cards', () => {
  const msgs = [
    { role: 'assistant', content: '普通回复', uuid: 'a2', timeline: [{ type: 'text', text: '普通回复' }] },
    {
      role: 'notice',
      uuid: 'n1',
      content: { gateway: true, content: '本轮过程 · 2 步', detail: '本轮过程 · 2 步\n[12:00:00] [init] step 1' },
    },
    { role: 'decision', uuid: 'd1', decision: 'allow', tool: 'bash', argSummary: 'ls' },
  ];
  const rec = projectCardTranscript(msgs, { cols: 80 });
  const flat = rec.lines.join('\n');
  assert.ok(flat.includes('该模型不输出思考链'));
  assert.ok(!flat.includes('本轮过程 · 2 步'), 'process notice card merged into ThinkCard');
  assert.ok(flat.includes('过程 2 步'));
  assert.ok(flat.includes('已批准'));
});

test('YOLO startup log is lifted out of answer text into a gray system card', () => {
  const msg = {
    role: 'assistant',
    uuid: 'a3',
    content: '[YOLO MODE] cmdc started…\n真正的回答',
    timeline: [{ type: 'text', text: '[YOLO MODE] cmdc started…\n真正的回答' }],
  };
  const rec = projectCardTranscript([msg], { cols: 80 });
  const flat = rec.lines.join('\n');
  assert.ok(flat.includes('│ 启动 · yolo 模式已开启'));
  assert.ok(!flat.includes('[YOLO MODE]'));
  assert.ok(flat.includes('真正的回答'));
});

test('live permission request card has y/n/a hint', () => {
  const { buildPermissionCardText } = require('./systemEvents');
  const card = buildPermissionCardText({
    request: { tool_name: 'external_delegation', input: { adapterName: 'CommandCode' } },
  });
  assert.equal(card.text, '⚠ 需要授权 · external_delegation → CommandCode');
  assert.ok(card.hint.includes('y 允许'));
});

test('message.reasoning alone feeds ThinkCard; tokens-only shows unreturned line', () => {
  const fromReasoning = projectCardTranscript(
    [
      {
        role: 'assistant',
        uuid: 'r1',
        content: '4',
        reasoning: '先识别是加法\n\n再心算得出 4',
      },
    ],
    { cols: 80 }
  );
  const flat1 = fromReasoning.lines.join('\n');
  assert.ok(flat1.includes('╭ 思考 · 2 步'));
  assert.ok(flat1.includes('1. 先识别是加法'));
  assert.ok(!flat1.includes('该模型不输出思考链'));

  const tokensOnly = projectCardTranscript(
    [
      {
        role: 'assistant',
        uuid: 'r2',
        content: '4',
        timeline: [{ type: 'text', text: '4' }],
        reasoningTokens: 25,
        reasoningUnreturned: true,
      },
    ],
    { cols: 80 }
  );
  const flat2 = tokensOnly.lines.join('\n');
  assert.ok(flat2.includes('思考 25 tokens（内容未返回）'));
  assert.ok(!flat2.includes('该模型不输出思考链'));
});
