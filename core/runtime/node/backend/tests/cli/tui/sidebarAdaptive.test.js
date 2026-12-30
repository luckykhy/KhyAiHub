'use strict';

const test = require('node:test');
const assert = require('node:assert');

const sb = require('../../../../../../../terminal/src/cli/tui/previewSidebar');
const { cjkWidth } = require('../../../../../../../terminal/src/cli/tui/wrapCjk');

const SAMPLE = {
  process: {
    steps: [
      { index: 1, type: 'Clarifying', title: 'Clarifying the question', durationMs: 400 },
      { index: 2, type: 'Thinking', title: '检查仓库当前状态', durationMs: 12000, running: true },
      { index: 3, type: 'Tool', title: '读取 src/a.js', durationMs: 200 },
    ],
    running: true,
    statusLabel: '进行中',
    totalMs: 12600,
  },
  workDir: 'D:\\Portable\\1-code\\Khyaihub\\very\\deep\\path\\Portable',
  notifications: [{ type: 'turn_complete', title: '回合完成', detail: '已用 12.6s' }],
  now: 0,
};

test('screenshot matrix 80/120/160/220: fixed 30 cols, collapse default, no wrap', () => {
  for (const cols of [80, 120, 160, 220]) {
    const def = sb.resolveSidebarLayout(cols, sb.measureSidebarDemand(SAMPLE, cols).contentW);
    assert.equal(def.collapsed, cols < 100, `default collapse at ${cols}`);
    const exp = sb.resolveSidebarLayout(cols, sb.measureSidebarDemand(SAMPLE, cols).contentW, {
      userCollapsed: false,
    });
    assert.equal(exp.collapsed, false);
    assert.equal(exp.sidebarW, 30);
    assert.equal(exp.outerWidth, 31);
    const rec = sb.buildPreviewSidebarLines({ ...SAMPLE, totalCols: cols, layout: exp });
    for (const ln of rec.lines) {
      assert.ok(cjkWidth(ln.text) <= exp.contentWidth, `wrap at ${cols}: ${JSON.stringify(ln.text)}`);
    }
  }
});

test('collapsed sidebar gives main 100%', () => {
  const exp = sb.resolveSidebarLayout(120, 40, { userCollapsed: true });
  assert.equal(exp.collapsed, true);
});
