'use strict';

/**
 * transcriptLines 内联工具分组（T-045，门控 KHY_TUI_INLINE_TOOL_GROUPS 默认开）。
 *
 * 三条被钉住的契约：
 *   1. 单条 {type:'tool'} 时间线条目（直播 tlPushTool 的产物）不再从内联投影里消失
 *      —— 改前 _timelineLines 只认 text/thinking/tools，单条条目整段被丢，回合结束
 *      后工具行消失（缺口 A，探针 repro-before.txt 实证）。
 *   2. 同一回合连续工具 >1 → 一个分组头，折叠态只放失败步骤出列（红线：坏消息不许
 *      折进计数）；展开（showAll/Ctrl+O）逐条平铺。
 *   3. 门控关 → 逐字节回退改前平铺形态（含单条条目被丢的今日行为）。
 *
 * 纯函数投影，不需 ink。
 */

const { buildTranscriptLineRecords, inlineGroupsEnabled } = require('../../../../../../terminal/src/cli/tui/transcriptLines');

const GATE = 'KHY_TUI_INLINE_TOOL_GROUPS';

function render(messages, opts = {}) {
  return buildTranscriptLineRecords(messages, {
    cols: 80,
    showAll: false,
    renderMarkdown: (t) => String(t),
    ...opts,
  });
}

const assistantWithTools = (tools, extra = {}) => ({
  role: 'assistant',
  content: '我先看看再改。',
  uuid: 'a1',
  timestamp: 2,
  timeline: [
    { type: 'text', text: '我先看看再改。' },
    ...tools.map((tool) => ({ type: 'tool', tool })),
  ],
  ...extra,
});

const T_READ = { name: 'Read', input: { file_path: 'src/a.js' }, id: 't1', result: { success: true, text: 'ok' } };
const T_GREP = { name: 'Grep', input: { pattern: 'todo' }, id: 't2', result: { success: true, text: 'ok' } };
const T_BASH = { name: 'Bash', input: { command: 'npm test' }, id: 't3', result: { success: false, error: 'EXIT_1 failed' } };

describe('inlineGroupsEnabled 门控判定', () => {
  test('默认开;0/false/off/no 关', () => {
    expect(inlineGroupsEnabled({})).toBe(true);
    expect(inlineGroupsEnabled({ [GATE]: '' })).toBe(true);
    for (const v of ['0', 'false', 'off', 'no', 'OFF', ' False ']) {
      expect(inlineGroupsEnabled({ [GATE]: v })).toBe(false);
    }
  });
});

describe('分组头(门开)', () => {
  test('连续 3 工具 → 一个分组头,失败步骤折叠后仍可见,成功步骤折叠进计数', () => {
    const { lines, roles, folds } = render([assistantWithTools([T_READ, T_GREP, T_BASH])]);
    const flat = lines.join('\n');
    expect(flat).toContain('⚙ 3 个工具 · ✓2 ✗1 (Ctrl+O 展开)');
    expect(flat).toContain('EXIT_1 failed'); // 红线:失败原因始终可见
    expect(flat).not.toContain('src/a.js'); // 成功步骤的参数折叠进 ✓ 计数
    expect(flat).toContain('我先看看再改。'); // 答复正文在前
    // 平行数组不变式恒成立
    expect(roles.length).toBe(lines.length);
    expect(folds.length).toBe(lines.length);
  });

  test('全成功 → 「全部完成 · 总耗时」;耗时只在真实携带时给', () => {
    const tools = [
      { name: 'Read', input: { file_path: 'src/a.js' }, id: 't1', result: { success: true, text: 'ok', durationMs: 300 } },
      { name: 'Read', input: { file_path: 'src/c.js' }, id: 't2', result: { success: true, text: 'ok', durationMs: 500 } },
    ];
    const { lines } = render([assistantWithTools(tools)]);
    expect(lines.join('\n')).toContain('⚙ 2 个工具 · 全部完成 · 总耗时 0.8s (Ctrl+O 展开)');
  });

  test('无耗时数据 → 省略耗时段(不编数)', () => {
    const { lines } = render([assistantWithTools([T_READ, T_GREP])]);
    const head = lines.find((l) => l.includes('⚙'));
    expect(head).not.toContain('总耗时');
  });

  test('showAll(Ctrl+O)展开 → 逐条平铺、头行去提示', () => {
    const { lines } = render([assistantWithTools([T_READ, T_GREP, T_BASH])], { showAll: true });
    const flat = lines.join('\n');
    expect(flat).toContain('⚙ 3 个工具 · ✓2 ✗1');
    expect(flat).not.toContain('Ctrl+O 展开');
    expect(flat).toContain('src/a.js'); // 成功步骤参数展开可见
    expect(flat).toContain('todo');
  });

  test('单工具回合不套壳:保持既有单行形态(与 ProcessGroup 单步裁决一致)', () => {
    const { lines } = render([assistantWithTools([T_READ])]);
    const flat = lines.join('\n');
    expect(flat).not.toContain('⚙');
    expect(flat).toContain('Read');
    expect(flat).toContain('src/a.js');
  });
});

describe('缺口 A:单条 {type:"tool"} 条目不再消失', () => {
  test('只有工具没有正文的回合,内联区工具行在', () => {
    const { lines } = render([
      {
        role: 'assistant',
        content: '',
        uuid: 'a2',
        timestamp: 5,
        timeline: [{ type: 'tool', tool: { name: 'Write', input: { file_path: 'src/b.js' }, id: 't4', result: { success: true, text: 'ok' } } }],
      },
    ]);
    expect(lines.join('\n')).toContain('Write');
  });
});

describe('门控关 → 逐字节回退改前平铺形态', () => {
  test('单条 tool 条目按今日行为丢弃;持久化分组形态(tools)逐条平铺、无分组头', () => {
    const env = { [GATE]: '0' };
    const single = render([{ role: 'assistant', content: '', uuid: 'a2', timestamp: 5, timeline: [{ type: 'tool', tool: T_READ }] }], { env });
    expect(single.lines).toEqual([]); // 改前行为:不认单条条目,整段丢失
    // 持久化/恢复形态:改前历史提交的就是 tools 分组段
    const flat = render([
      {
        role: 'assistant',
        content: '我先看看再改。',
        uuid: 'a1',
        timestamp: 2,
        timeline: [{ type: 'text', text: '我先看看再改。' }, { type: 'tools', tools: [T_READ, T_GREP, T_BASH] }],
      },
    ], { env });
    const joined = flat.lines.join('\n');
    expect(joined).not.toContain('⚙'); // 无分组头
    expect(joined).toContain('src/a.js'); // 逐条平铺
    expect(joined).toContain('todo');
    expect(joined).toContain('npm test');
    expect(flat.roles.length).toBe(flat.lines.length);
    expect(flat.folds.length).toBe(flat.lines.length);
  });
});

describe('thinking/text 逐段合并(groupTimeline 语义进内联)', () => {
  test('同段多条 thinking 合并成一个折叠块(一条摘要)', () => {
    const { lines } = render([
      {
        role: 'assistant',
        content: '答案正文。',
        uuid: 'a3',
        timestamp: 6,
        timeline: [
          { type: 'thinking', text: '先分析', durationMs: 1000 },
          { type: 'text', text: '中间插播' },
          { type: 'thinking', text: '再核对', durationMs: 2000 },
          { type: 'text', text: '答案正文。' },
        ],
      },
    ]);
    const joined = lines.join('\n');
    expect(joined).toContain('思考'); // 折叠摘要行
    // T-045 主动线分区:live 区多了一行 dim 标签「── 思考 ──」,按**摘要行口径**
    // (「… · N 字」)数块数,不把标签行数进去。
    expect((joined.match(/· \d+ 字/g) || []).length).toBe(1); // 只一个块
    expect(joined).toContain('答案正文。');
    // 字数 = 两段合计(取摘要行,不是分区标签行)
    const summary = lines.find((l) => /· \d+ 字/.test(l));
    expect(summary).toContain('6'); // 3 + 3 字
  });
});
