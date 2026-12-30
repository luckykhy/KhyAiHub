'use strict';

/**
 * _reasoningExtract.js — single source of truth for pulling reasoning/thinking
 * text out of upstream provider payloads.
 *
 * Different OpenAI-compatible relays put the chain of thought in different
 * places: `reasoning_content` (DeepSeek/Qwen/GLM), `reasoning` (some proxies),
 * or inline `<think>...</think>` tags inside `content`. Claude-style wire uses
 * `thinking` blocks. `usage.completion_tokens_details.reasoning_tokens` may
 * report that the model thought but returned no text at all. Adapters must not
 * each guess "this model does not output a reasoning chain" on their own —
 * they all call `extractReasoning(payload, stream)` and get a uniform answer.
 *
 * Stateless for non-stream payloads; streaming parsers use
 * `createReasoningStreamExtractor()` so a `<think>` tag split across chunks is
 * still recognised.
 */

const THINK_OPEN_RE = /<think(?:ing)?(?:\s[^>]*)?>/i;
const THINK_CLOSE_RE = /<\/think(?:ing)?\s*>/i;

function _str(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => _str(item))
      .filter(Boolean)
      .join('\n');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') {
      return value.text;
    }
    if (Array.isArray(value.summary)) {
      return _str(value.summary);
    }
  }
  return '';
}

function _sourceOf(payload, stream) {
  if (!payload || typeof payload !== 'object') {
    return {};
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : null;
  if (choices && choices.length > 0) {
    const c = choices[0] || {};
    const primary = stream ? c.delta || c.message : c.message || c.delta;
    if (primary && typeof primary === 'object') {
      return primary;
    }
  }
  if (stream && payload.delta && typeof payload.delta === 'object') {
    return payload.delta;
  }
  if (payload.message && typeof payload.message === 'object') {
    return payload.message;
  }
  if (payload.delta && typeof payload.delta === 'object') {
    return payload.delta;
  }
  return payload;
}

function _usageOf(payload) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  if (payload.usage && typeof payload.usage === 'object') {
    return payload.usage;
  }
  if (payload.response && payload.response.usage && typeof payload.response.usage === 'object') {
    return payload.response.usage;
  }
  if (payload.message && payload.message.usage && typeof payload.message.usage === 'object') {
    return payload.message.usage;
  }
  return null;
}

function reasoningTokensOf(usage) {
  if (!usage || typeof usage !== 'object') {
    return 0;
  }
  const candidates = [
    usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens,
    usage.output_tokens_details && usage.output_tokens_details.reasoning_tokens,
    usage.reasoning_tokens,
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') {
      continue;
    }
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) {
      return Math.floor(n);
    }
  }
  return 0;
}

/**
 * Split inline `<think>...</think>` tags out of a content string.
 *
 * @param {string} text
 * @param {{allowUnclosed?: boolean}} [opts]
 * @returns {{content: string, reasoning: string, matched: boolean}}
 */
function splitThinkTags(text, opts = {}) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) {
    return { content: '', reasoning: '', matched: false };
  }
  const parts = [];
  let out = '';
  let cursor = 0;
  let matched = false;
  const openRe = new RegExp(THINK_OPEN_RE.source, 'gi');
  let m;
  while ((m = openRe.exec(raw))) {
    const close = THINK_CLOSE_RE.exec(raw.slice(m.index + m[0].length));
    if (!close) {
      break;
    }
    matched = true;
    out += raw.slice(cursor, m.index);
    const innerStart = m.index + m[0].length;
    const inner = raw.slice(innerStart, innerStart + close.index);
    if (inner.trim()) {
      parts.push(inner.trim());
    }
    cursor = innerStart + close.index + close[0].length;
    openRe.lastIndex = cursor;
  }
  out += raw.slice(cursor);

  if (opts.allowUnclosed !== false) {
    const open = THINK_OPEN_RE.exec(out);
    if (open) {
      const inner = out.slice(open.index + open[0].length);
      if (inner.trim()) {
        parts.push(inner.trim());
        out = out.slice(0, open.index);
        matched = true;
      }
    }
  }
  return { content: out, reasoning: parts.join('\n'), matched };
}

function _nativeReasoning(source) {
  if (!source || typeof source !== 'object') {
    return { text: '', field: null };
  }
  // Order is the documented fallback chain: DeepSeek's reasoning_content first
  // (most common), then generic `reasoning`, then Anthropic/relay `thinking`.
  for (const field of ['reasoning_content', 'reasoning', 'thinking']) {
    const text = _str(source[field]);
    if (text) {
      return { text, field };
    }
  }
  return { text: '', field: null };
}

/**
 * Pull reasoning text out of one upstream payload.
 *
 * @param {object} payload - full completion JSON, SSE data frame, or a bare
 *                           message/delta object
 * @param {boolean} [stream=false] - true for delta-shaped payloads
 * @returns {{text: string, content: string, hasReasoning: boolean,
 *            source: string|null, reasoningTokens: number,
 *            hasReasoningTokens: boolean, unreturned: boolean}}
 */
function extractReasoning(payload, stream = false) {
  const source = _sourceOf(payload, !!stream);
  const native = _nativeReasoning(source);
  const rawContent = typeof source.content === 'string' ? source.content : '';
  const tagged = splitThinkTags(rawContent, { allowUnclosed: !stream });
  let text = native.text;
  let from = native.field;
  if (tagged.reasoning) {
    text = text ? text + tagged.reasoning : tagged.reasoning;
    if (!from) {
      from = 'think_tag';
    }
  }
  const usage = _usageOf(payload);
  const reasoningTokens = reasoningTokensOf(usage);
  const hasReasoning = typeof text === 'string' && text.length > 0;
  return {
    text: hasReasoning ? text : '',
    content: tagged.content,
    hasReasoning,
    source: hasReasoning ? from || 'text' : null,
    reasoningTokens,
    hasReasoningTokens: reasoningTokens > 0,
    unreturned: !hasReasoning && reasoningTokens > 0,
  };
}

/**
 * Streaming counterpart of extractReasoning that keeps `<think>` state across
 * chunk boundaries. Each `push(payload)` returns only the newly-arrived
 * reasoning/content delta.
 */
function createReasoningStreamExtractor() {
  let inThink = false;
  let pending = '';
  let reasoningAll = '';
  let contentAll = '';
  let reasoningTokens = 0;

  function partialHold(buf) {
    const maxLook = 14;
    const start = Math.max(0, buf.length - maxLook);
    for (let i = buf.length - 1; i >= start; i--) {
      if (buf[i] !== '<') {
        continue;
      }
      const tail = buf.slice(i).toLowerCase();
      if (inThink) {
        if ('</think>'.startsWith(tail) || '</thinking>'.startsWith(tail)) {
          return buf.length - i;
        }
      } else {
        if ('<think>'.startsWith(tail) || '<thinking>'.startsWith(tail)) {
          return buf.length - i;
        }
        if (/^<think(?:ing)?\b[^>]*$/.test(tail)) {
          return buf.length - i;
        }
      }
    }
    return 0;
  }

  function feedContent(chunkText) {
    let buf = pending + String(chunkText || '');
    pending = '';
    let outContent = '';
    let outReasoning = '';
    while (buf) {
      if (inThink) {
        const close = THINK_CLOSE_RE.exec(buf);
        if (close) {
          outReasoning += buf.slice(0, close.index);
          buf = buf.slice(close.index + close[0].length);
          inThink = false;
          continue;
        }
        const hold = partialHold(buf);
        const emitLen = buf.length - hold;
        outReasoning += buf.slice(0, emitLen);
        pending = buf.slice(emitLen);
        buf = '';
      } else {
        const open = THINK_OPEN_RE.exec(buf);
        if (open) {
          outContent += buf.slice(0, open.index);
          buf = buf.slice(open.index + open[0].length);
          inThink = true;
          continue;
        }
        const hold = partialHold(buf);
        const emitLen = buf.length - hold;
        outContent += buf.slice(0, emitLen);
        pending = buf.slice(emitLen);
        buf = '';
      }
    }
    return { content: outContent, reasoning: outReasoning };
  }

  return {
    push(payload) {
      const source = _sourceOf(payload, true);
      const native = _nativeReasoning(source);
      const usage = _usageOf(payload);
      if (usage) {
        reasoningTokens = Math.max(reasoningTokens, reasoningTokensOf(usage));
      }
      const rawContent = typeof source.content === 'string' ? source.content : '';
      const split = feedContent(rawContent);
      const reasoning = native.text + split.reasoning;
      const content = split.content;
      if (reasoning) {
        reasoningAll += reasoning;
      }
      if (content) {
        contentAll += content;
      }
      const unreturned = !reasoningAll && reasoningTokens > 0;
      return {
        reasoning,
        content,
        reasoningTokens,
        hasReasoningTokens: reasoningTokens > 0,
        unreturned,
        source: reasoning ? (native.field || 'think_tag') : null,
      };
    },
    flush() {
      let reasoning = '';
      let content = '';
      if (pending) {
        if (inThink) {
          reasoning = pending;
        } else {
          content = pending;
        }
        pending = '';
      }
      if (reasoning) {
        reasoningAll += reasoning;
      }
      if (content) {
        contentAll += content;
      }
      return {
        reasoning,
        content,
        reasoningTokens,
        hasReasoningTokens: reasoningTokens > 0,
        unreturned: !reasoningAll && reasoningTokens > 0,
        source: reasoning ? 'think_tag' : null,
      };
    },
    getReasoning() {
      return reasoningAll;
    },
    getContent() {
      return contentAll;
    },
    getReasoningTokens() {
      return reasoningTokens;
    },
    hasReasoning() {
      return reasoningAll.length > 0;
    },
  };
}

/**
 * Emit a reasoning delta on the gateway chunk stream.
 *
 * The new canonical event is `reasoning_delta` (carries `reasoning` as well).
 * A mirrored legacy `thinking` chunk is kept for existing consumers; it is
 * tagged `reasoningMirror` so the TUI can skip it and avoid double-appending.
 */
function emitReasoningChunk(onChunk, text, meta) {
  if (!text || typeof onChunk !== 'function') {
    return false;
  }
  const extra = meta && typeof meta === 'object' ? meta : {};
  try {
    onChunk({ ...extra, type: 'reasoning_delta', text, reasoning: text });
  } catch {
    /* consumer error must not break the parser */
  }
  try {
    onChunk({ ...extra, type: 'thinking', text, reasoning: text, reasoningMirror: true });
  } catch {
    /* consumer error must not break the parser */
  }
  return true;
}

/**
 * Build the canonical `{ reasoning, reasoningTokens, reasoningUnreturned }`
 * trio from a gateway/agent result object so every layer preserves the same
 * field names instead of re-deriving them (or dropping them).
 */
function reasoningResultFields(source) {
  const src = source && typeof source === 'object' ? source : {};
  const text = src.reasoning != null ? src.reasoning : src.thinking != null ? src.thinking : null;
  const tokens = Number(src.reasoningTokens) || 0;
  const unreturned =
    src.reasoningUnreturned === true || (tokens > 0 && !(typeof text === 'string' && text.trim()));
  return { reasoning: text || null, reasoningTokens: tokens, reasoningUnreturned: unreturned };
}

module.exports = {
  extractReasoning,
  reasoningTokensOf,
  reasoningResultFields,
  splitThinkTags,
  createReasoningStreamExtractor,
  emitReasoningChunk,
};
