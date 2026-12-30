'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildPreviewSidebarData } = require('./previewSidebarData');

const baseInput = {
  cols: 120,
  sidebarCollapsed: false,
  panelsFilled: true,
  permissionMode: 'default',
  footer: { model: 'deepseek-v4.1-flash', effort: 'medium', contextLimit: 1000000 },
  query: {
    messages: [],
    streaming: {
      timelineItems: [
        { kind: 'thinking', id: 1, text: 'Clarifying the question', state: 'complete', at: 1000, endedAt: 1400 },
        { kind: 'tool', id: 2, name: 'Read', input: { file_path: 'src/a.js' }, status: 'running', startedAt: 1400 },
      ],
      tools: [],
    },
    contextTokens: 14100,
    queueLen: 0,
    processLedger: null,
    turnStartedAt: 1000,
    status: 'tool',
    taskStatus: 'running',
  },
  nowTick: 3400,
  turnDurationMs: 2400,
  notifications: [{ type: 'turn_complete', title: '回合完成', detail: '已用 2.4s' }],
  workDir: 'D:\\Portable\\1-code\\Khyaihub',
  builders: { todos: () => [], mcp: () => [], lsp: () => [], tools: () => [] },
};

test('buildPreviewSidebarData assembles process steps at fixed width', () => {
  const wide = buildPreviewSidebarData(baseInput);
  assert.equal(wide.collapsed, false);
  assert.equal(wide.layout.sidebarW, 30);
  assert.equal(wide.layout.outerWidth, 31);
  assert.equal(wide.layout.contentWidth, 26);
  assert.equal(wide.data.width, 31);
  assert.equal(wide.process.running, true);
  assert.equal(wide.process.statusLabel, '进行中');
  assert.equal(wide.process.steps.length, 2);
  assert.equal(wide.data.totalLines, wide.data.lines.length);
  assert.ok(wide.data.lines.some((l) => l.text.startsWith('过程 2 步')));
  assert.ok(wide.data.lines.some((l) => l.text.includes('通知 1 条')));
  assert.ok(wide.data.lines.some((l) => l.text.startsWith('目录 ')));
  assert.ok(!wide.data.lines.some((l) => l.text.includes('模型')));
  assert.ok(!wide.data.lines.some((l) => l.text.includes('上下文')));
  assert.ok(!wide.data.lines.some((l) => l.text.includes('权限')));

  const narrow = buildPreviewSidebarData({ ...baseInput, cols: 80, sidebarCollapsed: undefined });
  assert.equal(narrow.collapsed, true);
  assert.ok(narrow.summary.includes('过程 2 步'));
  assert.ok(narrow.summary.includes('进行中'));

  const openedAt80 = buildPreviewSidebarData({ ...baseInput, cols: 80, sidebarCollapsed: false });
  assert.equal(openedAt80.collapsed, false);
  assert.equal(openedAt80.layout.sidebarW, 30);
});

test('fixed width does not jitter across demand changes or resize', () => {
  const first = buildPreviewSidebarData(baseInput);
  const prev = { total: first.layout.total, contentW: first.layout.contentW, sidebarW: first.layout.sidebarW };
  const second = buildPreviewSidebarData({
    ...baseInput,
    prevWidthState: prev,
    notifications: [],
    workDir: 'D:\\Portable\\different\\path\\that\\is\\longer',
  });
  assert.equal(second.layout.sidebarW, 30);
  const resized = buildPreviewSidebarData({ ...baseInput, cols: 220, prevWidthState: prev });
  assert.equal(resized.layout.sidebarW, 30);
});
