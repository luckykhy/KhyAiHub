'use strict';

/**
 * Structured JSON helpers shared by TimelineStore, desktop TimelineView and
 * TUI timelineItemsView. Tool payloads arrive as JSON strings or plain objects;
 * these helpers parse them once, keep a structured value on the timeline item,
 * and pretty-render it with stable indentation instead of dumping raw one-line
 * JSON into the UI.
 *
 * Pure leaf: no IO, deterministic, never throws.
 */

function fenceInner(value) {
  const s = String(value || '').trim();
  const m = s.match(/^```(?:json|jsonc)?\s*([\s\S]*?)```$/i);
  return m ? m[1].trim() : s;
}

/**
 * Parse a JSON string (optionally fenced, optionally embedded in prose).
 * Returns the parsed value, or undefined when the input is not structured JSON.
 */
function parseJsonLoose(value) {
  if (value == null) return undefined;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return undefined;
  const direct = fenceInner(value);
  if (!direct) return undefined;
  try {
    return JSON.parse(direct);
  } catch {
    /* fall through to embedded scan */
  }
  const start = direct.search(/[{[]/);
  if (start < 0) return undefined;
  const open = direct[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < direct.length; i += 1) {
    const ch = direct[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(direct.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function isStructuredJson(value) {
  return parseJsonLoose(value) !== undefined;
}

function stringifyPretty(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatJsonPretty(value, opts = {}) {
  const parsed = parseJsonLoose(value);
  const text = parsed !== undefined ? stringifyPretty(parsed) : String(value == null ? '' : value);
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 4000;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 12))}\n…（JSON 已截断）`;
}

function describeJsonShape(value) {
  const parsed = parseJsonLoose(value);
  if (parsed === undefined) return '';
  if (Array.isArray(parsed)) return `${parsed.length} 项`;
  if (parsed && typeof parsed === 'object') {
    for (const key of ['results', 'items', 'entries', 'matches', 'hits', 'sources']) {
      if (Array.isArray(parsed[key])) return `${parsed[key].length} 条结果`;
    }
    if (typeof parsed.count === 'number') return `${parsed.count} 条结果`;
    if (typeof parsed.total === 'number') return `${parsed.total} 条结果`;
    const keys = Object.keys(parsed);
    const head = keys.slice(0, 4).join(', ');
    return keys.length > 0 ? `JSON 对象 · ${keys.length} 字段（${head}${keys.length > 4 ? '…' : ''}）` : 'JSON 对象';
  }
  return `${typeof parsed} JSON`;
}

function formatJsonFence(value, opts = {}) {
  const parsed = parseJsonLoose(value);
  if (parsed === undefined || typeof value !== 'string') return String(value == null ? '' : value);
  if (!/^[{[]/.test(fenceInner(value))) return String(value);
  return `\`\`\`json\n${formatJsonPretty(parsed, opts)}\n\`\`\``;
}

function formatJsonLines(value, opts = {}) {
  const maxLines = Number(opts.maxLines) > 0 ? Number(opts.maxLines) : 80;
  const text = formatJsonPretty(value, { maxChars: Number(opts.maxChars) > 0 ? opts.maxChars : 4000 });
  const lines = text.split('\n');
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines), `…（JSON 共 ${lines.length} 行，已截断）`];
}

module.exports = {
  parseJsonLoose,
  isStructuredJson,
  formatJsonPretty,
  formatJsonFence,
  formatJsonLines,
  describeJsonShape,
};
