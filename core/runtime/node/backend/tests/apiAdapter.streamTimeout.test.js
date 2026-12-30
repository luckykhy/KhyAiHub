'use strict';

/**
 * 回归：api 适配器的超时必须是「空闲超时」而不是「总墙钟」。
 *
 * 2026-12-16 实测：桌面端追问「做个小游戏吧」（prompt 只有 6 个字符，命中 small task）
 * 路由到 api 通道的 reasoning 模型 stealth/crux-alpha:free。模型一直在正常输出思考
 * 分块，但 apiAdapter 用 fetchWithTimeout 把网关给的 PER_ADAPTER_TIMEOUT_MS（小任务
 * 60s）当成整段请求的硬墙钟，第 60.056s 被掐断，返回 cancelled/「请求已取消」；
 * 同一请求在 large 档（900s）下 105s 正常完成。本文件锁住两件事：
 *   1) 分块持续到达时按分块续期，总时长超过 timeoutMs 仍能成功；
 *   2) 真正空闲超时 → errorType='timeout'（而不是 cancelled）；外部主动 abort
 *      仍然是 cancelled。
 */

const mockInstances = [];
let mockBehavior = null;

jest.mock('../src/services/multiFreeService', () => {
  return jest.fn().mockImplementation(() => {
    const inst = {
      providers: {
        openai: {
          name: 'OpenAI',
          apiKey: 'env-openai',
          enabled: true,
          model: 'gpt-4o-mini',
          baseUrl: 'https://api.openai.com',
        },
      },
      generateResponse: jest.fn((prompt, options) => mockBehavior(prompt, options)),
      getAvailableProviders: jest.fn(() => [{ key: 'openai', name: 'OpenAI', model: 'gpt-4o-mini' }]),
      getStatus: jest.fn(() => ({ available: true, provider: 'OpenAI', configuredProviders: ['OpenAI'] })),
    };
    mockInstances.push(inst);
    return inst;
  });
});

jest.mock('../src/services/apiKeyPool', () => ({
  init: jest.fn(),
  pick: jest.fn(() => ({ keyId: 'key-1', key: 'sk-test', endpoint: 'https://example.test/v1' })),
  markSuccess: jest.fn(),
  markFailure: jest.fn(),
}));

const { cancelledResult } = require('../src/services/multiFreeAbort');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadAdapter() {
  jest.resetModules();
  mockInstances.length = 0;
  return require('../src/services/gateway/adapters/apiAdapter');
}

const BASE_OPTIONS = {
  model: 'openai:gpt-4o-mini',
  apiKey: 'override-key',
  apiEndpoint: 'https://example.test/v1',
};

describe('apiAdapter streaming timeout semantics', () => {
  test('active stream chunks refresh the timeout: total time > timeoutMs still succeeds', async () => {
    const adapter = loadAdapter();
    mockBehavior = async (_prompt, options) => {
      // 6 × 25ms = 150ms 总时长 > timeoutMs(60ms)，但相邻分块间隔都 < 60ms
      for (let i = 0; i < 6; i += 1) {
        await sleep(25);
        if (options.signal && options.signal.aborted) {
          return cancelledResult(options.signal);
        }
        if (typeof options.onChunk === 'function') {
          options.onChunk({ type: 'thinking', text: `chunk-${i}` });
        }
      }
      return {
        success: true,
        content: 'done',
        provider: 'openai',
        model: 'gpt-4o-mini',
        attempts: [],
      };
    };

    const seen = [];
    const result = await adapter.generate('hi', {
      ...BASE_OPTIONS,
      timeoutMs: 60,
      onChunk: (chunk) => seen.push(chunk),
    });

    expect(result.success).toBe(true);
    expect(result.content).toBe('done');
    expect(seen).toHaveLength(6);
  });

  test('idle stream past timeoutMs is reported as timeout, not cancelled', async () => {
    const adapter = loadAdapter();
    mockBehavior = async (_prompt, options) => {
      await sleep(160);
      if (options.signal && options.signal.aborted) {
        return cancelledResult(options.signal);
      }
      return { success: true, content: 'too-late', provider: 'openai', model: 'gpt-4o-mini', attempts: [] };
    };

    const result = await adapter.generate('hi', {
      ...BASE_OPTIONS,
      timeoutMs: 60,
    });

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('timeout');
    expect(String(result.error)).toMatch(/超时/);
    expect(result.error).not.toMatch(/取消/);
  });

  test('external abort still reports cancelled', async () => {
    const adapter = loadAdapter();
    const controller = new AbortController();
    mockBehavior = async (_prompt, options) => {
      await sleep(120);
      if (options.signal && options.signal.aborted) {
        return cancelledResult(options.signal);
      }
      return { success: true, content: 'late', provider: 'openai', model: 'gpt-4o-mini', attempts: [] };
    };
    setTimeout(() => controller.abort('aborted by host caller'), 20);

    const result = await adapter.generate('hi', {
      ...BASE_OPTIONS,
      timeoutMs: 5000,
      abortSignal: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(result.errorType).toBe('cancelled');
    expect(result.error).toBe('请求已取消');
  });
});

describe('multiFreeAbort.cancelledResult signal classification', () => {
  test('TimeoutError abort reason → timeout result', () => {
    const controller = new AbortController();
    const err = new Error('request timed out');
    err.name = 'TimeoutError';
    controller.abort(err);
    const res = cancelledResult(controller.signal);
    expect(res.success).toBe(false);
    expect(res.errorType).toBe('timeout');
    expect(res.cancelled).toBe(false);
  });

  test('gateway idle timeout reason string → timeout result', () => {
    const controller = new AbortController();
    controller.abort('gateway idle timeout (60000ms)');
    const res = cancelledResult(controller.signal);
    expect(res.errorType).toBe('timeout');
    expect(res.cancelled).toBe(false);
  });

  test('host caller abort stays cancelled', () => {
    const controller = new AbortController();
    controller.abort('aborted by host caller');
    const res = cancelledResult(controller.signal);
    expect(res.errorType).toBe('cancelled');
    expect(res.cancelled).toBe(true);
    expect(res.error).toBe('请求已取消');
  });
});
