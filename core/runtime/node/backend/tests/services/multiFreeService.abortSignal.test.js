'use strict';

const MultiFreeService = require('../../src/services/multiFreeService');

function serviceWith(providers) {
  const svc = new MultiFreeService();
  svc.providers = providers;
  return svc;
}

const enabled = (key, extra = {}) => ({
  key,
  name: key,
  enabled: true,
  priority: 0,
  model: `${key}-model`,
  apiKey: 'test-key',
  secretKey: 'test-secret',
  supportsVision: true,
  ...extra,
});

describe('multiFreeService abort signal', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each(['signal', 'abortSignal'])('pre-abort via %s performs zero provider calls', async (key) => {
    const svc = serviceWith({ openai: enabled('openai') });
    const callProvider = jest.spyOn(svc, 'callProvider');
    const controller = new AbortController();
    controller.abort();

    const result = await svc.generateResponse('hello', { [key]: controller.signal });
    expect(result).toMatchObject({ success: false, errorType: 'cancelled', cancelled: true });
    expect(result.attempts).toEqual([]);
    expect(callProvider).not.toHaveBeenCalled();
  });

  test('in-flight abort stops the provider cascade and records no upstream failure', async () => {
    const svc = serviceWith({
      openai: enabled('openai'),
      groq: enabled('groq', { priority: 1 }),
    });
    const controller = new AbortController();
    const callProvider = jest.spyOn(svc, 'callProvider').mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('request aborted'), { name: 'AbortError' });
    });
    const note = jest.spyOn(require('../../src/services/zenModelStability'), 'recordOutcome');

    const result = await svc.generateResponse('hello', { signal: controller.signal });
    expect(result).toMatchObject({ success: false, errorType: 'cancelled', cancelled: true });
    expect(callProvider).toHaveBeenCalledTimes(1);
    expect(callProvider.mock.calls[0][2].signal).toBe(controller.signal);
    expect(result.attempts).toEqual([]);
    expect(note).not.toHaveBeenCalled();
  });

  test('a late successful provider response cannot turn an aborted request into success', async () => {
    const svc = serviceWith({ openai: enabled('openai') });
    const controller = new AbortController();
    jest.spyOn(svc, 'callProvider').mockImplementation(async () => {
      controller.abort();
      return { content: 'late success' };
    });

    const result = await svc.generateResponse('hello', { signal: controller.signal });
    expect(result).toMatchObject({ success: false, errorType: 'cancelled', cancelled: true });
  });

  test.each([
    ['callGoogle', 'google', { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }],
    ['callGroq', 'groq', { choices: [{ message: { content: 'ok' } }] }],
    ['callOpenRouter', 'openrouter', { choices: [{ message: { content: 'ok' } }] }],
    ['callOpenAI', 'openai', { choices: [{ message: { content: 'ok' } }] }],
    ['callAnthropic', 'anthropic', { content: [{ type: 'text', text: 'ok' }] }],
    ['callZhipu', 'zhipu', { choices: [{ message: { content: 'ok' } }] }],
    ['callXunfei', 'xunfei', { choices: [{ message: { content: 'ok' } }] }],
    ['callBaidu', 'baidu', { result: 'ok' }],
    ['callAlibaba', 'alibaba', { choices: [{ message: { content: 'ok' } }] }],
    ['callHuggingFace', 'huggingface', { result: 'ok' }],
  ])('%s forwards the signal into its HTTP config', async (method, key, data) => {
    const svc = serviceWith({ [key]: enabled(key, { baseUrl: 'https://example.test' }) });
    jest.spyOn(svc, 'getBaiduAccessToken').mockResolvedValue('shared-token');
    const post = jest.spyOn(MultiFreeService.httpClient, 'post').mockResolvedValue({ status: 200, data });
    const controller = new AbortController();

    await svc[method](enabled(key, { baseUrl: 'https://example.test' }), 'hello', {
      signal: controller.signal,
      model: 'test-model',
      maxTokens: 128,
    });
    expect(post).toHaveBeenCalled();
    expect(post.mock.calls[0][2].signal).toBe(controller.signal);
  });

  test('provider POST does not retry a dead-connection-shaped abort', async () => {
    const controller = new AbortController();
    const post = jest.spyOn(MultiFreeService.httpClient, 'post').mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    });
    const svc = serviceWith({ groq: enabled('groq') });

    await expect(svc.callGroq(enabled('groq'), 'hello', {
      signal: controller.signal,
      model: 'test-model',
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('Baidu caller abort races only its token wait; the shared refresh survives for the other caller', async () => {
    const svc = serviceWith({ baidu: enabled('baidu') });
    const first = new AbortController();
    const second = new AbortController();
    let resolveToken;
    const tokenPromise = new Promise((resolve) => {
      resolveToken = resolve;
    });
    const getToken = jest.spyOn(svc, 'getBaiduAccessToken').mockReturnValue(tokenPromise);
    const post = jest.spyOn(MultiFreeService.httpClient, 'post').mockResolvedValue({
      status: 200,
      data: { result: 'ok' },
    });

    const pendingFirst = svc.callBaidu(enabled('baidu'), 'first', { signal: first.signal });
    const pendingSecond = svc.callBaidu(enabled('baidu'), 'second', { signal: second.signal });
    expect(getToken).toHaveBeenCalledTimes(2);
    first.abort();
    await expect(pendingFirst).rejects.toMatchObject({ name: 'AbortError' });
    expect(post).not.toHaveBeenCalled();

    resolveToken('shared-token');
    await expect(pendingSecond).resolves.toMatchObject({ content: 'ok' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][2].signal).toBe(second.signal);
  });
});
