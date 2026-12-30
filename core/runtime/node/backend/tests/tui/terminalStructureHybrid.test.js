'use strict';

/**
 * 终端结构化（CC 混合文法）第一刀的三条契约：
 *   1. ToolLines 渲染结果去掉圆角卡片边框，头行 ◆ / ✓ / • 统一为 ⏺；
 *   2. 错误字形 ✗ 保留（纯文本投影无法给单个字形上色，✗ 是唯一红信号）；
 *   3. 应用内 Viewport 的已提交投影（transcriptLines）只换行首字形，
 *      roles / folds / zones 三个平行数组长度与顺序不变。
 */

const React = require('react');

const { rewriteElement } = require('../../../../../../terminal/src/cli/tui/ink-components/toolLinesHybrid');
const hybrid = require('../../../../../../terminal/src/cli/tui/transcriptLinesHybrid');

function headBlock(glyph) {
  return React.createElement(
    'box',
    { borderStyle: 'round', borderColor: 'green', paddingX: 1 },
    React.createElement('text', { color: 'green' }, glyph),
    React.createElement('text', { bold: true }, '读取')
  );
}

describe('toolLinesHybrid.rewriteElement', () => {
  test('去边框，◆ / ✓ / • → ▸，✗ 保留', () => {
    const out = rewriteElement([
      headBlock('◆ '),
      headBlock('✓ '),
      headBlock('• '),
      headBlock('✗ '),
    ]);
    expect(out[0].props.borderStyle).toBeUndefined();
    expect(out[0].props.borderColor).toBeUndefined();
    expect(out[0].props.paddingX).toBe(1);
    expect(out[0].props.children[0].props.children).toBe('▸ ');
    expect(out[1].props.children[0].props.children).toBe('▸ ');
    expect(out[2].props.children[0].props.children).toBe('▸ ');
    expect(out[3].props.children[0].props.children).toBe('✗ ');
  });

  test('无变化的树保持原引用', () => {
    const node = React.createElement('text', null, 'hello');
    expect(rewriteElement(node)).toBe(node);
  });
});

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

const errMsg = {
  role: 'assistant',
  content: '',
  uuid: 'a2',
  timestamp: 2,
  timeline: [
    {
      type: 'tool',
      tool: {
        name: 'Bash',
        input: { command: 'false' },
        id: 't2',
        result: { success: false, error: 'EXIT_1' },
      },
    },
  ],
};

describe('transcriptLinesHybrid', () => {
  test('已提交工具行以 ▸ 开头，动词与实时区同表（Read → 读取）', () => {
    const flat = hybrid.buildTranscriptLines([readMsg], { cols: 80 }).join('\n');
    expect(flat).toContain('▸ 读取');
    expect(flat).toContain('src/a.js');
    expect(flat).not.toMatch(/^\s*◆ /m);
    expect(flat).not.toMatch(/^\s*✓ /m);
  });

  test('错误行保留 ✗，原因另起缩进行', () => {
    const lines = hybrid.buildTranscriptLines([errMsg], { cols: 80 });
    const flat = lines.join('\n');
    expect(flat).toContain('✗');
    expect(flat).toContain('执行');
    expect(lines.some((l) => /^\S*\s{2,}EXIT_1/.test(l))).toBe(true);
  });

  test('records 的四个平行数组仍严格同长（分区标签被删除后同步删下标）', () => {
    const b = hybrid.buildTranscriptLineRecords([readMsg], { cols: 80 });
    expect(b.roles.length).toBe(b.lines.length);
    expect(b.folds.length).toBe(b.lines.length);
    expect(b.zones.length).toBe(b.lines.length);
  });

  test('连续多个工具逐条可见，不再折成「⚙ N 个工具」计数头，且工具行之间不留空行', () => {
    const twoTools = {
      role: 'assistant',
      content: '',
      uuid: 'a3',
      timestamp: 3,
      timeline: [
        { type: 'tool', tool: readMsg.timeline[0].tool },
        {
          type: 'tool',
          tool: {
            name: 'Grep',
            input: { pattern: 'todo' },
            id: 't3',
            result: { success: true, text: 'ok' },
          },
        },
      ],
    };
    const lines = hybrid.buildTranscriptLines([twoTools], { cols: 80 });
    const flat = lines.join('\n');
    expect(flat).not.toContain('个工具');
    expect(flat).toContain('▸ 读取');
    expect(flat).toContain('▸ 搜索');
    expect(flat).not.toMatch(/^\s*[◆✓⚙] /m);
    const i = lines.findIndex((l) => l.includes('▸ 读取'));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(lines[i + 1]).toContain('▸ 搜索');
  });
});
