'use strict';

/**
 * toolCard — yellow tool card header formatting for committed + live rows.
 * Keeps the single tool-state vocabulary from terminalStructure.describeTool,
 * but renders the card grammar with a status mark (✓ / ✗ / ●) and duration.
 */

const ts = require('../terminalStructure');
const resultSummary = require('../toolResultSummary');
const displayLine = require('../toolDisplayLine');

function formatToolCardHeader(tool, opts = {}) {
  const name = String(tool && (tool.name || tool.toolName || tool.tool) || 'tool');
  const input = tool && (tool.input ?? tool.args ?? tool.parameters ?? tool.arguments) || {};
  const result = tool && tool.result != null ? tool.result : null;
  const dur = tool && tool.durationMs != null ? tool.durationMs : result && result.durationMs;
  const durationMs = Number(dur) || 0;
  let d;
  try {
    d = ts.describeTool(name, input, result, durationMs);
  } catch {
    d = { status: result ? 'ok' : 'running', header: `▸ ${name} [Enter 展开]`, reason: '' };
  }
  if (d.status === 'error') {
    return { header: d.header || `▸ ✗ ${name}`, reason: d.reason || '' };
  }
  let quantity = '';
  if (result != null) {
    try {
      const parts = resultSummary.summarizeToolResultParts(name, result, input || {});
      quantity = displayLine.resultSegment(parts, d.target || '') || '';
    } catch {
      quantity = '';
    }
  }
  const stMark = result == null ? '●' : d.status === 'notice' ? '•' : '✓';
  const target = [d.verb || name, d.target].filter(Boolean).join(' ');
  const meta = [d.durationText, quantity].filter(Boolean).join(' · ');
  const hint = opts.interactive === false ? '' : '[Enter 展开]';
  const parts = [`▸ ${target}`.replace(/\s+/g, ' ').trim()];
  if (meta) parts.push(`${stMark} ${meta}`);
  else parts.push(stMark);
  if (hint) parts.push(hint);
  return { header: parts.join('  '), reason: '' };
}

module.exports = { formatToolCardHeader };
