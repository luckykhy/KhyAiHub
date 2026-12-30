'use strict';

/**
 * cardTranscript — committed transcript projection with the three-card grammar:
 *   think  (blue)  : ╭ 思考 · N 步 · X.Xs · 已完成 ... ╰
 *   tool   (yellow): │ ▸ 读取 x.js · 0.2s · 340 行 [Enter 展开]
 *   system (gray)  : │ ⚠ 需要授权 · external_delegation → CommandCode [y/n/a]
 * Assistant answer text is plain, separated from the cards by one blank line.
 *
 * Pure leaf: no IO, deterministic, never throws. Returns the same four parallel
 * arrays the Viewport consumes (lines/roles/folds/zones).
 */

const { wrapCjk, truncateCjk } = require('./wrapCjk');
const thinking = require('./thinkingSteps');
const sys = require('./systemEvents');
const ts = require('../terminalStructure');
const toolCard = require('./toolCard');
const processSteps = require('./processSteps');

const CARD_FOLD = (card, extra) => ({ kind: 'card', card, ...(extra || {}) });

function _str(v) {
  if (v == null) return '';
  return typeof v === 'string' ? v : String(v);
}

function _wrapRows(text, cols) {
  const cap = Math.max(20, Math.floor(Number(cols) || 80));
  return wrapCjk(_str(text), cap);
}

function _pushCard(sink, rows, card, extra) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const anchor = CARD_FOLD(card, extra);
  for (const row of rows) {
    sink.push({ text: row, role: '', fold: anchor, zone: null });
  }
}

function _pushSystem(sink, text, cols, hint, extra) {
  const rows = sys.buildSystemCardLines({ text, hint: hint || '', cols });
  _pushCard(sink, rows, 'system', extra);
}

function _pushBlank(sink) {
  sink.push({ text: '', role: '', fold: null, zone: null });
}

function _toolCards(tools, ctx, keyBase) {
  const rows = [];
  const list = Array.isArray(tools) ? tools : [];
  const cols = Math.max(20, Math.floor(Number(ctx.cols) || 80));
  for (let i = 0; i < list.length; i++) {
    const tool = list[i];
    if (!tool || typeof tool !== 'object') continue;
    const name = _str(tool.name || tool.toolName || tool.tool || 'tool');
    const input = tool.input ?? tool.args ?? tool.parameters ?? tool.arguments ?? {};
    const result = tool.result ?? null;
    let header = '';
    let reason = '';
    try {
      const d = toolCard.formatToolCardHeader(tool);
      header = d.header;
      reason = d.reason || '';
    } catch {
      header = `▸ ${name}`;
    }
    const wrapped = wrapCjk(header, Math.max(10, cols - 2));
    for (const ln of wrapped) rows.push({ text: '│ ' + ln, fold: CARD_FOLD('tool', { key: `${keyBase}:tool:${i}` }) });
    if (reason) {
      for (const ln of wrapCjk(reason, Math.max(10, cols - 4))) {
        rows.push({ text: '│   ' + ln, fold: CARD_FOLD('tool', { key: `${keyBase}:tool:${i}` }) });
      }
    }
    if (ctx.showAll && result) {
      const body = _toolBody(result);
      if (body) {
        const lines = wrapCjk(body, Math.max(10, cols - 6)).slice(0, 200);
        for (const ln of lines) rows.push({ text: '│     ' + ln, fold: CARD_FOLD('tool', { key: `${keyBase}:tool:${i}` }) });
      }
    }
  }
  return rows;
}

function _toolBody(result) {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  for (const k of ['output', 'stdout', 'content', 'text', 'result', 'data']) {
    if (typeof result[k] === 'string' && result[k].trim()) return result[k];
  }
  const err = result.error || result.message;
  return typeof err === 'string' ? err : '';
}

function _collectToolEntries(msg, timeline) {
  const out = [];
  if (Array.isArray(timeline)) {
    for (const e of timeline) {
      if (e && e.type === 'tool' && e.tool) out.push(e.tool);
      else if (e && e.type === 'tools' && Array.isArray(e.tools)) out.push(...e.tools);
    }
  }
  if (Array.isArray(msg.tools)) out.push(...msg.tools);
  return out;
}

function _cleanTextEvents(text) {
  const r = sys.extractStartupEvents(text);
  return { text: r.text, events: r.events };
}

function _pushProcessDetails(sink, ctx, keyBase, parts) {
  const { thinkingEntries, hasText, reasoningTokens, tools, cols } = parts;
  if (thinkingEntries.length > 0 || hasText || reasoningTokens > 0) {
    const steps =
      thinkingEntries.length > 0
        ? thinking.buildThinkingSteps({ entries: thinkingEntries })
        : [];
    const totalMs = steps.reduce((s, x) => s + (Number(x.durationMs) || 0), 0);
    const proc = ctx.processInfo;
    const rows = thinking.buildThinkCardLines({
      steps,
      totalMs,
      status: 'done',
      expanded: !!ctx.showAll,
      summaryOnly: !!ctx.thinkingCardSummaryOnly,
      noThinking: thinkingEntries.length === 0 && reasoningTokens <= 0,
      reasoningTokens: thinkingEntries.length === 0 ? reasoningTokens : 0,
      processSteps: proc && proc.steps ? proc.steps : 0,
      processDurationMs: proc ? proc.durationMs : 0,
      cols,
    });
    _pushCard(sink, rows, 'think', { key: `${keyBase}:think-card` });
  }
  const toolRows = _toolCards(tools, ctx, keyBase);
  for (const r of toolRows) sink.push(r);
}

function _assistantRows(msg, ctx, keyBase) {
  const sink = [];
  const cols = ctx.cols;
  const timeline = Array.isArray(msg.timeline) && msg.timeline.length ? msg.timeline : null;
  const thinkingEntries = timeline
    ? timeline.filter((e) => e && e.type === 'thinking' && typeof e.text === 'string' && e.text.trim())
    : [];
  if (
    thinkingEntries.length === 0 &&
    typeof msg.reasoning === 'string' &&
    msg.reasoning.trim()
  ) {
    thinkingEntries.push({ type: 'thinking', text: msg.reasoning.trim() });
  }
  const texts = [];
  const events = [];
  if (timeline) {
    for (const e of timeline) {
      if (e && e.type === 'text' && e.text) {
        const c = _cleanTextEvents(e.text);
        if (c.text.trim()) texts.push(c.text);
        events.push(...c.events);
      }
    }
  }
  if (!timeline && msg.content) {
    const c = _cleanTextEvents(msg.content);
    if (c.text.trim()) texts.push(c.text);
    events.push(...c.events);
  } else if (timeline && !texts.length && msg.content) {
    const c = _cleanTextEvents(msg.content);
    if (c.text.trim()) texts.push(c.text);
    events.push(...c.events);
  }
  const tools = _collectToolEntries(msg, timeline);
  const hasText = texts.length > 0;
  const reasoningTokens = Math.max(0, Math.floor(Number(msg.reasoningTokens) || 0));
  const process = processSteps.buildMessageProcess(msg, { processInfo: ctx.processInfo });
  const summaryText = processSteps.formatProcessSummaryLine(process, {
    expanded: !!ctx.showAll,
  });
  if (summaryText) {
    _pushCard(sink, [summaryText], 'process', { key: `${keyBase}:process` });
  }
  if (ctx.showAll) {
    _pushProcessDetails(sink, ctx, keyBase, {
      thinkingEntries,
      hasText,
      reasoningTokens,
      tools,
      cols,
    });
  }
  if (!ctx.hideStartupCards) {
    for (const ev of events) {
      _pushSystem(sink, ev.label, cols, '', { key: `${keyBase}:startup` });
    }
  }
  if (hasText) {
    const bodyRows = [];
    for (const text of texts) {
      let rendered = text;
      try {
        rendered = ctx.renderMarkdown(text, cols);
      } catch {
        rendered = text;
      }
      for (const ln of wrapCjk(rendered, cols)) bodyRows.push({ text: ln, role: 'assistant', fold: null, zone: null });
    }
    if (bodyRows.length > 0) {
      if (sink.length > 0) _pushBlank(sink);
      for (const r of bodyRows) sink.push(r);
    }
  }
  return sink;
}

function _systemRoleRows(msg, ctx) {
  const cols = ctx.cols;
  const sink = [];
  const role = _str(msg.role);
  if (role === 'decision') {
    _pushSystem(sink, sys.buildDecisionCardText(msg), cols, '', { key: 'decision' });
    return sink;
  }
  if (role === 'notice') {
    const c = msg.content;
    if (c && typeof c === 'object' && c.gateway === true) {
      const detail = _str(c.detail).split('\n');
      const summary = typeof c.content === 'string' ? c.content : detail[0] || '';
      const _isProcess = /^本轮过程/.test(summary);
      const extra = detail.length > 1
        ? _isProcess
          ? '  [Enter 展开]'
          : `  (+${detail.length - 1} 行)（Enter 展开）`
        : '';
      _pushSystem(sink, `▸ ${summary}${ctx.showAll ? '' : extra}`, cols, '', { key: 'notice' });
      if (ctx.showAll) {
        for (const ln of detail.slice(1)) _pushSystem(sink, ln, cols, '', { key: 'notice' });
      }
    } else if (sys.isPermissionNoticeContent(c)) {
      const card = sys.buildPermissionCardText(c);
      _pushSystem(sink, card.text, cols, card.hint, { key: 'permission' });
    } else {
      _pushSystem(sink, typeof c === 'string' ? c.replace(/^\s*·\s*/, '') : _str(c), cols, '', { key: 'notice' });
    }
    return sink;
  }
  if (role === 'qa') {
    if (msg.cancelled) {
      _pushSystem(sink, '✗ 已取消提问', cols, '', { key: 'qa' });
      return sink;
    }
    for (const item of Array.isArray(msg.qa) ? msg.qa : []) {
      if (item && item.question) _pushSystem(sink, `? ${item.question}`, cols, '', { key: 'qa' });
      if (item && item.choice) _pushSystem(sink, `→ ${item.choice}`, cols, '', { key: 'qa' });
    }
    return sink;
  }
  if (role === 'turn-stats') {
    if (msg.content) _pushSystem(sink, `· ${_str(msg.content)}`, cols, '', { key: 'turn-stats' });
    return sink;
  }
  if (role === 'error') {
    const rows = _wrapRows(_str(msg.content), Math.max(8, cols - 2)).map((ln) => '│ ' + ln);
    _pushCard(sink, rows, 'system', { key: 'error' });
    return sink;
  }
  return sink;
}

function _userRows(msg, ctx) {
  const sink = [];
  const cols = Math.max(20, Math.floor(Number(ctx.cols) || 80));
  const text = _str(msg.content);
  const lines = wrapCjk(text, cols - 2);
  lines.forEach((ln, i) => sink.push({ text: (i === 0 ? '› ' : '  ') + ln, role: 'user', fold: null, zone: null }));
  return sink;
}

function _otherRows(msg, ctx) {
  const sink = [];
  const rows = _systemRoleRows(msg, ctx);
  if (rows.length > 0) return rows;
  const role = _str(msg.role);
  if (role === 'user') return _userRows(msg, ctx);
  if (role === 'bash-command') {
    _pushSystem(sink, `! ${_str(msg.content)}`, ctx.cols, '', { key: 'bash' });
    return sink;
  }
  if (role === 'bash-output') {
    const text = _str(msg.content).replace(/\n+$/, '');
    if (!text) {
      _pushSystem(sink, '（无输出）', ctx.cols, '', { key: 'bash' });
      return sink;
    }
    for (const ln of wrapCjk(text, Math.max(8, ctx.cols - 2))) {
      _pushSystem(sink, ln, ctx.cols, '', { key: 'bash' });
    }
    return sink;
  }
  // Unknown / legacy roles degrade to the old text projection (zones off).
  try {
    const base = require('./transcriptLines').buildTranscriptLineRecords([msg], {
      cols: ctx.cols,
      showAll: ctx.showAll,
      renderMarkdown: ctx.renderMarkdown,
      summarizeTool: ctx.summarizeTool,
      env: { ...(process.env || {}), KHY_ACTIVE_LINE_ZONES: '0', KHY_TUI_INLINE_TOOL_GROUPS: '0' },
    });
    for (let i = 0; i < base.lines.length; i++) {
      sink.push({
        text: base.lines[i],
        role: base.roles && base.roles[i] ? base.roles[i] : '',
        fold: base.folds && base.folds[i] ? base.folds[i] : null,
        zone: null,
      });
    }
  } catch {
    /* fail-soft: skip unknown message */
  }
  return sink;
}

function _clockDiffMs(detail) {
  if (typeof detail !== 'string') return 0;
  const times = [];
  const re = /\[(\d{2}):(\d{2}):(\d{2})\]/g;
  let m;
  while ((m = re.exec(detail))) {
    times.push(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  }
  if (times.length < 2) return 0;
  const diff = times[times.length - 1] - times[0];
  if (diff > 0 && diff < 24 * 3600) return diff * 1000;
  return 0;
}

function _noticeProcessInfo(msg) {
  const c = msg && msg.content;
  if (!c || typeof c !== 'object' || c.gateway !== true) return null;
  const content = _str(c.content);
  if (!/^本轮过程/.test(content)) return null;
  let steps = Math.floor(Number(msg.processSteps) || Number(c.steps) || 0);
  if (!steps) {
    const m = content.match(/(\d+)\s*步/);
    if (m) steps = Number(m[1]) || 0;
  }
  if (!steps && typeof c.detail === 'string') {
    steps = Math.max(0, c.detail.split('\n').length - 1);
  }
  if (!steps) return null;
  const durationMs =
    Number(msg.processDurationMs) ||
    Number(c.durationMs) ||
    _clockDiffMs(c.detail);
  return { steps, durationMs };
}

/**
 * Project messages into the card transcript.
 * @param {Array} messages
 * @param {object} [opts]
 * @returns {{lines:string[], roles:string[], folds:(object|null)[], zones:(string|null)[]}}
 */
function projectCardTranscript(messages, opts = {}) {
  try {
    const list = Array.isArray(messages) ? messages : [];
    const cols = Math.max(20, Math.floor(Number(opts.cols) || 80));
    const suppressed = new Set();
    const processByMsg = new Map();
    for (let i = 0; i < list.length; i++) {
      const info = _noticeProcessInfo(list[i]);
      if (!info) continue;
      for (let j = i - 1; j >= 0; j--) {
        const prev = list[j];
        if (prev && prev.role === 'assistant') {
          processByMsg.set(j, info);
          suppressed.add(i);
          break;
        }
        if (prev && prev.role === 'user') break;
      }
    }
    const ctx = {
      cols,
      showAll: !!opts.showAll,
      thinkingCardExpanded: !!opts.thinkingCardExpanded,
      thinkingCardSummaryOnly: !!opts.thinkingCardSummaryOnly,
      hideStartupCards: !!opts.hideStartupCards,
      renderMarkdown:
        typeof opts.renderMarkdown === 'function' ? opts.renderMarkdown : (t) => _str(t),
      summarizeTool: typeof opts.summarizeTool === 'function' ? opts.summarizeTool : undefined,
    };
    const out = [];
    let mi = -1;
    for (const msg of list) {
      mi += 1;
      if (!msg || typeof msg !== 'object') continue;
      if (suppressed.has(mi)) continue;
      ctx.processInfo = processByMsg.get(mi) || null;
      const keyBase = _str(msg.uuid) || `i${mi}`;
      let rows = [];
      try {
        if (msg.role === 'assistant') rows = _assistantRows(msg, ctx, keyBase);
        else rows = _otherRows(msg, ctx);
      } catch {
        rows = [];
      }
      if (!rows || rows.length === 0) continue;
      if (out.length > 0) _pushBlank(out);
      for (const r of rows) out.push(r);
    }
    const TOTAL_LINE_CAP = 20000;
    let trimmed = out;
    if (out.length > TOTAL_LINE_CAP) {
      const dropped = out.length - TOTAL_LINE_CAP;
      trimmed = [
        { text: `… 更早的 ${dropped} 行未载入(已达 ${TOTAL_LINE_CAP} 行视图上限)`, role: '', fold: null, zone: null },
        ...out.slice(dropped),
      ];
    }
    return {
      lines: trimmed.map((r) => r.text),
      roles: trimmed.map((r) => r.role),
      folds: trimmed.map((r) => r.fold),
      zones: trimmed.map((r) => r.zone),
    };
  } catch {
    return { lines: [], roles: [], folds: [], zones: [] };
  }
}

module.exports = { projectCardTranscript };
