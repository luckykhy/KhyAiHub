'use strict';

/**
 * protocolTranslator.js — OpenAI / Anthropic / Gemini protocol translation skeleton.
 *
 * Converts request/response bodies between protocols. Streaming is out of
 * scope (event-level mapping is a follow-up); non-streaming bodies are fully
 * mapped for the common fields.
 */

const PROTOCOLS = ['openai', 'anthropic', 'gemini'];

function toMessages(body) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body.messages)) return body.messages;
  return [];
}

function translateRequest(body, from, to) {
  if (from === to) return body;
  const messages = toMessages(body);
  const out = { model: body.model, messages: [], stream: !!body.stream };
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.max_tokens != null) out.max_tokens = body.max_tokens;
  if (body.max_output_tokens != null) out.max_tokens = body.max_output_tokens;

  for (const m of messages) {
    if (to === 'openai') {
      if (m.role === 'system') out.messages.push({ role: 'system', content: typeof m.content === 'string' ? m.content : '' });
      else if (m.role) out.messages.push({ role: m.role, content: typeof m.content === 'string' ? m.content : '' });
    } else if (to === 'anthropic') {
      if (m.role === 'system') out.system = m.content;
      else if (m.role) out.messages.push({ role: m.role, content: [{ type: 'text', text: typeof m.content === 'string' ? m.content : '' }] });
    } else if (to === 'gemini') {
      out.contents = out.contents || [];
      out.contents.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: typeof m.content === 'string' ? m.content : '' }],
      });
    }
  }
  if (to === 'gemini') delete out.messages;
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (c && c.text) || (c && c.type === 'text' ? c.text : '')).join('');
  return '';
}

function translateResponse(body, from, to) {
  if (!body || typeof body !== 'object') return { choices: [] };
  let text = '';
  if (from === 'openai') {
    text = textOf(body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content);
  } else if (from === 'anthropic') {
    text = textOf(body.content);
  } else if (from === 'gemini') {
    const parts = body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts;
    if (Array.isArray(parts)) text = parts.map(p => p.text || '').join('');
  }
  if (to === 'gemini') {
    return { candidates: [{ content: { parts: [{ text }] } }] };
  }
  return {
    id: body.id || 'chatcmpl-translated',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: text } }],
  };
}

module.exports = { PROTOCOLS, translateRequest, translateResponse };
