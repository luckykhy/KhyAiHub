'use strict';

/**
 * Gemini outbound handler + protocol registry resolution.
 *
 * Covers the native Gemini wire path that previously had no adapter in the
 * backend gateway: request build (tools/toolConfig), JSON parse, SSE parse,
 * and relay_api protocol auto-resolution.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { createProtocolHandler } = require('../../src/services/gateway/adapters/_protocolPipeline');
const {
  PROTOCOLS,
  getProtocolForAdapter,
  isProtocolSupported,
} = require('../../src/services/gateway/adapters/_protocolRegistry');

describe('gemini protocol handler', () => {
  test('factory returns build/parse surface', () => {
    const h = createProtocolHandler({ protocol: 'gemini', adapterName: 'test' });
    assert.equal(typeof h.buildRequestBody, 'function');
    assert.equal(typeof h.parseJsonResponse, 'function');
    assert.equal(typeof h.parseStreamResponse, 'function');
  });

  test('buildRequestBody emits contents + tools + toolConfig', () => {
    const h = createProtocolHandler({ protocol: 'gemini', adapterName: 'test' });
    const { body } = h.buildRequestBody('hi', {
      model: 'gemini-2.5-pro',
      stream: false,
      max_tokens: 256,
      temperature: 0.2,
      tools: [
        {
          name: 'search',
          description: 'search the web',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ],
      toolChoice: 'required',
    });
    assert.ok(Array.isArray(body.contents));
    assert.equal(body.contents[0].role, 'user');
    assert.equal(body.generationConfig.maxOutputTokens, 256);
    assert.equal(body.tools[0].functionDeclarations[0].name, 'search');
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'ANY' } });
  });

  test('toolChoice none maps to toolConfig NONE', () => {
    const h = createProtocolHandler({ protocol: 'gemini', adapterName: 'test' });
    const { body } = h.buildRequestBody('hi', {
      tools: [{ name: 'f', parameters: { type: 'object' } }],
      toolChoice: 'none',
    });
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
  });

  test('parseJsonResponse reads text, thought and functionCall parts', () => {
    const h = createProtocolHandler({ protocol: 'gemini', adapterName: 'test' });
    const parsed = h.parseJsonResponse({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              { text: 'thinking', thought: true },
              { text: 'answer' },
              { functionCall: { name: 'search', args: { q: 'x' } } },
            ],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 5, totalTokenCount: 8 },
      modelVersion: 'gemini-2.5-pro',
    });
    assert.equal(parsed.content, 'answer');
    assert.equal(parsed.thinking, 'thinking');
    assert.equal(parsed.toolUseBlocks.length, 1);
    assert.equal(parsed.toolUseBlocks[0].name, 'search');
    assert.equal(parsed.stopReason, 'tool_use');
    assert.equal(parsed.usage.total_tokens, 8);
    assert.equal(parsed.model, 'gemini-2.5-pro');
  });

  test('parseStreamResponse consumes SSE frames and emits deltas', async () => {
    const h = createProtocolHandler({ protocol: 'gemini', adapterName: 'test' });
    const frames = [
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"he"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"llo"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"role":"model","parts":[]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":2,"totalTokenCount":3}}\n\n',
    ].join('');
    const chunks = [];
    const result = await h.parseStreamResponse(Readable.from([frames]), (c) => chunks.push(c));
    assert.equal(result.content, 'hello');
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.usage.total_tokens, 3);
    assert.deepEqual(
      chunks.filter((c) => c.type === 'text').map((c) => c.text),
      ['he', 'llo']
    );
    assert.ok(chunks.some((c) => c.type === 'token_usage'));
  });
});

describe('gemini protocol registry', () => {
  test('relay_api resolves gemini from serviceType / endpoint', () => {
    assert.equal(PROTOCOLS.GEMINI, 'gemini');
    assert.equal(
      getProtocolForAdapter('relay_api', 'gemini-2.5-pro', { serviceType: 'gemini' }),
      PROTOCOLS.GEMINI
    );
    assert.equal(
      getProtocolForAdapter('relay_api', 'x', {
        apiEndpoint: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      PROTOCOLS.GEMINI
    );
    assert.equal(
      getProtocolForAdapter('relay_api', 'x', {
        apiEndpoint: 'https://x-aiplatform.googleapis.com/v1/projects/p/locations/l/publishers/google',
      }),
      PROTOCOLS.GEMINI
    );
    assert.ok(isProtocolSupported('relay_api', PROTOCOLS.GEMINI));
  });

  test('existing relay_api resolutions unchanged', () => {
    assert.equal(getProtocolForAdapter('relay_api', 'm', {}), PROTOCOLS.OPENAI);
    assert.equal(
      getProtocolForAdapter('relay_api', 'm', { apiEndpoint: 'https://api.deepseek.com/anthropic' }),
      PROTOCOLS.ANTHROPIC
    );
    assert.equal(
      getProtocolForAdapter('relay_api', 'm', { apiEndpoint: 'https://x/v1/responses' }),
      PROTOCOLS.RESPONSES
    );
  });
});
