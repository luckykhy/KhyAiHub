'use strict';

/**
 * Co-located tests for the model gateway. The model adapter is always a local
 * stub, so this suite exercises transport normalization without network IO.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createGelabGateway,
  extractText,
  parseJsonObject,
} = require('./gelabGateway');

test('extractText normalizes supported model result shapes', () => {
  assert.equal(extractText({ content: ' plain content ' }), ' plain content ');
  assert.equal(extractText({ content: [
    { type: 'text', text: 'first' },
    { type: 'image', source: 'ignored' },
    { type: 'text', text: ' second' },
  ] }), 'first second');
  assert.equal(extractText({ text: 'text field' }), 'text field');
  assert.equal(extractText({ message: 'message field' }), 'message field');
  assert.equal(extractText('primitive'), 'primitive');
  assert.equal(extractText(42), '42');
});

test('extractText treats explicit gateway failure as empty even when content exists', () => {
  assert.equal(extractText({ success: false, content: 'stale partial answer' }), '');
  assert.equal(extractText({ success: false, text: 'stale text' }), '');
});

test('extractText returns empty for missing or unsupported output', () => {
  for (const value of [null, undefined, '', {}, { content: [] }, { content: [{ type: 'image' }] }, { content: 42 }]) {
    assert.equal(extractText(value), '');
  }
});

test('parseJsonObject accepts fenced JSON and surrounding prose', () => {
  assert.deepEqual(parseJsonObject('```json\n{"state":"plan","n":1}\n```'), { state: 'plan', n: 1 });
  assert.deepEqual(parseJsonObject('```\n{"state":"complete"}\n```'), { state: 'complete' });
  assert.deepEqual(parseJsonObject('Here is the result: {"state":"plan"} done.'), { state: 'plan' });
  assert.deepEqual(parseJsonObject('  {"nested":{"ok":true}}  '), { nested: { ok: true } });
});

test('parseJsonObject rejects missing, empty, or malformed objects', () => {
  for (const text of ['', 'no json here', '{broken}', '[1,2,3]']) {
    assert.throws(() => parseJsonObject(text));
  }
});

test('gateway requires a generate function', () => {
  assert.throws(() => createGelabGateway(), /generate is required/);
  assert.throws(() => createGelabGateway({ generate: true }), /generate is required/);
});

test('call forwards model options without extra vision configuration', async () => {
  let generateCall = null;
  const controller = new AbortController();
  const images = ['data:image/png;base64,AAAA'];
  const gateway = createGelabGateway({
    generate: async (prompt, options) => {
      generateCall = { prompt, options };
      return { text: '  trimmed answer  ', provider: 'stub' };
    },
  });

  const result = await gateway.call('prompt', {
    model: 'text-model',
    temperature: 0.2,
    topP: 0.8,
    maxTokens: 123,
    images,
    sessionId: 'session-1',
    signal: controller.signal,
    system: 'system prompt',
  });

  assert.deepEqual(generateCall, {
    prompt: 'prompt',
    options: {
      model: 'text-model',
      temperature: 0.2,
      topP: 0.8,
      maxTokens: 123,
      images,
      requestSource: 'internal',
      _computerUse: true,
      sessionId: 'session-1',
      signal: controller.signal,
      system: 'system prompt',
    },
  });
  assert.equal(result.text, 'trimmed answer');
  assert.equal(result.result.provider, 'stub');
});

test('call converts success:false into a typed gateway error with source result', async () => {
  const source = {
    success: false,
    provider: 'stub-provider',
    error: 'quota exhausted',
    errorType: 'rate_limit',
  };
  const gateway = createGelabGateway({ generate: async () => source });

  await assert.rejects(gateway.call('prompt'), (error) => {
    assert.match(error.message, /stub-provider/);
    assert.match(error.message, /quota exhausted/);
    assert.equal(error.result, source);
    assert.equal(error.errorType, 'rate_limit');
    return true;
  });
});

test('call reports the last adapter attempt when the gateway omits error', async () => {
  const gateway = createGelabGateway({
    generate: async () => ({
      success: false,
      adapter: 'stub-adapter',
      attempts: [
        { error: 'first failure' },
        { message: 'last failure' },
      ],
    }),
  });

  await assert.rejects(gateway.call('prompt'), (error) => {
    assert.match(error.message, /stub-adapter/);
    assert.match(error.message, /last failure/);
    return true;
  });
});

test('call rejects empty or whitespace-only output with provider context', async () => {
  for (const result of [
    { provider: 'stub-provider', content: '   ' },
    { provider: 'stub-provider', content: [] },
    { provider: 'stub-provider' },
    null,
  ]) {
    const gateway = createGelabGateway({ generate: async () => result });
    await assert.rejects(gateway.call('prompt'), /模型返回空内容/);
  }

  const gateway = createGelabGateway({
    generate: async () => ({ provider: 'named-provider', text: '' }),
  });
  await assert.rejects(gateway.call('prompt'), /provider=named-provider/);
});

test('per-call timeout aborts only the model request and reports model_timeout', async () => {
  const gateway = createGelabGateway({
    assertVisionModel: async () => {},
    generate: async (_prompt, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  });
  await assert.rejects(
    gateway.call('prompt', { timeoutMs: 5 }),
    (err) => err.code === 'model_timeout' && /模型调用超时/.test(err.message),
  );
});

test('json returns the parsed object together with text and raw result', async () => {
  const source = { content: '```json\n{"state":"complete","reason":"done"}\n```' };
  const gateway = createGelabGateway({ generate: async () => source });

  const result = await gateway.json('finish');

  assert.deepEqual(result.value, { state: 'complete', reason: 'done' });
  assert.equal(result.result, source);
  assert.match(result.text, /"state":"complete"/);
});

test('json wraps parse failures with invalid_model_json and retains model text', async () => {
  const gateway = createGelabGateway({
    generate: async () => ({ content: 'not-json-but-nonempty' }),
  });

  await assert.rejects(gateway.json('prompt'), (error) => {
    assert.equal(error.code, 'invalid_model_json');
    assert.equal(error.text, 'not-json-but-nonempty');
    assert.match(error.message, /模型 JSON 无法解析/);
    return true;
  });
});
