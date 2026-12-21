'use strict';

/**
 * liveCards — pure builders for the un-committed part of the card transcript:
 * streaming ThinkCard, streaming tool cards and the live permission request
 * system card. Returns `[{text, card}]` rows; App maps `card` to line folds.
 */

const { wrapCjk } = require('./wrapCjk');
const thinking = require('./thinkingSteps');
const sys = require('./systemEvents');
const ts = require('../terminalStructure');
const toolCard = require('./toolCard');

function _export(rows, card) {
  return rows.map((text) => ({ text, card }));
}

function thinkingRows(opts = {}) {
  const cols = Math.max(20, Math.floor(Number(opts.cols) || 80));
  const status = opts.status === 'thinking' ? 'thinking' : 'done';
  const entries = Array.isArray(opts.entries) ? opts.entries : [];
  const text = typeof opts.text === 'string' ? opts.text : '';
  const hasEntries = entries.some((e) => e && e.type === 'thinking' && e.text && String(e.text).trim());
  if (!text.trim() && !hasEntries && status !== 'thinking') return [];
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : 0;
  const startedAt = Number.isFinite(Number(opts.startedAt)) ? Number(opts.startedAt) : 0;
  const elapsed = now > 0 && startedAt > 0 && now >= startedAt ? now - startedAt : 0;
  let steps;
  if (hasEntries) {
    const stamped = entries.every((e) => !e || e.type !== 'thinking' || Number(e.durationMs) > 0);
    steps = thinking.buildThinkingSteps({
      entries: stamped ? entries : [],
      text: stamped ? '' : text,
      totalDurationMs: elapsed,
    });
  } else {
    steps = thinking.buildThinkingSteps({ text, totalDurationMs: elapsed });
  }
  const totalMs = steps.reduce((s, x) => s + (Number(x.durationMs) || 0), 0) || elapsed;
  const rows = thinking.buildThinkCardLines({
    steps,
    totalMs,
    status,
    expanded: !!opts.expanded,
    summaryOnly: !!opts.summaryOnly,
    spinner: opts.spinner || '◐',
    cols,
  });
  return _export(rows, 'think');
}

function toolRows(tools, opts = {}) {
  const cols = Math.max(20, Math.floor(Number(opts.cols) || 80));
  const list = Array.isArray(tools) ? tools : [];
  const out = [];
  for (const tool of list) {
    if (!tool || typeof tool !== 'object') continue;
    const name = String(tool.name || tool.toolName || tool.tool || 'tool');
    const input = tool.input ?? tool.args ?? tool.parameters ?? tool.arguments ?? {};
    const result = tool.result ?? null;
    let header;
    let reason = '';
    try {
      const formatted = toolCard.formatToolCardHeader(tool);
      header = formatted.header;
      reason = formatted.reason || '';
    } catch {
      header = `▸ ${name}`;
    }
    for (const ln of wrapCjk(header, Math.max(10, cols - 2))) {
      out.push({ text: '│ ' + ln, card: 'tool' });
    }
    if (reason) {
      for (const ln of wrapCjk(reason, Math.max(10, cols - 4))) {
        out.push({ text: '│   ' + ln, card: 'tool' });
      }
    }
  }
  return out;
}

function permissionRows(controlRequest, opts = {}) {
  if (!controlRequest) return [];
  const cols = Math.max(20, Math.floor(Number(opts.cols) || 80));
  const card = sys.buildPermissionCardText(controlRequest);
  const rows = sys.buildSystemCardLines({ text: card.text, hint: card.hint, cols });
  return _export(rows, 'system');
}

function startupRows(events, opts = {}) {
  const cols = Math.max(20, Math.floor(Number(opts.cols) || 80));
  const out = [];
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || !ev.label) continue;
    const rows = sys.buildSystemCardLines({ text: ev.label, cols });
    out.push(..._export(rows, 'system'));
  }
  return out;
}

module.exports = { thinkingRows, toolRows, permissionRows, startupRows };
