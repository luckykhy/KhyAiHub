'use strict';

/**
 * selfProxyClient.js — let Khy's own CLI consume its local gateway.
 *
 * Opt-in only (KHY_SELF_VIA_PROXY=1). The point is to exercise the very
 * protocol-conversion path other agents use, and to make "point khy at the
 * proxy" a supported configuration instead of an accidental loop.
 *
 * Loop protection has two independent gates:
 *   1. the daemon sets KHY_PROXY_SERVER_ACTIVE=1, which disables this client
 *      inside the proxy process itself;
 *   2. requests carry `x-khy-self-proxy: 1`, and the server refuses to route
 *      them to a relay/pool upstream (that would be this same gateway).
 */

const http = require('http');
const https = require('https');

const protocolConverter = require('./protocolConverter');
const { emitReasoningChunk } = require('./adapters/_reasoningExtract');

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function _envOn(raw) {
  return TRUTHY.has(
    String(raw == null ? '' : raw)
      .trim()
      .toLowerCase()
  );
}

/**
 * @param {object} [env]
 * @returns {boolean}
 */
function isEnabled(env = process.env) {
  if (String(env.KHY_PROXY_SERVER_ACTIVE || '') === '1') {
    return false; // never recurse inside the daemon
  }
  if (!_envOn(env.KHY_SELF_VIA_PROXY)) {
    return false;
  }
  // Explicit model selection is mandatory: guessing would silently re-route
  // every CLI session to an unrelated model.
  return !!String(env.KHY_SELF_PROXY_MODEL || '').trim();
}

function _resolveAccess() {
  try {
    const proxyAccess = require('../domain/config/ccSwitch/proxyAccess');
    return proxyAccess.resolveProxyAccess();
  } catch {
    return { ok: false, error: 'proxyAccess unavailable' };
  }
}

/**
 * Build the Anthropic-shaped request body sent to the local gateway.
 *
 * @param {string} prompt
 * @param {object} options - the same options object handed to gw.generate()
 * @param {string} model
 * @returns {object}
 */
function buildRequestBody(prompt, options = {}, model) {
  if (Array.isArray(options.rawMessages) && options.rawMessages.length > 0) {
    const body = {
      model,
      max_tokens: Number(options.maxTokens) > 0 ? Number(options.maxTokens) : 8192,
      stream: true,
      messages: options.rawMessages.filter((m) => m && m.role !== 'system'),
    };
    if (options.system) {
      body.system = String(options.system);
    }
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      body.tools = options.tools.map((t) => ({
        name: t.name,
        description: t.description || '',
        input_schema: t.input_schema || t.parameters || { type: 'object', properties: {} },
      }));
    }
    if (options.thinking) {
      body.thinking = options.thinking;
    }
    return body;
  }

  const messages = Array.isArray(options.messages) && options.messages.length > 0
    ? options.messages
    : [{ role: 'user', content: String(prompt || '') }];
  const canonical = {
    model,
    system: options.system || null,
    messages,
    metadata: {
      maxTokens: Number(options.maxTokens) > 0 ? Number(options.maxTokens) : 8192,
      temperature: typeof options.temperature === 'number' ? options.temperature : null,
      topP: typeof options.topP === 'number' ? options.topP : null,
      stream: true,
      stopSequences: options.stopSequences || null,
      thinking: options.thinking || null,
    },
    tools: Array.isArray(options.tools) && options.tools.length > 0 ? options.tools : null,
    toolChoice: options.toolChoice || null,
  };
  const body = protocolConverter.buildRequestBody(canonical, protocolConverter.PROTOCOLS.ANTHROPIC);
  body.stream = true;
  return body;
}

/**
 * Parse the gateway's Anthropic SSE into the gateway result shape.
 *
 * @param {AsyncIterable<Uint8Array>} body
 * @param {function} [onChunk]
 * @param {AbortSignal} [signal]
 */
async function _consumeSse(body, onChunk, signal) {
  let buffer = '';
  let content = '';
  let thinking = '';
  let model = '';
  let stopReason = '';
  let tokenUsage = null;
  const toolBlocks = [];
  let openTool = null;

  const emit = (chunk) => {
    if (typeof onChunk === 'function') {
      try {
        onChunk(chunk);
      } catch {
        /* consumer failure must not abort */
      }
    }
  };

  const handleEvent = (raw) => {
    const lines = String(raw).split('\n');
    let eventName = '';
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) {
      return;
    }
    let data;
    try {
      data = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    const type = data.type || eventName;
    if (type === 'message_start') {
      model = data.message?.model || model;
    } else if (type === 'content_block_start') {
      const block = data.content_block || {};
      if (block.type === 'tool_use') {
        openTool = { id: block.id, name: block.name, input: {}, partial: '' };
      }
    } else if (type === 'content_block_delta') {
      const delta = data.delta || {};
      if (delta.type === 'text_delta' && delta.text) {
        content += delta.text;
        emit({ type: 'text', text: delta.text });
      } else if (delta.type === 'thinking_delta' && delta.thinking) {
        thinking += delta.thinking;
        emitReasoningChunk(emit, delta.thinking);
      } else if (delta.type === 'input_json_delta' && openTool) {
        openTool.partial += delta.partial_json || '';
      }
    } else if (type === 'content_block_stop') {
      if (openTool) {
        let input = {};
        try {
          input = openTool.partial ? JSON.parse(openTool.partial) : openTool.input || {};
        } catch {
          input = {};
        }
        const block = { type: 'tool_use', id: openTool.id, name: openTool.name, input };
        toolBlocks.push(block);
        emit({ type: 'tool_use', id: block.id, name: block.name, input });
        openTool = null;
      }
    } else if (type === 'message_delta') {
      if (data.delta?.stop_reason) {
        stopReason = data.delta.stop_reason;
      }
      if (data.usage) {
        tokenUsage = {
          inputTokens: data.usage.input_tokens || 0,
          outputTokens: data.usage.output_tokens || 0,
          totalTokens: (data.usage.input_tokens || 0) + (data.usage.output_tokens || 0),
        };
      }
    } else if (type === 'error') {
      throw new Error(data.error?.message || 'self-proxy stream error');
    }
  };

  for await (const chunk of body) {
    if (signal && signal.aborted) {
      break;
    }
    buffer += Buffer.from(chunk).toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const rawEvent = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (rawEvent.trim()) {
        handleEvent(rawEvent);
      }
    }
  }
  if (buffer.trim()) {
    handleEvent(buffer);
  }

  return { content, thinking, model, stopReason, tokenUsage, toolBlocks };
}

function _postJson(url, headers, body, signal) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(
      String(parsed.hostname || '').toLowerCase()
    );
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers,
        signal,
        ...(parsed.protocol === 'https:' && isLoopback ? { rejectUnauthorized: false } : {}),
      },
      (res) => resolve(res)
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Generate via the local gateway. Returns the same result shape gw.generate()
 * produces so aiMessageBuilder needs no special-casing downstream.
 *
 * @param {string} prompt
 * @param {object} options
 * @returns {Promise<object>}
 */
async function generate(prompt, options = {}) {
  const env = process.env;
  if (!isEnabled(env)) {
    return {
      success: false,
      content: '',
      error: 'self-proxy disabled (set KHY_SELF_VIA_PROXY=1 and KHY_SELF_PROXY_MODEL)',
      errorType: 'self_proxy_disabled',
      attempts: [],
    };
  }
  const access = _resolveAccess();
  if (!access.ok) {
    return {
      success: false,
      content: '',
      error: access.error || 'local gateway unavailable',
      errorType: 'self_proxy_unavailable',
      attempts: [],
    };
  }
  const model = String(env.KHY_SELF_PROXY_MODEL).trim();
  const body = buildRequestBody(prompt, options, model);
  const endpoint = `${String(access.proxyEndpoint).replace(/\/+$/, '')}/v1/messages`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'x-api-key': access.proxyToken,
    'anthropic-version': '2023-06-01',
    'x-khy-self-proxy': '1',
  };

  try {
    const res = await _postJson(
      endpoint,
      headers,
      JSON.stringify(body),
      options.abortSignal || undefined
    );
    if (res.statusCode !== 200) {
      let text = '';
      for await (const chunk of res) {
        text += Buffer.from(chunk).toString('utf8');
        if (text.length > 2000) break;
      }
      return {
        success: false,
        content: '',
        error: `local gateway HTTP ${res.statusCode}: ${text.slice(0, 300)}`,
        errorType: 'self_proxy_http_error',
        status: res.statusCode,
        attempts: [{ provider: 'khy-proxy', success: false }],
      };
    }
    const parsed = await _consumeSse(res, options.onChunk, options.abortSignal);
    return {
      success: true,
      content: parsed.content,
      thinking: parsed.thinking || null,
      reasoning: parsed.thinking || null,
      reasoningTokens: 0,
      reasoningUnreturned: false,
      model: parsed.model || model,
      stopReason: parsed.stopReason === 'tool_use' ? 'tool_use' : parsed.stopReason || 'end_turn',
      toolUseBlocks: parsed.toolBlocks,
      tokenUsage: parsed.tokenUsage,
      adapter: 'self_proxy',
      provider: 'khy-proxy',
      attempts: [{ provider: 'khy-proxy', success: true }],
    };
  } catch (err) {
    return {
      success: false,
      content: '',
      error: err && err.message ? err.message : String(err),
      errorType: 'self_proxy_error',
      attempts: [{ provider: 'khy-proxy', success: false }],
    };
  }
}

module.exports = {
  isEnabled,
  buildRequestBody,
  generate,
};
