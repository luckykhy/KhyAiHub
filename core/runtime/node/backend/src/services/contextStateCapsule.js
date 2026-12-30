'use strict';

/**
 * contextStateCapsule.js — 压缩必保状态的确定性账本（纯叶子）。
 *
 * WHY THIS EXISTS：
 *   上下文压缩本质上是「有损摘要」：旧消息被折叠成一段自由文本，摘要模型漏掉的
 *   细节就永久消失。clueVault 保全了「约束/决策/锚/未决」四类线索，但继续干活还需
 *   要知道：原始目标、用户最新要求、碰过哪些文件、跑过什么命令、最近错误、下一步、
 *   以及产物在哪。这些没有一个确定性来源，全靠摘要模型的记性。
 *
 *   本叶子把这些状态按固定槽位抽出来、去重、限预算渲染。它不调模型、不写盘、
 *   不读 process.env（env 由调用方注入），因此可被逐字节确定性单测。压缩器把渲染
 *   结果同时放进摘要提示（告诉模型哪些必须活下来）和摘要消息（即使模型漏写，
 *   账本仍在上下文里）。下一次压缩先解析旧账本再合并，跨轮不丢、不涨。
 *
 * 与 clueVault 的分工：线索识别复用 clueVault.extractClues（单一判据真源），本叶子
 * 不复制那套正则；clueVault 渲染自己的台账，本叶子额外覆盖目标/最新要求/文件/
 * 命令/错误/下一步/产物。
 *
 * 契约：零 IO、确定性、绝不抛。门控 KHY_CONTEXT_CAPSULE（默认开，仅显式
 * 0/false/off/no 关）；关闭后 buildCapsule/mergeCapsule 返 '' → 接缝逐字节回退。
 *
 * @module services/contextStateCapsule
 */

const envFlagEnabled = require('../utils/envFlagEnabled');

const CAPSULE_MARKER = '[STATE-CAPSULE v1]';
const CAPSULE_END = '[/STATE-CAPSULE]';
const CAPSULE_TAG = 'state_capsule';
const DEFAULT_MAX_CHARS = 1600;
const MAX_CHARS = 4000;

/** 每槽上限。标量槽是 1（字符串），列表槽按条数截断。 */
const SLOT_LIMITS = Object.freeze({
  goal: 1,
  latest_request: 1,
  constraints: 8,
  decisions: 8,
  files: 12,
  commands: 8,
  errors: 6,
  open: 8,
  next_step: 1,
  artifacts: 6,
});

/** 摘要结构指令的固定段名（与槽位语义对应，供提示词与覆盖度检查共用）。 */
const SUMMARY_SECTIONS = Object.freeze([
  'Goal',
  'Decisions',
  'Constraints',
  'Progress',
  'Files',
  'Errors',
  'Open',
  'Next',
]);

const SCALAR_SLOTS = Object.freeze(['goal', 'latest_request', 'next_step']);
const LIST_SLOTS = Object.freeze([
  'constraints',
  'decisions',
  'files',
  'commands',
  'errors',
  'open',
  'artifacts',
]);

/** 渲染顺序即优先级：越靠前越先占预算。 */
const RENDER_ORDER = Object.freeze([
  'goal',
  'latest_request',
  'open',
  'errors',
  'constraints',
  'decisions',
  'files',
  'commands',
  'next_step',
  'artifacts',
]);

/** 预算不足时的丢弃顺序（最低价值先丢）。 */
const DROP_ORDER = Object.freeze([
  'artifacts',
  'commands',
  'files',
  'decisions',
  'constraints',
  'next_step',
  'errors',
  'open',
  'latest_request',
  'goal',
]);

/**
 * 门控判定（env 注入，叶子不碰 process.env）。默认开，仅显式关闭词关。
 * @param {object} [env]
 * @returns {boolean}
 */
function isEnabled(env) {
  return envFlagEnabled(env && env.KHY_CONTEXT_CAPSULE, true);
}

function _maxChars(opts) {
  const raw = Number(opts && opts.maxChars);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_MAX_CHARS;
  }
  return Math.max(400, Math.min(MAX_CHARS, Math.floor(raw)));
}

function _clip(s, n) {
  const t = String(s == null ? '' : s).trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function _norm(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function _emptySlots() {
  const out = {};
  for (const k of SCALAR_SLOTS) {
    out[k] = '';
  }
  for (const k of LIST_SLOTS) {
    out[k] = [];
  }
  return out;
}

/** 去重 + 截断，保持首次出现顺序。 */
function _dedupeCap(list, cap) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const text = _clip(item, 200);
    const key = _norm(text);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(text);
    if (out.length >= cap) {
      break;
    }
  }
  return out;
}

// ── 解析 ────────────────────────────────────────────────────────────────

/**
 * 从任意文本里解析所有账本块并合并。块外内容一律忽略（现有摘要里可能夹带旧账本）。
 * @param {string} text
 * @returns {object} slots
 */
function parseCapsule(text) {
  try {
    const slots = _emptySlots();
    const s = String(text || '');
    let from = 0;
    while (from < s.length) {
      const start = s.indexOf(CAPSULE_MARKER, from);
      if (start < 0) {
        break;
      }
      const bodyStart = start + CAPSULE_MARKER.length;
      let end = s.indexOf(CAPSULE_END, bodyStart);
      if (end < 0) {
        const nextTag = s.indexOf('\n</', bodyStart);
        end = nextTag >= 0 ? nextTag : s.length;
      }
      _parseBlockInto(slots, s.slice(bodyStart, end));
      from = end + 1;
    }
    return slots;
  } catch {
    return _emptySlots();
  }
}

function _parseBlockInto(slots, block) {
  let currentList = null;
  for (const rawLine of String(block).split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const item = /^[-*]\s+(.+)$/.exec(line);
    if (item && currentList) {
      slots[currentList].push(item[1].trim());
      continue;
    }
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!kv || slots[kv[1]] === undefined) {
      currentList = null;
      continue;
    }
    const key = kv[1];
    const val = kv[2].trim();
    if (Array.isArray(slots[key])) {
      currentList = key;
      if (val) {
        slots[key].push(val);
      }
    } else {
      slots[key] = val;
      currentList = null;
    }
  }
}

/** 消息里夹带的旧账本（跨轮承接）。 */
function _carriedSlots(messages) {
  const slots = _emptySlots();
  for (const msg of messages || []) {
    const text = _contentText(msg);
    if (text.includes(CAPSULE_MARKER)) {
      const parsed = parseCapsule(text);
      for (const k of SCALAR_SLOTS) {
        if (!slots[k] && parsed[k]) {
          slots[k] = parsed[k];
        }
      }
      for (const k of LIST_SLOTS) {
        slots[k] = _dedupeCap([...slots[k], ...parsed[k]], SLOT_LIMITS[k]);
      }
    }
  }
  return slots;
}

// ── 消息读取 ────────────────────────────────────────────────────────────

function _contentText(msg) {
  if (!msg || typeof msg !== 'object') {
    return '';
  }
  const c = msg.content;
  if (typeof c === 'string') {
    return c;
  }
  if (Array.isArray(c)) {
    const parts = [];
    for (const b of c) {
      if (b && b.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function _isToolResult(msg) {
  if (!msg) {
    return false;
  }
  if (msg.role === 'tool' || msg.role === 'function') {
    return true;
  }
  if (Array.isArray(msg.content) && msg.content.some((b) => b && b.type === 'tool_result')) {
    return true;
  }
  const text = _contentText(msg);
  return text.includes('[Tool execution results]') || text.includes('[Tool Result]');
}

/** 摘要/锚点/账本等派生文本不参与「目标/最新要求」抽取。 */
const _DERIVED_MARKERS = Object.freeze([
  '<compressed_context>',
  '<original_task>',
  CAPSULE_MARKER,
  '[CLUE-LEDGER',
  '<clue_ledger>',
]);

function _isDerived(text) {
  return _DERIVED_MARKERS.some((mk) => String(text || '').includes(mk));
}

// 与 contextCompressor.BASE64_DATA_RE 同形：媒体载荷不得进账本（否则会随提示词外发）。
const MEDIA_DATA_URL_RE = /data:[^;]+;base64,[A-Za-z0-9+/=]{100,}/g;

/** 剥掉 base64 媒体载荷（图片等），只留可读占位。 */
function _stripMedia(text) {
  return String(text || '').replace(MEDIA_DATA_URL_RE, '[media]');
}

/** 剥掉账本块，避免旧账本内容被当成新对话再抽一遍。 */
function _stripCapsuleBlocks(text) {
  let out = String(text || '');
  let from = 0;
  for (;;) {
    const start = out.indexOf(CAPSULE_MARKER, from);
    if (start < 0) {
      break;
    }
    let end = out.indexOf(CAPSULE_END, start);
    end = end < 0 ? out.length : end + CAPSULE_END.length;
    out = out.slice(0, start) + '\n' + out.slice(end);
    from = start + 1;
  }
  return out;
}

// ── 抽取 ────────────────────────────────────────────────────────────────

const _FILE_RE =
  /(?:[A-Za-z]:)?[\\/]?[\w.@+-]+(?:[\\/][\w.@+-]+)*\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|py|vue|sh|cmd|bat|ps1|yml|yaml|toml|sql|css|scss|html)/g;

const _COMMAND_LINE_RE = /^\s*(?:\$|>|PS>|cmd>)\s*(.{2,160})$/gm;
const _ERROR_LINE_RE =
  /\b(?:Error|ERROR|FAIL|FAILED|failed|Exception|exception|panic|PANIC|fatal|FATAL)\b|exit code\s*[1-9]|exitCode[^\n]*[1-9]/;
const _OPEN_LINE_RE = /\bTODO\b|\bFIXME\b|\bTBD\b|待办|待确认|待定|未决|下一步|pending/i;
const _NEXT_STEP_RE = /下一步|接下来|继续|还需|需要(?:再|先)|next step|next:/i;
const _ARTIFACT_RE =
  /<persisted-output path=["']([^"']+)["']|Full output saved to:\s*(\S+)|saved to\s+([^\s;]+)/g;

function _pushUnique(list, value, cap) {
  const text = _clip(value, 160);
  if (!text) {
    return;
  }
  const key = _norm(text);
  if (list.some((x) => _norm(x) === key)) {
    return;
  }
  if (list.length < cap) {
    list.push(text);
  }
}

function _toolCallEntries(msg) {
  const out = [];
  if (!msg) {
    return out;
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc) {
        continue;
      }
      out.push({
        name: (tc.function && tc.function.name) || tc.name || 'tool',
        args: tc.function ? tc.function.arguments : tc.arguments,
      });
    }
  }
  if (msg.function_call) {
    out.push({ name: msg.function_call.name || 'tool', args: msg.function_call.arguments });
  }
  if (Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (b && b.type === 'tool_use') {
        out.push({ name: b.name || 'tool', args: b.input });
      }
    }
  }
  return out;
}

function _parseArgs(args) {
  if (args && typeof args === 'object') {
    return args;
  }
  try {
    const v = JSON.parse(String(args || ''));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * 从消息集合抽取槽位。纯函数，不修正入参。
 * @param {Array} messages
 * @param {object} [opts] { taskSnapshot }
 * @returns {object} slots
 */
function _extractSlots(messages, opts) {
  const slots = _emptySlots();
  const list = Array.isArray(messages) ? messages : [];

  for (let i = 0; i < list.length; i++) {
    const msg = list[i];
    if (!msg || msg.role === 'system') {
      continue;
    }
    const raw = _contentText(msg);
    // 派生文本（旧摘要/原任务锚/台账/账本）不参与抽取：它们已被承接机制处理，
    // 再扫一遍会把上一轮的内容当成新事实（例如重复计入同一张图片路径）。
    if (_isDerived(raw)) {
      continue;
    }
    const text = _stripMedia(_stripCapsuleBlocks(raw));

    if (msg.role === 'user' && !_isToolResult(msg) && text.trim()) {
      if (!slots.goal) {
        slots.goal = _clip(text, 200);
      }
      slots.latest_request = _clip(text, 240);
    }

    _collectFiles(slots.files, text);
    _collectLines(slots.errors, text, _ERROR_LINE_RE, SLOT_LIMITS.errors);
    _collectLines(slots.open, text, _OPEN_LINE_RE, SLOT_LIMITS.open);
    _collectArtifacts(slots.artifacts, text);

    const cmds = _COMMAND_LINE_RE.exec(text);
    _COMMAND_LINE_RE.lastIndex = 0;
    if (cmds) {
      _pushUnique(slots.commands, cmds[1], SLOT_LIMITS.commands);
    }

    for (const call of _toolCallEntries(msg)) {
      const args = _parseArgs(call.args);
      const command = args.command || args.cmd || args.shell;
      _pushUnique(
        slots.commands,
        command ? `${call.name}: ${_clip(command, 120)}` : call.name,
        SLOT_LIMITS.commands
      );
      const fileArg = args.file_path || args.path || args.file;
      if (fileArg) {
        _pushUnique(slots.files, String(fileArg), SLOT_LIMITS.files);
      }
    }

    if (msg.role === 'assistant' && text.trim() && _NEXT_STEP_RE.test(text)) {
      const line = text.split('\n').find((l) => _NEXT_STEP_RE.test(l)) || text;
      slots.next_step = _clip(line, 200);
    }

    if (msg.isError || msg.is_error || (Number(msg.exitCode) || 0) !== 0) {
      _pushUnique(slots.errors, text.split('\n')[0] || 'tool error', SLOT_LIMITS.errors);
    }
  }

  // 线索四类复用 clueVault 的单一判据真源（不复制正则）。
  try {
    const clues = require('./clueVault').extractClues(list);
    for (const c of clues || []) {
      if (!c) {
        continue;
      }
      if (c.kind === 'constraint') {
        _pushUnique(slots.constraints, c.text, SLOT_LIMITS.constraints);
      } else if (c.kind === 'decision') {
        _pushUnique(slots.decisions, c.text, SLOT_LIMITS.decisions);
      } else if (c.kind === 'open') {
        _pushUnique(slots.open, c.text, SLOT_LIMITS.open);
      }
    }
  } catch {
    /* clueVault unavailable → capsule keeps its own slots */
  }

  const snapshot = opts && typeof opts.taskSnapshot === 'string' ? opts.taskSnapshot : '';
  for (const line of snapshot.split('\n')) {
    if (line.trim()) {
      _pushUnique(slots.open, `[tasks] ${line.trim()}`, SLOT_LIMITS.open);
    }
  }
  return slots;
}

function _collectFiles(out, text) {
  _FILE_RE.lastIndex = 0;
  let m;
  while ((m = _FILE_RE.exec(String(text || ''))) !== null) {
    const p = m[0];
    if (p.length >= 4) {
      _pushUnique(out, p, SLOT_LIMITS.files);
    }
    if (out.length >= SLOT_LIMITS.files) {
      break;
    }
  }
}

function _collectLines(out, text, re, cap) {
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (t && t.length <= 240 && re.test(t)) {
      _pushUnique(out, t, cap);
    }
    if (out.length >= cap) {
      return;
    }
  }
}

function _collectArtifacts(out, text) {
  _ARTIFACT_RE.lastIndex = 0;
  let m;
  while ((m = _ARTIFACT_RE.exec(String(text || ''))) !== null) {
    const p = m[1] || m[2] || m[3];
    if (p) {
      _pushUnique(out, p, SLOT_LIMITS.artifacts);
    }
  }
}

// ── 合并与渲染 ──────────────────────────────────────────────────────────

/**
 * 合并两份槽位：目标/约束/决策偏「早」，最新要求/文件/错误/下一步偏「新」。
 * @param {object} prior
 * @param {object} next
 * @returns {object}
 */
function _merge(prior, next) {
  const out = _emptySlots();
  out.goal = (prior && prior.goal) || (next && next.goal) || '';
  out.latest_request = (next && next.latest_request) || (prior && prior.latest_request) || '';
  out.next_step = (next && next.next_step) || (prior && prior.next_step) || '';
  for (const k of LIST_SLOTS) {
    const preferRecent = k !== 'constraints' && k !== 'decisions';
    const p = (prior && prior[k]) || [];
    const n = (next && next[k]) || [];
    out[k] = _dedupeCap(preferRecent ? [...n, ...p] : [...p, ...n], SLOT_LIMITS[k]);
  }
  return out;
}

function _renderSlot(key, val) {
  if (Array.isArray(val)) {
    if (!val.length) {
      return '';
    }
    return `${key}:\n` + val.map((v) => `- ${v}`).join('\n');
  }
  return val ? `${key}: ${val}` : '';
}

function _bodyOf(slots) {
  return RENDER_ORDER.map((k) => _renderSlot(k, slots[k]))
    .filter(Boolean)
    .join('\n');
}

function _trimToBudget(slots, budget) {
  const out = {};
  for (const k of RENDER_ORDER) {
    out[k] = Array.isArray(slots[k]) ? slots[k].slice() : slots[k];
  }
  for (const key of DROP_ORDER) {
    while (_bodyOf(out).length > budget) {
      const v = out[key];
      if (Array.isArray(v) && v.length) {
        v.pop();
      } else if (!Array.isArray(v) && v) {
        out[key] = '';
      } else {
        break;
      }
    }
  }
  return out;
}

/**
 * 渲染账本文本。空槽位不渲染；超预算按 DROP_ORDER 从最低价值槽位开始丢。
 * @param {object} slots
 * @param {object} [opts] { maxChars }
 * @returns {string}
 */
function renderCapsule(slots, opts) {
  try {
    const src = slots && typeof slots === 'object' ? slots : _emptySlots();
    const overhead = CAPSULE_MARKER.length + CAPSULE_END.length + 2;
    const budget = Math.max(0, _maxChars(opts) - overhead);
    const trimmed = _trimToBudget(src, budget);
    let body = _bodyOf(trimmed);
    if (!body) {
      return '';
    }
    if (body.length > budget) {
      body = body.slice(0, Math.max(0, budget - 1)) + '…';
    }
    return `${CAPSULE_MARKER}\n${body}\n${CAPSULE_END}`;
  } catch {
    return '';
  }
}

/**
 * 从消息集合构建账本（含消息里夹带的旧账本承接）。
 * @param {Array} messages
 * @param {object} [opts] { maxChars, taskSnapshot, env }
 * @returns {string}
 */
function buildCapsule(messages, opts) {
  try {
    const o = opts || {};
    if (!isEnabled(o.env)) {
      return '';
    }
    const merged = _merge(_carriedSlots(messages), _extractSlots(messages, o));
    return renderCapsule(merged, o);
  } catch {
    return '';
  }
}

/**
 * 增量路径：旧摘要文本里的账本先承接，再并入本轮新折叠消息。
 * @param {string} priorText
 * @param {Array} newMessages
 * @param {object} [opts] { maxChars, taskSnapshot, env }
 * @returns {string}
 */
function mergeCapsule(priorText, newMessages, opts) {
  try {
    const o = opts || {};
    if (!isEnabled(o.env)) {
      return '';
    }
    const merged = _merge(
      _merge(parseCapsule(priorText), _carriedSlots(newMessages)),
      _extractSlots(newMessages, o)
    );
    return renderCapsule(merged, o);
  } catch {
    return '';
  }
}

/**
 * 结构化摘要模板指令（纯文本，不解析模型输出）：让摘要围绕固定段组织，
 * 与账本槽位一一对应。空槽可省略，但不得改段名。
 * @returns {string}
 */
function summaryStructureInstruction() {
  return (
    '[Summary structure] Keep the capsule verbatim and organize the summary with these ' +
    `headers, in order (omit empty ones): ${SUMMARY_SECTIONS.join(' / ')}.`
  );
}

/**
 * 摘要覆盖度：返回 SUMMARY_SECTIONS 中未在文本里出现的段名。
 * 只做大小写不敏感的段名探测，不解析正文；用于审计与兜底提示。
 * @param {string} summaryText
 * @returns {string[]}
 */
function missingSummarySections(summaryText) {
  const text = String(summaryText || '').toLowerCase();
  if (!text) {
    return SUMMARY_SECTIONS.slice();
  }
  return SUMMARY_SECTIONS.filter((s) => !text.includes(s.toLowerCase()));
}

/**
 * 工作集（被读写过的文件路径）供 pin split 使用。与账本门控解耦：调用方决定是否使用。
 * @param {Array} messages
 * @param {object} [opts]
 * @returns {string[]}
 */
function extractWorkingSet(messages, opts) {
  try {
    return _extractSlots(messages, opts || {}).files.slice();
  } catch {
    return [];
  }
}

module.exports = {
  CAPSULE_MARKER,
  CAPSULE_END,
  CAPSULE_TAG,
  DEFAULT_MAX_CHARS,
  MAX_CHARS,
  SLOT_LIMITS,
  SUMMARY_SECTIONS,
  isEnabled,
  parseCapsule,
  renderCapsule,
  buildCapsule,
  mergeCapsule,
  extractWorkingSet,
  summaryStructureInstruction,
  missingSummarySections,
};
