'use strict';

/**
 * systemEvents — classify non-model/system events for the gray SystemEventCard.
 *
 * 1) Startup log noise (`[YOLO MODE] cmdc started…`) is stripped from assistant
 *    text and surfaced as one `启动 · yolo 模式已开启` system card (then a YOLO
 *    badge after 3s, handled by App).
 * 2) Permission notices/decisions become gray cards instead of being mixed
 *    into the thinking/notice zone.
 */

const { wrapCjk } = require('./wrapCjk');

const PERMISSION_HINT = '[y 允许 / n 拒绝 / a 本轮全部]';

const STARTUP_PATTERNS = [
  /^\s*\[YOLO\s*MODE\b[^\n]*$/i,
  /^\s*\[[^\]]*YOLO[^\]]*\][^\n]*$/i,
  /^\s*.*\bcmdc\s+started\b[^\n]*$/i,
];

function isStartupLogLine(line) {
  const s = String(line == null ? '' : line);
  if (!s.trim()) return false;
  return STARTUP_PATTERNS.some((re) => re.test(s));
}

/**
 * Remove startup log lines from text and collect the system events they mean.
 * @param {string} text
 * @returns {{ text: string, events: Array<{kind:string,label:string,yolo:boolean,raw:string}> }}
 */
function extractStartupEvents(text) {
  const raw = String(text == null ? '' : text);
  if (!raw) return { text: raw, events: [] };
  const lines = raw.split('\n');
  const kept = [];
  const events = [];
  for (const line of lines) {
    if (isStartupLogLine(line)) {
      const yolo = /yolo/i.test(line);
      events.push({
        kind: yolo ? 'yolo_start' : 'startup',
        label: yolo ? '启动 · yolo 模式已开启' : '启动 · 外部程序已就绪',
        yolo,
        raw: line.trim(),
      });
      continue;
    }
    kept.push(line);
  }
  if (events.length === 0) return { text: raw, events: [] };
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, ''), events };
}

function isPermissionNoticeContent(content) {
  if (typeof content === 'string') {
    return /^\s*(?:·\s*)?(?:⚠|◉)\s*需要授权/.test(content) || /^\s*(?:·\s*)?✓\s*已信任本会话/.test(content);
  }
  if (content && typeof content === 'object' && typeof content.content === 'string') {
    return isPermissionNoticeContent(content.content);
  }
  return false;
}

/**
 * Text for a permission request card (live controlRequest or notice record).
 * @param {object|string} requestOrRecord
 * @returns {{ text: string, hint: string }}
 */
function buildPermissionCardText(requestOrRecord) {
  if (typeof requestOrRecord === 'string') {
    const text = requestOrRecord.replace(/^\s*(?:·\s*)?/, '').trim();
    return { text, hint: PERMISSION_HINT };
  }
  const rec = requestOrRecord && typeof requestOrRecord === 'object' ? requestOrRecord : {};
  const r = rec.request && typeof rec.request === 'object' ? rec.request : rec;
  const input = r.input && typeof r.input === 'object' ? r.input : {};
  const tool = String(r.tool_name || r.tool || input.tool || '工具').trim() || '工具';
  let text = `⚠ 需要授权 · ${tool}`;
  if (/^external_delegation$/i.test(tool) || /^external_delegation$/i.test(String(r.subtype || ''))) {
    const name = String(
      input.adapterName || input.adapter || input.displayName || input.name || ''
    ).trim();
    text = `⚠ 需要授权 · external_delegation${name ? ` → ${name}` : ''}`;
  } else if (input.level === 'L2') {
    text = text.replace('⚠', '◉');
  }
  if (input.action && input.scope && !/^external_delegation$/i.test(tool)) {
    text += ` · ${String(input.action).trim()}`;
  }
  return { text, hint: PERMISSION_HINT };
}

/** Text for a settled decision record (system card). */
function buildDecisionCardText(record) {
  const pn = require('./permissionNotice');
  const v = pn.decisionVerdict(record && record.decision);
  const tool = String((record && record.tool) || '').trim();
  const arg = String((record && (record.argSummary || record.argFull)) || '').trim();
  return `${v.mark}${v.label}${tool ? ` · ${tool}` : ''}${arg ? ` · ${arg}` : ''}`;
}

/**
 * Build gray SystemEventCard rows: one left gray bar `│ ` + text, wrapped by
 * display width. No four-sided border.
 *
 * @param {{text:string, hint?:string, cols?:number}} opts
 * @returns {string[]}
 */
function buildSystemCardLines({ text, hint = '', cols = 80 } = {}) {
  const cap = Math.max(12, Math.floor(Number(cols) || 80));
  const inner = Math.max(4, cap - 2);
  const body = String(text == null ? '' : text).trim();
  const h = String(hint == null ? '' : hint).trim();
  const rows = [];
  const all = h ? `${body}   ${h}` : body;
  for (const ln of wrapCjk(all, inner)) {
    rows.push('│ ' + ln);
  }
  return rows;
}

/** Quick y/n/a answer mapped to the same payload shape PermissionsPrompt emits. */
function quickDecision(request, ch) {
  const r = request && request.request ? request.request : request || {};
  const input = r && r.input && typeof r.input === 'object' ? r.input : {};
  const key = String(ch == null ? '' : ch).trim().toLowerCase();
  const level = String(input.level || '').toUpperCase();
  const typed = typeof input.requireTyped === 'string' && input.requireTyped ? input.requireTyped : 'YES';
  if (key === 'n') return false;
  if (key === 'y') {
    return level === 'L2' ? { behavior: 'allow', typed } : true;
  }
  if (key === 'a') {
    return level === 'L2'
      ? { behavior: 'allow-always', typed, scope: 'session' }
      : 'always';
  }
  return undefined;
}

module.exports = {
  PERMISSION_HINT,
  isStartupLogLine,
  extractStartupEvents,
  isPermissionNoticeContent,
  buildPermissionCardText,
  buildDecisionCardText,
  buildSystemCardLines,
  quickDecision,
};
