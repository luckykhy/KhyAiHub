'use strict';

/**
 * previewSidebarData — assemble the PreviewLayout process-sidebar payload
 * from the existing query snapshot and compute the fixed-width layout.
 *
 * No new state source: process steps are projected from query.streaming /
 * query.messages by processSteps.collectTurnProcess.
 */

const previewSidebar = require('./previewSidebar');
const { collectTurnProcess } = require('./processSteps');

function buildPreviewSidebarData(input = {}) {
  const { query = {} } = input;
  const cols = Number(input.cols) > 0 ? Number(input.cols) : 120;
  const msgs = Array.isArray(query.messages) ? query.messages : [];
  const turnDurationMs =
    input.turnDurationMs != null
      ? Number(input.turnDurationMs) || 0
      : Number(input.spin && input.spin.elapsedSec > 0 ? input.spin.elapsedSec * 1000 : 0);
  const now = Number(input.nowTick) || 0;
  const turnProcess =
    input.process && typeof input.process === 'object'
      ? input.process
      : collectTurnProcess({
          query,
          messages: msgs,
          streaming: query.streaming,
          nowTick: now,
          turnDurationMs,
          turnStartedAt: query.turnStartedAt ?? input.turnStartedAt,
          turnEndedAt: query.turnEndedAt ?? input.turnEndedAt,
          taskStatus: query.taskStatus ?? input.taskStatus,
          status: query.status,
        });
  const base = {
    totalCols: cols,
    process: turnProcess,
    workDir: input.workDir || process.cwd(),
    notifications: Array.isArray(input.notifications) ? input.notifications : [],
    now,
    messageCount: msgs.length,
    turnDurationMs,
  };
  const layout = previewSidebar.stabilizeSidebarLayout(
    input.prevWidthState || null,
    cols,
    0,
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
  const rec = previewSidebar.buildPreviewSidebarLines(data);
  data.lines = rec.lines;
  data.processLineCount = rec.processLineCount;
  data.headerLineCount = rec.headerLineCount;
  data.stepLineCount = rec.stepLineCount;
  data.footerLineCount = rec.footerLineCount;
  data.totalLines = rec.lines.length;
  const summary = collapsed
    ? previewSidebar.buildSidebarSummary(data, Math.max(20, cols - 20))
    : '';
  return { data, collapsed, summary, layout, process: turnProcess };
}

module.exports = { buildPreviewSidebarData };
