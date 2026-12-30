'use strict';

/**
 * failoverContextGuard.js — 故障转移的上下文一致性守卫。
 *
 * 三件事：
 *   1. 切换后端时把 messages 重新规范化为目标适配器的 tool schema；
 *   2. 切换后首轮要求模型复述「当前任务 + 已完成步骤」，与原上下文 diff，不一致则中止并回退原后端；
 *   3. 语义失败（HTTP 200 但 content 为空 / 含错误关键词 / tool_call 参数 schema 校验失败）计入失败；
 *      同一任务内最多切换 MAX_FAILOVER=2 次，超过则 partial。
 */

const TASK_STATUS = { COMPLETED: 'completed', PARTIAL: 'partial', FAILED: 'failed', CANCELLED: 'cancelled' };
const MAX_FAILOVER = 2;
const ERROR_KEYWORDS_RE =
  /(^|\b)(error|fatal|failed to|failure|cannot|unable to|exception|traceback)(\b|$)|(错误|失败|无法|异常|不支持|拒绝)/i;

function _str(v) {
  return String(v == null ? '' : v).trim();
}

function normalizeAdapterKind(adapter) {
  const s = _str(adapter).toLowerCase();
  if (/anthropic|claude/.test(s)) return 'anthropic';
  if (/gemini|google/.test(s)) return 'gemini';
  if (/openai|api|relay|kir|cursor|custom/.test(s)) return 'openai';
  return 'openai';
}

function toolSchemaName(tool) {
  if (!tool || typeof tool !== 'object') {
    return '';
  }
  return _str(tool.name || tool.function?.name || tool.id);
}

/** 规范化消息里的工具字段到统一内部形态。 */
function canonicalizeMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list.map((m) => {
    if (!m || typeof m !== 'object') {
      return { role: 'user', content: _str(m) };
    }
    const role = _str(m.role) || 'user';
    const out = { role, content: m.content == null ? '' : m.content };
    const calls = Array.isArray(m.tool_calls)
      ? m.tool_calls
      : Array.isArray(m.toolCalls)
        ? m.toolCalls
        : Array.isArray(m.content) && role === 'assistant'
          ? m.content.filter((p) => p && (p.type === 'tool_use' || p.type === 'function_call'))
          : [];
    if (calls.length) {
      out.toolCalls = calls.map((c) => ({
        id: _str(c.id || c.callId || c.tool_use_id),
        name: _str(c.name || c.function?.name || c.toolName),
        arguments:
          c.arguments !== undefined
            ? c.arguments
            : c.input !== undefined
              ? c.input
              : c.function?.arguments !== undefined
                ? c.function.arguments
                : {},
      }));
    }
    if (role === 'tool' || m.tool_call_id || m.toolCallId) {
      out.toolCallId = _str(m.tool_call_id || m.toolCallId || m.id);
      out.name = _str(m.name || m.toolName);
    }
    return out;
  });
}

/**
 * 将消息按目标适配器 tool schema 重新序列化。
 * @param {object[]} messages
 * @param {string} adapter
 * @param {object[]} [toolSchema] 目标适配器工具定义
 */
function normalizeMessagesForAdapter(messages, adapter, toolSchema) {
  const kind = normalizeAdapterKind(adapter);
  const allowed = new Set((Array.isArray(toolSchema) ? toolSchema : []).map(toolSchemaName).filter(Boolean));
  const canonical = canonicalizeMessages(messages);
  const out = [];
  for (const m of canonical) {
    if (m.toolCalls && m.toolCalls.length) {
      const filtered = allowed.size ? m.toolCalls.filter((c) => allowed.has(c.name)) : m.toolCalls;
      if (kind === 'anthropic') {
        out.push({
          role: 'assistant',
          content: [
            ...(typeof m.content === 'string' && m.content ? [{ type: 'text', text: m.content }] : []),
            ...filtered.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments })),
          ],
        });
      } else if (kind === 'gemini') {
        out.push({
          role: 'model',
          parts: [
            ...(typeof m.content === 'string' && m.content ? [{ text: m.content }] : []),
            ...filtered.map((c) => ({ functionCall: { name: c.name, args: c.arguments } })),
          ],
        });
      } else {
        out.push({
          role: 'assistant',
          content: typeof m.content === 'string' ? m.content : '',
          tool_calls: filtered.map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments || {}) },
          })),
        });
      }
      continue;
    }
    if (m.role === 'tool') {
      if (kind === 'anthropic') {
        out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: _str(m.content) }] });
      } else if (kind === 'gemini') {
        out.push({ role: 'user', parts: [{ functionResponse: { name: m.name || '', response: { content: _str(m.content) } } }] });
      } else {
        out.push({ role: 'tool', tool_call_id: m.toolCallId, content: _str(m.content) });
      }
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

function parseMaybeJson(v) {
  if (v && typeof v === 'object') {
    return v;
  }
  if (typeof v !== 'string') {
    return null;
  }
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

/** 校验 tool_call 参数是否满足 schema（type/required/properties 的最小实现）。 */
function validateToolCallArgs(args, schema) {
  if (!schema || typeof schema !== 'object') {
    return { valid: true, errors: [] };
  }
  const parsed = parseMaybeJson(args);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, errors: ['arguments 不是合法 JSON 对象'] };
  }
  const errors = [];
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!(key in parsed) || parsed[key] === undefined || parsed[key] === null) {
        errors.push(`缺少必填参数 ${key}`);
      }
    }
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [key, def] of Object.entries(schema.properties)) {
      if (!(key in parsed) || !def || !def.type) {
        continue;
      }
      const got = Array.isArray(parsed[key]) ? 'array' : typeof parsed[key];
      if (def.type === 'integer' && got === 'number' && Number.isInteger(parsed[key])) {
        continue;
      }
      if (def.type === 'number' && got === 'number') {
        continue;
      }
      if (got !== def.type) {
        errors.push(`参数 ${key} 类型应为 ${def.type}，实际 ${got}`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function validateToolCalls(calls, toolSchema) {
  const schemaByName = new Map();
  for (const t of Array.isArray(toolSchema) ? toolSchema : []) {
    const name = toolSchemaName(t);
    const params = t.parameters || t.input_schema || t.function?.parameters;
    if (name && params) {
      schemaByName.set(name, params);
    }
  }
  const errors = [];
  for (const c of Array.isArray(calls) ? calls : []) {
    const name = _str(c.name || c.function?.name);
    const args = c.arguments !== undefined ? c.arguments : c.function?.arguments !== undefined ? c.function.arguments : c.input;
    const schema = schemaByName.get(name);
    if (schema) {
      const r = validateToolCallArgs(args, schema);
      if (!r.valid) {
        errors.push(`${name}: ${r.errors.join('; ')}`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

/** 语义失败检测：HTTP 200 但空 content / 错误关键词 / tool_call schema 校验失败。 */
function detectSemanticFailure(result, opts = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const status = Number(r.statusCode || r.status || 200);
  if (status >= 400) {
    return { semanticFailure: false, reason: '' };
  }
  const content = typeof r.content === 'string' ? r.content : r.text != null ? String(r.text) : '';
  const calls = Array.isArray(r.toolCalls) ? r.toolCalls : Array.isArray(r.tool_calls) ? r.tool_calls : [];
  if (!_str(content) && calls.length === 0) {
    return { semanticFailure: true, reason: 'empty_content', category: 'semantic' };
  }
  if (opts.toolSchema) {
    const check = validateToolCalls(calls, opts.toolSchema);
    if (!check.valid) {
      return { semanticFailure: true, reason: `tool_call_schema_invalid: ${check.errors.join('; ')}`, category: 'semantic' };
    }
  }
  const trimmed = _str(content);
  if (trimmed && trimmed.length < 500 && ERROR_KEYWORDS_RE.test(trimmed) && !calls.length) {
    return { semanticFailure: true, reason: `error_keyword: ${trimmed.slice(0, 80)}`, category: 'semantic' };
  }
  return { semanticFailure: false, reason: '' };
}

/** 从当前对话提取「当前任务 + 已完成步骤」摘要。 */
function extractContextSummary(messages) {
  const list = canonicalizeMessages(messages);
  const userTurns = list.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
  const task = userTurns.length ? _str(userTurns[0].content).slice(0, 300) : '';
  const completedSteps = [];
  for (const m of list) {
    if (m.toolCalls) {
      for (const c of m.toolCalls) {
        completedSteps.push(c.name);
      }
    }
  }
  return { task, completedSteps: completedSteps.slice(0, 20) };
}

function _tokens(text) {
  return new Set(
    _str(text)
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/)
      .filter((w) => w.length >= 2)
  );
}

/** 对比模型复述与原上下文；返回 {consistent, reasons}。 */
function compareRestatement(expected, restated) {
  const exp = expected && typeof expected === 'object' ? expected : {};
  const got = typeof restated === 'string' ? restated : _str(restated && (restated.text || restated.content));
  const reasons = [];
  if (!got) {
    reasons.push('复述为空');
    return { consistent: false, reasons };
  }
  const expTaskTokens = [..._tokens(exp.task)];
  if (expTaskTokens.length) {
    const gotTokens = _tokens(got);
    const hit = expTaskTokens.filter((t) => gotTokens.has(t)).length;
    if (hit === 0 && !got.includes(_str(exp.task).slice(0, 12))) {
      reasons.push('当前任务与原文不一致');
    }
  }
  const steps = Array.isArray(exp.completedSteps) ? exp.completedSteps : [];
  for (const step of steps.slice(0, 8)) {
    if (step && !got.toLowerCase().includes(String(step).toLowerCase())) {
      reasons.push(`已完成步骤缺失: ${step}`);
    }
  }
  return { consistent: reasons.length === 0, reasons };
}

class FailoverContextGuard {
  constructor(opts = {}) {
    this.maxFailover = Number.isInteger(opts.maxFailover) ? opts.maxFailover : MAX_FAILOVER;
    this.failoverCount = 0;
    this.currentAdapter = _str(opts.currentAdapter);
    this.originalAdapter = this.currentAdapter;
    this.history = [];
  }

  canFailover() {
    return this.failoverCount < this.maxFailover;
  }

  /**
   * 尝试切换后端；restateFn(summary) -> string 由调用方注入（生产为让新后端复述）。
   */
  async attemptSwitch({ to, messages, toolSchema, restateFn }) {
    if (!this.canFailover()) {
      return {
        ok: false,
        aborted: true,
        status: TASK_STATUS.PARTIAL,
        revertTo: this.currentAdapter,
        reason: `同一任务内故障转移已达上限 ${this.maxFailover} 次`,
      };
    }
    const normalized = normalizeMessagesForAdapter(messages, to, toolSchema);
    const summary = extractContextSummary(messages);
    let restated = '';
    if (typeof restateFn === 'function') {
      try {
        restated = await restateFn(summary, normalized);
      } catch (e) {
        restated = '';
      }
    }
    const diff = compareRestatement(summary, restated);
    if (!diff.consistent) {
      return {
        ok: false,
        aborted: true,
        status: TASK_STATUS.PARTIAL,
        revertTo: this.currentAdapter,
        reason: `切换后上下文复述不一致: ${diff.reasons.join('; ')}`,
        normalizedMessages: normalized,
        summary,
      };
    }
    const from = this.currentAdapter;
    this.failoverCount += 1;
    this.currentAdapter = _str(to);
    this.history.push({ from, to: this.currentAdapter, at: Date.now() });
    return {
      ok: true,
      aborted: false,
      from,
      to: this.currentAdapter,
      failoverCount: this.failoverCount,
      normalizedMessages: normalized,
      summary,
    };
  }

  /** 语义失败计入失败并触发切换计数。 */
  classifyAttemptResult(result, opts = {}) {
    const semantic = detectSemanticFailure(result, opts);
    return {
      failed: semantic.semanticFailure || result?.success === false,
      semanticFailure: semantic.semanticFailure,
      reason: semantic.reason || (result?.error ? String(result.error) : ''),
    };
  }
}

module.exports = {
  MAX_FAILOVER,
  TASK_STATUS,
  normalizeAdapterKind,
  canonicalizeMessages,
  normalizeMessagesForAdapter,
  validateToolCallArgs,
  validateToolCalls,
  detectSemanticFailure,
  extractContextSummary,
  compareRestatement,
  FailoverContextGuard,
};
