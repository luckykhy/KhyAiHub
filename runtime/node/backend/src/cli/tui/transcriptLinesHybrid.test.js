'use strict';

/**
 * 同目录测试（entry-buffer 晋级判据：新代码须有同名同目录测试）。
 * 钉住已提交转录的三条契约：字形统一、工具名→中文动词、连续工具逐条可见。
 */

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

describe('transcriptLinesHybrid', () => {
  test('工具行以 │ ▸ 开头，动词与实时区同表（Read → 读取）', () => {
    const flat = hybrid.buildTranscriptLines([readMsg], { cols: 80 }).join('\n');
    expect(flat).toContain('│ ▸ 读取');
    expect(flat).toContain('src/a.js');
    expect(flat).not.toMatch(/^\s*◆ /m);
  });

  test('连续工具逐条可见，不再折成计数头，工具行之间不留空行', () => {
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
    const lines = hybrid.buildTranscriptLines([twoTools], { cols: 80 });
    const flat = lines.join('\n');
    expect(flat).not.toContain('个工具');
    expect(flat).toContain('│ ▸ 读取');
    expect(flat).toContain('│ ▸ 搜索');
    const i = lines.findIndex((l) => l.includes('│ ▸ 读取'));
    expect(lines[i + 1]).toContain('│ ▸ 搜索');
  });
});
