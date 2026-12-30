'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { buildAmooPrompt, createAmooOpenAiServer } = require('../amoo-agentbus-openai.cjs');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function close(server) { return new Promise((resolve) => server.close(resolve)); }
function get(port, pathname, token) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: pathname, headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

test('buildAmooPrompt preserves system and conversation roles', () => {
  const prompt = buildAmooPrompt([
    { role: 'system', content: 'Be concise.' },
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Hi' },
    { role: 'user', content: [{ type: 'text', text: 'Bye' }] },
  ]);
  assert.match(prompt, /System: Be concise\./);
  assert.match(prompt, /User: Hello/);
  assert.match(prompt, /Assistant: Hi/);
  assert.match(prompt, /User: Bye/);
});

test('adapter serves OpenAI model list and rejects wrong local token', async () => {
  const server = createAmooOpenAiServer({ token: 'local-token', agentBusPort: 1 });
  const port = await listen(server);
  try {
    const ok = await get(port, '/v1/models', 'local-token');
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body).data.map((row) => row.id), [
      'openclaw/default', 'openclaw/main', 'openclaw/proactive', 'openclaw/task-bot',
    ]);
    const denied = await get(port, '/v1/models', 'wrong');
    assert.equal(denied.status, 401);
    const missing = await get(port, '/v1/models');
    assert.equal(missing.status, 401);
  } finally {
    await close(server);
  }
});
