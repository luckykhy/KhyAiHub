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
    streaming: { timeline: [{ type: 'thinking', text: 'a' }], tools: [] },
    contextTokens: 14100,
    queueLen: 0,
    processLedger: null,
  },
  spin: { elapsedSec: 3.2 },
  notifications: [],
  builders: { todos: () => [], mcp: () => [], lsp: () => [], tools: () => [] },
};

test('buildPreviewSidebarData uses adaptive width and collapse default', () => {
  const wide = buildPreviewSidebarData(baseInput);
  assert.equal(wide.collapsed, false);
  assert.ok(wide.layout.sidebarW >= 28 && wide.layout.sidebarW <= 48);
  assert.equal(wide.layout.outerWidth, wide.layout.sidebarW + 1);
  assert.equal(wide.layout.contentWidth, wide.layout.sidebarW - 4);
  assert.ok(wide.data.contextTokens > 0);

  const narrow = buildPreviewSidebarData({ ...baseInput, cols: 80, sidebarCollapsed: undefined });
  assert.equal(narrow.collapsed, true);
  assert.ok(narrow.summary.includes('模型 deepseek-v4.1-flash · 中'));

  const openedAt80 = buildPreviewSidebarData({ ...baseInput, cols: 80, sidebarCollapsed: false });
  assert.equal(openedAt80.collapsed, false);
  assert.ok(openedAt80.layout.outerWidth <= Math.floor(80 * 0.3) + 1);
});

test('width hysteresis keeps previous width for <=4 col demand changes', () => {
  const first = buildPreviewSidebarData(baseInput);
  const prev = { total: first.layout.total, contentW: first.layout.contentW, sidebarW: first.layout.sidebarW };
  const second = buildPreviewSidebarData({ ...baseInput, prevWidthState: prev, footer: { ...baseInput.footer, effort: 'high' } });
  assert.equal(second.layout.recomputed, false);
  assert.equal(second.layout.sidebarW, first.layout.sidebarW);
  const resized = buildPreviewSidebarData({ ...baseInput, cols: 220, prevWidthState: prev });
  assert.equal(resized.layout.recomputed, true);
});
