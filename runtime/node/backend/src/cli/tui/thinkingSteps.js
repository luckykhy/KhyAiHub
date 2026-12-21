'use strict';

/**
 * thinkingSteps — pure projection of model thinking text into ThinkCard steps.
 *
 * A step = one thinking paragraph / numbered reasoning line. Each step carries
 * an index, a one-line summary clipped to 40 display columns and an honest
 * duration (stamped durationMs distributed by paragraph width; never invented
 * when the source has no timing).
 */

const { cjkWidth, truncateCjk, padCjk, fitLineLeftRight } = require('./wrapCjk');

const SUMMARY_COLS = 40;

function stripAnsi(text) {
  return String(text == null ? '' : text).replace(
    /\x1b(?:\[[0-9:;<=>?]*[ -/]*[@-~]|\][\s\S]*?(?:\x07|\x1b\\)|[@-Z\\-_])/g,
    ''
  );
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const total = Math.round(n / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${s}s`;
}

function splitNumbered(text) {
  const s = String(text || '');
  const re = /(?:^|\s)(\d{1,2}[.、)]\s+)/g;
  const hits = [];
  let m;
  while ((m = re.exec(s))) {
    hits.push(m.index + (m[0].length - m[1].length));
  }
  if (hits.length < 2) return null;
  const out = [];
  for (let i = 0; i < hits.length; i++) {
    const seg = s.slice(hits[i], i + 1 < hits.length ? hits[i + 1] : s.length).trim();
    if (seg) out.push(seg);
  }
  return out.length > 1 ? out : null;
}

/**
 * Split one thinking blob into step texts.
 * @param {string} text
 * @returns {string[]}
 */
function splitThinkingText(text) {
  const raw = stripAnsi(text).replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];
  let blocks = raw
    .split(/\n\s*\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (blocks.length <= 1) {
    const only = blocks[0] || raw.trim();
    const numbered = splitNumbered(only);
    if (numbered) {
      blocks = numbered;
    } else {
      const lines = only
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length > 1) {
        blocks = lines;
      } else {
        const sentences = only
          .split(/(?<=[。！？!?])\s*/)
          .map((s) => s.trim())
          .filter(Boolean);
        blocks = sentences.length > 1 ? sentences : [only];
      }
    }
  }
  return blocks;
}

/**
 * One-line step summary: strip list markers, collapse whitespace, clip to
 * `maxCols` display columns (default 40).
 */
function summarizeStep(text, maxCols = SUMMARY_COLS) {
  const cap = Math.max(4, Math.floor(Number(maxCols) || SUMMARY_COLS));
  const one = stripAnsi(text)
    .replace(/^\s*(?:\d{1,2}[.、)]|[-*•])\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateCjk(one, cap);
}

function _distribute(chunks, totalMs) {
  const weights = chunks.map((c) => Math.max(1, cjkWidth(c)));
  const sum = weights.reduce((a, b) => a + b, 0);
  let left = Math.max(0, Number(totalMs) || 0);
  return chunks.map((chunk, i) => {
    if (left <= 0) return null;
    let ms;
    if (i === chunks.length - 1) ms = left;
    else {
      ms = Math.round((Number(totalMs) * weights[i]) / sum);
      left -= ms;
    }
    return Math.max(0, ms);
  });
}

/**
 * Build ThinkCard steps from committed timeline entries and/or a text blob.
 *
 * @param {{entries?:Array<{type?:string,text?:string,durationMs?:number}>, text?:string, totalDurationMs?:number}}
 * @returns {Array<{index:number, summary:string, text:string, durationMs:number|null}>}
 */
function buildThinkingSteps(input = {}) {
  const steps = [];
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const thinkingEntries = entries.filter(
    (e) => e && e.type === 'thinking' && typeof e.text === 'string' && e.text.trim()
  );
  if (thinkingEntries.length > 0) {
    for (const entry of thinkingEntries) {
      const chunks = splitThinkingText(entry.text);
      const durs = _distribute(chunks, entry.durationMs);
      chunks.forEach((chunk, i) => {
        steps.push({
          index: 0,
          summary: summarizeStep(chunk),
          text: chunk,
          durationMs: durs && durs[i] != null ? durs[i] : null,
        });
      });
    }
  } else if (typeof input.text === 'string' && input.text.trim()) {
    const chunks = splitThinkingText(input.text);
    const durs = _distribute(chunks, input.totalDurationMs);
    chunks.forEach((chunk, i) => {
      steps.push({
        index: 0,
        summary: summarizeStep(chunk),
        text: chunk,
        durationMs: durs && durs[i] != null ? durs[i] : null,
      });
    });
  }
  return steps.map((s, i) => ({ ...s, index: i + 1 }));
}

function totalDurationOf(steps) {
  let sum = 0;
  for (const s of steps || []) sum += Number(s.durationMs) || 0;
  return sum;
}

/**
 * Build the display rows for a ThinkCard.
 *
 * @param {object} opts
 * @returns {string[]} plain-text rows; the caller paints the left bar blue.
 */
function buildThinkCardLines(opts = {}) {
  const cap = Math.max(20, Math.floor(Number(opts.cols) || 80));
  const inner = Math.max(4, cap - 2);
  const steps = Array.isArray(opts.steps) ? opts.steps : [];
  const status = opts.status === 'thinking' ? 'thinking' : 'done';
  const expanded = !!opts.expanded;
  const summaryOnly = !!opts.summaryOnly;
  const spinner = opts.spinner || '◐';
  const reasoningTokens = Math.max(0, Math.floor(Number(opts.reasoningTokens) || 0));
  const processSteps = Math.max(0, Math.floor(Number(opts.processSteps) || 0));
  const processRow =
    processSteps > 0
      ? '│ ' +
        padCjk(
          `过程 ${processSteps} 步${
            formatDuration(opts.processDurationMs)
              ? ` · ${formatDuration(opts.processDurationMs)}`
              : ''
          }`,
          inner
        )
      : null;
  const rows = [];
  if (steps.length === 0 && reasoningTokens > 0) {
    rows.push(fitLineLeftRight(`╭ 思考 ${reasoningTokens} tokens（内容未返回）`, '', cap));
    if (processRow) rows.push(processRow);
    rows.push('╰');
    return rows;
  }
  if (opts.noThinking) {
    rows.push(fitLineLeftRight('╭ 思考 · 该模型不输出思考链', '', cap));
    if (processRow) rows.push(processRow);
    rows.push('╰');
    return rows;
  }
  const totalMs =
    Number(opts.totalMs) > 0 ? Number(opts.totalMs) : totalDurationOf(steps);
  const dur = formatDuration(totalMs);
  const current =
    status === 'thinking' && steps.length > 0 ? steps[steps.length - 1] : null;
  let left;
  if (status === 'thinking') {
    const head = `╭ 思考 · ${steps.length || 1} 步 · 思考中 ${spinner}`;
    left = current ? `${head} ${current.index}. ${current.summary}` : head;
  } else {
    left = `╭ 思考 · ${steps.length} 步${dur ? ` · ${dur}` : ''} · 已完成`;
  }
  const right = summaryOnly
    ? `${expanded ? '[Tab 收起]' : '[Tab 展开]'} [o 显示全部]`
    : `${expanded ? '[Tab 收起]' : '[Tab 展开]'} [o 只显摘要]`;
  rows.push(fitLineLeftRight(left, right, cap));
  if (processRow) rows.push(processRow);
  if (!summaryOnly) {
    const visible = expanded ? steps : steps.slice(0, 2);
    for (const step of visible) {
      const d = formatDuration(step.durationMs) || '—';
      const label = `${step.index}. ${step.summary}`;
      rows.push('│ ' + fitLineLeftRight(label, d, inner));
    }
    if (!expanded && steps.length > visible.length) {
      rows.push('│ ' + padCjk(`… 还有 ${steps.length - visible.length} 步（Tab 展开）`, inner));
    }
    if (steps.length === 0 && status === 'thinking') {
      rows.push('│ ' + padCjk(`${spinner} 等待模型输出思考…`, inner));
    }
  }
  rows.push('╰');
  return rows;
}

module.exports = {
  SUMMARY_COLS,
  stripAnsi,
  formatDuration,
  splitThinkingText,
  summarizeStep,
  buildThinkingSteps,
  totalDurationOf,
  buildThinkCardLines,
};
