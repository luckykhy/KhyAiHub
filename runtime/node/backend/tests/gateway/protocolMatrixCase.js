'use strict';

/**
 * protocolMatrixCase — one outbound wire format, four inbound protocols.
 *
 * Run as a child process (`node protocolMatrixCase.js <outbound>`): the relay
 * adapter caches endpoint/availability state inside a process, so each wire
 * format gets its own process — which is also how a real deployment looks
 * (one configured upstream per gateway).
 *
 * Prints one JSON line; exits 1 on the first failure.
 */

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const outbound = String(process.argv[2] || '').trim();
if (!['openai', 'anthropic', 'responses', 'gemini'].includes(outbound)) {
  console.error(`unknown outbound: ${outbound}`);
  process.exit(2);
}

const TOKEN = `khy-${'a'.repeat(48)}`;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `khy-matrix-${outbound}-`));
process.env.KHY_DATA_HOME = path.join(tmpRoot, '.khy');
process.env.HOME = tmpRoot;
process.env.PROXY_AUTH_TOKEN = TOKEN;
process.env.RELAY_API_KEY = 'sk-test-key';
process.env.PROXY_WEBSEARCH_INTERCEPT = 'false';
process.env.PROXY_RESERVOIR_ENABLED = '0';
process.env.KHY_SELF_VIA_PROXY = '0';
delete process.env.PROXY_AUTH_TOKENS;
delete process.env.PROXY_HOST;
delete process.env.PROXY_PORT;
delete process.env.RELAY_API_ENDPOINT_FALLBACKS;

const MODEL = 'relay_api/claude-sonnet-4-6';
const GEMINI_SEG = encodeURIComponent(MODEL);

const OPENAI_JSON = {
  id: 'chatcmpl-up',
  object: 'chat.completion',
  created: 1,
  model: 'up-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};
const ANTHROPIC_JSON = {
  id: 'msg_up',
  type: 'message',
  role: 'assistant',
  model: 'up-model',
  content: [{ type: 'text', text: 'OK' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
};
const RESPONSES_JSON = {
  id: 'resp_up',
  object: 'response',
  status: 'completed',
  model: 'up-model',
  output: [
    {
      type: 'message',
      id: 'msg_up',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'OK', annotations: [] }],
    },
  ],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
};
const GEMINI_JSON = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  modelVersion: 'up-model',
};

function sse(res, frames) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  for (const frame of frames) res.write(frame);
  res.end();
}

function startUpstream() {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      state.requests.push({ url: req.url, headers: req.headers, body });

      if (req.url.endsWith('/models') || req.url.includes('/models?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'claude-sonnet-4-6' }] }));
        return;
      }
      if (req.url.includes(':streamGenerateContent')) {
        const he = { candidates: [{ content: { role: 'model', parts: [{ text: 'he' }] } }] };
        const llo = {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'llo' }] }, finishReason: 'STOP' },
          ],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 },
        };
        sse(res, [`data: ${JSON.stringify(he)}\n\n`, `data: ${JSON.stringify(llo)}\n\n`]);
        return;
      }
      if (req.url.includes(':generateContent')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(GEMINI_JSON));
        return;
      }
      if (req.url.endsWith('/v1/messages')) {
        if (body.stream) {
          sse(res, [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_up","type":"message","role":"assistant","model":"up-model","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ANTHROPIC_JSON));
        return;
      }
      if (req.url.endsWith('/responses')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(RESPONSES_JSON));
        return;
      }
      if (body.stream) {
        const chunk = {
          id: 'chatcmpl-up',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }],
        };
        sse(res, [`data: ${JSON.stringify(chunk)}\n\n`, 'data: [DONE]\n\n']);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(OPENAI_JSON));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function request(port, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => {
          text += c;
        });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function inboundPath(inbound) {
  if (inbound === 'openai') return '/v1/chat/completions';
  if (inbound === 'anthropic') return '/v1/messages';
  if (inbound === 'responses') return '/v1/responses';
  return `/v1beta/models/${GEMINI_SEG}:generateContent`;
}

function inboundBody(inbound, text) {
  if (inbound === 'openai') {
    return { model: MODEL, messages: [{ role: 'user', content: text }], stream: false };
  }
  if (inbound === 'anthropic') {
    return {
      model: MODEL,
      max_tokens: 16,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    };
  }
  if (inbound === 'responses') {
    return {
      model: MODEL,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
    };
  }
  return { contents: [{ role: 'user', parts: [{ text }] }] };
}

function assertClient(inbound, body, expectedText) {
  if (inbound === 'openai') assert.equal(body.choices[0].message.content, expectedText);
  else if (inbound === 'anthropic') {
    assert.equal(body.type, 'message');
    assert.equal(body.content[0].text, expectedText);
  } else if (inbound === 'responses') {
    assert.equal(body.object, 'response');
    assert.equal(body.output[0].content[0].text, expectedText);
  } else assert.equal(body.candidates[0].content.parts[0].text, expectedText);
}

function assertUpstream(recorded) {
  if (outbound === 'openai') {
    assert.ok(recorded.url.endsWith('/chat/completions'), `url=${recorded.url}`);
    assert.match(String(recorded.headers.authorization || ''), /^Bearer /);
  } else if (outbound === 'anthropic') {
    assert.ok(recorded.url.endsWith('/v1/messages'), `url=${recorded.url}`);
    assert.equal(recorded.headers['x-api-key'], 'sk-test-key');
  } else if (outbound === 'responses') {
    assert.ok(recorded.url.endsWith('/responses'), `url=${recorded.url}`);
    assert.match(String(recorded.headers.authorization || ''), /^Bearer /);
  } else {
    assert.ok(
      /\/models\/claude-sonnet-4-6:(generateContent|streamGenerateContent)/.test(recorded.url),
      `url=${recorded.url}`
    );
    assert.equal(recorded.headers['x-goog-api-key'], 'sk-test-key');
  }
}

async function main() {
  const upstream = await startUpstream();
  const base = `http://127.0.0.1:${upstream.port}`;
  if (outbound === 'anthropic') {
    process.env.RELAY_API_ENDPOINT = `${base}/anthropic`;
    delete process.env.RELAY_API_SERVICE_TYPE;
  } else if (outbound === 'gemini') {
    process.env.RELAY_API_ENDPOINT = `${base}/v1beta`;
    process.env.RELAY_API_SERVICE_TYPE = 'gemini';
  } else if (outbound === 'responses') {
    process.env.RELAY_API_ENDPOINT = `${base}/v1`;
    process.env.RELAY_API_SERVICE_TYPE = 'responses';
  } else {
    process.env.RELAY_API_ENDPOINT = `${base}/v1`;
    delete process.env.RELAY_API_SERVICE_TYPE;
  }

  const proxy = require('../../src/services/gateway/proxyServer');
  const port = await getFreePort();
  await proxy.start({ host: '127.0.0.1', port });
  const AUTH = { Authorization: `Bearer ${TOKEN}` };
  const results = [];
  const errors = [];

  for (const inbound of ['openai', 'anthropic', 'responses', 'gemini']) {
    const before = upstream.state.requests.length;
    try {
      const res = await request(port, inboundPath(inbound), inboundBody(inbound, `hi ${inbound}`), AUTH);
      assert.equal(res.status, 200, res.text.slice(0, 300));
      const fresh = upstream.state.requests
        .slice(before)
        .filter((r) => !r.url.endsWith('/models') && !r.url.includes('/models?'));
      assert.ok(fresh.length >= 1, 'no upstream generation request');
      assertUpstream(fresh[fresh.length - 1]);
      // Gemini upstream streams two frames; the other wirings answer "OK".
      assertClient(inbound, JSON.parse(res.text), outbound === 'gemini' ? 'hello' : 'OK');
      results.push({ inbound, ok: true });
    } catch (err) {
      errors.push({ inbound, error: err && err.message });
      results.push({ inbound, ok: false });
    }
  }

  // Streaming inbound for the matching output protocol.
  try {
    if (outbound === 'gemini') {
      const res = await request(
        port,
        `/v1beta/models/${GEMINI_SEG}:streamGenerateContent?alt=sse`,
        { contents: [{ role: 'user', parts: [{ text: 'hi stream' }] }] },
        AUTH
      );
      assert.equal(res.status, 200);
      assert.ok(res.text.includes('"candidates"'));
      assert.ok(!res.text.includes('[DONE]'));
    } else if (outbound === 'openai') {
      const res = await request(
        port,
        '/v1/chat/completions',
        { model: MODEL, messages: [{ role: 'user', content: 'hi stream' }], stream: true },
        AUTH
      );
      assert.equal(res.status, 200);
      assert.ok(res.text.includes('chat.completion.chunk'));
      assert.ok(res.text.includes('[DONE]'));
    }
  } catch (err) {
    errors.push({ inbound: 'stream', error: err && err.message });
  }

  // Protocol-shaped errors + local token counting.
  try {
    const a = await request(port, '/v1/messages', {
      model: MODEL,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(a.status, 401);
    const ab = JSON.parse(a.text);
    assert.equal(ab.type, 'error');
    assert.equal(ab.error.type, 'authentication_error');
  } catch (err) {
    errors.push({ inbound: 'err-anthropic', error: err && err.message });
  }
  try {
    const g = await request(port, `/v1beta/models/${GEMINI_SEG}:generateContent`, { contents: [] });
    assert.equal(g.status, 401);
    const gb = JSON.parse(g.text);
    assert.equal(gb.error.status, 'UNAUTHENTICATED');
  } catch (err) {
    errors.push({ inbound: 'err-gemini', error: err && err.message });
  }
  try {
    const c1 = await request(
      port,
      '/v1/messages/count_tokens',
      { model: MODEL, messages: [{ role: 'user', content: 'hello world' }] },
      AUTH
    );
    assert.equal(c1.status, 200);
    assert.ok(JSON.parse(c1.text).input_tokens > 0);
    const c2 = await request(
      port,
      `/v1beta/models/${GEMINI_SEG}:countTokens`,
      { contents: [{ role: 'user', parts: [{ text: 'hello world' }] }] },
      AUTH
    );
    assert.equal(c2.status, 200);
    assert.ok(JSON.parse(c2.text).totalTokens > 0);
  } catch (err) {
    errors.push({ inbound: 'count_tokens', error: err && err.message });
  }

  try {
    await proxy.stop();
  } catch {
    /* ignore */
  }
  await new Promise((r) => upstream.server.close(r));

  console.log(
    JSON.stringify({
      outbound,
      results,
      errors,
      ok: errors.length === 0 && results.every((r) => r.ok),
    })
  );
  process.exit(errors.length === 0 && results.every((r) => r.ok) ? 0 : 1);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
