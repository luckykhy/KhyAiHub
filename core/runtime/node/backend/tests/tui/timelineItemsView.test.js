'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const view = require(path.join(__dirname, '..', '..', 'src', 'cli', 'tui', 'timelineItemsView'));

test('TUI timeline rows keep order, styles and evaluation mark', () => {
  const items = [
    { id: 1, kind: 'thinking', state: 'complete', text: '第一行\n第二行\n第三行\n第四行' },
    { id: 2, kind: 'narration', state: 'complete', text: '首轮结果不够，换关键词再搜。', evaluation: true },
    {
      id: 3,
      kind: 'tool',
      name: 'web_search',
      input: { query: '2026 考研408 大纲' },
      status: 'success',
      result: '{"results":[{"url":"https://example.com/a"}]}',
      elapsedMs: 1200,
    },
    { id: 4, kind: 'answer', state: 'complete', text: '第一段' },
    { id: 5, kind: 'answer', state: 'complete', text: '第二段' },
  ];
  const { rows } = view.buildTimelineRows(items, { cols: 100, expanded: false, renderMarkdown: (t) => t });
  const text = rows.map((r) => r.text).join('\n');
  // 同一轮思考折叠成单个摘要行，明细不默认铺开
  assert.match(text, /💭 思考 · 12 字（Enter\/点击 展开）/);
  assert.doesNotMatch(text, /│ 第三行/);
  assert.doesNotMatch(text, /展开全部/);
  const thinkRow = rows.find((r) => r.mark && r.mark.kind === 'thinking' && r.mark.body === false);
  assert.ok(thinkRow);
  const expandedRows = view.buildTimelineRows(items, {
    cols: 100,
    expanded: false,
    expandedThinking: new Set([thinkRow.mark.key]),
    renderMarkdown: (t) => t,
  }).rows;
  const expandedText = expandedRows.map((r) => r.text).join('\n');
  assert.match(expandedText, /│ 第三行/);
  assert.match(text, /◌ 首轮结果不够/);
  assert.match(text, /▸ search 2026 考研408 大纲\s+✓ 完成 1\.2s · 1 条结果\s+\[Enter\/点击 展开\]/);
  assert.match(text, /第一段\n\n第二段/);
  assert.match(text, /来源:\n\s+- https:\/\/example\.com\/a/);
  const toolRow = rows.find((r) => r.tone === 'tool-ok');
  assert.ok(toolRow);
  assert.equal(rows.filter((r) => r.tone === 'evaluation').length > 0, true);
  assert.equal(rows.filter((r) => r.tone === 'answer').length, 2);
});

test('TUI timeline renders write/edit/delete tool rows with path and result summary', () => {
  const items = [
    { id: 1, kind: 'tool', name: 'Write', toolKind: 'write', input: { file_path: '/tmp/note.md', content: 'a\nb\nc' }, status: 'success', result: '已写入 3 行', elapsedMs: 10 },
    { id: 2, kind: 'tool', name: 'Edit', toolKind: 'edit', input: { file_path: '/tmp/note.md' }, status: 'success', result: '已修改' },
    { id: 3, kind: 'tool', name: 'Bash', toolKind: 'delete', input: { command: 'rm -f /tmp/note.md' }, status: 'success', result: '{"success":true,"deleted":true}' },
  ];
  const { rows } = view.buildTimelineRows(items, { cols: 100, expanded: false });
  const text = rows.map((r) => r.text).join('\n');
  assert.match(text, /▸ write \/tmp\/note\.md \(3 行\)\s+✓ 完成 0\.0s · 已写入 3 行/);
  assert.match(text, /▸ edit \/tmp\/note\.md\s+✓ 完成 · 已修改/);
  assert.match(text, /▸ delete rm -f \/tmp\/note\.md\s+✓ 完成 · 已删除/);
  assert.equal(rows.filter((r) => r.tone === 'tool-ok').length, 3);
});

test('TUI expanded tool card renders structured result list, input JSON and diff', () => {
  const items = [
    {
      id: 1,
      kind: 'tool',
      name: 'web_search',
      input: { query: '408 大纲', limit: 3 },
      status: 'success',
      result: '{"results":[{"title":"408 大纲","url":"https://example.com/a"}],"total":1}',
      structuredResult: { query: '408 大纲', results: [{ title: '408 大纲', url: 'https://example.com/a' }], total: 1 },
    },
    {
      id: 2,
      kind: 'tool',
      name: 'Edit',
      toolKind: 'edit',
      input: { file_path: '/tmp/note.md', old_string: 'a', new_string: 'b' },
      status: 'success',
      result: '已修改',
      artifacts: [{ kind: 'file', action: 'edit', path: '/tmp/note.md', lines: 3, added: 1, removed: 1 }],
      diff: { filePath: '/tmp/note.md', added: 1, removed: 1, rows: [{ kind: 'del', num: 1, text: 'a' }, { kind: 'add', numNew: 1, text: 'b' }] },
    },
  ];
  const { rows } = view.buildTimelineRows(items, { cols: 100, expanded: true });
  const text = rows.map((r) => r.text).join('\n');
  assert.match(text, /输入（结构化 JSON）:/);
  assert.match(text, /"query": "408 大纲"/);
  assert.match(text, /结果: 共 1 条/);
  assert.match(text, /查询: 408 大纲/);
  assert.match(text, /1\. 408 大纲 — https:\/\/example\.com\/a/);  assert.match(text, /产物\[1\]: 编辑 \/tmp\/note\.md \(\+1 -1 3 行\)/);
  assert.match(text, /变更 · \/tmp\/note\.md \(\+1 -1\):/);
  assert.match(text, /\│ -\s+1 a/);
  assert.match(text, /\│ \+\s+1 b/);
});

test('TUI collapsed tool card shows artifact and result preview without expanding', () => {
  const items = [
    {
      id: 1,
      kind: 'tool',
      name: 'Write',
      toolKind: 'write',
      input: { file_path: '/tmp/note.md', content: 'a\nb' },
      status: 'success',
      result: '已写入 2 行',
      artifacts: [{ kind: 'file', action: 'write', path: '/tmp/note.md', lines: 2 }],
    },
  ];
  const { rows } = view.buildTimelineRows(items, { cols: 100, expanded: false });
  const text = rows.map((r) => r.text).join('\n');
  assert.match(text, /产物\[1\]: 写入 \/tmp\/note\.md \(2 行\)/);
  assert.match(text, /已写入 2 行/);
  assert.match(text, /╭─ 工具卡片 · write/);
  assert.match(text, /╰─/);
});

test('TUI collapsed result preview shows search snippet and metadata details', () => {
  const items = [
    {
      id: 1,
      kind: 'tool',
      name: 'web_search',
      status: 'success',
      result: '{}',
      structuredResult: {
        query: '2026 考研408 大纲',
        engine: 'bing',
        total: 2,
        results: [
          { title: '408 大纲完整版', url: 'https://example.com/a', snippet: '数据结构/计组/OS/计网 最新大纲', source: 'example', publishedAt: '2026-12-01' },
          { title: '408 备考规划', url: 'https://example.com/b', snippet: '三轮复习安排' },
        ],
      },
    },
  ];
  const { rows } = view.buildTimelineRows(items, { cols: 100, expanded: false });
  const text = rows.map((r) => r.text).join('\n');
  assert.match(text, /结果: 共 2 条 · 查询: 2026 考研408 大纲 · 引擎: bing/);
  assert.match(text, /1\. 408 大纲完整版 — https:\/\/example\.com\/a/);
  assert.match(text, /摘要: 数据结构\/计组\/OS\/计网 最新大纲/);
  assert.match(text, /来源: example/);
  assert.match(text, /时间: 2026-12-01/);
  assert.match(text, /2\. 408 备考规划 — https:\/\/example\.com\/b/);
  assert.match(text, /摘要: 三轮复习安排/);
});

test('TUI timeline renders a mid-turn interjection in arrival order', () => {
  const items = [
    { id: 1, kind: 'tool', name: 'web_search', input: { query: '408' }, status: 'success', result: 'ok' },
    { id: 2, kind: 'interjection', text: '改用表格回答', state: 'complete' },
    { id: 3, kind: 'answer', text: '已改为表格。', state: 'complete' },
  ];
  const { rows } = view.buildTimelineRows(items, { cols: 80, expanded: false });
  const text = rows.map((r) => r.text).join('\n');
  assert.match(text, /你中途插话:/);
  assert.match(text, /› 改用表格回答/);
  assert.ok(text.indexOf('工具卡片') < text.indexOf('你中途插话:'));
  assert.ok(text.indexOf('你中途插话:') < text.indexOf('已改为表格。'));
});

test('TUI timeline rows show running/error tool states and sources dedupe', () => {
  const items = [
    { id: 1, kind: 'tool', name: 'webFetch', input: { url: 'https://example.com/x' }, startedAt: 1000, status: 'running' },
    { id: 2, kind: 'tool', name: 'webFetch', input: { url: 'https://example.com/y' }, status: 'error', error: 'timeout', elapsedMs: 30500 },
  ];
  const { rows } = view.buildTimelineRows(items, { cols: 80, expanded: false, now: 3500 });
  const lines = rows.map((r) => r.text);
  const okLine = lines.find((l) => l.includes('▸ fetch https://example.com/x'));
  const errLine = lines.find((l) => l.includes('▸ fetch https://example.com/y'));
  assert.match(okLine, /… 运行中 2\.5s/);
  assert.match(errLine, /✗ 失败 30\.5s/);
  assert.equal(rows.filter((r) => r.tone === 'tool-border').length, 4);
  assert.equal(rows.some((r) => r.tone === 'tool-err'), true);
});
