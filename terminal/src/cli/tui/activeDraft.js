'use strict';

/**
 * activeDraft — 进行中回合的唯一权威状态（纯叶子、无 React、无 IO）。
 *
 * 契约：
 *   - `TuiState.items` 只保存已经结束的 turn；进行中的 turn 只存在于 `ActiveDraft`。
 *   - `steps` 是累计快照（唯一数据源），流式 delta **原地更新**当前步骤，不追加新行；
 *     只有真正出现新逻辑步骤（thinking 段结束/新工具/新答复段）才新增 step。
 *   - `_rendered` 是渲染投影账本：为每个可见 step 维护稳定 rowKey 与版本号，
 *     渲染器据此区分「新挂载 widget」与「原地更新已有行」，不靠帧间重建整棵列表。
 *   - 事件按 `(turn_id, stream_id, seq)` 单调去重，重复或过期事件被丢弃。
 *   - 快照类事件（status / phase）只替换 snapshot，不向步骤列表或 transcript 追加条目。
 */

const thinking = require('./thinkingSteps');
const planStateMod = require('../../../../core/runtime/node/backend/src/services/agentPlanState');

const TYPES = Object.freeze({
  CLARIFYING: 'Clarifying',
  THINKING: 'Thinking',
  TOOL: 'Tool',
  ANSWERING: 'Answering',
});

const CLARIFY_RE =
  /(?:clarif|澄清|明确(?:问题|需求|意图)|确认(?:问题|需求|意图)|理解(?:问题|需求|意图))/i;
const CONFIRM_ONLY_RE =
  /^(?:(?:好的|明白|收到|了解|ok|okay|sure|got it)[,，。.!！\s]*)?(?:(?:用户|the user)\s*(?:已明确|已经|is asking|wants|asked|is asking about)|intent\s+is\s+clear|已明确|无需再确认|不用再确认|确认(?:用户)?意图|再次确认|clarif\w*\s+the\s+(?:question|intent|request))/i;
// 确认句应是一句短话；累计文本超过该长度说明模型已经在输出实质规划，
// 不能再按「纯确认」整段隐藏。
const CONFIRM_ONLY_MAX_CHARS = 60;

function _num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function _oneLine(text) {
  return thinking
    .stripAnsi(String(text == null ? '' : text))
    .replace(/\s+/g, ' ')
    .trim();
}

function _hasConfirmedFacts(draft) {
  if (Array.isArray(draft.confirmed_facts) && draft.confirmed_facts.length > 0) return true;
  return !!(draft.plan_state && planStateMod.hasConfirmedFacts(draft.plan_state));
}

function _classifyThinking(title, draft) {
  const s = String(title || '');
  // 意图已确认（confirmed_facts 非空）后规划器不允许停留在 CLARIFYING，
  // 新的思考一律按 THINKING 记账，避免重复出现澄清步骤。
  if (draft && _hasConfirmedFacts(draft)) return TYPES.THINKING;
  return CLARIFY_RE.test(s) || /[?？]\s*$/.test(s) ? TYPES.CLARIFYING : TYPES.THINKING;
}

function deriveThinkingTitle(text) {
  const blocks = thinking.splitThinkingText(text);
  if (!blocks.length) return '';
  const unique = thinking.dedupeThinkingText(text);
  const pick = unique.length ? unique[unique.length - 1] : blocks[blocks.length - 1];
  return thinking.summarizeStep(pick);
}

function aggregateStages(steps) {
  const order = [TYPES.CLARIFYING, TYPES.THINKING, TYPES.TOOL, TYPES.ANSWERING];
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
  return order.filter((t) => byType.has(t)).map((t) => byType.get(t));
}

function _toolTitle(evt) {
  const explicit = evt && (evt.title || evt.displayTitle);
  if (explicit) return _oneLine(explicit);
  const name = String((evt && (evt.name || evt.tool || evt.toolName)) || 'tool');
  const input = evt && (evt.input || evt.params || evt.args) && typeof (evt.input || evt.params || evt.args) === 'object'
    ? evt.input || evt.params || evt.args
    : null;
  const target = input && (input.file_path || input.path || input.command || input.query || input.pattern);
  return _oneLine(target ? `${name} ${target}` : name).slice(0, 80);
}

// 渲染/统计只看可见步骤：被抑制的重复确认思考留在 draft 里继续吸收后续 delta
// （流式分片可能先吐出确认句、再补出真正内容——相似度掉下来会自动恢复可见），
// 但在它仍与已确认结论/上一步高度相似期间不进入渲染与步骤计数。
function visibleSteps(draft) {
  const steps = draft && Array.isArray(draft.steps) ? draft.steps : [];
  return steps.filter((s) => s && !s.suppressed);
}

function _rowSignature(step) {
  return [
    step.type || '',
    step.running ? 'run' : 'done',
    step.status || '',
    String(step.title || ''),
    _num(step.chars, 0),
  ].join('|');
}

// 渲染投影账本：可见 step 的每一行以 `step:<id>` 为稳定 key。
// `mountedAt` 只在首次出现时写一次 —— 后续 delta 命中同一 key 即 inPlace，
// 渲染器原地改这一行，不挂新 widget；被抑制/移除的 key 进 removedRowKeys。
function _recomputeRendered(draft, visible, at) {
  const prev = draft._rendered && typeof draft._rendered === 'object' ? draft._rendered : null;
  const prevRows = prev && prev.rows && typeof prev.rows === 'object' ? prev.rows : {};
  const rows = {};
  const rowKeys = [];
  const addedRowKeys = [];
  const updatedRowKeys = [];
  for (const step of visible) {
    const key = `step:${step.id}`;
    const signature = _rowSignature(step);
    const old = prevRows[key] || null;
    rows[key] = {
      key,
      stepId: step.id,
      type: step.type,
      status: step.status || (step.running ? 'running' : 'done'),
      running: !!step.running,
      title: step.title || '',
      chars: _num(step.chars, 0),
      durationMs: _num(step.durationMs, 0),
      signature,
      revision: old ? _num(old.revision, 1) + (old.signature === signature ? 0 : 1) : 1,
      mountedAt: old ? old.mountedAt : at,
      updatedAt: at,
      inPlace: !!old,
    };
    rowKeys.push(key);
    if (!old) addedRowKeys.push(key);
    else if (old.signature !== signature) updatedRowKeys.push(key);
  }
  draft._rendered = {
    revision: _num(prev && prev.revision, 0) + 1,
    snapshotRevision: _num(draft.snapshot && draft.snapshot.revision, 0),
    rowKeys,
    rows,
    addedRowKeys,
    updatedRowKeys,
    removedRowKeys: Object.keys(prevRows).filter((k) => !rows[k]),
    updatedAt: at,
  };
  return draft._rendered;
}

function renderedRows(draft) {
  const r = draft && draft._rendered;
  if (!r || !Array.isArray(r.rowKeys) || !r.rows) return [];
  return r.rowKeys.map((k) => r.rows[k]).filter(Boolean);
}

// 被抑制的重复思考不新增步骤，但它占用的墙钟时间归并到上一条可见思考步骤：
// 保留首次开始时间，结束时间取最新，耗时按跨度重算（不把重复段累加两遍）。
function _mergeSuppressedSpans(draft) {
  let anchor = null;
  for (const s of draft.steps) {
    const isThinking = s.type === TYPES.THINKING || s.type === TYPES.CLARIFYING;
    // 中间隔了工具/回答就断链：跨阶段的跨度会把工具时间算进思考耗时。
    if (!isThinking) {
      anchor = null;
      continue;
    }
    if (!s.suppressed) {
      anchor = s;
      continue;
    }
    if (!anchor) continue;
    const anchorStart = _num(anchor.startedAt, 0);
    if (!(anchorStart > 0)) continue;
    const stepEnd = Math.max(
      _num(s.completedAt, 0),
      _num(s.startedAt, 0) + _num(s.durationMs, 0)
    );
    if (!(stepEnd > anchorStart)) continue;
    const prevEnd = Math.max(
      _num(anchor.completedAt, 0),
      anchorStart + _num(anchor.durationMs, 0)
    );
    const end = Math.max(prevEnd, stepEnd);
    anchor.completedAt = end;
    anchor.durationMs = Math.max(0, end - anchorStart);
  }
}

function _recomputeSnapshot(draft, at) {
  _mergeSuppressedSpans(draft);
  const visible = visibleSteps(draft);
  let thinkingStep = null;
  let answerStep = null;
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const s = visible[i];
    if (
      !thinkingStep &&
      (s.type === TYPES.THINKING || s.type === TYPES.CLARIFYING)
    ) {
      thinkingStep = s;
    }
    if (!answerStep && s.type === TYPES.ANSWERING) answerStep = s;
  }
  const runStep = visible.find((s) => s.running) || null;
  const anyRunning = draft.steps.find((s) => s.running) || null;
  const thinkingActive = draft.steps.some(
    (s) => s.running && (s.type === TYPES.THINKING || s.type === TYPES.CLARIFYING)
  );
  const phase = runStep ? runStep.type : anyRunning ? anyRunning.type : draft.snapshot.phase;
  draft.snapshot = {
    ...draft.snapshot,
    status: draft.snapshot.status || 'done',
    phase,
    updatedAt: at,
    revision: _num(draft.snapshot.revision, 0) + 1,
    stepCount: visible.length,
    thinkingStepCount: visible.filter(
      (s) => s.type === TYPES.THINKING || s.type === TYPES.CLARIFYING
    ).length,
    totalMs: Math.max(0, (at || draft.ended_at || draft.started_at || 0) - (draft.started_at || 0)),
    thinking: {
      active: thinkingActive,
      chars: thinkingStep ? _num(thinkingStep.chars, 0) : 0,
      startedAt: thinkingStep ? _num(thinkingStep.startedAt, 0) : 0,
      durationMs: thinkingStep ? _num(thinkingStep.durationMs, 0) : 0,
    },
    answer: {
      active: !!(answerStep && answerStep.running),
      chars: answerStep ? _num(answerStep.chars, 0) : 0,
      startedAt: answerStep ? _num(answerStep.startedAt, 0) : 0,
      durationMs: answerStep ? _num(answerStep.durationMs, 0) : 0,
    },
    stages: aggregateStages(visible),
  };
  draft.stages = draft.snapshot.stages;
  _recomputeRendered(draft, visible, at);
  return draft;
}

function createActiveDraft(meta = {}) {
  const at = _num(meta.at || meta.startedAt, Date.now());
  const confirmedFacts = Array.isArray(meta.confirmed_facts) ? meta.confirmed_facts.slice() : [];
  const planState =
    meta.plan_state ||
    (confirmedFacts.length > 0
      ? planStateMod.createPlanState({ confirmed_facts: confirmedFacts, at })
      : null);
  const draft = {
    turn_id: String(meta.turn_id || meta.turnId || `turn-${at}`),
    stream_id: String(meta.stream_id || meta.streamId || `stream-${at}`),
    started_at: at,
    ended_at: 0,
    seq: 0,
    last_seq_by_key: {},
    steps: [],
    confirmed_facts: confirmedFacts,
    plan_state: planState,
    suppressed_thinking: 0,
    snapshot: {
      status: String(meta.status || 'thinking'),
      phase: 'Thinking',
      updatedAt: at,
      revision: 0,
      stepCount: 0,
      totalMs: 0,
      thinking: { active: false, chars: 0, startedAt: 0, durationMs: 0 },
      answer: { active: false, chars: 0, startedAt: 0, durationMs: 0 },
    },
    stages: [],
    _rendered: {
      revision: 0,
      snapshotRevision: 0,
      rowKeys: [],
      rows: {},
      addedRowKeys: [],
      updatedRowKeys: [],
      removedRowKeys: [],
      updatedAt: at,
    },
  };
  return _recomputeSnapshot(draft, at);
}

function acceptEvent(draft, evt) {
  if (!draft) return { accepted: false, reason: 'no-draft' };
  if (!evt || typeof evt !== 'object') return { accepted: true, key: null, seq: null };
  const evTurn = evt.turn_id != null ? evt.turn_id : evt.turnId;
  const evStream = evt.stream_id != null ? evt.stream_id : evt.streamId;
  if (evTurn != null && String(evTurn) !== String(draft.turn_id)) {
    return { accepted: false, reason: 'stale-turn' };
  }
  if (evStream != null && String(evStream) !== String(draft.stream_id)) {
    return { accepted: false, reason: 'stale-stream' };
  }
  const key = `${draft.turn_id}:${draft.stream_id}`;
  const rawSeq = evt.seq != null ? evt.seq : evt.stream_seq != null ? evt.stream_seq : evt.streamSeq;
  const seq = Number(rawSeq);
  const hasSeq = rawSeq != null && Number.isFinite(seq);
  if (hasSeq) {
    const last = draft.last_seq_by_key[key];
    if (last != null && seq <= last) {
      return { accepted: false, reason: 'duplicate-seq', key, seq };
    }
  }
  return { accepted: true, key, seq: hasSeq ? seq : null };
}

function _cloneDraft(draft) {
  return {
    ...draft,
    last_seq_by_key: { ...draft.last_seq_by_key },
    steps: draft.steps.map((s) => ({ ...s })),
    confirmed_facts: draft.confirmed_facts.slice(),
    plan_state: draft.plan_state ? planStateMod.clonePlanState(draft.plan_state) : null,
    snapshot: {
      ...draft.snapshot,
      thinking: { ...draft.snapshot.thinking },
      answer: { ...draft.snapshot.answer },
    },
    stages: draft.stages.slice(),
    _rendered: draft._rendered
      ? {
          ...draft._rendered,
          rowKeys: draft._rendered.rowKeys.slice(),
          rows: Object.fromEntries(
            Object.entries(draft._rendered.rows || {}).map(([k, v]) => [k, { ...v }])
          ),
          addedRowKeys: draft._rendered.addedRowKeys.slice(),
          updatedRowKeys: draft._rendered.updatedRowKeys.slice(),
          removedRowKeys: draft._rendered.removedRowKeys.slice(),
        }
      : undefined,
  };
}

function _seal(step, at) {
  if (!step) return;
  step.running = false;
  step.status = step.status === 'error' ? 'error' : 'done';
  step.completedAt = at;
  step.durationMs = Math.max(_num(step.durationMs, 0), at - _num(step.startedAt, at));
}

function _sealRunning(draft, at, exceptTypes) {
  for (const step of draft.steps) {
    if (!step.running) continue;
    if (exceptTypes && exceptTypes.includes(step.type)) continue;
    _seal(step, at);
  }
}

function _findLastRunning(draft, predicate) {
  for (let i = draft.steps.length - 1; i >= 0; i -= 1) {
    const s = draft.steps[i];
    if (s.running && (!predicate || predicate(s))) return s;
  }
  return null;
}

function _previousThinkingSteps(draft, exclude) {
  return draft.steps.filter(
    (s) =>
      s !== exclude &&
      !s.suppressed &&
      (s.type === TYPES.THINKING || s.type === TYPES.CLARIFYING) &&
      typeof s.text === 'string'
  );
}

function _isStepSuppressed(draft, step) {
  const text = String((step && step.text) || '');
  const norm = thinking.normalizeStepText(text);
  if (!norm) return false;
  const confirmed = Array.isArray(draft.confirmed_facts) ? draft.confirmed_facts : [];
  if (confirmed.length > 0) {
    if (norm.length <= CONFIRM_ONLY_MAX_CHARS && CONFIRM_ONLY_RE.test(_oneLine(text))) return true;
    // 意图已确认后不再接受重复澄清/追问用户型思考。
    if (planStateMod.isClarificationOnly(_oneLine(text))) return true;
    if (planStateMod.classifyStage(_oneLine(text)) === planStateMod.STAGES.CLARIFYING) return true;
    for (const fact of confirmed) {
      if (thinking.isSimilarText(fact, text)) return true;
    }
  }
  if (draft.plan_state) {
    const verdict = planStateMod.shouldSuppressThinking(draft.plan_state, text);
    if (verdict.suppress && verdict.reason !== 'empty') return true;
  }
  for (const ps of _previousThinkingSteps(draft, step)) {
    const prevNorm = thinking.normalizeStepText(ps.text || '');
    if (!prevNorm) continue;
    // 只在本次文本已积累到与旧步骤相近的长度时才抑制，避免把流式前缀误判成重复。
    if (norm.length < prevNorm.length * 0.85) continue;
    if (thinking.isSimilarText(ps.text, text)) return true;
  }
  return false;
}

function _applySuppression(draft, step) {
  const next = _isStepSuppressed(draft, step);
  const was = !!step.suppressed;
  step.suppressed = next;
  if (next && !was) draft.suppressed_thinking += 1;
  return next;
}

function _appendThinking(draft, rawText, at) {
  const text = String(rawText == null ? '' : rawText);
  if (!text) return draft;
  let open = _findLastRunning(draft, (s) => s.type === TYPES.THINKING || s.type === TYPES.CLARIFYING);
  if (!open) {
    _sealRunning(draft, at);
    const title = thinking.summarizeStep(text) || _oneLine(text).slice(0, 40);
    open = {
      id: draft.steps.length + 1,
      type: _classifyThinking(title, draft),
      title,
      text,
      chars: text.replace(/\s+/g, '').length,
      startedAt: at,
      completedAt: 0,
      durationMs: 0,
      running: true,
      status: 'running',
      mergedCount: 1,
      suppressed: false,
    };
    draft.steps.push(open);
    _applySuppression(draft, open);
    return draft;
  }
  open.text += text;
  open.chars = open.text.replace(/\s+/g, '').length;
  open.title = deriveThinkingTitle(open.text) || open.title;
  open.type = _classifyThinking(open.title, draft);
  open.durationMs = Math.max(0, at - _num(open.startedAt, at));
  _applySuppression(draft, open);
  return draft;
}

function _appendAnswer(draft, rawText, at) {
  const text = String(rawText == null ? '' : rawText);
  if (!text) return draft;
  _sealRunning(draft, at);
  let open = _findLastRunning(draft, (s) => s.type === TYPES.ANSWERING);
  if (!open) {
    const last = draft.steps[draft.steps.length - 1];
    if (last && last.type === TYPES.ANSWERING) {
      open = last;
      open.running = true;
      open.status = 'running';
    }
  }
  if (!open) {
    open = {
      id: draft.steps.length + 1,
      type: TYPES.ANSWERING,
      title: thinking.summarizeStep(text) || _oneLine(text).slice(0, 40),
      text,
      chars: text.replace(/\s+/g, '').length,
      startedAt: at,
      completedAt: 0,
      durationMs: 0,
      running: true,
      status: 'running',
      mergedCount: 1,
    };
    draft.steps.push(open);
    return draft;
  }
  open.text += text;
  open.chars = open.text.replace(/\s+/g, '').length;
  if (!open.title || open.title === '生成回答' || open.title.length < 6) {
    open.title = thinking.summarizeStep(open.text) || open.title || _oneLine(open.text).slice(0, 40);
  }
  open.durationMs = Math.max(0, at - _num(open.startedAt, at));
  return draft;
}

function _pushToolStart(draft, evt, at) {
  const id = String(evt.toolCallId || evt.id || evt.toolUseId || evt.toolUseID || `tool-${draft.steps.length + 1}`);
  const existing = draft.steps.find((s) => s.type === TYPES.TOOL && s.toolId === id && s.running);
  if (existing) {
    existing.title = _toolTitle(evt) || existing.title;
    return draft;
  }
  _sealRunning(draft, at);
  draft.steps.push({
    id: draft.steps.length + 1,
    type: TYPES.TOOL,
    toolId: id,
    toolName: String(evt.name || evt.tool || evt.toolName || 'tool'),
    title: _toolTitle(evt),
    text: '',
    chars: 0,
    startedAt: _num(evt.startedAt, at),
    completedAt: 0,
    durationMs: _num(evt.elapsedMs, 0),
    running: true,
    status: 'running',
    mergedCount: 1,
  });
  return draft;
}

function _finishTool(draft, evt, at) {
  const id = evt.toolCallId || evt.id || evt.toolUseId || evt.toolUseID;
  const name = String(evt.name || evt.tool || evt.toolName || '');
  let target = null;
  for (let i = draft.steps.length - 1; i >= 0; i -= 1) {
    const s = draft.steps[i];
    if (s.type !== TYPES.TOOL) continue;
    if (id && s.toolId === String(id)) {
      target = s;
      break;
    }
    if (!id && s.running && (!name || s.toolName === name)) {
      target = s;
      break;
    }
  }
  if (!target) return draft;
  const failed = !!(
    evt.isError ||
    evt.is_error ||
    evt.success === false ||
    (evt.result && (evt.result.isError || evt.result.is_error || evt.result.success === false))
  );
  target.running = false;
  target.status = failed ? 'error' : 'done';
  target.completedAt = _num(evt.completedAt, at);
  target.durationMs = Math.max(
    _num(target.durationMs, 0),
    _num(evt.elapsed, 0) || _num(evt.elapsedMs, 0) || target.completedAt - _num(target.startedAt, at)
  );
  return draft;
}

function _applyToDraft(draft, evt, at) {
  const type = String(evt.type || '').toLowerCase();
  if (type === 'thinking' || type === 'reasoning_delta' || type === 'reasoning') {
    const text =
      typeof evt.text === 'string' && evt.text
        ? evt.text
        : evt.reasoning || evt.thinking || evt.text || '';
    draft.snapshot.status = draft.snapshot.status === 'idle' ? 'thinking' : draft.snapshot.status || 'thinking';
    return _appendThinking(draft, text, at);
  }
  if (type === 'text' || type === 'answer' || (!type && typeof evt.text === 'string')) {
    return _appendAnswer(draft, evt.text || '', at);
  }
  if (type === 'tool_use' || type === 'tool_start' || type === 'tool_use_end') {
    draft.snapshot.status = 'tool';
    return _pushToolStart(draft, evt, at);
  }
  if (type === 'tool_result' || type === 'tool_end') {
    return _finishTool(draft, evt, at);
  }
  if (type === 'status' || type === 'phase' || type === 'turn_phase' || type === 'step_snapshot') {
    // 快照事件只替换面板内容，不向 transcript/步骤列表追加条目。
    if (evt.status) draft.snapshot.status = String(evt.status);
    if (evt.phase) draft.snapshot.phase = String(evt.phase);
    if (Array.isArray(evt.stages)) draft.snapshot.stages = evt.stages;
    if (Array.isArray(evt.steps)) draft.steps = evt.steps.map((s) => ({ ...s }));
    return draft;
  }
  if (type === 'reset') {
    draft.steps = [];
    draft.snapshot = {
      ...draft.snapshot,
      status: 'thinking',
      phase: 'Thinking',
      thinking: { active: false, chars: 0, startedAt: 0, durationMs: 0 },
      answer: { active: false, chars: 0, startedAt: 0, durationMs: 0 },
    };
    return draft;
  }
  if (type === 'finalize' || type === 'message_end' || type === 'turn_end') {
    _sealRunning(draft, at);
    draft.ended_at = at;
    draft.snapshot.status = 'done';
    return draft;
  }
  return draft;
}

function applyEvent(draft, evt, opts = {}) {
  if (!draft) return draft;
  const at = _num((evt && (evt.at || evt.timestamp || evt.ts)) || opts.at, Date.now());
  const next = _cloneDraft(draft);
  const applied = _applyToDraft(next, evt && typeof evt === 'object' ? evt : { type: 'text', text: String(evt || '') }, at);
  return _recomputeSnapshot(applied, at);
}

/**
 * 单调去重 + 应用事件。返回 `{ draft, accepted, reason }`。
 * 重复/过期事件返回原 draft 引用（调用方可据此直接 return，不触发渲染）。
 */
function ingestEvent(draft, evt) {
  if (!draft) return { draft, accepted: false, reason: 'no-draft' };
  const gate = acceptEvent(draft, evt);
  if (!gate.accepted) return { draft, accepted: false, reason: gate.reason };
  const at = _num(evt && (evt.at || evt.timestamp || evt.ts), Date.now());
  const next = _cloneDraft(draft);
  if (gate.seq != null && gate.key) next.last_seq_by_key[gate.key] = gate.seq;
  next.seq = _num(next.seq, 0) + 1;
  const applied = _applyToDraft(
    next,
    evt && typeof evt === 'object' ? evt : { type: 'text', text: String(evt || '') },
    at
  );
  return { draft: _recomputeSnapshot(applied, at), accepted: true };
}

// 快捷入口（测试/调用方可直接按语义调用，不必手工拼事件类型）。
function applyThinkingDelta(draft, text, meta = {}) {
  return ingestEvent(draft, { type: 'thinking', text, ...meta });
}
function applyAnswerDelta(draft, text, meta = {}) {
  return ingestEvent(draft, { type: 'text', text, ...meta });
}
function applyToolStart(draft, tool, meta = {}) {
  return ingestEvent(draft, { type: 'tool_use', ...tool, ...meta });
}
function applyToolResult(draft, tool, meta = {}) {
  return ingestEvent(draft, { type: 'tool_result', ...tool, ...meta });
}
function applySnapshot(draft, snapshot, meta = {}) {
  return ingestEvent(draft, { type: 'status', ...snapshot, ...meta });
}
function finalizeDraft(draft, meta = {}) {
  return ingestEvent(draft, { type: 'finalize', ...meta });
}

// ── TuiState: completed turns live in items; the in-flight turn only in activeDraft ──
function createTuiState() {
  return { items: [], activeDraft: null };
}

function beginTurn(state, meta = {}) {
  const base = state && typeof state === 'object' ? state : createTuiState();
  return {
    ...base,
    items: Array.isArray(base.items) ? base.items : [],
    activeDraft: createActiveDraft(meta),
  };
}

function commitActiveDraft(state, meta = {}) {
  const base = state && typeof state === 'object' ? state : createTuiState();
  const draft = base.activeDraft;
  if (!draft) return base;
  const endedAt = draft.ended_at || _num(meta.endedAt, Date.now());
  const item = {
    turn_id: draft.turn_id,
    stream_id: draft.stream_id,
    started_at: draft.started_at,
    ended_at: endedAt,
    steps: visibleSteps(draft).map((s) => ({ ...s })),
    snapshot: draft.snapshot,
    stages: draft.stages.slice(),
    suppressed_thinking: draft.suppressed_thinking,
    plan_state: draft.plan_state ? planStateMod.clonePlanState(draft.plan_state) : null,
    ...meta,
    status: 'done',
  };
  return {
    ...base,
    items: [...(Array.isArray(base.items) ? base.items : []), item],
    activeDraft: null,
  };
}

module.exports = {
  TYPES,
  visibleSteps,
  renderedRows,
  createActiveDraft,
  acceptEvent,
  ingestEvent,
  applyEvent,
  applyThinkingDelta,
  applyAnswerDelta,
  applyToolStart,
  applyToolResult,
  applySnapshot,
  finalizeDraft,
  deriveThinkingTitle,
  aggregateStages,
  createTuiState,
  beginTurn,
  commitActiveDraft,
};
