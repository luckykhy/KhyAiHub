'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const adapter = require('../../src/services/gateway/adapters/relayApiAdapter');
const originalMakeRequest = adapter._impl.makeRequest;
const originalParseOpenAiJson = adapter._impl.parseOpenAiJson;
const originalEnv = { ...process.env };
const originalWarn = console.warn;

beforeEach(() => {
  process.env.KHY_WIRE_SWAP = '0';
  process.env.RELAY_API_RETRY_TOTAL_ATTEMPTS = '1';
  adapter._impl.makeRequest = async () => ({
    status: 200,
    data: { model: 'deepseek-v4', choices: [], usage: {} },
  });
  adapter._impl.parseOpenAiJson = () => ({
    model: 'deepseek-v4',
    content: '',
    thinking: 'Let me reason carefully.',
    toolUseBlocks: [],
    usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
  });
});

afterEach(() => {
  adapter._impl.makeRequest = originalMakeRequest;
  adapter._impl.parseOpenAiJson = originalParseOpenAiJson;
  console.warn = originalWarn;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) process.env[key] = value;
});

describe('relayApiAdapter non-stream reasoning-only response', () => {
  test('preserves reasoning and marks continuation instead of an empty end_turn', async () => {
    console.warn = () => {};
    const result = await adapter._impl.generateOnce('solve this', {
      apiEndpoint: 'https://relay.example.com/v1',
      apiKey: 'test-key',
      serviceType: 'openai',
      model: 'deepseek-v4',
      stream: false,
    });

    assert.equal(result.success, true);
    assert.equal(result.content, '');
    assert.equal(result.thinking, 'Let me reason carefully.');
    assert.equal(result.stopReason, 'length');
    assert.deepEqual(result.tokenUsage, { inputTokens: 9, outputTokens: 4, totalTokens: 13 });
  });
});
