'use strict';

jest.setTimeout(30000);

const builder = require('../../../../../terminal/src/cli/aiMessageBuilder');

function installGateway(generate, overrides = {}) {
  const gateway = {
    isInitialized: () => true,
    init: jest.fn(async () => {}),
    generate,
    ...overrides,
  };
  builder.setAiMessageBuilderDeps({
    getGateway: () => gateway,
    _resolveLocalPreferredMaxTokens: () => ({ maxTokens: 128 }),
    _isLocalThinkingModel: () => false,
    _registerActiveGatewayRequest: () => 1,
    _unregisterActiveGatewayRequest: jest.fn(),
  });
  return gateway;
}

function opts(extra = {}) {
  return {
    preferredAdapter: 'codex',
    preferredModel: 'gpt-test',
    onStatus: () => {},
    ...extra,
  };
}

describe('aiMessageBuilder external abort signal', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.KHY_GATEWAY_STALL_TIMEOUT_MS = '5000';
    process.env.KHY_GATEWAY_IDLE_TIMEOUT_MS = '0';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  test('pre-abort rejects before gateway initialization or network work', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stop before send'));
    const gateway = installGateway(jest.fn());
    gateway.isInitialized = () => false;

    await expect(
      builder._gatewayGenerate('hello', 'system', [], 'hello', opts({ abortSignal: controller.signal }), {
        maxTokens: 128,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(gateway.init).not.toHaveBeenCalled();
    expect(gateway.generate).not.toHaveBeenCalled();
  });

  test('links the external signal into the provider signal and removes the listener on success', async () => {
    const controller = new AbortController();
    const add = jest.spyOn(controller.signal, 'addEventListener');
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    let providerSignal;
    const generate = jest.fn(async (_prompt, request) => {
      providerSignal = request.abortSignal;
      expect(providerSignal).not.toBe(controller.signal);
      return { success: true, content: 'ok' };
    });
    installGateway(generate);

    await expect(
      builder._gatewayGenerate('hello', 'system', [], 'hello', opts({ signal: controller.signal }), {
        maxTokens: 128,
      })
    ).resolves.toMatchObject({ success: true });
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    expect(providerSignal.aborted).toBe(false);
  });

  test('external abort terminates an in-flight request and cleans up', async () => {
    const controller = new AbortController();
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    let providerSignal;
    installGateway(
      (_prompt, request) =>
        new Promise((_resolve, reject) => {
          providerSignal = request.abortSignal;
          providerSignal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('request aborted'), { name: 'AbortError' })),
            { once: true }
          );
        })
    );
    const pending = builder._gatewayGenerate(
      'hello',
      'system',
      [],
      'hello',
      opts({ abortSignal: controller.signal }),
      { maxTokens: 128 }
    );
    await Promise.resolve();
    controller.abort(new Error('user cancelled'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(providerSignal.aborted).toBe(true);
    expect(remove).toHaveBeenCalled();
  });

  test('cleans the listener when gateway.generate throws synchronously', async () => {
    const controller = new AbortController();
    const add = jest.spyOn(controller.signal, 'addEventListener');
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    installGateway(() => {
      throw new Error('sync failure');
    });

    await expect(
      builder._gatewayGenerate('hello', 'system', [], 'hello', opts({ abortSignal: controller.signal }), {
        maxTokens: 128,
      })
    ).rejects.toThrow('sync failure');
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
  });

  test('stall timeout still aborts the provider and cleans the external listener', async () => {
    process.env.KHY_GATEWAY_STALL_TIMEOUT_MS = '20';
    const controller = new AbortController();
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    installGateway(
      (_prompt, request) =>
        new Promise((_resolve, reject) => {
          request.abortSignal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        })
    );

    await expect(
      builder._gatewayGenerate('hello', 'system', [], 'hello', opts({ abortSignal: controller.signal }), {
        maxTokens: 128,
      })
    ).rejects.toThrow(/链路停滞超时/);
    expect(remove).toHaveBeenCalled();
  });
});

describe('aiMessageBuilder idle watchdog error tagging', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  test('idle watchdog rejection is tagged KHY_WATCHDOG_TIMEOUT (not user cancel)', async () => {
    process.env.KHY_GATEWAY_STALL_TIMEOUT_MS = '5000';
    process.env.KHY_GATEWAY_IDLE_TIMEOUT_MS = '10';
    let providerSignal;
    installGateway((_prompt, request) => {
      providerSignal = request.abortSignal;
      return new Promise(() => {});
    });
    const pending = builder._gatewayGenerate(
      'hello',
      'system',
      [],
      'hello',
      opts(),
      { maxTokens: 128 }
    );
    await expect(pending).rejects.toMatchObject({
      code: 'KHY_WATCHDOG_TIMEOUT',
      message: expect.stringContaining('空闲超时'),
    });
    expect(providerSignal.aborted).toBe(true);
  });
});
