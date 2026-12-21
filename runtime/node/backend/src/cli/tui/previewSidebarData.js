'use strict';

/**
 * previewSidebarData — assemble the PreviewLayout sidebar payload from App's
 * live state (footer, query, turn stats, builders) and compute the adaptive
 * sidebar width from measured content demand (with >4-col hysteresis).
 */

const previewSidebar = require('./previewSidebar');

function buildPreviewSidebarData(input = {}) {
  const { footer = {}, query = {}, spin = null, permissionMode = 'default' } = input;
  const builders = input.builders || {};
  const cols = Number(input.cols) > 0 ? Number(input.cols) : 120;
  const msgs = Array.isArray(query.messages) ? query.messages : [];
  const last = msgs.length ? msgs[msgs.length - 1] : null;
  const timeline =
    (query.streaming && Array.isArray(query.streaming.timeline) && query.streaming.timeline) ||
    (last && Array.isArray(last.timeline) && last.timeline) ||
    [];
  const toolsCount =
    (query.streaming && Array.isArray(query.streaming.tools) && query.streaming.tools.length) || 0;
  const turnSteps = timeline.length || toolsCount;
  const turnDurationMs =
    input.turnDurationMs != null
      ? Number(input.turnDurationMs) || 0
      : Number(spin && spin.elapsedSec > 0 ? spin.elapsedSec * 1000 : 0);
  const filled = input.panelsFilled !== false;
  const base = {
    totalCols: cols,
    model: footer.model || '',
    effort: footer.effort || '',
    contextTokens: query.contextTokens || 0,
    contextLimit: footer.contextLimit || 0,
    turnSteps,
    turnDurationMs,
    permissionMode,
    pendingPermission: input.pendingPermission === true || !!query.controlRequest,
    taskStatus: query.taskStatus || null,
    workDir: input.workDir || process.cwd(),
    todos: filled && typeof builders.todos === 'function' ? builders.todos() : [],
    mcp: filled && typeof builders.mcp === 'function' ? builders.mcp() : [],
    lsp: filled && typeof builders.lsp === 'function' ? builders.lsp() : [],
    tools: filled && typeof builders.tools === 'function' ? builders.tools() : [],
    queueLen: query.queueLen || 0,
    notifications: input.notifications || [],
    processLedger: query.processLedger,
    messageCount: msgs.length,
    inputEcho: input.value || '',
  };
  const demand = previewSidebar.measureSidebarDemand(base, cols);
  const layout = previewSidebar.stabilizeSidebarLayout(
    input.prevWidthState || null,
    cols,
    demand.contentW,
    { userCollapsed: input.sidebarCollapsed }
  );
  const collapsed = layout.collapsed;
  const data = {
    ...base,
    width: collapsed ? 0 : layout.outerWidth,
    sidebarW: layout.sidebarW,
    outerWidth: layout.outerWidth,
    contentWidth: layout.contentWidth,
    layout,
  };
  const summary = collapsed
    ? previewSidebar.buildSidebarSummary(data, Math.max(20, cols - 20))
    : '';
  return { data, collapsed, summary, layout, demand };
}

module.exports = { buildPreviewSidebarData };
