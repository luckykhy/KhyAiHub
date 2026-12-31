export function shortRequestId(requestId) {
  return String(requestId || '')
    .trim()
    .slice(0, 8);
}

export function describeControlTarget(request = {}) {
  const subject = request.subject && typeof request.subject === 'object' ? request.subject : {};
  const toolName = String(request.tool_name || request.toolName || request.tool || subject.tool || '').trim();
  if (toolName) return `工具 ${toolName}`;
  const target = String(subject.target || request.target || '').trim();
  if (target) return target;

  const command = String(request.command || request.shell_command || '').trim();
  if (command) {
    const preview = command.length > 36 ? `${command.slice(0, 36)}...` : command;
    return `命令 ${preview}`;
  }

  const filePath = String(request.path || request.file_path || request.filePath || '').trim();
  if (filePath) return `文件 ${filePath}`;
  return '受控操作';
}

export function normalizeControlRequestPayload(payload = {}) {
  const envelope = payload && typeof payload === 'object' ? payload : {};
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};
  const source = { ...data, ...envelope };
  const nested = source.request && typeof source.request === 'object' ? source.request : {};
  const canonicalCandidate = source.controlRequest && typeof source.controlRequest === 'object'
    ? source.controlRequest
    : (nested.version === 1 || nested.version === 2) && nested.subtype === 'can_use_tool'
      ? nested
      : (source.version === 1 || source.version === 2) && source.subtype === 'can_use_tool'
        ? (() => {
          const canonical = { ...source };
          delete canonical.type;
          delete canonical.data;
          delete canonical.request;
          return canonical;
        })()
        : null;
  const requestId = String(
    canonicalCandidate?.requestId || source.requestId || source.id || nested.requestId || ''
  ).trim();
  const request = canonicalCandidate || nested;
  const correlationId = canonicalCandidate?.correlationId || source.correlationId || request.correlationId || {};
  return {
    requestId,
    request,
    canonical: canonicalCandidate,
    correlationId,
    sessionId: String(source.sessionId || correlationId.sessionId || request.sessionId || '').trim(),
    runId: String(source.runId || correlationId.runId || request.runId || '').trim(),
    expiresAt: canonicalCandidate?.expiresAt ?? source.expiresAt ?? request.expiresAt,
  };
}

// Web-side canonical collaboration helpers. Both transports use these functions:
// no transport-specific interpretation of requests, answers or acknowledgements.
export function upsertControlRequest(requests, payload, context = {}) {
  const normalized = normalizeControlRequestPayload(payload);
  if (!normalized.requestId) return requests;
  const next = requests instanceof Map ? new Map(requests) : new Map();
  const existing = next.get(normalized.requestId);
  const transport = context.transport === 'ws' ? 'ws' : 'stream';
  const sessionId = normalized.sessionId || context.sessionId || '';
  const runId = normalized.runId || context.runId || '';
  if (!sessionId || !runId) return requests;
  next.set(normalized.requestId, {
    ...(existing || {}),
    ...payload,
    ...normalized,
    request: normalized.request,
    sessionId,
    runId,
    transport: existing?.transport || transport,
    submitting: existing?.submitting === true,
  });
  return next;
}

export function buildControlResponseEnvelope(entry, response, clientResponseId = '') {
  return {
    type: 'control_response',
    requestId: String(entry?.requestId || response?.requestId || ''),
    sessionId: String(entry?.sessionId || response?.correlationId?.sessionId || ''),
    runId: String(entry?.runId || response?.correlationId?.runId || ''),
    ...(clientResponseId ? { clientResponseId: String(clientResponseId) } : {}),
    response,
  };
}

export function makeClientResponseId(requestId) {
  const uuid = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${String(requestId || 'control')}:${uuid}`;
}

const ACK_TERMINAL_CODES = new Set(['NOT_FOUND', 'ALREADY_RESOLVED', 'EXPIRED', 'TURN_CLOSED']);

// accepted/duplicate settle the request; rejected may be retryable; expired and
// other terminal server codes must never be presented as an actionable request.
export function parseControlResponseAck(payload = {}, entry = {}) {
  const code = String(payload.code || '').trim().toUpperCase();
  let status = String(payload.status || '').trim().toLowerCase();
  if (!status) {
    if (payload.success === true) status = payload.duplicate === true ? 'duplicate' : 'accepted';
    else if (payload.success === false) status = ACK_TERMINAL_CODES.has(code) ? 'expired' : 'rejected';
    else return { status: 'unknown', retryable: false, terminal: false };
  }
  const echoedDigest = payload.requestDigest || payload.response?.requestDigest;
  const digestMismatch = Boolean(
    entry.request?.requestDigest && echoedDigest && entry.request.requestDigest !== echoedDigest
  );
  return {
    status,
    code,
    retryable: status === 'rejected' && !ACK_TERMINAL_CODES.has(code) && !digestMismatch,
    terminal: ['accepted', 'duplicate', 'expired'].includes(status) || ACK_TERMINAL_CODES.has(code) || digestMismatch,
  };
}

// Keep the exact requestId and last response after a transport break. Only the
// route is restored; pending approvals are never converted into approvals.
export function restorePendingControlRequests(requests, reason = '连接已断开，可重试确认或拒绝') {
  const restored = new Map();
  for (const [requestId, entry] of (requests instanceof Map ? requests : [])) {
    if (entry?.ackTimer) clearTimeout(entry.ackTimer);
    const pending = { ...entry };
    delete pending.ackTimer;
    restored.set(requestId, {
      ...pending,
      requestId,
      transport: 'stream',
      submitting: false,
      restoreError: reason,
    });
  }
  return restored;
}

export function controlRequestKind(payload = {}) {
  const { request } = normalizeControlRequestPayload(payload);
  const explicit = String(request.kind || '').trim();
  if (explicit) return explicit;
  if (Array.isArray(request.questions) && request.questions.length) return 'clarification';
  const input = request.input && typeof request.input === 'object' ? request.input : {};
  if (Array.isArray(input.questions) && input.questions.length) return 'clarification';
  if (Array.isArray(input.items) && input.items.length > 1) return 'batch';
  return 'approval';
}

export function normalizeClarificationQuestions(payload = {}) {
  const { request } = normalizeControlRequestPayload(payload);
  const input = request.input && typeof request.input === 'object' ? request.input : {};
  const source = Array.isArray(request.questions) && request.questions.length
    ? request.questions
    : Array.isArray(input.questions)
      ? input.questions
      : [];
  return source.map((question, index) => {
    const q = question && typeof question === 'object' ? question : { question: String(question || '') };
    const options = (Array.isArray(q.options) ? q.options : []).map((option, optionIndex) => {
      const o = option && typeof option === 'object' ? option : { label: String(option || '') };
      return {
        id: String(o.id || `o${optionIndex + 1}`),
        label: String(o.label || '').trim(),
        description: String(o.description || '').trim(),
        preview: o.preview,
      };
    }).filter((option) => option.label);
    return {
      questionId: String(q.questionId || q.id || `q${index + 1}`),
      header: String(q.header || '').trim().slice(0, 12),
      description: String(q.description || '').trim(),
      question: String(q.question || '').trim(),
      options,
      multiSelect: q.multiSelect === true,
      recommendedOptionId: q.recommendedOptionId ? String(q.recommendedOptionId) : '',
      allowCustom: q.allowCustom !== false,
    };
  }).filter((question) => question.question && question.options.length > 0);
}

export function buildClarificationAnswers(questions, selections = {}) {
  const answers = {};
  for (const [index, question] of (Array.isArray(questions) ? questions : []).entries()) {
    const key = question.questionId || `q${index + 1}`;
    const selected = selections[key];
    const toAnswer = (entry) => {
      const value = String(entry || '').trim();
      // Labels from older cards are accepted, but the wire answer is always the
      // stable optionId. Free text has no matching option and passes through.
      return question.options.find((option) => option.id === value)?.id
        || question.options.find((option) => option.label === value)?.id
        || value;
    };
    const value = Array.isArray(selected)
      ? [...new Set(selected.map(toAnswer).filter(Boolean))]
      : toAnswer(selected);
    if (Array.isArray(value) ? value.length : value) answers[key] = value;
  }
  return answers;
}

function responseIntegrity(request = {}) {
  const argsDigest = request.subject?.argsDigest || request.binding?.argsDigest;
  return {
    ...(argsDigest ? { argsDigest } : {}),
    ...(request.requestDigest ? { requestDigest: request.requestDigest } : {}),
  };
}

export function buildClarificationResponse(requestId, answers, request = {}) {
  const version = request.version === 2 ? 2 : 1;
  return {
    version,
    requestId: String(requestId || ''),
    ...(request.correlationId ? { correlationId: request.correlationId } : {}),
    decision: 'answer',
    ...(version === 1 ? { scope: 'once' } : {}),
    answers: answers && typeof answers === 'object' ? answers : {},
    ...(version === 1 ? responseIntegrity(request) : {}),
  };
}

export function buildApprovalResponse(request, actionId, options = {}) {
  const actions = Array.isArray(request?.actions) ? request.actions : [];
  const action = actions.find((entry) => String(entry.id) === String(actionId));
  if (!action && String(actionId) !== 'deny') return null;
  const version = request?.version === 2 ? 2 : 1;
  const decision = action ? String(action.decision || 'deny') : 'deny';
  const response = {
    version,
    requestId: String(request?.requestId || ''),
    ...(request?.correlationId ? { correlationId: request.correlationId } : {}),
    decision,
    ...(version === 1 || action ? { scope: action ? String(action.scope || 'once') : 'once' } : {}),
    actionId: String(action?.id || actionId || ''),
    ...(version === 1 || decision === 'allow' ? responseIntegrity(request) : {}),
  };
  if (version === 2 && decision === 'deny') {
    response.reasonCode = options.expired ? 'expired' : 'user-denied';
  }
  if (options.typed !== undefined) response.typed = String(options.typed);
  if (Array.isArray(options.itemDecisions)) response.itemDecisions = options.itemDecisions;
  return response;
}

export function buildBatchItemDecisions(request, allowedItemIds = []) {
  const allowed = new Set((Array.isArray(allowedItemIds) ? allowedItemIds : []).map(String));
  return (Array.isArray(request?.items) ? request.items : [])
    .map((item) => String(item.itemId || ''))
    .filter(Boolean)
    .map((itemId) => ({
      itemId,
      decision: allowed.has(itemId) ? 'allow' : 'deny',
      scope: 'once',
      ...(request?.version === 2 && !allowed.has(itemId) ? { reasonCode: 'user-denied' } : {}),
    }));
}

export function formatControlRequestText(payload = {}) {
  const { requestId, request } = normalizeControlRequestPayload(payload);
  const subtype = String(request.subtype || request.type || '').trim();
  const suffix = requestId ? `（${shortRequestId(requestId)}）` : '';
  if (subtype === 'can_use_tool') {
    return `权限确认：AI 请求使用${describeControlTarget(request)}${suffix}`;
  }
  if (subtype === 'can_execute_command' || subtype === 'execute_command') {
    return `权限确认：AI 请求执行${describeControlTarget(request)}${suffix}`;
  }
  if (subtype === 'can_write_file' || subtype === 'write_file') {
    return `权限确认：AI 请求写入${describeControlTarget(request)}${suffix}`;
  }
  if (subtype) {
    return `控制请求：${subtype}${suffix}`;
  }
  return `控制请求：${describeControlTarget(request)}${suffix}`;
}

/**
 * Map a stream/ws chat event to a digital-human status-orb state (C2).
 *
 * Four states drive the 2D status orb:
 *   idle      — no active turn
 *   listening — turn accepted, awaiting first model output
 *   thinking  — model reasoning / tool calls in flight
 *   speaking  — model is streaming visible output
 *
 * Pure function: takes the same (channel, payload) shape as
 * resolveAiChatThinkingEvent and returns one of the four state strings, or
 * null when the event carries no state transition (caller keeps prior state).
 *
 * @param {string} channel  'stream' | 'ws'
 * @param {object} payload
 * @returns {('idle'|'listening'|'thinking'|'speaking')|null}
 */
export function mapEventToOrbState(channel, payload = {}) {
  const mode = String(channel || '')
    .trim()
    .toLowerCase();
  const type = String(payload?.type || '').trim();

  if (mode === 'stream') {
    if (type === 'start') return 'listening';
    if (
      type === 'status' ||
      type === 'control_request' ||
      type === 'heartbeat' ||
      type === 'thinking' ||
      type === 'tool_use' ||
      type === 'tool_result' ||
      type === 'reset'
    )
      return 'thinking';
    if (type === 'chunk' || type === 'delta' || type === 'content') return 'speaking';
    if (type === 'done') return 'idle';
    if (type === 'error') return 'idle';
    return null;
  }

  if (mode === 'ws') {
    if (type === 'chat_start') return 'listening';
    if (
      type === 'thinking' ||
      type === 'tool_call' ||
      type === 'tool_use' ||
      type === 'tool_result' ||
      type === 'fallback' ||
      type === 'control_request' ||
      type === 'reset'
    )
      return 'thinking';
    if (
      type === 'text' ||
      type === 'chunk' ||
      type === 'delta' ||
      type === 'content' ||
      type === 'message'
    )
      return 'speaking';
    if (type === 'chat_complete') return 'idle';
    if (type === 'error') return 'idle';
    return null;
  }

  return null;
}

/**
 * Internal pseudo-tools (names starting with "_") are not real tool calls —
 * the backend uses them to push system status through the tool_result channel
 * (retry / forced summarization / background-task completion / teammate inbox).
 * Provide a clean human label so they never surface the raw internal name.
 */
function internalPseudoToolLabel(tool) {
  switch (tool) {
    case '_system_retry':
      return '正在重试…';
    case '_system_summarize':
      return '正在生成总结…';
    case '_task_notification':
      return '后台任务已完成';
    case '_teammate_message':
      return '收到协作消息';
    default:
      return '系统状态更新';
  }
}

/**
 * Map a tool_use / tool_result event (from either transport) to a thinking-log
 * entry. Returns null for any other event type so callers can fall through.
 *
 * @param {object} payload
 * @returns {{type:string,text:string}|null}
 */
export function describeToolEvent(payload = {}) {
  const type = String(payload?.type || '').trim();
  const tool =
    String(payload?.tool || payload?.name || payload?.command || 'tool').trim() || 'tool';
  const detail = String(payload?.text || '').trim();

  // Internal pseudo-tools carry system status, not a real tool invocation.
  // Render their summary text directly as a status line (no "工具结果：xxx 完成"
  // wrapper, no misleading "完成/失败"), so e.g. the network-fluctuation retry
  // notice reads "回复为空…正在重试 (1/2)…" instead of leaking "_system_retry".
  if ((type === 'tool_use' || type === 'tool_result') && tool.startsWith('_')) {
    return { type: 'status', text: detail || internalPseudoToolLabel(tool) };
  }

  if (type === 'tool_use') {
    return { type: 'status', text: `工具调用：${tool}` };
  }
  if (type === 'tool_result') {
    const outcome = toolResultOutcome(payload);
    const head =
      outcome === 'error'
        ? `工具结果：${tool} 失败`
        : outcome === 'unknown'
          ? `工具结果：${tool} 结果未返回（原因未标注）`
          : `工具结果：${tool} 完成`;
    // 三态各自成档：缺失 success 是「未返回」，既不是完成也不是失败，
    // 不该跟 tool_use / 成功结果共用同一个 status 标签。
    return {
      type: outcome === 'ok' ? 'status' : outcome,
      text: detail ? `${head} — ${detail}` : head,
    };
  }
  return null;
}

/**
 * 工具结果的三态判定。
 *
 * `success !== false` 把「字段没填」和「明确成功」当成同一件事，于是后端漏发
 * success 会被渲染成绿勾「完成」——一个从未被证实的结论。缺失只能是 unknown。
 * @param {{success?:boolean}} payload
 * @returns {'ok'|'error'|'unknown'}
 */
export function toolResultOutcome(payload) {
  const v = payload?.success;
  if (v === true) return 'ok';
  if (v === false) return 'error';
  return 'unknown';
}

/**
 * 收口孤儿步骤：一轮结束时仍停在 running 的步骤，其结果永远不会来了（连接断了、
 * 页面切走了、后端崩了）。把它落成 unknown 并补上真实耗时，而不是留一个永远
 * 转圈的图标。幂等：只动仍为 running 的步骤，可重复调用。
 *
 * @param {Array<object>} steps
 * @param {string} [reason] 收口原因（写进 step.note）
 * @param {number} [now] 注入时间戳，便于测试
 * @returns {number} 本次收口的步骤数
 */
export function settleOrphanSteps(
  steps,
  reason = '结果未返回（可能因中断/超时）',
  now = Date.now()
) {
  const list = Array.isArray(steps) ? steps : [];
  let settled = 0;
  for (const step of list) {
    if (!step || typeof step !== 'object') continue;
    if (step.status !== 'running') continue;
    step.status = 'unknown';
    step.note = reason;
    step.endedAt = now;
    step.durationMs =
      Number.isFinite(step.startedAt) && now >= step.startedAt ? now - step.startedAt : null;
    settled += 1;
  }
  return settled;
}

const _SECRET_KEY_RE = /(key|token|secret|password|passwd|authorization|api[_-]?key)/i;

/**
 * Deep-mask secret-looking values before tool params are rendered in the UI.
 * Two layers: (1) any string value under a key that looks like a credential
 * (key/token/secret/password/authorization) collapses to ***last4; (2) any
 * `sk-…` literal anywhere in a string is masked to sk-***last4. Pure, recursive,
 * never mutates the input, never throws. Non-string/array/object values pass
 * through untouched.
 *
 * @param {*} value
 * @param {string} keyHint  the object key this value was read from (drives layer 1)
 * @returns {*}
 */
export function maskSecretsForDisplay(value, keyHint = '') {
  if (value == null) return value;
  if (typeof value === 'string') {
    if (_SECRET_KEY_RE.test(String(keyHint))) {
      const v = value.trim();
      if (!v) return value;
      return v.length <= 4 ? '***' : `***${v.slice(-4)}`;
    }
    return value.replace(/sk-[A-Za-z0-9_-]{4,}/g, (m) => `sk-***${m.slice(-4)}`);
  }
  if (Array.isArray(value)) return value.map((v) => maskSecretsForDisplay(v, keyHint));
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = maskSecretsForDisplay(value[k], k);
    return out;
  }
  return value;
}

/**
 * Render a tool-call input into a full, pretty-printed parameter block for the
 * expandable tool-step card (#7 「工具调用不透明：看不到参数和中间状态」). Unlike
 * summarizeStepInput — a 120-char single-line chip — this keeps the WHOLE object,
 * pretty-printed and secret-masked, capped at maxChars only to bound DOM size.
 * Nullish / empty → ''. Pure, never throws.
 *
 * @param {*} input
 * @param {{maxChars?:number}} [opts]
 * @returns {string}
 */
export function formatToolParams(input, opts = {}) {
  if (input == null) return '';
  const maxChars = Number.isFinite(opts?.maxChars) && opts.maxChars > 0 ? opts.maxChars : 4000;
  let masked;
  try {
    masked = maskSecretsForDisplay(input);
  } catch {
    masked = input;
  }
  let s = '';
  if (typeof masked === 'string') {
    s = masked;
  } else {
    try {
      s = JSON.stringify(masked, null, 2);
    } catch {
      s = String(masked);
    }
  }
  s = String(s).replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  if (s.length > maxChars) return `${s.slice(0, maxChars)}\n… (已截断，共 ${s.length} 字符)`;
  return s;
}

/**
 * Derive an at-a-glance progress summary from an assistant message's structured
 * `steps` array (#6 「无流式进度反馈，用户难以一眼看清进度」). Instead of forcing
 * the user to read every log row, this collapses the run into one counted line:
 * how many tool steps have settled vs. are still running vs. failed. Reads the
 * clean `status` field ('running' | 'ok' | 'error' | 'unknown'), never fragile log text.
 * Returns null when there are no steps (nothing to summarize). Pure, never throws.
 *
 * 刻意不写 `done/total`：`total` 是「已到达的步骤数」，会随新步骤到达而变大 ——
 * 于是同一条进度读数会倒退（1/1 → 1/2 → 2/3），用户看到的是「刚干完又变多了」。
 * 各分段计数只增不减，读数单调。只有后端明确给出计划步数（payload.plan.total）时
 * 才允许 n/m 那种写法；本函数没有这个输入，所以只报分段。
 *
 * @param {Array<{status?:string}>} steps
 * @returns {{total:number,done:number,running:number,failed:number,unknown:number,active:boolean,label:string}|null}
 */
export function summarizeToolProgress(steps) {
  const list = Array.isArray(steps) ? steps : [];
  let total = 0;
  let done = 0;
  let running = 0;
  let failed = 0;
  let unknown = 0;
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    total += 1;
    if (s.status === 'running') {
      running += 1;
    } else if (s.status === 'error') {
      failed += 1;
    } else if (s.status === 'unknown') {
      unknown += 1;
    } else {
      done += 1; // 'ok' or any settled state
    }
  }
  if (total === 0) return null;
  const parts = [`已完成 ${done} 个`];
  if (running > 0) parts.push(`${running} 个进行中`);
  if (failed > 0) parts.push(`${failed} 个失败`);
  if (unknown > 0) parts.push(`${unknown} 个结果未返回`);
  return { total, done, running, failed, unknown, active: running > 0, label: parts.join(' · ') };
}

export function resolveAiChatThinkingEvent(channel, payload = {}) {
  const mode = String(channel || '')
    .trim()
    .toLowerCase();
  const type = String(payload?.type || '').trim();

  if (mode === 'stream') {
    if (type === 'start') {
      return {
        type: 'status',
        text: `步骤 2/3：已连接 AI 网关，模型=${payload.model || 'auto'}`,
      };
    }
    if (type === 'status') {
      return { type: 'status', text: payload.text || '网关状态更新' };
    }
    if (type === 'heartbeat') {
      return { type: 'heartbeat', text: '连接保活正常，正在持续接收输出' };
    }
    if (type === 'control_request') {
      return { type: 'control', text: formatControlRequestText(payload) };
    }
    if (type === 'thinking') {
      // Legacy: generic "AI is thinking" status (no text payload).
      // Frontend handleStreamEvent now intercepts `thinking_content` for the
      // actual reasoning text before reaching this mapper.
      return { type: 'status', text: payload.text || 'AI 正在思考' };
    }
    if (type === 'thinking_content') {
      // Actual AI chain-of-thought deltas forwarded from backend onChunk.
      // Return the real reasoning text so addThinkingLog shows it verbatim.
      const text = String(payload.text || '').trim();
      if (text) return { type: 'thinking', text };
      return null;
    }
    if (type === 'reset') {
      return { type: 'status', text: '检测到无具体原因的拒绝，已丢弃废稿并重试' };
    }
    if (type === 'tool_use' || type === 'tool_result') {
      return describeToolEvent(payload);
    }
    if (type === 'done') {
      return {
        type: 'done',
        text: `步骤 3/3：生成完成，来源=${payload.model || payload.adapter || 'AI'}`,
      };
    }
    if (type === 'delivery_verdict') {
      // 交付判定如实展示:pass/fail/warn 三档各有一句结论, verdict 缺失才是 null,
      // 否则「判定通过」和「根本没收到判定」会静默塌成同一件事。
      const verdict = String(payload.verdict || payload.data?.verdict || '');
      const blocked = payload.blockedBy || payload.data?.blockedBy || [];
      const reason = payload.summary || payload.data?.summary || '';
      const detail =
        (Array.isArray(blocked) && blocked.length > 0 ? blocked.join('、') : reason) || '';
      if (verdict === 'pass') {
        return { type: 'done', text: `交付已达成${detail ? `：${detail}` : ''}` };
      }
      if (verdict === 'fail') {
        return { type: 'error', text: `交付未达成：${detail || '目标达成的证据不充分'}` };
      }
      if (verdict === 'warn') {
        return { type: 'status', text: `交付需确认：${detail || '存在待人工确认项'}` };
      }
      return null;
    }
    if (type === 'error') {
      return structuredErrorEvent(payload);
    }
    return null;
  }

  if (mode === 'ws') {
    if (type === 'chat_start') {
      return { type: 'status', text: '步骤 2/3：AI 会话已启动，正在等待模型输出' };
    }
    if (type === 'thinking') {
      return { type: 'status', text: payload.text || '步骤 2/3：模型推理中，等待输出' };
    }
    if (type === 'thinking_content') {
      const text = String(payload.text || '').trim();
      if (text) return { type: 'thinking', text };
      return null;
    }
    if (type === 'reset') {
      return { type: 'status', text: '检测到无具体原因的拒绝，已丢弃废稿并重试' };
    }
    if (type === 'control_request') {
      return { type: 'control', text: formatControlRequestText(payload) };
    }
    if (type === 'tool_call') {
      return {
        type: 'status',
        text: `工具调用：${String(payload.command || 'unknown').trim() || 'unknown'}`,
      };
    }
    if (type === 'tool_use' || type === 'tool_result') {
      return describeToolEvent(payload);
    }
    if (type === 'fallback') {
      return {
        type: 'status',
        text: `适配器回退：${payload.from || 'unknown'} -> ${payload.to || 'unknown'}`,
      };
    }
    if (type === 'chat_complete' && payload.provider !== 'cancelled') {
      return {
        type: 'done',
        text: `步骤 3/3：生成完成，来源=${payload.provider || payload.adapter || 'AI'}`,
      };
    }
    if (type === 'error') {
      return structuredErrorEvent(payload);
    }
    return null;
  }

  return null;
}

/**
 * Normalize a terminal `error` event (SSE or WS) into a thinking-log entry that
 * also carries the structured E0x attribution. When the backend stamped an
 * `error_code` (failsafe.classify), the extra fields let the caller render the
 * human-readable failure card + trace drill-down instead of a one-line log;
 * legacy connection/auth errors (no `error_code`) keep the plain text shape.
 *
 * @param {object} payload
 * @returns {{type:string,text:string,code?:string,category?:string,reason?:string,suggestion?:string,retryable?:boolean,sensitive?:boolean,requestId?:string}}
 */
export function structuredErrorEvent(payload = {}) {
  const code = String(payload?.error_code || '').trim();
  const reason = String(payload?.reason || '').trim();
  const text = code
    ? `${payload.category || '执行失败'}：${reason || payload.message || '未知原因'}`
    : `网关异常：${payload.message || '流式响应失败'}`;
  if (!code) return { type: 'error', text };
  return {
    type: 'error',
    text,
    code,
    category: String(payload.category || '').trim(),
    reason,
    suggestion: String(payload.suggestion || '').trim(),
    retryable: payload.retryable === true,
    sensitive: payload.sensitive === true,
    requestId: String(payload.requestId || '').trim(),
  };
}

// ── 转录持久化投影（重开仍可查看过程记录） ─────────────────────────────────
//
// 为什么需要这两个函数：AIChat.vue 的 persistActiveOnce 曾经只映射
// `{ id, role, content, model, attachments }`，于是 steps / thinking / error 在
// **写入的那一刻就被丢掉**——后端 `Conversation.messages` 是逐字存整个 JSON 数组的
// TEXT 列、`openConversation` 也不做字段过滤，所以丢只发生在前端这一个 map 里。
// 后果是工具卡片、思考卡片、失败卡与 requestId 追溯在重开一条历史对话后全部消失，
// 只剩纯文本气泡；而全仓没有任何测试 import AIChat.vue 或断言那个 map，所以它静默
// 坏了很久而没人红。这两个纯函数把契约搬到可单测的地方，堵住那个缺口。
//
// 三条硬约束（都由 2026-11-27 的对抗式复核量出来）：
//   1. **`parts` 永不落库**。live 消息的 `parts` 恒为 `[]`（AIChat.vue 建消息处），
//      deriveParts 会从 steps/thinking 重新生成；存它纯属死重量，更糟的是万一哪天
//      live 路径开始填 parts，它就会绕过下面所有的 steps/diff 上限。
//   2. **`result` / `sections` 必须过 maskSecretsForDisplay**。今天只有 inputFull
//      过脱敏；工具结果是原样进 UI 的。一旦落库，就是把可能含密钥的工具输出写进
//      长期留存的 TEXT 列（R2）。
//   3. **按字节封顶，不按条数**。传输硬墙是 aiManagementServer 的 MAX_BODY_BYTES
//      （默认 16mb），而超限时 parseBody 是 req.destroy() 不是 413、前端 catch 又只
//      写一行日志 —— 合起来是静默全丢。实测 20 轮瘦身转录（每轮 6 步、无
//      thinking、无 diff）序列化后已有 483 KB，所以预算必须落在 MB 级。

// 单条消息的过程载荷上限。整条 transcript 的预算在 buildPersistMessages 里。
//
// diff 的两个数必须与 ToolDiffView 的默认显示量对齐，而不是与 live 侧的上限对齐：
// live 侧 `TOOL_DIFF_MAX_ROWS = 2000`（aiManagementChatHttp.js:224）且每行文本无上限，
// 而 ToolDiffView.vue:54 的 `COLLAPSED_ROWS = 40` 决定用户默认只能看到 40 行。
// 实测（2026-11-27，khy-perf.cjs）：按 200 行 × 4000 字符存，**单条** 6 步消息
// 序列化后 4,616,552 B、40 步 30,725,318 B —— 重开就是几十 MB 的 DOM 文本，
// 必然卡死；而 buildPersistMessages 的 512 KB 单条预算又会把它整体降级成 5 字段
// 旧形状，于是用户要么卡死、要么过程全丢。改成 40 × 300（12 KB/步）后两者都避开。
const PERSIST_LIMITS = Object.freeze({
  perMessageBytes: 512 * 1024,
  thinkingChars: 4000,
  inputFullChars: 1000,
  resultChars: 2000,
  diffRows: 40,
  diffRowChars: 300,
  maxSteps: 40,
  maxThinkingLines: 200,
});

// 失败卡里值得跨会话保留的字段。`_trace` 之类的瞬时态不落库。
const ERROR_KEEP_KEYS = Object.freeze([
  'requestId',
  'category',
  'code',
  'why',
  'how',
  'retryable',
  'sensitive',
  'message',
]);

function clampText(value, max) {
  if (typeof value !== 'string') return value;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function projectStep(step) {
  if (!step || typeof step !== 'object') return null;
  // 收口在投影之前：一个卡在 running 的 step 落库后，重开它还是 running。
  settleOrphanSteps([step]);
  const out = {
    id: step.id,
    tool: step.tool,
    status: step.status,
    note: step.note,
    // 可重算的 UI/派生副产物不落库：expanded/key/sections 由渲染侧重算，
    // sections 更是 result 的派生（parseToolOutputSections 重开时可再算一次）。
    inputFull: clampText(step.inputFull, PERSIST_LIMITS.inputFullChars),
    result: clampText(
      maskSecretsForDisplay(step.result, 'result'),
      PERSIST_LIMITS.resultChars
    ),
    startedAt: step.startedAt,
    // endedAt 必须落库：重开时只用已存的 endedAt 重算 durationMs，
    // 不拿当前时钟，否则耗时随重开时机漂移。
    endedAt: step.endedAt,
    durationMs: step.durationMs,
  };
  if (step.error != null) {
    out.error = clampText(maskSecretsForDisplay(step.error, 'error'), PERSIST_LIMITS.resultChars);
  }
  if (step.diff && typeof step.diff === 'object') {
    const rows = Array.isArray(step.diff.rows) ? step.diff.rows : [];
    const cut = rows.length > PERSIST_LIMITS.diffRows;
    out.diff = {
      ...step.diff,
      rows: rows.slice(0, PERSIST_LIMITS.diffRows).map((r) =>
        r && typeof r === 'object' ? { ...r, text: clampText(r.text, PERSIST_LIMITS.diffRowChars) } : r
      ),
      // 键名必须是 `truncated`：ToolDiffView.vue:31 的 `v-if="diff.truncated"` 读它，
      // live 侧 AIChat.vue:2800 的 appendToolDiff 也写它。这里曾写成 `rowsTruncated`，
      // 于是重开路径上「改动过大，仅传输前 N 行」永远不显示——用户看到一个少了
      // 上千行却毫无提示的 diff，正是「看起来完整实则被压缩」。
      truncated: Boolean(step.diff.truncated) || cut,
      rowsTruncated: cut ? rows.length : undefined,
    };
  }
  return out;
}

/**
 * 把一条 live 消息投影成可持久化的形状。
 *
 * 保留：id / role / content / model / attachments / steps / thinking /
 *       thinkingExpanded / usePartsView / error（白名单子字段）。
 * 丢弃：parts（恒为空、且会绕过上限）、steps 里的 UI/可重算副产物。
 *
 * @param {object} msg
 * @returns {object}
 */
export function toPersistedMessage(msg) {
  const m = msg && typeof msg === 'object' ? msg : {};
  const out = {
    id: m.id,
    role: m.role,
    content: m.content,
    model: m.model,
    attachments: m.attachments,
    thinking: Array.isArray(m.thinking)
      ? m.thinking.slice(0, PERSIST_LIMITS.maxThinkingLines).map((t) => clampText(t, PERSIST_LIMITS.thinkingChars))
      : m.thinking,
    thinkingExpanded: m.thinkingExpanded === true,
    usePartsView: m.usePartsView === true,
  };
  if (Array.isArray(m.steps) && m.steps.length) {
    const steps = m.steps.map(projectStep).filter(Boolean).slice(0, PERSIST_LIMITS.maxSteps);
    out.steps = steps;
    if (m.steps.length > steps.length) out.stepsTruncated = m.steps.length - steps.length;
  }
  if (m.error && typeof m.error === 'object') {
    const err = {};
    for (const k of ERROR_KEEP_KEYS) if (k in m.error) err[k] = m.error[k];
    out.error = err;
  }
  return out;
}

/**
 * 给持久化后的消息补重放侧默认值。
 *
 * spread 在后：真读到了值就不被默认值覆盖，所以「上次是结构化视图」能被还原，
 * 而 2026-11-27 之前存下来的老行（没有这些字段）则拿到可渲染的空形状而不是
 * undefined——那正是重开后模板 `v-if="msg.steps && msg.steps.length"` 全线为假、
 * 只剩纯文本气泡的原因。
 *
 * @param {object} msg
 * @returns {object}
 */
export function hydrateMessageFromStore(msg) {
  const m = msg && typeof msg === 'object' ? msg : {};
  return {
    usePartsView: false,
    thinkingExpanded: false,
    ...m,
    steps: Array.isArray(m.steps) ? m.steps : [],
    thinking: Array.isArray(m.thinking) ? m.thinking : [],
    parts: [],
  };
}

/**
 * 按字节预算裁剪整条 transcript。
 *
 * 降级顺序（**绝不整条删消息、绝不让 POST 失败**）：
 *   1. 超过单条预算的消息 → 只保留 5 字段旧形状（过程丢弃，正文保留）；
 *   2. 仍超限 → 从最老的消息开始丢过程字段，直到压进预算；
 *   3. 压不进去 → 丢最老的消息，并记 messagesDropped。
 * 被裁过的消息打 `processTruncated: true`，让 UI 说「过程记录已压缩」而不是假装完整。
 *
 * @param {Array<object>} messages live 消息数组
 * @param {{maxBytes?:number}} [opts]
 * @returns {{messages: Array<object>, truncated: boolean, dropped: number, bytes: number}}
 */
export function buildPersistMessages(messages, opts = {}) {
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? opts.maxBytes
    : PERSIST_LIMITS.perMessageBytes * 8;
  const projected = (Array.isArray(messages) ? messages : []).map(toPersistedMessage);

  let truncated = false;
  let dropped = 0;

  const sizeOf = (list) => {
    try {
      return JSON.stringify(list).length;
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  };

  // 第 1 级：单条超预算 → 先按「留头尾、折中间」收 steps，仍超才退回 5 字段形状。
  //
  // 为什么必须有步级这一级：实测（2026-11-27）一条 40 步的消息投影后 647,760 B，
  // 直接越过 perMessageBytes(512 KB)。没有步级降级时它会被整体剥成 116 B，
  // 于是「40 消息 × 40 步」的对话重开后 **0/40 条带过程**——恰恰是「输出较多」、
  // 用户最需要过程记录的那种对话，却一条都不兑现。留头 8 步 + 尾 4 步后同类消息
  // 降到约 180 KB：过程可见，且压进预算。
  const STEP_HEAD = 8;
  const STEP_TAIL = 4;
  for (const m of projected) {
    if (sizeOf([m]) <= PERSIST_LIMITS.perMessageBytes) continue;
    if (Array.isArray(m.steps) && m.steps.length > STEP_HEAD + STEP_TAIL) {
      const before = m.steps.length;
      m.steps = m.steps.slice(0, STEP_HEAD).concat(m.steps.slice(-STEP_TAIL));
      m.stepsTruncated = before - m.steps.length;
      m.processTruncated = true;
      truncated = true;
    }
    // 仍超限 → 只保留 5 字段旧形状（正文永不丢）。
    if (sizeOf([m]) > PERSIST_LIMITS.perMessageBytes) {
      const slim = { id: m.id, role: m.role, content: m.content, model: m.model, attachments: m.attachments };
      // 先把「原来有几步/几段思考」记下来再抹掉：否则 describeProcessTruncation
      // 的第三分支拿不到数字，文案会退化成没有数量的「过程未保存」——那正是
      // check-agent-rules Rule 2 判 no-opaque-status 的形状。
      if (Array.isArray(m.steps) && m.steps.length) {
        m.stepsTruncated = (Number.isFinite(m.stepsTruncated) ? m.stepsTruncated : 0) + m.steps.length;
      }
      if (Array.isArray(m.thinking) && m.thinking.length) {
        m.thinkingTruncated = (Number.isFinite(m.thinkingTruncated) ? m.thinkingTruncated : 0) + m.thinking.length;
      }
      m.steps = undefined;
      m.thinking = undefined;
      m.error = undefined;
      m.thinkingExpanded = false;
      m.usePartsView = false;
      m.processTruncated = true;
      Object.assign(m, slim);
      truncated = true;
    }
  }

  // 第 2 级：从最老开始剥过程字段。
  const stripProcess = (m) => {
    if (Array.isArray(m.steps) && m.steps.length) {
      m.stepsTruncated = (Number.isFinite(m.stepsTruncated) ? m.stepsTruncated : 0) + m.steps.length;
    }
    // thinking 也要计数：否则「只有思考、没有工具调用」的消息被剥后，
    // describeProcessTruncation 拿不到任何数字，文案会退化成没有数量的
    // 「过程未保存」——那正是 check-agent-rules Rule 2 判 no-opaque-status 的形状。
    if (Array.isArray(m.thinking) && m.thinking.length) {
      m.thinkingTruncated = (Number.isFinite(m.thinkingTruncated) ? m.thinkingTruncated : 0) + m.thinking.length;
    }
    m.steps = undefined;
    m.thinking = undefined;
    m.error = undefined;
    m.processTruncated = true;
  };
  let i = 0;
  while (sizeOf(projected) > maxBytes && i < projected.length) {
    if (projected[i].steps || projected[i].thinking || projected[i].error) {
      stripProcess(projected[i]);
      truncated = true;
    }
    i += 1;
  }

  // 第 3 级：仍超限 → 丢最老的消息。
  while (sizeOf(projected) > maxBytes && projected.length > 1) {
    projected.shift();
    dropped += 1;
    truncated = true;
  }

  // 清理 undefined 键，免得 JSON.stringify 之后库里出现 "steps": null 之类。
  const cleaned = projected.map((m) => {
    const out = {};
    for (const k of Object.keys(m)) if (m[k] !== undefined) out[k] = m[k];
    return out;
  });

  return { messages: cleaned, truncated, dropped, bytes: sizeOf(cleaned) };
}

/**
 * 把「本条过程被压缩过」这件事翻译成一句**带数量的人话**。
 *
 * 为什么必须有它：`stepsTruncated` / `processTruncated` 是写入侧打给 UI 看的标，
 * 但在 2026-11-27 之前全仓没有任何 `.vue` 读它们——于是过程被砍时用户看到的是一个
 * **看起来完整**的过程。那比不存更糟：不存至少是「没有」，这个是「假的完整」。
 *
 * 三条纪律（都来自实测/守卫）：
 *   · 只对 assistant 发言——user 消息没有过程，返回空串让模板的 v-if 直接为假；
 *   · 每个分支都带数量——`check-agent-rules` 的 Rule 2 对 Vue 模板展示文本出 warning，
 *     裸写「过程记录已压缩」会被判 no-opaque-status；
 *   · 绝不为 null/undefined——模板里直接 `v-if="describeProcessTruncation(msg)"`。
 *
 * 已知退化（写入「诚实的残余」）：被第 1/2 级整体剥光的消息在落库前已把 steps/thinking
 * 置为 undefined，重放对象上无法区分「思考过程」与「工具调用过程」，故第三分支只能说
 * 通用的「过程」。要按字段措辞需额外持久化一个 hint 键，会改变已存字节，本轮不做。
 *
 * @param {object} msg 一条（可能是 hydrate 过的）消息
 * @returns {string} 空串 = 本条没有被压缩过
 */
export function describeProcessTruncation(msg) {
  const m = msg && typeof msg === 'object' ? msg : {};
  if (m.role !== 'assistant') return '';
  if (!m.processTruncated) return '';
  const kept = Array.isArray(m.steps) ? m.steps.length : 0;
  const lostSteps = Number.isFinite(m.stepsTruncated) && m.stepsTruncated > 0 ? m.stepsTruncated : 0;
  const lostThink = Number.isFinite(m.thinkingTruncated) && m.thinkingTruncated > 0 ? m.thinkingTruncated : 0;
  const lost = lostSteps + lostThink;
  if (kept > 0 && lost > 0) {
    return `过程记录已压缩：仅保留 ${kept} 步工具调用，另有 ${lost} 项过程未保存`;
  }
  if (kept > 0) {
    return `过程记录已压缩：仅保留 ${kept} 步工具调用`;
  }
  // 一步都没保住：把丢掉的过程按「步骤 / 思考段」分别报数，永远带数字。
  if (lost === 0) return ''; // 标记自相矛盾（没有可报告的东西），不编数字
  const parts = [];
  if (lostSteps) parts.push(`${lostSteps} 步工具调用`);
  if (lostThink) parts.push(`${lostThink} 段思考`);
  return `过程记录已压缩：本条的${parts.join('、')}未保存，仅保留正文`;
}

/**
 * 「这条 assistant 轮次该不该被持久化」的真判据。
 *
 * 旧判据只看 content 是否为空，于是一个只产生工具调用、最终没有可见文本的轮次
 * （工具执行完模型没再输出、被中断、权限确认后中止）会整条消失——那一步的过程
 * 记录连库都进不去。改成「没有任何可留存内容才算空」。
 *
 * @param {object} m
 * @returns {boolean} true = 应保留
 */
export function isPersistableMessage(m) {
  if (!m || typeof m !== 'object') return false;
  if (String(m.content || '').trim()) return true;
  if (m.role !== 'assistant') return true;
  if (Array.isArray(m.steps) && m.steps.length) return true;
  if (Array.isArray(m.thinking) && m.thinking.length) return true;
  if (m.error) return true;
  return false;
}

