'use strict';

/**
 * inboundWire.js — inbound wire-format helpers for the reverse proxy.
 *
 * Scope is deliberately narrow: everything here is pure (no I/O, no gateway),
 * and it lives in the backend rather than in the shared protocolConverter
 * because that package is a *body* converter with two copies (substrate source
 * + vendor runtime) that must stay byte-comparable.
 *
 * Responsibilities:
 *   - path → inbound protocol / model / stream intent
 *   - Gemini inbound semantic repairs the shared converter cannot express
 *     (URL model, stream flag, injected defaults, functionResponse call ids)
 *   - OpenAI chat → Anthropic-shaped rawMessages (for tools-capable adapters)
 *   - Gemini SSE frames + protocol-shaped error bodies + token estimation
 */

const protocolConverter = require('./protocolConverter');

const { PROTOCOLS } = protocolConverter;

const OPENAI_CHAT_PATH = '/v1/chat/completions';
const ANTHROPIC_MESSAGES_PATH = '/v1/messages';
const ANTHROPIC_COUNT_TOKENS_PATH = '/v1/messages/count_tokens';
const RESPONSES_PATH = '/v1/responses';

const GEMINI_GENERATE_RE = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;
const GEMINI_COUNT_TOKENS_RE = /^\/v1beta\/models\/([^/:]+):countTokens$/;

/**
 * Map an inbound path to what the proxy has to do with it.
 *
 * @param {string} pathname
 * @returns {{ protocol: string, model: string, stream: boolean, countTokens: boolean }|null}
 */
function protocolFromPath(pathname) {
  const p = String(pathname || '');
  if (p === OPENAI_CHAT_PATH) {
    return { protocol: PROTOCOLS.OPENAI, model: '', stream: false, countTokens: false };
  }
  if (p === ANTHROPIC_MESSAGES_PATH) {
    return { protocol: PROTOCOLS.ANTHROPIC, model: '', stream: false, countTokens: false };
  }
  if (p === RESPONSES_PATH) {
    return { protocol: PROTOCOLS.CODEX, model: '', stream: false, countTokens: false };
  }
  if (p === ANTHROPIC_COUNT_TOKENS_PATH) {
    return { protocol: PROTOCOLS.ANTHROPIC, model: '', stream: false, countTokens: true };
  }
  const gemini = p.match(GEMINI_GENERATE_RE);
  if (gemini) {
    let model = gemini[1];
    try {
      model = decodeURIComponent(model);
    } catch {
      /* keep the raw segment */
    }
    return {
      protocol: PROTOCOLS.GEMINI,
      model,
      stream: gemini[2] === 'streamGenerateContent',
      countTokens: false,
    };
  }
  const geminiCount = p.match(GEMINI_COUNT_TOKENS_RE);
  if (geminiCount) {
    return {
      protocol: PROTOCOLS.GEMINI,
      model: geminiCount[1],
      stream: false,
      countTokens: true,
    };
  }
  return null;
}

/**
 * Backfill tool-call ids on Gemini functionResponse blocks.
 *
 * Gemini's wire format carries `functionResponse.name` but no id, so the shared
 * converter emits `toolCallId: ''`. Anthropic-shaped downstreams (and any
 * OpenAI tool message) need a non-empty id that matches the preceding call.
 *
 * @param {object} canonical - canonical request (mutated in place)
 */
function backfillToolResultIds(canonical) {
  if (!canonical || !Array.isArray(canonical.messages)) {
    return;
  }
  const latestByName = new Map();
  let minted = 0;
  for (const msg of canonical.messages) {
    if (Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (tc && tc.name) {
          latestByName.set(tc.name, tc);
        }
      }
    }
    if (!Array.isArray(msg.toolResults)) {
      continue;
    }
    for (const tr of msg.toolResults) {
      if (tr.toolCallId) {
        continue;
      }
      const call = tr.name ? latestByName.get(tr.name) : null;
      if (call && call.id) {
        tr.toolCallId = call.id;
        continue;
      }
      minted += 1;
      tr.toolCallId = `call_gemini_${minted}`;
    }
  }
}

/**
 * Apply Gemini wire facts the shared converter cannot see.
 *
 * @param {object} canonical - canonical request (mutated in place)
 * @param {object} [ctx]
 * @param {string} [ctx.modelFromPath] - model segment from the URL
 * @param {boolean} [ctx.stream] - :streamGenerateContent or ?alt=sse
 * @param {object} [ctx.rawBody] - original Gemini request body
 * @returns {object} canonical
 */
function normalizeGeminiRequest(canonical, ctx = {}) {
  if (!canonical) {
    return canonical;
  }
  if (!canonical.model && ctx.modelFromPath) {
    canonical.model = ctx.modelFromPath;
  }
  if (ctx.stream === true) {
    canonical.metadata.stream = true;
  }

  // The shared converter injects 4096 / 0.7 when generationConfig omits them.
  // Clear those only when the client really omitted them, so adapters fall
  // back to their own defaults instead of a fabricated value.
  const gc =
    ctx.rawBody && typeof ctx.rawBody === 'object' && ctx.rawBody.generationConfig
      ? ctx.rawBody.generationConfig
      : null;
  if (ctx.rawBody && typeof ctx.rawBody === 'object') {
    const cfg = gc && typeof gc === 'object' ? gc : {};
    if (cfg.maxOutputTokens == null) {
      canonical.metadata.maxTokens = null;
    }
    if (cfg.temperature == null) {
      canonical.metadata.temperature = null;
    }
  }

  backfillToolResultIds(canonical);
  return canonical;
}

/**
 * Claude Code 2.1.3xx sends environment/context as `messages[]` entries with
 * role "system". The Anthropic wire only allows user|assistant there, so
 * strict upstreams reject the request (api.commandcode.ai → HTTP 400).
 * Lift those entries into the top-level `system` field, preserving order.
 *
 * Pure: returns the original body unchanged when nothing needs lifting.
 *
 * @param {object} body - Anthropic /v1/messages request body
 * @returns {object}
 */
function liftAnthropicSystemMessages(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return body;
  }
  const lifted = [];
  const kept = [];
  for (const m of body.messages) {
    if (!m || m.role !== 'system') {
      kept.push(m);
      continue;
    }
    if (typeof m.content === 'string') {
      lifted.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block && typeof block.text === 'string') lifted.push(block.text);
      }
    }
  }
  if (!lifted.length) {
    return body;
  }
  const prior = [];
  if (typeof body.system === 'string' && body.system.trim()) {
    prior.push(body.system);
  } else if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block.text === 'string') prior.push(block.text);
    }
  }
  return { ...body, system: [...prior, ...lifted].join('\n\n'), messages: kept };
}

/**
 * Convert an OpenAI chat request into the Anthropic-shaped message array the
 * B-layer tool pipeline consumes. Returns null when the request carries no
 * tool semantics, so callers keep the legacy flat-prompt path untouched.
 *
 * @param {object} body - OpenAI chat/completions request body
 * @returns {{ canonical: object, rawMessages: Array, tools: Array|undefined, toolChoice: any }|null}
 */
function normalizeOpenAIChat(body) {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const hasToolSemantics =
    hasTools ||
    messages.some(
      (m) =>
        m &&
        ((m.role === 'tool') ||
          (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) ||
          (Array.isArray(m.content) &&
            m.content.some((b) => b && (b.type === 'tool_result' || b.type === 'tool_use'))))
    );
  if (!hasToolSemantics) {
    return null;
  }

  const { canonical } = protocolConverter.convertRequest(body, PROTOCOLS.OPENAI);
  const anthropic = protocolConverter.buildRequestBody(canonical, PROTOCOLS.ANTHROPIC);
  return {
    canonical,
    rawMessages: Array.isArray(anthropic.messages) ? anthropic.messages : [],
    tools: Array.isArray(canonical.tools) && canonical.tools.length > 0 ? canonical.tools : undefined,
    toolChoice: canonical.toolChoice || undefined,
  };
}

/**
 * One Gemini SSE frame carrying a text delta.
 * @param {string} text
 * @returns {object}
 */
function geminiTextFrame(text) {
  return {
    candidates: [{ content: { role: 'model', parts: [{ text: String(text || '') }] }, index: 0 }],
  };
}

/**
 * One Gemini SSE frame carrying a thinking delta (`thought: true` part).
 * @param {string} text
 * @returns {object}
 */
function geminiThoughtFrame(text) {
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text: String(text || ''), thought: true }] },
        index: 0,
      },
    ],
  };
}

/**
 * Terminal Gemini SSE frame with finishReason + usage.
 *
 * @param {object} [opts]
 * @param {string} [opts.model]
 * @param {string} [opts.finishReason]
 * @param {{inputTokens?:number, outputTokens?:number, totalTokens?:number}|null} [opts.usage]
 * @param {Array<{name:string,args:object}>} [opts.toolCalls]
 * @returns {object}
 */
function geminiFinalFrame(opts = {}) {
  const toolCalls = Array.isArray(opts.toolCalls) ? opts.toolCalls : [];
  const parts = [];
  for (const tc of toolCalls) {
    parts.push({ functionCall: { name: tc.name, args: tc.args || {} } });
  }
  const frame = {
    candidates: [
      {
        content: { role: 'model', parts },
        index: 0,
        finishReason: opts.finishReason || 'STOP',
      },
    ],
  };
  if (opts.model) {
    frame.modelVersion = opts.model;
  }
  if (opts.usage) {
    frame.usageMetadata = {
      promptTokenCount: opts.usage.inputTokens || 0,
      candidatesTokenCount: opts.usage.outputTokens || 0,
      totalTokenCount: opts.usage.totalTokens || 0,
    };
  }
  return frame;
}

const ANTHROPIC_ERROR_TYPES = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  529: 'overloaded_error',
};

const GEMINI_ERROR_STATUS = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  413: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  529: 'UNAVAILABLE',
};

/**
 * Build a protocol-shaped error body so clients receive the envelope they parse.
 *
 * @param {string} protocol - inbound protocol
 * @param {number} status - HTTP status
 * @param {string} message
 * @param {object} [extra] - extra error fields (OpenAI-shaped)
 * @returns {object}
 */
function protocolErrorBody(protocol, status, message, extra = {}) {
  const code = Number.isInteger(status) ? status : 500;
  if (protocol === PROTOCOLS.ANTHROPIC) {
    return {
      type: 'error',
      error: {
        type: ANTHROPIC_ERROR_TYPES[code] || (code >= 500 ? 'api_error' : 'invalid_request_error'),
        message: String(message || ''),
      },
    };
  }
  if (protocol === PROTOCOLS.GEMINI) {
    return {
      error: {
        code,
        message: String(message || ''),
        status: GEMINI_ERROR_STATUS[code] || 'UNKNOWN',
      },
    };
  }
  // OpenAI-shaped errors historically carried only `message`; keep that
  // byte-compatible unless the caller supplies a real upstream type/code.
  return {
    error: {
      message: String(message || ''),
      ...(extra.type ? { type: extra.type } : {}),
      ...(extra.code ? { code: extra.code } : {}),
    },
  };
}

/**
 * Rough token estimate: ~4 UTF-16 code units per token. Deliberately
 * dependency-free; callers label it approximate.
 *
 * @param {string|object} input
 * @returns {number}
 */
function estimateTokens(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input || '');
  if (!text) {
    return 0;
  }
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Estimate input tokens for a request body in the inbound protocol's shape.
 *
 * @param {object} body
 * @returns {number}
 */
function estimateRequestTokens(body) {
  if (!body || typeof body !== 'object') {
    return 0;
  }
  // Count only the prompt-bearing parts, not tool schemas twice.
  const parts = [];
  if (typeof body.system === 'string') parts.push(body.system);
  if (Array.isArray(body.systemInstruction?.parts)) {
    for (const p of body.systemInstruction.parts) parts.push(p?.text || '');
  }
  if (Array.isArray(body.messages)) parts.push(JSON.stringify(body.messages));
  if (Array.isArray(body.input)) parts.push(JSON.stringify(body.input));
  if (Array.isArray(body.contents)) parts.push(JSON.stringify(body.contents));
  return estimateTokens(parts.join('\n'));
}

module.exports = {
  protocolFromPath,
  normalizeGeminiRequest,
  normalizeOpenAIChat,
  liftAnthropicSystemMessages,
  backfillToolResultIds,
  geminiTextFrame,
  geminiThoughtFrame,
  geminiFinalFrame,
  protocolErrorBody,
  estimateTokens,
  estimateRequestTokens,
  ANTHROPIC_COUNT_TOKENS_PATH,
};
