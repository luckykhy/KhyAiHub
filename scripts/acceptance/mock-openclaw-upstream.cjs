'use strict';

/** Acceptance-only OpenAI-compatible upstream fixture on 127.0.0.1:18789. */
const http = require('http');
const token = process.env.MOCK_OPENCLAW_TOKEN || 'sk-real-token';
const port = Number.parseInt(process.env.MOCK_OPENCLAW_PORT || '18789', 10);
const models = [{ id: 'openclaw/default' }, { id: 'openclaw/main' }, { id: 'openclaw/proactive' }, { id: 'openclaw/task-bot' }];

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'invalid_token' }));
    return;
  }
  if (req.url.startsWith('/v1/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: models }));
    return;
  }
  if (req.url.startsWith('/v1/chat/completions')) {
    let payload = {};
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch { /* ignore */ }
    const model = typeof payload.model === 'string' ? payload.model : 'openclaw/default';
    const content = '本地 OpenClaw 反代测试成功。当前使用受控上游，不是真实 Amoo 模型。';
    const created = Math.floor(Date.now() / 1000);
    if (payload.stream === true) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const chunk = {
        id: 'chatcmpl-mock', object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-mock', object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, code: 'not_found' }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[mock-openclaw] listening on http://127.0.0.1:${port}`);
});
