'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const {
  parseAdbDevices,
  selectAdbSerial,
  mapModelToAgent,
  buildPrompt,
  extractAgentText,
  createProxyServer,
  MODELS,
} = require('../xiaoyue-openai-proxy.cjs');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function request(port, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body ? JSON.stringify(options.body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: options.method || (body ? 'POST' : 'GET'),
      headers: {
        ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
        ...(options.authorization ? { authorization: options.authorization } : {}),
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('parses adb devices and prefers StepX when multiple devices are online', () => {
  const rows = parseAdbDevices([
    'List of devices attached',
    'emulator-5554\tdevice product:sdk',
    '192.168.2.56:33865\tdevice product:pandora model:PZ261A',
    '192.168.1.2:38463\toffline',
  ].join('\n'));
  assert.equal(rows.length, 3);
  assert.equal(selectAdbSerial(rows), '192.168.2.56:33865');
  assert.throws(() => selectAdbSerial(rows, 'missing'), /不在线/);
});

test('maps OpenAI model aliases to OpenClaw agents', () => {
  assert.equal(mapModelToAgent('openclaw/main'), 'main');
  assert.equal(mapModelToAgent('openclaw/task-bot'), 'task-bot');
  assert.equal(mapModelToAgent('xiaoyue'), 'main');
  assert.equal(mapModelToAgent('unknown'), null);
  assert.match(buildPrompt([{ role: 'system', content: '规则' }, { role: 'user', content: '问题' }]), /System: 规则[\s\S]*User: 问题/);
});

test('extracts delta and authoritative snapshot text without duplication', () => {
  assert.deepEqual(extractAgentText({ data: { delta: '你' } }, ''), { text: '你', delta: '你' });
  assert.deepEqual(extractAgentText({ data: { text: '你好' } }, '你'), { text: '你好', delta: '好' });
  assert.deepEqual(extractAgentText({ data: { text: '新的', replace: true } }, '旧'), { text: '新的', delta: '新的' });
});

test('serves model list and health without touching a gateway', async () => {
  const server = createProxyServer({ env: {}, runAgent: async () => ({ text: 'unused' }) });
  const port = await listen(server);
  try {
    const models = await request(port, '/v1/models');
    assert.equal(models.status, 200);
    const payload = JSON.parse(models.text);
    assert.deepEqual(payload.data.map((row) => row.id), MODELS);
    const health = await request(port, '/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).service, 'xiaoyue-openai-proxy');
  } finally {
    await close(server);
  }
});

test('returns non-streaming OpenAI chat completion through injected runner', async () => {
  let seen;
  const server = createProxyServer({
    env: {},
    runAgent: async (options) => {
      seen = options;
      return { text: '我是小跃。', model: options.model, agentId: 'main' };
    },
  });
  const port = await listen(server);
  try {
    const response = await request(port, '/v1/chat/completions', {
      body: { model: 'openclaw/main', messages: [{ role: 'user', content: '你是谁？' }], stream: false },
    });
    assert.equal(response.status, 200);
    const payload = JSON.parse(response.text);
    assert.equal(payload.model, 'openclaw/main');
    assert.equal(payload.choices[0].message.content, '我是小跃。');
    assert.equal(seen.messages[0].content, '你是谁？');
  } finally {
    await close(server);
  }
});

test('streams OpenAI SSE chunks and DONE marker', async () => {
  const server = createProxyServer({
    env: {},
    runAgent: async (options) => {
      options.onDelta('你');
      options.onDelta('好');
      return { text: '你好' };
    },
  });
  const port = await listen(server);
  try {
    const response = await request(port, '/v1/chat/completions', {
      body: { model: 'xiaoyue', messages: [{ role: 'user', content: 'hi' }], stream: true },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /text\/event-stream/);
    assert.match(response.text, /"content":"你"/);
    assert.match(response.text, /"content":"好"/);
    assert.match(response.text, /data: \[DONE\]/);
  } finally {
    await close(server);
  }
});

test('enforces optional API key and rejects unknown models', async () => {
  const server = createProxyServer({ env: {}, apiKey: 'local-key', runAgent: async () => ({ text: 'ok' }) });
  const port = await listen(server);
  try {
    assert.equal((await request(port, '/v1/models')).status, 401);
    assert.equal((await request(port, '/v1/models', { authorization: 'Bearer local-key' })).status, 200);
    assert.equal((await request(port, '/v1/chat/completions', {
      authorization: 'Bearer local-key',
      body: { model: 'unknown', messages: [] },
    })).status, 400);
  } finally {
    await close(server);
  }
});
