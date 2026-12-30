'use strict';

/**
 * Single ordered timeline store shared by the desktop host and the Ink TUI.
 *
 * Every item carries arrival order (`seq`) and a kind from:
 *   thinking | narration | tool | answer | permission | failover | round_meta
 *
 * Rules enforced here (one place, both UIs consume the same items):
 *   - thinking deltas append to the last open thinking item; >3 lines splits.
 *   - plain text is held as `pending` until the next event decides: a following
 *     tool_start turns it into narration, an <answer> tag / turn end turns it
 *     into answer paragraphs (blank-line separated, fence-safe).
 *   - tool_start/tool_end update the same tool item (status, elapsed, summary).
 *   - <think-proc>/<answer> tags are parsed at the service layer, not in UIs.
 *   - evaluation narration ("不够/缺少/再搜…") is flagged `evaluation: true`.
 */

const {
  createProcessProtocolParser,
  classifyToolCall,
  isEvaluationNarration,
  stripProtocolTags,
} = require('../processWorkflow');
const { parseJsonLoose } = require('../structuredJson');
const { extractToolArtifacts } = require('../toolArtifacts');

const NOISE_NARRATION_RE =
  /正在生成响应|已连接并响应|模式轴未参与|外部智能体通道|通道状态刷新|API 云端服务|步骤 \d\/\d|轻量任务优化|正在路由|预热|已压缩上下文|等待模型响应|开始处理|自动续跑|切换通道|已切换|模型调用|路由已/;

function cleanTimelineText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\[模型请求执行工具:[^\]]*\]/g, '')
    .replace(/<execution_plan>[\s\S]*?<\/execution_plan>/g, '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(/(?:^|\n)(?=[^\n]*<\/tool_call>)[^\n]*<\/tool_call>/g, '')
    .replace(/<\/?tool_call[^>]*>/g, '');
}

function shouldKeepNarration(body, source) {
  if (!body) return false;
  if (isEvaluationNarration(body)) return true;
  if (source === 'key_finding' || source === 'error') return true;
  if (source === 'assistant_preface' || source === 'assistant_message' || source === 'message') {
    return true;
  }
  if (NOISE_NARRATION_RE.test(body)) return false;
  if (source === 'status') {
    return /失败|错误|异常|超时|恢复|重试|回退|权限|拒绝|未检索/i.test(body);
  }
  if (source === 'tool_progress' || source === 'iteration_summary') {
    return /失败|错误|异常|超时|恢复|重试|回退/i.test(body);
  }
  if (source === 'decision' || source === 'compaction') return false;
  return true;
}

const MAX_THINKING_LINES = 3;

function createTimelineStore(opts = {}) {
  return {
    version: 1,
    turnId: String(opts.turnId || 'turn'),
    startedAt: Number(opts.startedAt) || Date.now(),
    endedAt: 0,
    seq: 0,
    items: [],
    parser: createProcessProtocolParser(),
    pendingText: '',
    pendingOpen: false,
    answerNextNew: false,
    answerFenceOpen: false,
    searchCount: 0,
    writeCount: 0,
    editCount: 0,
    deleteCount: 0,
    mutationCount: 0,
    toolCount: 0,
    hadToolEvent: false,
    finalized: false,
    resetCount: 0,
  };
}

function nextSeq(store) {
  store.seq += 1;
  return store.seq;
}

function nowOf(evt, fallback) {
  return Number(evt && (evt.at || evt.timestamp || evt.ts)) || fallback || Date.now();
}

function cloneItem(item) {
  const out = {};
  for (const key of Object.keys(item)) {
    if (key === 'parser' || key === '_internal') continue;
    out[key] = item[key];
  }
  return out;
}

function lastItem(store) {
  return store.items.length > 0 ? store.items[store.items.length - 1] : null;
}

function splitThinkingChunks(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.length <= MAX_THINKING_LINES) return [String(text || '')];
  const chunks = [];
  for (let i = 0; i < lines.length; i += MAX_THINKING_LINES) {
    chunks.push(lines.slice(i, i + MAX_THINKING_LINES).join('\n'));
  }
  return chunks;
}

function appendThinking(store, rawText, at) {
  const text = String(rawText == null ? '' : rawText);
  if (!text) return;
  const last = lastItem(store);
  const active = last && last.kind === 'thinking' && last.state === 'streaming' ? last : null;
  const combined = active ? active.text + text : text;
  const chunks = splitThinkingChunks(combined);
  if (active) {
    active.text = chunks[0];
    for (let i = 1; i < chunks.length; i += 1) {
      store.items.push({
        id: nextSeq(store),
        kind: 'thinking',
        text: chunks[i],
        state: 'streaming',
        at,
      });
    }
    return;
  }
  for (const chunk of chunks) {
    store.items.push({
      id: nextSeq(store),
      kind: 'thinking',
      text: chunk,
      state: 'streaming',
      at,
    });
  }
}

function sealOpenItems(store, kind) {
  for (let i = store.items.length - 1; i >= 0; i -= 1) {
    const item = store.items[i];
    if (item.kind !== kind) continue;
    if (item.state === 'streaming') {
      item.state = 'complete';
      if (!item.endedAt) item.endedAt = Date.now();
    }
    if (!item.sealed) item.sealed = true;
    break;
  }
}

function findBlankBoundary(text, fenceOpen) {
  // Returns index just past the last `\n\n` outside a code fence, or -1.
  let open = !!fenceOpen;
  let last = -1;
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('```', i) || text.startsWith('~~~', i)) {
      open = !open;
      i += 3;
      continue;
    }
    if (!open && text[i] === '\n' && text[i + 1] === '\n') {
      last = i + 2;
      i += 2;
      continue;
    }
    i += 1;
  }
  return { boundary: last, fenceOpen: open };
}

function splitParagraphs(text, fenceState = { open: false }) {
  const out = [];
  const s = String(text || '');
  let open = !!fenceState.open;
  let start = 0;
  let i = 0;
  while (i < s.length) {
    if (s.startsWith('```', i) || s.startsWith('~~~', i)) {
      open = !open;
      i += 3;
      continue;
    }
    if (!open && s[i] === '\n' && s[i + 1] === '\n') {
      const para = s.slice(start, i).replace(/\n+$/, '');
      if (para.trim()) out.push(para);
      i += 2;
      start = i;
      continue;
    }
    i += 1;
  }
  fenceState.open = open;
  return { paragraphs: out, rest: s.slice(start) };
}

function appendAnswer(store, rawText, at) {
  let text = cleanTimelineText(rawText);
  if (!text) return;
  if (store.answerNextNew) {
    store.answerNextNew = false;
    sealOpenItems(store, 'answer');
  }
  const last = lastItem(store);
  const active = last && last.kind === 'answer' && last.state === 'streaming' ? last : null;
  const combined = active ? active.text + text : text;
  const fenceState = { open: active ? !!active._fenceOpen : false };
  const { paragraphs, rest } = splitParagraphs(combined, fenceState);
  if (paragraphs.length > 0) {
    if (!active) {
      store.items.push({
        id: nextSeq(store),
        kind: 'answer',
        text: paragraphs[0],
        state: paragraphs.length === 1 && !rest ? 'streaming' : 'complete',
        at,
      });
      for (let i = 1; i < paragraphs.length; i += 1) {
        store.items.push({
          id: nextSeq(store),
          kind: 'answer',
          text: paragraphs[i],
          state: 'complete',
          at,
        });
      }
    } else {
      active.text = paragraphs[0];
      active.state = 'complete';
      for (let i = 1; i < paragraphs.length; i += 1) {
        store.items.push({
          id: nextSeq(store),
          kind: 'answer',
          text: paragraphs[i],
          state: 'complete',
          at,
        });
      }
    }
    if (!rest) {
      const after = lastItem(store);
      if (after && after.kind === 'answer') after.state = 'complete';
      store.answerNextNew = true;
      return;
    }
    const next = {
      id: nextSeq(store),
      kind: 'answer',
      text: rest,
      state: 'streaming',
      at,
    };
    Object.defineProperty(next, '_fenceOpen', {
      value: fenceState.open,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    store.items.push(next);
    return;
  }
  if (active) {
    active.text = rest;
    active._fenceOpen = fenceState.open;
    return;
  }
  const item = {
    id: nextSeq(store),
    kind: 'answer',
    text: rest,
    state: 'streaming',
    at,
  };
  Object.defineProperty(item, '_fenceOpen', {
    value: fenceState.open,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  store.items.push(item);
}

function appendPending(store, rawText, at) {
  const text = cleanTimelineText(rawText);
  if (!text) return;
  store.pendingText += text;
  const last = lastItem(store);
  if (last && last.kind === 'pending' && last.state === 'streaming') {
    last.text += text;
    return;
  }
  store.items.push({
    id: nextSeq(store),
    kind: 'pending',
    text,
    state: 'streaming',
    at,
  });
}

function pendingItems(store) {
  return store.items.filter((item) => item.kind === 'pending');
}

function convertPendingTo(store, kind) {
  const pending = pendingItems(store);
  if (pending.length === 0) return;
  for (const item of pending) {
    if (kind === 'narration') {
      item.kind = 'narration';
      item.state = 'complete';
      item.evaluation = isEvaluationNarration(item.text);
    } else {
      // answer: split paragraph-wise by converting through appendAnswer
      store.items.splice(store.items.indexOf(item), 1);
      appendAnswer(store, item.text, item.at);
    }
  }
  store.pendingText = '';
  store.pendingOpen = false;
}

function pushNarration(store, text, at, extra = {}) {
  const body = String(text == null ? '' : text).trim();
  if (!body) return;
  const source = extra.source || 'status';
  if (!shouldKeepNarration(body, source)) return;
  const last = lastItem(store);
  if (
    last &&
    last.kind === 'narration' &&
    last.text === body &&
    last.state !== 'streaming' &&
    !extra.source
  ) {
    return;
  }
  store.items.push({
    id: nextSeq(store),
    kind: 'narration',
    text: body,
    source,
    evaluation: extra.evaluation != null ? !!extra.evaluation : isEvaluationNarration(body),
    state: 'complete',
    at,
    ...(extra.phase ? { phase: extra.phase } : {}),
  });
}

function resultText(result) {
  if (typeof result === 'string') return result;
  if (result == null) return '';
  if (typeof result === 'object') {
    for (const key of ['text', 'output', 'content', 'message']) {
      if (typeof result[key] === 'string' && result[key]) return result[key];
    }
    try {
      return JSON.stringify(result, null, 2);
    } catch {
      return String(result);
    }
  }
  return String(result);
}

function resultFailed(result, evt) {
  if (evt && (evt.isError || evt.is_error || evt.success === false)) return true;
  if (!result || typeof result !== 'object') return false;
  if (result.success === false || result.isError === true || result.is_error === true) return true;
  if (result.error && !result.success) return true;
  return false;
}

function findToolItem(store, evt) {
  const id = evt && (evt.toolCallId || evt.id || evt.toolUseId || evt.toolUseID);
  for (let i = store.items.length - 1; i >= 0; i -= 1) {
    const item = store.items[i];
    if (item.kind !== 'tool') continue;
    if (id && item.toolCallId === id) return item;
    if (!id && item.status === 'running') return item;
  }
  return null;
}

function recordToolKind(store, kind) {
  if (kind === 'search') store.searchCount += 1;
  if (kind === 'write') store.writeCount += 1;
  if (kind === 'edit') store.editCount += 1;
  if (kind === 'delete') store.deleteCount += 1;
  if (kind === 'write' || kind === 'edit' || kind === 'delete') store.mutationCount += 1;
}

function normalizeToolInput(raw) {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    const parsed = parseJsonLoose(raw);
    if (parsed !== undefined && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    return raw;
  }
  return raw;
}

function structuredPayload(raw) {
  if (raw == null) return undefined;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    const parsed = parseJsonLoose(raw);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function pushToolStart(store, evt, at) {
  convertPendingTo(store, 'narration');
  sealOpenItems(store, 'thinking');
  const name = String(evt.name || evt.tool || evt.toolName || 'tool');
  const input = normalizeToolInput(evt.input !== undefined ? evt.input : (evt.params !== undefined ? evt.params : {}));
  const toolCallId = String(evt.toolCallId || evt.id || evt.toolUseId || evt.toolUseID || `tool:${nextSeq(store)}`);
  const existing = findToolItem(store, { ...evt, id: toolCallId });
  if (existing) {
    if (evt.input !== undefined) existing.input = input;
    existing.status = 'running';
    if (!existing.toolKind) {
      existing.toolKind = classifyToolCall(name, input);
      recordToolKind(store, existing.toolKind);
    }
    return;
  }
  const kind = classifyToolCall(name, input);
  const item = {
    id: nextSeq(store),
    kind: 'tool',
    toolCallId,
    name,
    input,
    status: 'running',
    toolKind: kind,
    startedAt: Number(evt.startedAt) || at,
    at,
  };
  store.items.push(item);
  store.toolCount += 1;
  store.hadToolEvent = true;
  recordToolKind(store, kind);
}

function pushToolEnd(store, evt, at) {
  sealOpenItems(store, 'thinking');
  const name = String(evt.name || evt.tool || evt.toolName || 'tool');
  const id = evt.toolCallId || evt.id || evt.toolUseId || evt.toolUseID;
  const item = findToolItem(store, evt);
  const failed = resultFailed(evt.result, evt);
  const rawResult = evt.result !== undefined ? evt.result : (evt.output !== undefined ? evt.output : evt.error);
  const text = resultText(rawResult);
  const structured = structuredPayload(rawResult);
  const toolInput = normalizeToolInput(
    evt.input !== undefined
      ? evt.input
      : evt.params !== undefined
        ? evt.params
        : item && item.input !== undefined
          ? item.input
          : {}
  );
  const artifactInfo = extractToolArtifacts(name, toolInput, rawResult, evt.diff);
  if (item) {
    item.status = failed ? 'error' : 'success';
    if (text) {
      if (failed) item.error = text;
      else item.result = text;
    }
    if (structured !== undefined) item.structuredResult = structured;
    if (artifactInfo.diff) item.diff = artifactInfo.diff;
    if (artifactInfo.artifacts.length > 0) item.artifacts = artifactInfo.artifacts;
    item.toolKind = item.toolKind || classifyToolCall(name, item.input);
    const startedAt = Number(item.startedAt) || at;
    const completedAt = Number(evt.completedAt) || at;
    item.completedAt = completedAt;
    item.elapsedMs = Number(evt.elapsed) > 0
      ? Number(evt.elapsed)
      : (completedAt > startedAt ? completedAt - startedAt : 0);
    if (!item.name) item.name = name;
    return;
  }
  const startedAt = Number(evt.startedAt) || at;
  const completedAt = Number(evt.completedAt) || at;
  const input = toolInput;
  const toolKind = classifyToolCall(name, input);
  store.items.push({
    id: nextSeq(store),
    kind: 'tool',
    toolCallId: String(id || `tool:${nextSeq(store)}`),
    name,
    input,
    toolKind,
    status: failed ? 'error' : 'success',
    startedAt,
    completedAt,
    elapsedMs: Number(evt.elapsed) > 0 ? Number(evt.elapsed) : Math.max(0, completedAt - startedAt),
    ...(text ? (failed ? { error: text } : { result: text }) : {}),
    ...(structured !== undefined ? { structuredResult: structured } : {}),
    ...(artifactInfo.diff ? { diff: artifactInfo.diff } : {}),
    ...(artifactInfo.artifacts.length > 0 ? { artifacts: artifactInfo.artifacts } : {}),
    at,
  });
  store.toolCount += 1;
  store.hadToolEvent = true;
  recordToolKind(store, toolKind);
}

function handleParsed(store, parsed, at) {
  for (const piece of parsed) {
    if (!piece || !piece.text) continue;
    if (piece.kind === 'thinking') {
      appendThinking(store, piece.text, at);
    } else if (piece.kind === 'answer') {
      convertPendingTo(store, 'narration');
      appendAnswer(store, piece.text, at);
    } else {
      appendPending(store, piece.text, at);
    }
  }
}

function resetTimeline(store) {
  const keep = [];
  for (const item of store.items) {
    if (item.kind === 'pending') continue;
    if (item.kind === 'answer' && item.state === 'streaming') continue;
    keep.push(item);
  }
  store.items = keep;
  store.pendingText = '';
  store.pendingOpen = false;
  store.answerNextNew = false;
  store.parser = createProcessProtocolParser();
  store.resetCount += 1;
}

function normalizeEvent(evt) {
  if (!evt || typeof evt !== 'object') {
    if (typeof evt === 'string') return { type: 'text', text: evt };
    return null;
  }
  if (evt.type) return evt;
  // Canonical desktop transcript event shape ({kind}).
  const kind = evt.kind;
  if (kind === 'text') return { type: 'text', text: evt.text };
  if (kind === 'thinking') return { type: 'thinking', text: evt.text };
  if (kind === 'narration') {
    return { type: 'narration', text: evt.text, source: evt.source, phase: evt.phase };
  }
  if (kind === 'tool') {
    return evt.status === 'running'
      ? { type: 'tool_use', id: evt.toolCallId, name: evt.name, input: evt.input, startedAt: evt.startedAt, at: evt.at }
      : {
          type: 'tool_result',
          id: evt.toolCallId,
          name: evt.name,
          input: evt.input,
          result: evt.result,
          error: evt.error,
          startedAt: evt.startedAt,
          completedAt: evt.completedAt,
          at: evt.at,
        };
  }
  if (kind === 'finalize') return { type: 'finalize', text: evt.text, at: evt.at };
  if (kind === 'reset') return { type: 'reset', reason: evt.reason, at: evt.at };
  return null;
}

function pushTimelineEvent(store, rawEvt) {
  if (!store || store.finalized) return store;
  if (rawEvt && typeof rawEvt === 'object' && rawEvt.reasoningMirror === true) return store;
  const evt = normalizeEvent(rawEvt);
  if (!evt) return store;
  const type = String(evt.type || '').toLowerCase();
  const at = nowOf(evt, Date.now());
  if (type === 'thinking' || type === 'reasoning_delta' || type === 'reasoning') {
    const text =
      typeof evt.text === 'string' && evt.text
        ? evt.text
        : (evt.reasoning || evt.thinking || evt.text || '');
    appendThinking(store, text, at);
    return store;
  }
  if (type === 'text' || (!type && typeof evt.text === 'string')) {
    if (typeof evt.text === 'string' && evt.text.length > 0) {
      handleParsed(store, store.parser.feed(evt.text), at);
    }
    return store;
  }
  if (type === 'answer') {
    convertPendingTo(store, 'narration');
    appendAnswer(store, evt.text || '', at);
    return store;
  }
  if (type === 'tool_use' || type === 'tool_use_end' || type === 'tool_start') {
    pushToolStart(store, evt, at);
    return store;
  }
  if (type === 'tool_result' || type === 'tool_end') {
    pushToolEnd(store, evt, at);
    return store;
  }
  if (type === 'narration' || type === 'assistant_preface' || type === 'assistant_message' || type === 'status') {
    const text = evt.text || evt.message || evt.content || '';
    if (text) {
      pushNarration(store, text, at, {
        source: evt.source || evt.narrationSource || (type === 'status' ? 'status' : type),
        phase: evt.phase,
      });
    }
    return store;
  }
  if (type === 'permission' || type === 'failover' || type === 'round_meta') {
    store.items.push({
      id: nextSeq(store),
      kind: type,
      text: String(evt.text || evt.message || ''),
      state: 'complete',
      at,
      ...(evt.meta ? { meta: evt.meta } : {}),
    });
    return store;
  }
  if (type === 'interjection' || type === 'user_interjection') {
    const text = String(evt.text || evt.message || '').trim();
    if (text) {
      let route = null;
      try {
        route = require('../dualBrain/interjectionRouter').classifyInterjection(text);
      } catch {
        route = null;
      }
      store.items.push({
        id: nextSeq(store),
        kind: 'interjection',
        text,
        state: 'complete',
        at,
        ...(route ? { routingKind: route.kind, routingLabel: route.label } : {}),
      });
    }
    return store;
  }
  if (type === 'reset') {
    resetTimeline(store);
    return store;
  }
  if (type === 'context' || type === 'model' || type === 'cost' || type === 'turn_phase') {
    return store;
  }
  if (type === 'finalize' || type === 'message_end' || type === 'turn_end') {
    finalizeTimeline(store, { text: evt.text, at });
    return store;
  }
  return store;
}

function finalizeTimeline(store, opts = {}) {
  if (!store || store.finalized) return store;
  const at = Number(opts.at) || Date.now();
  const tail = store.parser.flush();
  for (const piece of tail) {
    if (!piece || !piece.text) continue;
    if (piece.kind === 'thinking') appendThinking(store, piece.text, at);
    else if (piece.kind === 'answer') {
      convertPendingTo(store, 'narration');
      appendAnswer(store, piece.text, at);
    } else appendPending(store, piece.text, at);
  }
  if (store.pendingText || pendingItems(store).length > 0) {
    if (store.answerNextNew) store.answerNextNew = false;
    convertPendingTo(store, 'answer');
  }
  for (const item of store.items) {
    if (item.state === 'streaming') item.state = 'complete';
  }
  const trailing = stripProtocolTags(cleanTimelineText(opts.text || '')).trim();
  const hasAnswer = store.items.some((item) => item.kind === 'answer' || item.kind === 'pending');
  if (trailing && !hasAnswer) {
    appendAnswer(store, trailing, at);
    for (const item of store.items) {
      if (item.state === 'streaming') item.state = 'complete';
    }
  }
  store.finalized = true;
  store.endedAt = at;
  return store;
}

function publicItems(store) {
  return store.items.map(cloneItem);
}

function projectTimeline(store) {
  const items = publicItems(store);
  const answers = items.filter((item) => item.kind === 'answer' || item.kind === 'pending');
  const thinking = items.filter((item) => item.kind === 'thinking');
  const narration = items.filter((item) => item.kind === 'narration');
  const tools = items.filter((item) => item.kind === 'tool');
  return {
    items,
    content: answers.map((item) => item.text).filter(Boolean).join('\n\n'),
    reasoning: thinking.map((item) => item.text).filter(Boolean).join('\n'),
    narration: narration.map((item) => ({
      id: String(item.id),
      source: item.source || 'status',
      text: item.text,
      at: item.at,
      ...(item.evaluation ? { evaluation: true } : {}),
    })),
    tools: tools.map((item) => ({
      id: item.toolCallId,
      name: item.name,
      input: item.input,
      status: item.status,
      result: item.result,
      error: item.error,
      structuredResult: item.structuredResult,
      artifacts: item.artifacts,
      diff: item.diff,
      startedAt: item.startedAt,
      completedAt: item.completedAt,
      elapsedMs: item.elapsedMs,
      diff: item.diff,
    })),
    searchCount: store.searchCount,
    writeCount: store.writeCount,
    editCount: store.editCount,
    deleteCount: store.deleteCount,
    mutationCount: store.mutationCount,
    toolCount: store.toolCount,
  };
}

/** Rebuild a store from a persisted desktop turn transcript (ordered events). */
function replayTranscriptEvents(events, opts = {}) {
  const store = createTimelineStore(opts);
  for (const event of Array.isArray(events) ? events : []) {
    pushTimelineEvent(store, event);
  }
  if (!store.finalized) finalizeTimeline(store, { at: opts.endedAt });
  return store;
}

module.exports = {
  createTimelineStore,
  pushTimelineEvent,
  finalizeTimeline,
  projectTimeline,
  publicItems,
  replayTranscriptEvents,
  appendAnswer,
  appendThinking,
  splitParagraphs,
  MAX_THINKING_LINES,
};
