'use strict';

/**
 * 同目录测试（entry-buffer 晋级判据：新代码须有同名同目录测试）。
 * 钉住已提交转录契约：默认一行过程摘要，展开后工具逐条可见且动词同表。
 */

const test = require('node:test');
const assert = require('node:assert');

const hybrid = require('./transcriptLinesHybrid');

const readMsg = {
  role: 'assistant',
  content: '',
  uuid: 'a1',
  timestamp: 1,
  timeline: [
    {
      type: 'tool',
      tool: {
        name: 'Read',
        input: { file_path: 'src/a.js' },
        id: 't1',
        result: { success: true, text: 'ok' },
      },
    },
  ],
};

test('默认折叠为一行过程摘要，展开后工具行以 │ ▸ 开头（Read → 读取）', () => {
  const collapsed = hybrid.buildTranscriptLines([readMsg], { cols: 80 }).join('\n');
  assert.ok(collapsed.includes('▸ 过程 1 步'));
  assert.ok(!collapsed.includes('│ ▸ 读取'));
  const flat = hybrid.buildTranscriptLines([readMsg], { cols: 80, showAll: true }).join('\n');
  assert.ok(flat.includes('│ ▸ 读取'));
  assert.ok(flat.includes('src/a.js'));
  assert.ok(!/^\s*◆ /m.test(flat));
});

test('连续工具展开后逐条可见，不再折成计数头，工具行之间不留空行', () => {
  const twoTools = {
    role: 'assistant',
    content: '',
    uuid: 'a2',
    timestamp: 2,
    timeline: [
      { type: 'tool', tool: readMsg.timeline[0].tool },
      {
        type: 'tool',
        tool: {
          name: 'Grep',
          input: { pattern: 'todo' },
          id: 't2',
          result: { success: true, text: 'ok' },
        },
      },
    ],
  };
  const collapsed = hybrid.buildTranscriptLines([twoTools], { cols: 80 }).join('\n');
  assert.ok(collapsed.includes('▸ 过程 2 步'));
  const lines = hybrid.buildTranscriptLines([twoTools], { cols: 80, showAll: true });
  const flat = lines.join('\n');
  assert.ok(!flat.includes('个工具'));
  assert.ok(flat.includes('│ ▸ 读取'));
  assert.ok(flat.includes('│ ▸ 搜索'));
  const i = lines.findIndex((l) => l.includes('│ ▸ 读取'));
  const j = lines.findIndex((l) => l.includes('│ ▸ 搜索'));
  assert.ok(i >= 0 && j > i);
});
