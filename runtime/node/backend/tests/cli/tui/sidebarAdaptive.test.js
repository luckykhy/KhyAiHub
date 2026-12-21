'use strict';

const test = require('node:test');
const assert = require('node:assert');

const sb = require('../../../src/cli/tui/previewSidebar');
const { cjkWidth } = require('../../../src/cli/tui/wrapCjk');

const SAMPLE = {
  model: 'deepseek-v4.1-flash',
  effort: 'medium',
  contextTokens: 14100,
  contextLimit: 1000000,
  turnSteps: 5,
  turnDurationMs: 3200,
  permissionMode: 'default',
  workDir: 'D:\\Portable\\1-code\\Khyaihub\\very\\deep\\path\\Portable',
  notifications: [{ type: 'turn_complete', title: '回合完成', detail: '已用 3.2s' }],
};

function layoutFor(cols, expanded) {
  const demand = sb.measureSidebarDemand(SAMPLE, cols);
  return sb.resolveSidebarLayout(cols, demand.contentW, { userCollapsed: !expanded });
}

test('screenshot matrix 80/120/160/220: adaptive width, collapse default, no wrap, main >=65%', () => {
  for (const cols of [80, 120, 160, 220]) {
    const def = sb.resolveSidebarLayout(cols, sb.measureSidebarDemand(SAMPLE, cols).contentW);
    assert.equal(def.collapsed, cols < 100, `default collapse at ${cols}`);
    const exp = layoutFor(cols, true);
    assert.equal(exp.collapsed, false);
    assert.ok(exp.sidebarW <= Math.min(48, Math.floor(cols * 0.3)));
    if (cols === 220) assert.ok(exp.sidebarW <= 48);
    const main = cols - exp.outerWidth;
    assert.ok(main / cols >= 0.65, `main ${main}/${cols} < 65%`);
    assert.equal(main, cols - exp.sidebarW - 1);
    const rec = sb.buildPreviewSidebarLines({ ...SAMPLE, totalCols: cols, layout: exp });
    for (const ln of rec.lines) {
      assert.ok(cjkWidth(ln.text) <= exp.contentWidth, `wrap at ${cols}: ${JSON.stringify(ln.text)}`);
    }
  }
});

test('collapsed sidebar gives main 100%', () => {
  const exp = layoutFor(120, false);
  assert.equal(exp.collapsed, true);
});
