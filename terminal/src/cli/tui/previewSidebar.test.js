'use strict';

const test = require('node:test');
const assert = require('node:assert');

const sb = require('./previewSidebar');
const { cjkWidth } = require('./wrapCjk');

const sample = {
  process: {
    steps: [
      { index: 1, type: 'Clarifying', title: 'Clarifying the question', durationMs: 400, running: false, status: 'done' },
      { index: 2, type: 'Thinking', title: 'Evaluating the repository state and planning the next edits', durationMs: 6000, running: true, status: 'running' },
      { index: 3, type: 'Tool', title: '读取 src/a.js', durationMs: 1200, running: false, status: 'done' },
    ],
    running: true,
    statusLabel: '进行中',
    totalMs: 7600,
  },
  notifications: [
    { type: 'turn_complete', title: '回合完成', detail: '已用 3.2s' },
    { type: 'residency', title: '资源', detail: '已统计本会话进程（pid 13156，运行 12.1s）' },
  ],
  workDir: 'D:\\Portable\\1-code\\Khyaihub\\very\\deep\\path\\Portable',
  totalCols: 160,
  now: 0,
};

test('resolveSidebarLayout: fixed 30 cols, fixed collapse narrow defaults', () => {
  assert.equal(sb.resolveSidebarLayout(80).collapsed, true);
  assert.equal(sb.resolveSidebarLayout(120).collapsed, false);
  assert.equal(sb.resolveSidebarLayout(220).sidebarW, 30);
  assert.equal(sb.resolveSidebarLayout(220).outerWidth, 31);
  assert.equal(sb.resolveSidebarLayout(220).maxW, 32);
  const opened80 = sb.resolveSidebarLayout(80, 40, { userCollapsed: false });
  assert.equal(opened80.collapsed, false);
  assert.equal(opened80.sidebarW, 30);
  assert.equal(opened80.outerWidth, 31);
  // very narrow: force collapsed even when explicitly opened
  assert.equal(sb.resolveSidebarLayout(60, 40, { userCollapsed: false }).collapsed, true);
  assert.equal(sb.resolveSidebarLayout(160, 35).contentWidth, 26);
});

test('stabilizeSidebarLayout keeps fixed width across demand changes', () => {
  const a = sb.stabilizeSidebarLayout(null, 160, 35, {});
  assert.equal(a.recomputed, true);
  assert.equal(a.sidebarW, 30);
  const prev = { total: 160, contentW: a.contentW, sidebarW: a.sidebarW };
  const b = sb.stabilizeSidebarLayout(prev, 160, 40, {});
  assert.equal(b.recomputed, false);
  assert.equal(b.sidebarW, 30);
  const c = sb.stabilizeSidebarLayout(prev, 220, 40, {});
  assert.equal(c.recomputed, true);
  assert.equal(c.sidebarW, 30);
});

test('measureSidebarDemand counts clipped rows, string-width + 4 padding', () => {
  const d = sb.measureSidebarDemand(sample, 160);
  assert.ok(d.contentW >= 4);
  assert.equal(d.contentW, d.maxLineWidth + 4);
});

test('buildPreviewSidebarLines aggregates stages, never re-lists step details', () => {
  const rec = sb.buildPreviewSidebarLines(sample);
  const texts = rec.lines.map((l) => l.text);
  const flat = texts.join('\n');
  assert.ok(texts[0].startsWith('过程 3 步'));
  assert.ok(texts[0].includes('进行中'));
  assert.ok(texts[0].includes('7.6s'));
  // 阶段聚合：每阶段一行，带状态/计数/耗时
  assert.ok(texts.some((l) => l.includes('Clarifying') && l.includes('0.4s')));
  assert.ok(texts.some((l) => l.includes('Thinking') && l.includes('6.0s')));
  assert.ok(texts.some((l) => l.includes('Tool') && l.includes('1.2s')));
  // 不再逐字复述主视图的步骤标题与编号
  assert.ok(!flat.includes('1. Clarifying'));
  assert.ok(!flat.includes('Clarifying the question'));
  assert.ok(!flat.includes('读取 src/a.js'));
  assert.ok(flat.includes('通知 1 条'));
  assert.ok(texts.some((l) => l.startsWith('目录 ')));
  assert.ok(flat.includes('Portable'));
  assert.ok(!flat.includes('模型'));
  assert.ok(!flat.includes('上下文'));
  assert.ok(!flat.includes('权限'));
  assert.ok(!flat.includes('已统计本会话进程'));
  assert.equal(rec.layout.sidebarW, 30);
  assert.equal(rec.layout.outerWidth, 31);
  assert.equal(rec.layout.contentWidth, 26);
  assert.equal(rec.headerLineCount, 1);
  assert.equal(rec.lines[0].section, 'process-header');
  assert.equal(rec.footerLineCount, 3);
  assert.equal(rec.stepLineCount, 3);
  assert.equal(rec.stepLineCount + rec.headerLineCount, rec.processLineCount);
  for (const ln of rec.lines) assert.ok(cjkWidth(ln.text) <= 26, `${JSON.stringify(ln.text)} > 26`);
  const current = rec.lines.find((l) => l.text.includes('Thinking'));
  assert.equal(current.bold, true);
  assert.equal(current.color, '#58a6ff');
  const done = rec.lines.find((l) => l.text.includes('Tool'));
  assert.equal(done.dim, true);
});

test('stage rows never emit long step titles as body lines', () => {
  const rec = sb.buildPreviewSidebarLines({
    ...sample,
    process: {
      ...sample.process,
      steps: [
        {
          index: 1,
          type: 'Thinking',
          title: 'This is a deliberately long step title '.repeat(12),
          durationMs: 1000,
          running: false,
        },
      ],
      running: false,
      statusLabel: '已完成',
      totalMs: 1000,
    },
  });
  const stage = rec.lines.find((l) => l.text.includes('Thinking'));
  assert.ok(stage);
  assert.ok(stage.text.includes('1.0s'));
  assert.ok(!rec.lines.some((l) => l.text.startsWith('  ')));
  for (const ln of rec.lines) assert.ok(cjkWidth(ln.text) <= 26);
});

test('summary is one line for collapsed sidebar with process info only', () => {
  const s = sb.buildSidebarSummary(sample, 80);
  assert.ok(s.includes('过程 3 步'));
  assert.ok(s.includes('进行中 7.6s'));
  assert.ok(s.includes('通知 1 条'));
  assert.ok(!s.includes('模型'));
  assert.ok(!s.includes('上下文'));
  assert.ok(!s.includes('权限'));
  assert.ok(cjkWidth(s) <= 80);
});
