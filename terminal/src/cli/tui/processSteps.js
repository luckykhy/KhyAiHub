'use strict';

/**
 * processSteps — pure projection of the existing TUI process flow into the
 * sidebar "过程" panel model and the main-area one-line summary.
 *
 * Sources (first present wins, all already produced by useQueryBridge):
 *   streaming.timelineItems → streaming.timeline → streaming.{thinking,tools,text}
 *   committed assistant.timelineItems → assistant.timeline → reasoning/content
 *
 * Output step shape: { index, type, title, durationMs, running, status }
 *   type ∈ Clarifying | Thinking | Tool | Answering
 * No state is owned here and no IO is performed; callers pass `now`/timeline.
 */

const thinkingSteps = require('./thinkingSteps');
const { truncateCjk } = require('./wrapCjk');

let toolDisplayLine = null;
try {
  toolDisplayLine = require('../toolDisplayLine');
} catch {
  toolDisplayLine = null;
}

const TYPES = Object.freeze({
  CLARIFYING: 'Clarifying',
  THINKING: 'Thinking',
  TOOL: 'Tool',
  ANSWERING: 'Answering',
});

const MAX_TITLE_COLS = 56;
const CLARIFY_RE = /(?:clarif|澄清|明确(?:问题|需求|意图)|确认(?:问题|需求|意图)|理解(?:问题|需求|意图))/i;
const SPINNER_FRAMES = ['◐', '◓', '◑', '◒'];

function formatDuration(ms) {
  return thinkingSteps.formatDuration(ms);
}

function spinnerFrame(now) {
  const n = _num(now, 0);
  const idx = Math.abs(Math.floor(n / 160)) % SPINNER_FRAMES.length;
  return SPINNER_FRAMES[idx] || SPINNER_FRAMES[0];
}

function _num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function _oneLine(text) {
  return thinkingSteps
    .stripAnsi(String(text == null ? '' : text))
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeTitle(text, maxCols = MAX_TITLE_COLS) {
  const one = _oneLine(text).replace(/^\s*(?:\d{1,2}[.、)]|[-*•])\s*/, '');
  if (!one) return '';
  return truncateCjk(one, Math.max(4, Math.floor(Number(maxCols) || MAX_TITLE_COLS)));
}

function _classifyThinking(summary) {
  const s = String(summary || '');
  return CLARIFY_RE.test(s) || /[?？]\s*$/.test(s)
    ? TYPES.CLARIFYING
    : TYPES.THINKING;
}

function _toolTitle(name, input) {
  const nm = String(name || 'tool');
  try {
    if (toolDisplayLine && typeof toolDisplayLine.toolVerb === 'function') {
      const verb = toolDisplayLine.toolVerb(nm) || nm;
      const target =
        typeof toolDisplayLine.toolTarget === 'function'
          ? toolDisplayLine.toolTarget(nm, input, { env: process.env, cwd: process.cwd() })
          : '';
      const one = [verb, target].filter(Boolean).join(' ').trim();
      if (one) return summarizeTitle(one);
    }
  } catch {
    /* fall through to raw tool name */
  }
  return summarizeTitle(nm) || 'tool';
}

function _toolTitleFromTool(tool) {
  if (!tool || typeof tool !== 'object') return 'tool';
  const name = tool.name || tool.toolName || tool.tool || 'tool';
  const input =
    tool.input ?? tool.args ?? tool.parameters ?? tool.arguments ?? {};
  return _toolTitle(name, input);
}

function _isErrorResult(result) {
  return !!(
    result &&
    (result.isError === true ||
      result.is_error === true ||
      result.error ||
      result.success === false)
  );
}

function _reindex(steps) {
  return steps.map((step, i) => ({ ...step, index: i + 1 }));
}

// 连续同型且标题近似（规范化后 hash 相同或相似度 > 0.85）的步骤合并到上一步。
// 耗时不累加：有 startedAt/endedAt 时按「首次开始 → 最新结束」跨度算，无时间戳取较大值；
// 重复确认步骤不会再虚增 stepCount 或把同一段时间算两遍。
function dedupeProcessSteps(steps, threshold = thinkingSteps.SIMILARITY_THRESHOLD) {
  const out = [];
  for (const raw of Array.isArray(steps) ? steps : []) {
    if (!raw || typeof raw !== 'object') continue;
    const step = { ...raw };
    const prev = out[out.length - 1];
    const sameType = prev && String(prev.type || '') === String(step.type || '');
    if (sameType && thinkingSteps.isSimilarText(prev.title || '', step.title || '', threshold)) {
      thinkingSteps.mergeStepTiming(prev, step);
      if (step.running) {
        prev.running = true;
        prev.status = step.status;
      } else if (prev.running && !step.running) {
        prev.running = false;
        prev.status = step.status || 'done';
      } else if (String(step.status || '') === 'error') {
        prev.status = 'error';
      }
      prev.mergedCount = (Number(prev.mergedCount) || 1) + (Number(step.mergedCount) || 1);
      continue;
    }
    out.push(step);
  }
  return out;
}

// 右侧栏阶段聚合：同一类阶段只占一行（Clarifying / Thinking / Tool / Answering），
// 展示状态与累计耗时；主视图保留可折叠的逐步详情。
const STAGE_ORDER = [TYPES.CLARIFYING, TYPES.THINKING, TYPES.TOOL, TYPES.ANSWERING];
function summarizeStages(steps) {
  const byType = new Map();
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || !step.type) continue;
    const type = String(step.type);
    const cur =
      byType.get(type) ||
      { type, status: 'done', running: false, durationMs: 0, count: 0, title: '' };
    cur.count += 1;
    cur.durationMs += _num(step.durationMs, 0);
    if (step.running) {
      cur.running = true;
      cur.status = step.status || 'running';
      cur.title = step.title || cur.title;
    } else if (String(step.status || '') === 'error') {
      cur.status = 'error';
      if (!cur.title) cur.title = step.title || '';
    } else if (!cur.title) {
      cur.title = step.title || '';
    }
    byType.set(type, cur);
  }
  return STAGE_ORDER.filter((t) => byType.has(t)).map((t) => byType.get(t));
}

function _sumDuration(steps) {
  let total = 0;
  for (const step of Array.isArray(steps) ? steps : []) {
    total += _num(step && step.durationMs, 0);
  }
  return total;
}

function _itemStart(item, fallback) {
  const v = _num(item && (item.startedAt ?? item.at), 0);
  return v > 0 ? v : fallback;
}

function _itemEnd(item, nextStart, fallback) {
  const v = _num(item && (item.completedAt ?? item.endedAt), 0);
  if (v > 0) return v;
  if (nextStart > 0) return nextStart;
  return fallback;
}

function _nextStart(list, from, fallback) {
  for (let i = from; i < list.length; i += 1) {
    const it = list[i];
    if (!it || typeof it !== 'object') continue;
    const v = _num(it.startedAt ?? it.at, 0);
    if (v > 0) return v;
  }
  return fallback;
}

function _itemSpanDuration(item, start, end) {
  const explicit = _num(item && (item.elapsedMs ?? item.durationMs), 0);
  if (explicit > 0) return explicit;
  if (start > 0 && end > start) return end - start;
  return 0;
}

function _thinkingStepsFromText(text, durationMs, opts = {}) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const built = thinkingSteps.buildThinkingSteps({
    entries: [{ type: 'thinking', text: raw, durationMs: _num(durationMs, 0) }],
  });
  const last = built.length - 1;
  return built.map((s, i) => ({
    type: _classifyThinking(s.summary),
    title: s.summary || summarizeTitle(s.text),
    durationMs: _num(s.durationMs, 0),
    running: !!(opts.running && i === last),
    status: opts.running && i === last ? 'running' : 'done',
  }));
}

function _thinkingGroupSteps(group, opts, fallbackStart, fallbackEnd, nextStart) {
  if (!group.length) return [];
  const gStart = _itemStart(group[0], fallbackStart);
  const gEnd = _itemEnd(group[group.length - 1], nextStart || fallbackEnd, fallbackEnd);
  let explicit = 0;
  for (const it of group) {
    const d = _num(it && (it.elapsedMs ?? it.durationMs), 0);
    if (d > 0) explicit += d;
  }
  const totalMs = explicit > 0 ? explicit : Math.max(0, gEnd - gStart);
  const tail = opts.tail === true;
  const streaming = group.some((it) => it && it.state === 'streaming');
  const running = !!(opts.running && tail && (streaming || !nextStart || nextStart === fallbackEnd));
  const text = group
    .map((it) => String((it && it.text) || ''))
    .join('\n')
    .trim();
  return _thinkingStepsFromText(text, totalMs, { running });
}

function _itemToToolStep(item, opts, fallbackStart, fallbackEnd) {
  const running = String(item.status || item.state || '').toLowerCase() === 'running';
  const error = String(item.status || '').toLowerCase() === 'error';
  const start = _itemStart(item, fallbackStart);
  const end = _itemEnd(item, 0, fallbackEnd);
  let dur = _num(item.elapsedMs, 0);
  if (!(dur > 0)) {
    dur = running && start > 0 ? Math.max(0, opts.now - start) : Math.max(0, end - start);
  }
  return {
    type: TYPES.TOOL,
    title: _toolTitleFromTool({
      name: item.name,
      input: item.input,
    }),
    durationMs: dur,
    running,
    status: error ? 'error' : running ? 'running' : 'done',
  };
}

function _toolEntryToStep(tool, opts) {
  if (!tool || typeof tool !== 'object') return null;
  const result = tool.result ?? null;
  const running = !result && !!opts.running;
  const error = !!result && _isErrorResult(result);
  let dur = _num(tool.durationMs ?? (result && result.durationMs), 0);
  if (!(dur > 0) && running) {
    const start = _num(tool.startedAt ?? opts.turnStartedAt, 0);
    if (start > 0) dur = Math.max(0, opts.now - start);
  }
  return {
    type: TYPES.TOOL,
    title: _toolTitleFromTool(tool),
    durationMs: dur,
    running,
    status: error ? 'error' : running ? 'running' : 'done',
  };
}

/**
 * Project TimelineStore items ({kind, state, text, name, input, status,
 * startedAt, completedAt, elapsedMs, at}) into ordered process steps.
 */
function stepsFromTimelineItems(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const now = _num(opts.now, Date.now());
  const startedAt = _num(opts.startedAt, 0);
  const endedAt = _num(opts.endedAt, 0);
  const fallbackEnd = endedAt > 0 ? endedAt : now;
  const fallbackStart = startedAt > 0 ? startedAt : now;
  const out = [];
  let i = 0;
  while (i < list.length) {
    const item = list[i];
    if (!item || typeof item !== 'object') {
      i += 1;
      continue;
    }
    const kind = String(item.kind || item.type || '').toLowerCase();
    if (kind === 'thinking') {
      let j = i;
      const group = [];
      while (
        j < list.length &&
        list[j] &&
        String(list[j].kind || list[j].type || '').toLowerCase() === 'thinking'
      ) {
        group.push(list[j]);
        j += 1;
      }
      const nextStart = _nextStart(list, j, fallbackEnd);
      out.push(
        ..._thinkingGroupSteps(
          group,
          { ...opts, now, running: opts.running, tail: j >= list.length, tailEnd: fallbackEnd },
          fallbackStart,
          fallbackEnd,
          j >= list.length ? fallbackEnd : nextStart
        )
      );
      i = j;
      continue;
    }
    if (kind === 'narration') {
      // 网关心跳 / 密钥池跳过 / 失败切换是状态播报（source=status），不是逻辑步骤；
      // 计入会把一个直接失败的回合撑成十几步「Clarifying」。
      if (item.source === 'status') {
        i += 1;
        continue;
      }
      const title = summarizeTitle(item.text);
      if (title) {
        const nextStart = _nextStart(list, i + 1, fallbackEnd);
        const start = _itemStart(item, fallbackStart);
        const end = _itemEnd(item, nextStart || fallbackEnd, fallbackEnd);
        out.push({
          type: TYPES.CLARIFYING,
          title,
          durationMs: _itemSpanDuration(item, start, end),
          running: false,
          status: 'done',
        });
      }
      i += 1;
      continue;
    }
    if (kind === 'tool') {
      out.push(_itemToToolStep(item, { ...opts, now }, fallbackStart, fallbackEnd));
      i += 1;
      continue;
    }
    if (kind === 'answer' || kind === 'pending') {
      let j = i;
      const group = [];
      while (
        j < list.length &&
        list[j] &&
        ['answer', 'pending'].includes(String(list[j].kind || list[j].type || '').toLowerCase())
      ) {
        group.push(list[j]);
        j += 1;
      }
      const nextStart = _nextStart(list, j, fallbackEnd);
      const gStart = _itemStart(group[0], fallbackStart);
      const gEnd = _itemEnd(group[group.length - 1], nextStart || fallbackEnd, fallbackEnd);
      const tail = j >= list.length;
      const streaming = group.some((it) => it && it.state === 'streaming');
      const running = !!(opts.running && tail && streaming);
      const text = group
        .map((it) => String((it && it.text) || ''))
        .join('\n')
        .trim();
      out.push({
        type: TYPES.ANSWERING,
        title: summarizeTitle(text) || '生成回答',
        durationMs: Math.max(0, gEnd - gStart),
        running,
        status: running ? 'running' : 'done',
      });
      i = j;
      continue;
    }
    i += 1;
  }
  return _reindex(out);
}

/**
 * Project the legacy/committed `timeline` entries ({type:'thinking'|'tool'|
 * 'tools'|'text', ...}) into process steps. Kept alongside timelineItems so
 * old records and non-TimelineStore fallbacks render identically.
 */
function stepsFromTimelineEntries(entries, opts = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const now = _num(opts.now, Date.now());
  const endedAt = _num(opts.endedAt, 0);
  const fallbackEnd = endedAt > 0 ? endedAt : now;
  const fallbackStart = _num(opts.startedAt, 0) || now;
  const out = [];
  let i = 0;
  while (i < list.length) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object') {
      i += 1;
      continue;
    }
    const type = String(entry.type || '');
    if (type === 'thinking') {
      let j = i;
      const group = [];
      while (j < list.length && list[j] && list[j].type === 'thinking') {
        if (String(list[j].text || '').trim()) group.push(list[j]);
        j += 1;
      }
      if (group.length > 0) {
        const allStamped = group.every((e) => _num(e.durationMs, 0) > 0);
        const tail = j >= list.length;
        const running = !!(opts.running && tail);
        const lastStartFallback = _num(opts.thinkingStartedAt ?? opts.turnStartedAt, 0);
        const elapsed =
          tail && opts.running && lastStartFallback > 0
            ? Math.max(0, now - lastStartFallback)
            : 0;
        let built;
        if (allStamped) {
          built = thinkingSteps.buildThinkingSteps({
            entries: group.map((e) => ({
              type: 'thinking',
              text: String(e.text || ''),
              durationMs: _num(e.durationMs, 0),
            })),
          });
        } else {
          built = thinkingSteps.buildThinkingSteps({
            text: group.map((e) => String(e.text || '')).join('\n'),
            totalDurationMs: elapsed || _num(group[0].durationMs, 0),
          });
        }
        const last = built.length - 1;
        built.forEach((s, k) => {
          out.push({
            type: _classifyThinking(s.summary),
            title: s.summary || summarizeTitle(s.text),
            durationMs: _num(s.durationMs, 0),
            running: running && k === last,
            status: running && k === last ? 'running' : 'done',
          });
        });
      }
      i = j;
      continue;
    }
    if (type === 'tool') {
      const step = _toolEntryToStep(entry.tool, { ...opts, now, turnStartedAt: opts.turnStartedAt });
      if (step) out.push(step);
      i += 1;
      continue;
    }
    if (type === 'tools') {
      for (const tool of Array.isArray(entry.tools) ? entry.tools : []) {
        const step = _toolEntryToStep(tool, { ...opts, now, turnStartedAt: opts.turnStartedAt });
        if (step) out.push(step);
      }
      i += 1;
      continue;
    }
    if (type === 'text') {
      let j = i;
      const parts = [];
      while (j < list.length && list[j] && list[j].type === 'text') {
        const t = String(list[j].text || '').trim();
        if (t) parts.push(t);
        j += 1;
      }
      if (parts.length > 0) {
        const laterProcess = list.slice(j).some(
          (e) =>
            e &&
            (e.type === 'tool' ||
              e.type === 'tools' ||
              (e.type === 'thinking' && String(e.text || '').trim()))
        );
        const tail = j >= list.length;
        const running = !!(opts.running && tail && !laterProcess);
        const started = _num(opts.answerStartedAt, 0);
        const dur = running && started > 0 ? Math.max(0, now - started) : 0;
        out.push({
          type: laterProcess ? TYPES.CLARIFYING : TYPES.ANSWERING,
          title: summarizeTitle(parts.join('\n')) || '生成回答',
          durationMs: dur,
          running,
          status: running ? 'running' : 'done',
        });
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return _reindex(out);
}

function stepsFromLegacyStreaming(streaming, opts = {}) {
  const list = [];
  const now = _num(opts.now, Date.now());
  const thinkingText = String((streaming && streaming.thinking) || '').trim();
  const tools = Array.isArray(streaming && streaming.tools) ? streaming.tools : [];
  const text = String((streaming && streaming.text) || '').trim();
  if (thinkingText) {
    const started = _num(
      (streaming && streaming.thinkingStartedAt) ?? opts.thinkingStartedAt ?? opts.turnStartedAt,
      0
    );
    const stillThinking = opts.running && !text && tools.length === 0;
    const dur = stillThinking && started > 0 ? Math.max(0, now - started) : 0;
    list.push(..._thinkingStepsFromText(thinkingText, dur, { running: stillThinking }));
  }
  for (const tool of tools) {
    const step = _toolEntryToStep(tool, { ...opts, now, running: opts.running });
    if (step) list.push(step);
  }
  if (text) {
    const running = !!(opts.running && !tools.some((t) => t && !t.result));
    list.push({
      type: TYPES.ANSWERING,
      title: summarizeTitle(text) || '生成回答',
      durationMs: 0,
      running,
      status: running ? 'running' : 'done',
    });
  }
  return _reindex(list);
}

function _statusMeta(input = {}) {
  const ts = String(input.taskStatus || '').toLowerCase();
  const st = String(input.status || '').toLowerCase();
  if (
    ts === 'running' ||
    ts === 'waiting_permission' ||
    (st && st !== 'idle' && st !== 'done')
  ) {
    return { running: true, label: '进行中' };
  }
  if (ts === 'partial') return { running: false, label: '部分完成' };
  if (ts === 'failed') return { running: false, label: '失败' };
  if (ts === 'cancelled') return { running: false, label: '已取消' };
  if (ts === 'succeeded') return { running: false, label: '已完成' };
  return { running: false, label: '待命中' };
}

function _assistantMessagesForLastTurn(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let start = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i] && list[i].role === 'user') {
      start = i + 1;
      break;
    }
  }
  if (start < 0) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] && list[i].role === 'assistant') return [list[i]];
    }
    return [];
  }
  return list.slice(start).filter((m) => m && m.role === 'assistant');
}

function _stepsFromAssistantMessages(messages, opts) {
  const items = [];
  const timelines = [];
  let lastText = null;
  for (const msg of messages) {
    if (Array.isArray(msg.timelineItems) && msg.timelineItems.length > 0) {
      items.push(...msg.timelineItems);
    }
    if (Array.isArray(msg.timeline) && msg.timeline.length > 0) {
      timelines.push(...msg.timeline);
    }
    if (String(msg.reasoning || msg.thinking || msg.content || '').trim()) {
      lastText = msg;
    }
  }
  if (items.length > 0) {
    return stepsFromTimelineItems(items, opts);
  }
  if (timelines.length > 0) {
    return stepsFromTimelineEntries(timelines, opts);
  }
  if (!lastText) return [];
  const out = [];
  const reasoning = String(lastText.reasoning || lastText.thinking || '').trim();
  if (reasoning) {
    out.push(..._thinkingStepsFromText(reasoning, _num(opts.reasoningDurationMs, 0), { running: false }));
  }
  const content = String(lastText.content || '').trim();
  if (content) {
    out.push({
      type: TYPES.ANSWERING,
      title: summarizeTitle(content) || '生成回答',
      durationMs: 0,
      running: false,
      status: 'done',
    });
  }
  return _reindex(out);
}

function _finishProcess(input, steps, statusMeta, fallbackMs) {
  const uniqueSteps = dedupeProcessSteps(steps);
  const sum = _sumDuration(uniqueSteps);
  const totalMs =
    _num(input.turnDurationMs, 0) > 0 ? _num(input.turnDurationMs, 0) : sum > 0 ? sum : _num(fallbackMs, 0);
  const status =
    statusMeta.label === '待命中' && uniqueSteps.length > 0
      ? { running: false, label: '已完成' }
      : statusMeta;
  return {
    steps: _reindex(uniqueSteps),
    stepCount: uniqueSteps.length,
    stages: summarizeStages(uniqueSteps),
    running: status.running,
    statusLabel: status.label,
    statusIcon: status.running ? spinnerFrame(input.nowTick) : '',
    totalMs,
    totalLabel: formatDuration(totalMs) || '—',
  };
}

// ActiveDraft 的 steps 是唯一权威步骤列表；渲染只做投影，不各自追加。
function stepsFromActiveDraft(draft, opts = {}) {
  if (!draft || !Array.isArray(draft.steps)) return [];
  const now = _num(opts.now, Date.now());
  const visible = draft.steps.filter((s) => s && !s.suppressed);
  return visible.map((s, i) => {
    const running = !!s.running;
    let dur = _num(s.durationMs, 0);
    if (!(dur > 0) && running && _num(s.startedAt, 0) > 0) {
      dur = Math.max(0, now - _num(s.startedAt, 0));
    }
    return {
      index: i + 1,
      type: s.type || TYPES.THINKING,
      title: s.title || summarizeTitle(s.text || ''),
      durationMs: dur,
      startedAt: _num(s.startedAt, 0) || undefined,
      endedAt: _num(s.completedAt, 0) || (_num(s.startedAt, 0) && dur > 0 ? _num(s.startedAt, 0) + dur : undefined),
      running,
      status: running ? 'running' : s.status || 'done',
    };
  });
}

/**
 * Build the current/last turn process model for the sidebar.
 * Reads only the existing query snapshot (streaming + messages + turn clock).
 */
function collectTurnProcess(input = {}) {
  const query = input.query && typeof input.query === 'object' ? input.query : {};
  const messages = Array.isArray(input.messages)
    ? input.messages
    : Array.isArray(query.messages)
      ? query.messages
      : [];
  const streaming =
    input.streaming !== undefined ? input.streaming : query.streaming || null;
  const now = _num(input.nowTick, 0) || Date.now();
  const statusMeta = _statusMeta({
    taskStatus: input.taskStatus || query.taskStatus,
    status: input.status || query.status,
  });
  const opts = {
    now,
    running: statusMeta.running,
    startedAt: _num(query.turnStartedAt ?? input.turnStartedAt, 0),
    endedAt: _num(query.turnEndedAt ?? input.turnEndedAt, 0),
    thinkingStartedAt: _num(streaming && streaming.thinkingStartedAt, 0),
    turnStartedAt: _num(query.turnStartedAt ?? input.turnStartedAt, 0),
    answerStartedAt: 0,
  };
  let steps = [];
  if (streaming && typeof streaming === 'object') {
    if (streaming.activeDraft && Array.isArray(streaming.activeDraft.steps)) {
      steps = stepsFromActiveDraft(streaming.activeDraft, opts);
    } else if (Array.isArray(streaming.timelineItems) && streaming.timelineItems.length > 0) {
      steps = stepsFromTimelineItems(streaming.timelineItems, opts);
    } else if (Array.isArray(streaming.timeline) && streaming.timeline.length > 0) {
      steps = stepsFromTimelineEntries(streaming.timeline, opts);
    } else {
      steps = stepsFromLegacyStreaming(streaming, opts);
    }
  } else {
    const assistants = _assistantMessagesForLastTurn(messages);
    if (assistants.length > 0) {
      const ended = opts.endedAt > 0 ? opts.endedAt : _num(assistants[assistants.length - 1].timestamp, 0) || now;
      const started =
        opts.startedAt > 0
          ? opts.startedAt
          : _num(assistants[0].timestamp, 0) || 0;
      steps = _stepsFromAssistantMessages(assistants, {
        ...opts,
        now: ended,
        endedAt: ended,
        startedAt: started,
        running: false,
      });
    }
  }
  return _finishProcess(
    { nowTick: now, turnDurationMs: input.turnDurationMs },
    steps,
    statusMeta,
    _num(query.lastOutcome && query.lastOutcome.elapsedMs, 0)
  );
}

/**
 * Build the process model for one committed assistant message (used by the
 * main transcript summary line). Mirrors collectTurnProcess on message data.
 */
function buildMessageProcess(msg, opts = {}) {
  if (!msg || typeof msg !== 'object') {
    return _finishProcess({}, [], { running: false, label: '已完成' }, 0);
  }
  const now = _num(opts.now, 0) || _num(msg.timestamp, 0) || Date.now();
  const endedAt = _num(opts.endedAt, 0) || _num(msg.timestamp, 0) || now;
  const startedAt = _num(opts.startedAt, 0);
  const baseOpts = {
    now: endedAt,
    running: false,
    startedAt,
    endedAt,
    thinkingStartedAt: _num(opts.thinkingStartedAt, 0),
  };
  let steps;
  if (Array.isArray(msg.timelineItems) && msg.timelineItems.length > 0) {
    steps = stepsFromTimelineItems(msg.timelineItems, baseOpts);
  } else if (Array.isArray(msg.timeline) && msg.timeline.length > 0) {
    steps = stepsFromTimelineEntries(msg.timeline, baseOpts);
  } else {
    const reasoning = String(msg.reasoning || msg.thinking || '').trim();
    steps = reasoning
      ? _thinkingStepsFromText(reasoning, _num(opts.reasoningDurationMs, 0), { running: false })
      : [];
  }
  if (!steps.some((s) => s.type === TYPES.ANSWERING)) {
    const content = String(msg.content || '').trim();
    if (content) {
      steps.push({
        type: TYPES.ANSWERING,
        title: summarizeTitle(content) || '生成回答',
        durationMs: 0,
        running: false,
        status: 'done',
      });
    }
  }
  const tokens = Math.max(0, Math.floor(_num(msg.reasoningTokens, 0)));
  if (tokens > 0 && !steps.some((s) => s.type === TYPES.THINKING || s.type === TYPES.CLARIFYING)) {
    steps.unshift({
      type: TYPES.THINKING,
      title: `思考 ${tokens} tokens（内容未返回）`,
      durationMs: 0,
      running: false,
      status: 'done',
    });
  }
  const procInfo = opts.processInfo && typeof opts.processInfo === 'object' ? opts.processInfo : null;
  const fallbackMs = procInfo ? _num(procInfo.durationMs, 0) : 0;
  return _finishProcess({}, steps, { running: false, label: '已完成' }, fallbackMs);
}

/** One-line main-transcript summary (`▸ 过程 N 步 · 总耗时 X.Xs [Enter 展开]`). */
function formatProcessSummaryLine(proc, opts = {}) {
  const p = proc && typeof proc === 'object' ? proc : {};
  const steps = Array.isArray(p.steps) ? p.steps : [];
  if (steps.length === 0) return '';
  const expanded = !!opts.expanded;
  const dur = formatDuration(p.totalMs) || '—';
  const running = !!p.running;
  const glyph = running ? spinnerFrame(opts.now) : expanded ? '▾' : '▸';
  const tail = running ? `进行中 ${dur}` : `总耗时 ${dur}`;
  const hint = expanded ? ' [Enter 收起]' : ' [Enter 展开]';
  return `${glyph} 过程 ${steps.length} 步 · ${tail}${hint}`;
}

module.exports = {
  TYPES,
  SPINNER_FRAMES,
  MAX_TITLE_COLS,
  formatDuration,
  spinnerFrame,
  summarizeTitle,
  stepsFromTimelineItems,
  stepsFromTimelineEntries,
  stepsFromLegacyStreaming,
  collectTurnProcess,
  buildMessageProcess,
  formatProcessSummaryLine,
  dedupeProcessSteps,
  summarizeStages,
  stepsFromActiveDraft,
  _sumDuration,
};
