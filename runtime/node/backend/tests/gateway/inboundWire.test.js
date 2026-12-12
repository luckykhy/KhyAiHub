'use strict';

/**
 * inboundWire — pure inbound wire-format helpers.
 *
 * Pins the seams the shared protocolConverter cannot express: Gemini URL model
 * and stream intent, fabricated generationConfig defaults, functionResponse
 * call-id backfill, OpenAI tools → Anthropic-shaped rawMessages, protocol-shaped
 * error envelopes, and Gemini SSE frames.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const wire = require('../../src/services/gateway/inboundWire');
const protocolConverter = require('../../src/services/gateway/protocolConverter');
const { PROTOCOLS } = protocolConverter;

describe('inboundWire protocolFromPath', () => {
  test('maps the six inbound routes', () => {
    assert.deepEqual(wire.protocolFromPath('/v1/chat/completions'), {
      protocol: PROTOCOLS.OPENAI,
      model: '',
      stream: false,
      countTokens: false,
    });
    assert.equal(wire.protocolFromPath('/v1/messages').protocol, PROTOCOLS.ANTHROPIC);
    assert.equal(wire.protocolFromPath('/v1/responses').protocol, PROTOCOLS.CODEX);

    const gen = wire.protocolFromPath('/v1beta/models/gemini-2.5-pro:generateContent');
    assert.deepEqual(gen, {
      protocol: PROTOCOLS.GEMINI,
      model: 'gemini-2.5-pro',
      stream: false,
      countTokens: false,
    });

    const stream = wire.protocolFromPath('/v1beta/models/gemini-2.5-flash:streamGenerateContent');
    assert.equal(stream.stream, true);
    assert.equal(stream.model, 'gemini-2.5-flash');

    const countA = wire.protocolFromPath('/v1/messages/count_tokens');
    assert.equal(countA.countTokens, true);
    const countG = wire.protocolFromPath('/v1beta/models/gemini-2.5-pro:countTokens');
    assert.equal(countG.countTokens, true);
    assert.equal(countG.protocol, PROTOCOLS.GEMINI);
  });

  test('unknown paths return null', () => {
    assert.equal(wire.protocolFromPath('/v1/unknown'), null);
    assert.equal(wire.protocolFromPath('/v1beta/models/x:embedContent'), null);
  });
});

describe('inboundWire normalizeGeminiRequest', () => {
  test('URL model and stream intent reach canonical', () => {
    const rawBody = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
    const { canonical } = protocolConverter.convertRequest(rawBody, PROTOCOLS.GEMINI);
    assert.equal(canonical.model, '');
    wire.normalizeGeminiRequest(canonical, {
      modelFromPath: 'gemini-2.5-pro',
      stream: true,
      rawBody,
    });
    assert.equal(canonical.model, 'gemini-2.5-pro');
    assert.equal(canonical.metadata.stream, true);
  });

  test('clears fabricated defaults only when generationConfig omits them', () => {
    const bare = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
    const { canonical: bareCanon } = protocolConverter.convertRequest(bare, PROTOCOLS.GEMINI);
    wire.normalizeGeminiRequest(bareCanon, { rawBody: bare });
    assert.equal(bareCanon.metadata.maxTokens, null);
    assert.equal(bareCanon.metadata.temperature, null);

    const explicit = {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { maxOutputTokens: 256, temperature: 0 },
    };
    const { canonical: explicitCanon } = protocolConverter.convertRequest(
      explicit,
      PROTOCOLS.GEMINI
    );
    wire.normalizeGeminiRequest(explicitCanon, { rawBody: explicit });
    assert.equal(explicitCanon.metadata.maxTokens, 256);
    assert.equal(explicitCanon.metadata.temperature, 0);
  });

  test('functionResponse call id is backfilled from the preceding call', () => {
    const rawBody = {
      contents: [
        {
          role: 'model',
          parts: [{ functionCall: { id: 'c1', name: 'search', args: { q: 'x' } } }],
        },
        {
          role: 'user',
          parts: [{ functionResponse: { name: 'search', response: { result: 'ok' } } }],
        },
      ],
    };
    const { canonical } = protocolConverter.convertRequest(rawBody, PROTOCOLS.GEMINI);
    assert.equal(canonical.messages[1].toolResults[0].toolCallId, '');
    wire.normalizeGeminiRequest(canonical, { rawBody });
    assert.equal(canonical.messages[1].toolResults[0].toolCallId, 'c1');
  });

  test('unmatched functionResponse gets a deterministic minted id', () => {
    const rawBody = {
      contents: [
        {
          role: 'user',
          parts: [{ functionResponse: { name: 'ghost', response: {} } }],
        },
      ],
    };
    const { canonical } = protocolConverter.convertRequest(rawBody, PROTOCOLS.GEMINI);
    wire.normalizeGeminiRequest(canonical, { rawBody });
    assert.equal(canonical.messages[0].toolResults[0].toolCallId, 'call_gemini_1');
  });
});

describe('inboundWire normalizeOpenAIChat', () => {
  test('plain text chat returns null (legacy flat-prompt anchor)', () => {
    assert.equal(
      wire.normalizeOpenAIChat({ messages: [{ role: 'user', content: 'hello' }] }),
      null
    );
  });

  test('tools request yields Anthropic-shaped rawMessages + canonical tools', () => {
    const body = {
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: 'find it' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'found' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'search',
            description: 'search the web',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
          },
        },
      ],
      tool_choice: 'required',
    };
    const normalized = wire.normalizeOpenAIChat(body);
    assert.ok(normalized);
    assert.ok(Array.isArray(normalized.rawMessages));
    assert.ok(normalized.rawMessages.length >= 2);
    const assistant = normalized.rawMessages.find((m) =>
      Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use')
    );
    assert.ok(assistant, 'tool_use block must be carried');
    assert.equal(assistant.content.find((b) => b.type === 'tool_use').name, 'search');
    const toolMsg = normalized.rawMessages.find((m) =>
      Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')
    );
    assert.ok(toolMsg, 'tool_result block must be carried');
    assert.equal(toolMsg.content[0].tool_use_id, 'c1');
    assert.equal(normalized.tools.length, 1);
    assert.equal(normalized.tools[0].name, 'search');
    assert.equal(normalized.toolChoice, 'required');
  });
});

describe('inboundWire Gemini frames', () => {
  test('text frame carries candidates[0].content.parts', () => {
    const frame = wire.geminiTextFrame('hello');
    assert.equal(frame.candidates[0].content.parts[0].text, 'hello');
    assert.equal(frame.candidates[0].content.role, 'model');
  });

  test('final frame carries finishReason, usage and functionCall parts', () => {
    const frame = wire.geminiFinalFrame({
      model: 'gemini-2.5-pro',
      finishReason: 'STOP',
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
      toolCalls: [{ name: 'search', args: { q: 'x' } }],
    });
    assert.equal(frame.modelVersion, 'gemini-2.5-pro');
    assert.equal(frame.candidates[0].finishReason, 'STOP');
    assert.equal(frame.usageMetadata.totalTokenCount, 8);
    assert.deepEqual(frame.candidates[0].content.parts[0].functionCall, {
      name: 'search',
      args: { q: 'x' },
    });
  });
});

describe('inboundWire protocolErrorBody', () => {
  test('each inbound protocol gets its own envelope', () => {
    const openai = wire.protocolErrorBody(PROTOCOLS.OPENAI, 401, 'bad key');
    assert.equal(openai.error.message, 'bad key');

    const anthropic = wire.protocolErrorBody(PROTOCOLS.ANTHROPIC, 401, 'bad key');
    assert.equal(anthropic.type, 'error');
    assert.equal(anthropic.error.type, 'authentication_error');

    const gemini = wire.protocolErrorBody(PROTOCOLS.GEMINI, 429, 'slow down');
    assert.equal(gemini.error.code, 429);
    assert.equal(gemini.error.status, 'RESOURCE_EXHAUSTED');
  });
});

describe('inboundWire token estimation', () => {
  test('approx 4 chars per token, never below 1 for non-empty', () => {
    assert.equal(wire.estimateTokens(''), 0);
    assert.equal(wire.estimateTokens('abcd'), 1);
    assert.equal(wire.estimateTokens('a'.repeat(400)), 100);
    assert.ok(wire.estimateRequestTokens({ messages: [{ role: 'user', content: 'hi' }] }) > 0);
  });
});

describe('inboundWire liftAnthropicSystemMessages', () => {
  test('moves messages[] role=system into the top-level system field', () => {
    const body = {
      model: 'claude-sonnet-5-5',
      messages: [
        { role: 'system', content: 'env A' },
        { role: 'user', content: 'hello' },
        { role: 'system', content: [{ type: 'text', text: 'env B' }] },
      ],
    };
    const out = wire.liftAnthropicSystemMessages(body);
    assert.equal(out.system, 'env A\n\nenv B');
    assert.deepEqual(out.messages, [{ role: 'user', content: 'hello' }]);
    // original body untouched (pure helper)
    assert.equal(body.messages.length, 3);
  });

  test('merges with an existing top-level system prompt', () => {
    const out = wire.liftAnthropicSystemMessages({
      system: 'base',
      messages: [{ role: 'system', content: 'env' }, { role: 'user', content: 'hi' }],
    });
    assert.equal(out.system, 'base\n\nenv');
  });

  test('returns the input unchanged when nothing needs lifting', () => {
    const body = { model: 'x', messages: [{ role: 'user', content: 'hi' }] };
    assert.equal(wire.liftAnthropicSystemMessages(body), body);
    const noMessages = { model: 'x', system: 's' };
    assert.equal(wire.liftAnthropicSystemMessages(noMessages), noMessages);
  });
});
