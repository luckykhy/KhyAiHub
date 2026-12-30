'use strict';

jest.setTimeout(30000);

jest.mock('../src/cli/aiMessageBuilder', () => ({ _gatewayGenerate: jest.fn() }));
const { _gatewayGenerate } = require('../../../../../terminal/src/cli/aiMessageBuilder');
const flow = require('../../../../../terminal/src/cli/aiContextFlow');

const preset = { maxTokens: 128 };

function install(overrides = {}) {
  const interceptor = {
    onChunk: jest.fn(),
    reset: jest.fn(),
    finalize: jest.fn(),
    getToolUseBlocks: () => [],
    hasToolCall: () => false,
    getStreamingExecutor: () => null,
  };
  const directGenerate = jest.fn(async () => ({ success: true, content: 'direct' }));
  flow.setAiContextFlowDeps({
    _createStreamToolInterceptor: () => interceptor,
    _classifyGatewayThrownError: (err) => err.errorType || 'unknown',
    _isTransientGatewayErrorType: (type) => ['network', 'timeout'].includes(type),
    _directGenerate: directGenerate,
    ...overrides,
  });
  return { interceptor, directGenerate };
}

async function run(opts = {}) {
  return flow._generateWithStreamIntercept('prompt', 'system', [], 'hello', opts, preset);
}

describe('aiContextFlow cancellation and fallback ownership', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    _gatewayGenerate.mockReset();
    process.env.KHY_GATEWAY_RECOVERY_RETRIES = '1';
    process.env.KHY_GATEWAY_RECOVERY_BASE_DELAY_MS = '1';
    process.env.KHY_GATEWAY_THROW_FALLBACK = 'true';
    process.env.KHY_GATEWAY_RECOVERY_RELAX_STRICT = 'true';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  test('pre-abort performs no gateway or direct generation', async () => {
    const { directGenerate } = install();
    const controller = new AbortController();
    controller.abort();

    const pass = await run({ abortSignal: controller.signal });
    expect(pass.result).toMatchObject({ success: false, errorType: 'cancelled', cancelled: true });
    expect(_gatewayGenerate).not.toHaveBeenCalled();
    expect(directGenerate).not.toHaveBeenCalled();
  });

  test('abort during a transient failure does not recover or fall back', async () => {
    const { directGenerate } = install();
    const controller = new AbortController();
    _gatewayGenerate.mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('request aborted'), {
        name: 'AbortError',
        errorType: 'network',
      });
    });

    const pass = await run({ abortSignal: controller.signal, onStatus: () => {} });
    expect(pass.result).toMatchObject({ success: false, errorType: 'cancelled', cancelled: true });
    expect(_gatewayGenerate).toHaveBeenCalledTimes(1);
    expect(directGenerate).not.toHaveBeenCalled();
  });

  test.each([
    ['auth', false],
    ['rate_limit', false],
    ['bad_request', false],
    ['network', true],
    ['timeout', true],
    ['unknown', false],
  ])('%s direct fallback follows the F-only ownership policy', async (errorType, allowed) => {
    const { directGenerate } = install();
    _gatewayGenerate.mockRejectedValue(Object.assign(new Error(errorType), { errorType }));

    const pass = await run({ preferredAdapter: 'codex' });
    expect(pass.result.success).toBe(allowed);
    expect(directGenerate).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  test('a request-owned recovery failure blocks direct fallback', async () => {
    const { directGenerate } = install();
    _gatewayGenerate
      .mockRejectedValueOnce(Object.assign(new Error('network'), { errorType: 'network' }))
      .mockRejectedValueOnce(Object.assign(new Error('auth'), { errorType: 'auth' }));

    const pass = await run({ preferredAdapter: 'codex', onStatus: () => {} });
    expect(pass.result.success).toBe(false);
    expect(directGenerate).not.toHaveBeenCalled();
  });

  test('environment-owned failure does not direct fall back', async () => {
    const { directGenerate } = install();
    _gatewayGenerate.mockRejectedValue(
      Object.assign(new Error('getaddrinfo ENOTFOUND upstream'), { errorType: 'network' })
    );

    const pass = await run({ preferredAdapter: 'codex' });
    expect(pass.result.success).toBe(false);
    expect(directGenerate).not.toHaveBeenCalled();
  });

  test('user-pinned strict channel never direct falls back', async () => {
    const { directGenerate } = install();
    _gatewayGenerate.mockRejectedValue(Object.assign(new Error('network'), { errorType: 'network' }));

    const pass = await run({
      preferredAdapter: 'codex',
      userPinnedAdapter: true,
      strictPreferred: true,
    });
    expect(pass.result.success).toBe(false);
    expect(directGenerate).not.toHaveBeenCalled();
  });

  test('caller explicit strict adapter selection is also treated as a user pin', async () => {
    const { directGenerate } = install();
    _gatewayGenerate.mockRejectedValue(Object.assign(new Error('network'), { errorType: 'network' }));

    const pass = await run({
      preferredAdapter: 'codex',
      strictPreferred: true,
      _gatewayRecoveryRetries: 0,
    });
    expect(pass.result.success).toBe(false);
    expect(directGenerate).not.toHaveBeenCalled();
  });

  test('recovery preserves caller-owned strictPreferred and user pin', async () => {
    install();
    _gatewayGenerate
      .mockRejectedValueOnce(Object.assign(new Error('network'), { errorType: 'network' }))
      .mockResolvedValueOnce({ success: true, content: 'recovered' });

    const pass = await run({
      preferredAdapter: 'codex',
      userPinnedAdapter: true,
      strictPreferred: true,
      preferredStrict: true,
      onStatus: () => {},
    });
    expect(pass.result.success).toBe(true);
    expect(_gatewayGenerate).toHaveBeenCalledTimes(2);
    const retryOpts = _gatewayGenerate.mock.calls[1][4];
    expect(retryOpts.strictPreferred).toBe(true);
    expect(retryOpts.preferredStrict).toBe(true);
    expect(retryOpts.userPinnedAdapter).toBe(true);
  });

  test('abort-aware recovery wait rejects promptly without another request', async () => {
    install();
    const controller = new AbortController();
    _gatewayGenerate.mockRejectedValue(Object.assign(new Error('network'), { errorType: 'network' }));
    const pending = flow._waitGatewayRecoveryWithCountdown(() => {}, {
      errType: 'network',
      attempt: 1,
      maxAttempts: 1,
      waitMs: 60000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('abort-aware rate-limit wait rejects promptly', async () => {
    const controller = new AbortController();
    const pending = flow._waitRateLimitRetryWithCountdown(() => {}, {
      round: 1,
      maxRounds: 1,
      waitMs: 60000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('aiChatCore forwards the request signal into rate-limit waits', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.resolve(__dirname, '../../../../../terminal/src/cli/aiChatCore.js'), 'utf8');
    expect(source).toMatch(
      /_waitRateLimitRetryWithCountdown\(onStatus,\s*\{[\s\S]*?signal:\s*chatOpts\.abortSignal\s*\|\|\s*chatOpts\.signal/
    );
  });
});

describe('aiContextFlow idle-watchdog recovery keeps pinned model', () => {
  const originalEnv = { ...process.env };
  const pins = {
    preferredAdapter: 'api',
    preferredModel: 'api:commandcode-free:stealth/crux-alpha:free',
    strictPreferred: true,
    userPinnedAdapter: true,
  };

  beforeEach(() => {
    _gatewayGenerate.mockReset();
    process.env.KHY_GATEWAY_RECOVERY_RETRIES = '1';
    process.env.KHY_GATEWAY_RECOVERY_BASE_DELAY_MS = '1';
    process.env.KHY_GATEWAY_THROW_FALLBACK = 'true';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  test('watchdog timeout error is retried on the same pinned model', async () => {
    install();
    _gatewayGenerate
      .mockRejectedValueOnce(
        Object.assign(new Error('AI 网关空闲超时：45 秒，流已停滞'), {
          code: 'KHY_WATCHDOG_TIMEOUT',
        })
      )
      .mockResolvedValueOnce({ success: true, content: 'recovered' });

    const pass = await run({ ...pins, onStatus: () => {} });
    expect(pass.result.success).toBe(true);
    expect(pass.result.content).toBe('recovered');
    expect(_gatewayGenerate).toHaveBeenCalledTimes(2);
    const retryOpts = _gatewayGenerate.mock.calls[1][4];
    expect(retryOpts.preferredModel).toBe(pins.preferredModel);
    expect(retryOpts.preferredAdapter).toBe(pins.preferredAdapter);
    expect(retryOpts.userPinnedAdapter).toBe(true);
  });

  test('stall-like failed result (cancelled/timeout) is retried once without switching model', async () => {
    install();
    _gatewayGenerate
      .mockResolvedValueOnce({ success: false, errorType: 'cancelled', content: '请求已取消' })
      .mockResolvedValueOnce({ success: true, content: 'recovered-2' });

    const pass = await run({ ...pins, onStatus: () => {} });
    expect(pass.result.success).toBe(true);
    expect(_gatewayGenerate).toHaveBeenCalledTimes(2);
    const retryOpts = _gatewayGenerate.mock.calls[1][4];
    expect(retryOpts.preferredModel).toBe(pins.preferredModel);
    expect(retryOpts._gatewayRecoveryRetried).toBe(true);
  });

  test('user abort is still reported as cancelled without retry', async () => {
    install();
    const controller = new AbortController();
    _gatewayGenerate.mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('request aborted'), { name: 'AbortError' });
    });
    const pass = await run({ ...pins, abortSignal: controller.signal, onStatus: () => {} });
    expect(pass.result).toMatchObject({ success: false, errorType: 'cancelled', cancelled: true });
    expect(_gatewayGenerate).toHaveBeenCalledTimes(1);
  });
});
