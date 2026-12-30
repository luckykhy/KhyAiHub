'use strict';

const test = require('node:test');
const assert = require('node:assert');
const vm = require('../../../../../../../terminal/src/cli/tui/viewportMetrics');
const vp = require('../../../../../../../terminal/src/cli/tui/ink-components/Viewport');
const { wrapCjk, cjkWidth } = require('../../../../../../../terminal/src/cli/tui/wrapCjk');

const VIEW = 20;
const H = 15;

test('metricsFromScroll: sticky null = bottom (scrollOffset 0, percent 100), numeric fromTop = paused', () => {
  const bottom = vm.metricsFromScroll({ scroll: null, height: VIEW + 1, totalLines: 500 });
  assert.equal(bottom.scrollOffset, 0);
  assert.equal(bottom.pausedFollow, false);
  assert.equal(bottom.percent, 100);
  assert.equal(bottom.label, '100%');
  assert.equal(bottom.maxOffset, 500 - bottom.visibleLines);

  const top = vm.metricsFromScroll({ scroll: 0, height: VIEW + 1, totalLines: 500 });
  assert.equal(top.scrollOffset, top.maxOffset);
  assert.equal(top.pausedFollow, true);
  assert.equal(top.percent, 0);
  assert.equal(top.fromTop, 0);
});

test('applyScrollOffsetAction: half-page, line and bottom restore-follow', () => {
  const state = { totalLines: 100, visibleLines: 20, scrollOffset: 0 };
  const up = vm.applyScrollOffsetAction('halfPageUp', state);
  assert.equal(up.scrollOffset, 10);
  assert.equal(up.pausedFollow, true);
  const back = vm.applyScrollOffsetAction('halfPageDown', up);
  assert.equal(back.scrollOffset, 0, 'reaching bottom resets follow');
  assert.equal(back.pausedFollow, false);
  const line = vm.applyScrollOffsetAction('lineUp', { totalLines: 100, visibleLines: 20, scrollOffset: 49 });
  assert.equal(line.scrollOffset, 50);
  assert.equal(line.percent, 38);
  assert.equal(vm.applyScrollOffsetAction('lineDown', line).scrollOffset, 49);
  assert.equal(vm.applyScrollOffsetAction('top', state).scrollOffset, 80);
  assert.equal(vm.applyScrollOffsetAction('bottom', { ...state, scrollOffset: 80 }).scrollOffset, 0);
});

test('scrollbar thumb formula: total 50 / 500 / 5000, thumb = max(1, round(trackH * visible / total))', () => {
  for (const total of [50, 500, 5000]) {
    const visible = 20;
    const m = vm.computeMetrics({ totalLines: total, visibleLines: visible, scrollOffset: 0 });
    const bar = vm.buildScrollbarCells({
      totalLines: total,
      visibleLines: visible,
      scrollOffset: m.scrollOffset,
      height: H,
    });
    const trackH = H - 2; // top/bottom arrows reserved
    const expectedLen = Math.max(1, Math.min(trackH, Math.round((trackH * visible) / total)));
    assert.equal(bar.thumbLen, expectedLen, `total=${total}`);
    assert.equal(bar.rows.length, H);
    // scrollOffset=0 is the bottom: thumb sits at the bottom of the track.
    assert.equal(bar.thumbStart, 1 + (trackH - expectedLen), `bottom thumb total=${total}`);
    assert.ok(bar.rows[0].char === '▲' && bar.rows[H - 1].char === '▼');
    assert.ok(bar.rows.some((r) => r.char === '█'));
    assert.equal(bar.label, `${m.percent}%`);
  }
});

test('scrollbar thumb position follows fromTop ratio', () => {
  const bar = vm.buildScrollbarCells({
    totalLines: 100,
    visibleLines: 20,
    scrollOffset: 40, // fromTop = 80-40 = 40 -> 50% from top
    height: 10,
  });
  const trackH = 8;
  const len = Math.max(1, Math.round((trackH * 20) / 100));
  assert.equal(bar.thumbLen, len);
  assert.equal(bar.percent, 50);
  assert.equal(bar.thumbStart, 1 + Math.round((trackH - len) * 0.5));
});

test('scrollbar: total <= visible -> all gray, no thumb', () => {
  const bar = vm.buildScrollbarCells({
    totalLines: 10,
    visibleLines: 20,
    scrollOffset: 0,
    height: 8,
  });
  assert.equal(bar.canScroll, false);
  assert.equal(bar.thumbLen, 0);
  assert.ok(bar.rows.every((r) => r.char === '│' && r.color === 'gray'));
  assert.equal(bar.label, '100%');
});

test('resolveViewportKeyAction: PgUp/PgDn & Ctrl+U/D half page, Shift+arrows line', () => {
  assert.equal(vm.resolveViewportKeyAction({ pageUp: true }, ''), 'halfPageUp');
  assert.equal(vm.resolveViewportKeyAction({ pageDown: true }, ''), 'halfPageDown');
  assert.equal(vm.resolveViewportKeyAction({ ctrl: true }, 'u'), 'halfPageUp');
  assert.equal(vm.resolveViewportKeyAction({ ctrl: true }, 'd'), 'halfPageDown');
  assert.equal(vm.resolveViewportKeyAction({ shift: true, upArrow: true }, ''), 'lineUp');
  assert.equal(vm.resolveViewportKeyAction({ shift: true, downArrow: true }, ''), 'lineDown');
  assert.equal(vm.resolveViewportKeyAction({ upArrow: true }, ''), null, 'plain ↑ belongs to history');
});

test('viewport slice with mixed CJK / English lines: only visible window, width bounded', () => {
  const cols = 24;
  const raw = '中文测试行 mixed longword keeps its shape 还有更多中文内容';
  const line = wrapCjk(raw, cols)[0];
  assert.ok(cjkWidth(line) <= cols);
  assert.ok(line.includes('mixed') || line.includes('中文'));
  const lines = Array.from({ length: 60 }, (_, i) => wrapCjk(`第${i}行 ${raw}`, cols)[0]);
  const boxHeight = 13;
  const total = lines.length;
  const contentRows = vp.viewportContentRows(boxHeight, total, true);
  const scrollOffset = 0;
  const m = vm.computeMetrics({ totalLines: total, visibleLines: contentRows, scrollOffset });
  assert.equal(m.scrollOffset, 0);
  assert.equal(m.topLine, total - contentRows);
  const slice = lines.slice(m.topLine, m.endLine);
  assert.equal(slice.length, contentRows);
  assert.equal(slice[slice.length - 1], lines[lines.length - 1]);
  for (const ln of slice) assert.ok(cjkWidth(ln) <= cols);
});

test('sticky follow: append keeps bottom; scrolled state stays anchored (paused follow)', () => {
  // Follow state is encoded by the Viewport sticky sentinel; metrics pause when offset > 0.
  assert.equal(vp.applyStickyViewportAction('lineUp', null, 20, 100), 79);
  assert.equal(vp.applyStickyViewportAction('bottom', 50, 20, 100), null);
  const paused = vm.metricsFromScroll({ scroll: 50, height: 21, totalLines: 100 });
  assert.equal(paused.pausedFollow, true);
  const followed = vm.metricsFromScroll({ scroll: null, height: 21, totalLines: 110 });
  assert.equal(followed.scrollOffset, 0);
  assert.equal(followed.pausedFollow, false);
});
