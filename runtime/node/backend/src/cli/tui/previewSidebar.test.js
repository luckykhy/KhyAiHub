'use strict';

const test = require('node:test');
const assert = require('node:assert');

const sb = require('./previewSidebar');
const { cjkWidth } = require('./wrapCjk');

const sample = {
  model: 'deepseek-v4.1-flash',
  effort: 'medium',
  contextTokens: 14100,
  contextLimit: 1000000,
  turnSteps: 5,
  turnDurationMs: 3200,
  permissionMode: 'default',
  pendingPermission: true,
  notifications: [
    { type: 'turn_complete', title: '回合完成', detail: '已用 3.2s' },
    { type: 'residency', title: '资源', detail: '已统计本会话进程（pid 13156，运行 12.1s）' },
  ],
  workDir: 'D:\\Portable\\1-code\\Khyaihub\\very\\deep\\path\\Portable',
  totalCols: 160,
};

test('resolveSidebarLayout: adaptive clamp, min 28, max min(48, cols*0.3)', () => {
  // <100 cols defaults collapsed; explicit userCollapsed:false opens it at maxW.
  assert.equal(sb.resolveSidebarLayout(80).collapsed, true);
  assert.equal(sb.resolveSidebarLayout(120).collapsed, false);
  assert.equal(sb.resolveSidebarLayout(220).maxW, 48);
  const opened80 = sb.resolveSidebarLayout(80, 40, { userCollapsed: false });
  assert.equal(opened80.collapsed, false);
  assert.equal(opened80.sidebarW, 24); // maxW = floor(80*0.3)=24 wins over minW=28
  assert.equal(opened80.outerWidth, 25);
  // clamp lower bound
  assert.equal(sb.resolveSidebarLayout(220, 22).sidebarW, 28);
  // content-driven mid value
  assert.equal(sb.resolveSidebarLayout(160, 35).sidebarW, 35);
  assert.equal(sb.resolveSidebarLayout(160, 35).contentWidth, 31);
  // upper bound
  assert.equal(sb.resolveSidebarLayout(220, 90).sidebarW, 48);
  assert.equal(sb.resolveSidebarLayout(120, 90).sidebarW, 36); // floor(120*0.3)
});

test('stabilizeSidebarLayout: >4 col demand change required to recompute', () => {
  const a = sb.stabilizeSidebarLayout(null, 160, 35, {});
  assert.equal(a.recomputed, true);
  assert.equal(a.sidebarW, 35);
  const prev = { total: 160, contentW: a.contentW, sidebarW: a.sidebarW };
  const b = sb.stabilizeSidebarLayout(prev, 160, 38, {});
  assert.equal(b.recomputed, false);
  assert.equal(b.sidebarW, 35);
  const c = sb.stabilizeSidebarLayout(prev, 160, 40, {});
  assert.equal(c.recomputed, true);
  assert.equal(c.sidebarW, 40);
  const d = sb.stabilizeSidebarLayout(prev, 220, 35, {});
  assert.equal(d.recomputed, true);
});

test('measureSidebarDemand counts clipped fields, string-width + 4 padding', () => {
  const d = sb.measureSidebarDemand(sample, 160);
  // model value capped at 24 cols; context fixed 14.1k / 1m; workDir excluded
  assert.ok(d.contentW >= 18 + 4);
  assert.ok(d.contentW <= 32 + 4);
  assert.equal(d.contentW, d.maxLineWidth + 4);
});

test('field truncation rules: model 24, context fixed, permission <=6, workdir tail', () => {
  const longModel = sb._modelValue('provider/super-long-provider-name/deepseek-v4.1-flash-extra-long', 'medium');
  assert.ok(cjkWidth(longModel) <= sb.MODEL_MAX_COLS);
  assert.ok(longModel.startsWith('…'));
  assert.equal(sb._contextValue(sample), '14.1k / 1m');
  assert.ok(cjkWidth(sb._permValue({ permissionMode: 'acceptEdits' })) <= sb.PERM_MAX_COLS);
});

test('buildPreviewSidebarLines adapts width, fixed field order, no wrap', () => {
  const rec = sb.buildPreviewSidebarLines(sample);
  const texts = rec.lines.map((l) => l.text);
  assert.ok(texts[0].startsWith('模型'));
  assert.ok(texts[0].includes('deepseek-v4.1-flash · 中'));
  assert.ok(texts[1].startsWith('上下文'));
  assert.ok(texts[1].includes('14.1k / 1m'));
  assert.ok(texts[2].startsWith('本轮'));
  assert.ok(texts[2].includes('5 步 · 3.2s'));
  assert.ok(texts[3].startsWith('权限'));
  assert.ok(texts[3].includes('询问中'));
  const cw = rec.layout.contentWidth;
  assert.ok(rec.layout.sidebarW >= 28 && rec.layout.sidebarW <= 48);
  assert.equal(rec.layout.outerWidth, rec.layout.sidebarW + 1);
  assert.equal(cw, rec.layout.sidebarW - 4);
  for (const ln of rec.lines) assert.ok(cjkWidth(ln.text) <= cw, `${JSON.stringify(ln.text)} > ${cw}`);
  const last = texts[texts.length - 1];
  assert.ok(last.startsWith('…'));
  assert.ok(last.includes('Portable'));
  assert.ok(!texts.join('\n').includes('已统计本会话进程'));
});

test('summary is one line for collapsed sidebar', () => {
  const s = sb.buildSidebarSummary(sample, 80);
  assert.ok(s.includes('模型'));
  assert.ok(s.includes('上下文'));
  assert.ok(s.includes('权限'));
  assert.ok(cjkWidth(s) <= 80);
});
