'use strict';

const http = require('http');
const net = require('net');

let mockGenerateImpl;
const mockGateway = {
  _initialized: true,
  init: jest.fn(async () => {}),
  generate: jest.fn((prompt, options) => mockGenerateImpl(prompt, options)),
  generateWithAdapter: jest.fn((adapter, prompt, options) => mockGenerateImpl(prompt, options)),
};

jest.doMock('../src/services/gateway/aiGateway', () => mockGateway);
jest.doMock('../src/services/gateway/dataPlaneEnforcer', () => {
  const actual = jest.requireActual('../src/services/gateway/dataPlaneEnforcer');
  return {
    ...actual,
    enforceInbound: jest.fn(async ({ model }) => ({
      ok: true,
      ctx: { source: 'open', model, estInput: 3 },
    })),
    settleOutbound: jest.fn(),
  };
});

const enforcer = require('../src/services/gateway/dataPlaneEnforcer');
const protocolConverter = require('../src/services/gateway/protocolConverter');
const { PROTOCOLS } = protocolConverter;
const proxy = require('../src/services/gateway/proxyServer');

const ROUTES = [
  ['openai', '/v1/chat/completions', {
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  }],
  ['anthropic', '/v1/messages', {
    model: 'claude',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  }],
  ['codex', '/v1/responses', {
    model: 'gpt',
    input: [{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'hi' }],
    }],
    max_output_tokens: 1,
    stream: true,
  }],
];

let port;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const value = server.address().port;
      server.close((err) => (err ? reject(err) : resolve(value)));
    });
  });
}

function post(route, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: route,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve(raw));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function parseSse(raw) {
  return raw.split(/\r?\n\r?\n/).filter(Boolean).map((block) => {
    const lines = block.split(/\r?\n/);
    const eventLine = lines.find((line) => line.startsWith('event:'));
    const dataText = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    return {
      event: eventLine ? eventLine.slice(6).trim() : undefined,
      data: dataText === '[DONE]' ? '[DONE]' : JSON.parse(dataText),
      raw: block,
    };
  });
}

async function runRoute(protocol) {
  const [, route, body] = ROUTES.find(([name]) => name === protocol);
  const raw = await post(route, body);
  return { raw, events: parseSse(raw) };
}

function lastSettlement() {
  const calls = enforcer.settleOutbound.mock.calls;
  return calls[calls.length - 1][1];
}

beforeAll(async () => {
  port = await getFreePort();
  await proxy.start({ port, https: false });
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerateImpl = async () => ({ success: true, content: 'ok' });
});

afterAll(async () => {
  await proxy.stop();
});

describe('streaming success frames stay unchanged', () => {
  test('OpenAI still finishes with stop and [DONE]', async () => {
    mockGenerateImpl = async (_prompt, options) => {
      options.onChunk({ type: 'text', text: 'ok' });
      return { success: true, content: 'ok' };
    };
    const { raw, events } = await runRoute('openai');
    expect(events.some((event) => event.data?.choices?.[0]?.finish_reason === 'stop')).toBe(true);
    expect(events[events.length - 1].data).toBe('[DONE]');
    expect(raw).not.toContain('"error"');
    expect(lastSettlement().status).toBe('ok');
  });

  test('Anthropic still finishes with end_turn and [DONE]', async () => {
    mockGenerateImpl = async (_prompt, options) => {
      options.onChunk({ type: 'text', text: 'ok' });
      return { success: true, content: 'ok' };
    };
    const { raw, events } = await runRoute('anthropic');
    expect(events.some((event) => event.data?.stop_reason === 'end_turn')).toBe(true);
    expect(events[events.length - 1].data).toBe('[DONE]');
    expect(raw).not.toContain('event: error');
    expect(lastSettlement().status).toBe('ok');
  });

  test('Codex still finishes with response.completed and [DONE]', async () => {
    mockGenerateImpl = async (_prompt, options) => {
      options.onChunk({ type: 'text', text: 'ok' });
      return { success: true, content: 'ok' };
    };
    const { raw, events } = await runRoute('codex');
    expect(events.some((event) => event.data?.object === 'response' && event.data?.status === 'completed')).toBe(true);
    expect(events[events.length - 1].data).toBe('[DONE]');
    expect(raw).not.toContain('event: error');
    expect(lastSettlement().status).toBe('ok');
  });
});

describe('streaming generation failures', () => {
  test('OpenAI sends its error shape and settles error without a success terminator', async () => {
    mockGenerateImpl = async () => ({
      success: false,
      attempts: [{ error: 'first' }, { error: 'upstream boom' }],
    });
    const { raw, events } = await runRoute('openai');
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual({ error: { message: 'upstream boom' } });
    expect(raw).not.toContain('finish_reason');
    expect(raw).not.toContain('[DONE]');
    expect(lastSettlement().status).toBe('error');
  });

  test('OpenAI prefers result.error over attempts', async () => {
    mockGenerateImpl = async () => ({
      success: false,
      error: 'top-level boom',
      attempts: [{ error: 'attempt boom' }],
    });
    const { events } = await runRoute('openai');
    expect(events[0].data.error.message).toBe('top-level boom');
  });

  test('OpenAI falls back to Generation failed without any error detail', async () => {
    mockGenerateImpl = async () => ({ success: false, attempts: [] });
    const { events } = await runRoute('openai');
    expect(events[0].data.error.message).toBe('Generation failed');
  });

  test('Anthropic sends the exact event:error shape', async () => {
    mockGenerateImpl = async () => ({ success: false, attempts: [{ error: 'upstream boom' }] });
    const { raw, events } = await runRoute('anthropic');
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('error');
    expect(events[0].data).toEqual({
      type: 'error',
      error: { type: 'api_error', message: 'upstream boom' },
    });
    expect(raw).not.toContain('stop_reason');
    expect(raw).not.toContain('[DONE]');
    expect(lastSettlement().status).toBe('error');
  });

  test.each([
    ['failure', 'upstream boom'],
    ['throw', 'boom'],
  ])('Codex %s sends the exact ResponseErrorEvent shape', async (kind, message) => {
    mockGenerateImpl = async () => {
      if (kind === 'throw') throw new Error(message);
      return { success: false, attempts: [{ error: message }] };
    };
    const { raw, events } = await runRoute('codex');
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('error');
    expect(events[0].data).toEqual({
      type: 'error',
      code: 'server_error',
      message,
      param: null,
      sequence_number: 0,
    });
    expect(raw).not.toContain('"object":"response"');
    expect(raw).not.toContain('"status":"completed"');
    expect(raw).not.toContain('[DONE]');
    expect(lastSettlement().status).toBe('error');
  });

  test.each([
    ['openai', 'boom'],
    ['anthropic', 'boom'],
    ['codex', 'boom'],
  ])('%s explicit throw uses the protocol-aware error event', async (protocol, message) => {
    mockGenerateImpl = async () => { throw new Error(message); };
    const { raw, events } = await runRoute(protocol);
    expect(events).toHaveLength(1);
    expect(lastSettlement().status).toBe('error');
    if (protocol === 'openai') {
      expect(events[0].data).toEqual({ error: { message } });
    } else if (protocol === 'anthropic') {
      expect(events[0].event).toBe('error');
      expect(events[0].data).toEqual({
        type: 'error',
        error: { type: 'api_error', message },
      });
    } else {
      expect(events[0].event).toBe('error');
      expect(events[0].data).toEqual({
        type: 'error',
        code: 'server_error',
        message,
        param: null,
        sequence_number: 0,
      });
    }
    expect(raw).not.toContain('[DONE]');
  });
});

describe('partial stream usage on failure', () => {
  test.each(ROUTES.map(([protocol]) => protocol))(
    '%s keeps estimated output tokens from real deriveUsage',
    async (protocol) => {
      const actual = jest.requireActual('../src/services/gateway/dataPlaneEnforcer');
      expect(enforcer.deriveUsage).toBe(actual.deriveUsage);
      mockGenerateImpl = async (_prompt, options) => {
        options.onChunk({ type: 'text', text: 'partial text' });
        return { success: false, attempts: [{ error: 'upstream boom' }] };
      };
      await runRoute(protocol);
      const settlement = lastSettlement();
      expect(settlement.status).toBe('error');
      expect(settlement.outputTokens).toBeGreaterThan(0);
      expect(settlement.estimated).toBe(true);
    }
  );
});

test('Gemini requests remain outside the streaming branch', () => {
  const { canonical } = protocolConverter.convertRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { maxOutputTokens: 1 },
  }, PROTOCOLS.GEMINI);
  expect(canonical.metadata.stream).toBe(false);
});
