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

// keyPrefix 来自 ActiveDraft._rendered（turn_id:stream_id），同一行跨帧 key 不变，
// 渲染层据此原地更新而不是每帧重挂 widget。
function _export(rows, card, keyPrefix) {
  return rows.map((text, i) => ({
    text,
    card,
    ...(keyPrefix ? { key: `${keyPrefix}:${i}` } : {}),
  }));
}

function thinkingRows(opts = {}) {
  const cols = Math.max(20, Math.floor(Number(opts.cols) || 80));
  const status = opts.status === 'thinking' ? 'thinking' : 'done';
  const entries = Array.isArray(opts.entries) ? opts.entries : [];
  const text = typeof opts.text === 'string' ? opts.text : '';
  const hasEntries = entries.some((e) => e && e.type === 'thinking' && e.text && String(e.text).trim());
  const hasSteps = Array.isArray(opts.steps) && opts.steps.length > 0;
  if (!text.trim() && !hasEntries && !hasSteps && status !== 'thinking') return [];
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : 0;
  const startedAt = Number.isFinite(Number(opts.startedAt)) ? Number(opts.startedAt) : 0;
  const elapsed = now > 0 && startedAt > 0 && now >= startedAt ? now - startedAt : 0;
  let steps;
  const hasStepsOpt = Array.isArray(opts.steps) && opts.steps.length > 0;
  if (hasStepsOpt) {
    // activeDraft 投影过来的步骤仍按同一口径合并近似连续步骤并重排编号，
    // 折叠计数只认唯一逻辑步骤；时间锚点保留供跨度耗时合并。
    const mapped = opts.steps.map((s, i) => ({
      index: i + 1,
      summary: (s && (s.title || s.summary)) || '',
      text: (s && s.text) || '',
      durationMs: Number(s && s.durationMs) || 0,
      startedAt: s && (s.startedAt ?? s.at),
      endedAt: s && (s.completedAt ?? s.endedAt),
    }));
    steps = thinking.dedupeSimilarSteps(mapped).map((s, i) => ({ ...s, index: i + 1 }));
  } else if (hasEntries) {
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
  const chars = (() => {
    if (hasStepsOpt) {
      return steps.reduce((n, s) => n + String((s && s.text) || '').replace(/\s+/g, '').length, 0);
    }
    if (text.trim()) return text.replace(/\s+/g, '').length;
    return entries
      .filter((e) => e && e.type === 'thinking')
      .reduce((n, e) => n + String(e.text || '').replace(/\s+/g, '').length, 0);
  })();
  const rows = thinking.buildThinkCardLines({
    steps,
    totalMs,
    chars,
    status,
    expanded: !!opts.expanded,
    summaryOnly: !!opts.summaryOnly,
    spinner: opts.spinner || '◐',
    cols,
  });
  return _export(rows, 'think', opts.keyPrefix);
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
