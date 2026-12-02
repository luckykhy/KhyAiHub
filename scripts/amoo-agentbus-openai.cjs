'use strict';

/**
 * OpenAI-compatible loopback adapter for Amoo's native AgentBus model.
 *
 * ZCode -> http://127.0.0.1:8899/v1 -> adb forward -> phone @agentbus
 * No Step Plan, no mock upstream, no Amoo token is copied or persisted.
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DEFAULT_PORT = 8899;
const DEFAULT_AGENTBUS_PORT = 18793;
const DEFAULT_TOKEN = 'sk-real-token';
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MODELS = ['openclaw/default', 'openclaw/main', 'openclaw/proactive', 'openclaw/task-bot'];

function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

class AgentBusClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (error) => this._failAll(error));
    socket.on('close', () => this._failAll(new Error('agentbus_closed')));
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length <= 0 || length > 16 * 1024 * 1024) {
        this._failAll(new Error('agentbus_bad_frame'));
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const raw = this.buffer.slice(4, 4 + length);
      this.buffer = this.buffer.slice(4 + length);
      let message;
      try { message = JSON.parse(raw.toString('utf8')); } catch {
        this._failAll(new Error('agentbus_bad_json'));
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok === false) {
        const error = new Error(message.error && message.error.message || 'agentbus_error');
        error.code = message.error && message.error.code || 'agentbus_error';
        pending.reject(error);
      } else {
        pending.resolve(message);
      }
    }
  }

  _failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method, params, timeoutMs = 45000) {
    const id = `${method}-${randomHex(8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`agentbus_timeout:${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(encodeFrame({ type: 'req', id, method, params: params || {} }));
    });
  }

  close() {
    try { this.socket.end(); } catch { /* ignore */ }
  }
}

function connectAgentBus(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setTimeout(10000, () => {
      socket.destroy();
      reject(new Error('agentbus_connect_timeout'));
    });
    socket.once('connect', async () => {
      try {
        const client = new AgentBusClient(socket);
        const response = await client.request('connect', {
          minProtocol: 3,
          maxProtocol: 3,
          role: 'channel',
          client: {
            id: `stepx-desktop-${randomHex(8)}`,
            displayName: 'StepX Desktop',
            version: '1.0.0',
            platform: 'windows',
          },
        }, 10000);
        if (!response.ok || !response.payload || response.payload.protocol !== 3) {
          throw new Error('agentbus_protocol_mismatch');
        }
        resolve(client);
      } catch (error) {
        socket.destroy();
        reject(error);
      }
    });
    socket.once('error', reject);
  });
}

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => typeof part === 'string' ? part : (part && part.text) || '').join('\n');
  }
  return String(message.text || '');
}

function buildAmooPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const lines = ['System: 创建或修改文件时必须使用 write 工具，并在 arguments 中提供 path 与 content；不要用 exec 写文件。'];
  for (const message of list) {
    const role = message && message.role === 'assistant' ? 'Assistant'
      : message && message.role === 'system' ? 'System' : 'User';
    const text = messageText(message).trim();
    if (text) lines.push(`${role}: ${text}`);
  }
  return lines.join('\n\n').trim() || '你好';
}

async function chatWithAmoo(port, messages, timeoutMs = 300000) {
  const client = await connectAgentBus(port);
  try {
    const sessionKey = `agent:main:desktop-${randomHex(16)}`;
    const created = await client.request('sessions.reset', { key: sessionKey, reason: 'new' }, 15000);
    const key = created.payload && created.payload.key || sessionKey;
    const runId = `stepx-${randomHex(16)}`;
    const sentAt = Date.now();
    const sent = await client.request('chat.send', {
      sessionId: key,
      text: buildAmooPrompt(messages),
      stepclaw: {
        session_id: key,
        msg_id: runId,
        channelMessageId: runId,
        trace_id: `tr-${runId}`,
      },
      attachments: [],
      idempotencyKey: runId,
    }, 20000);
    if (!sent.ok || !sent.payload || sent.payload.accepted === false) {
      throw new Error('amoo_chat_rejected');
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 750));
      const history = await client.request('chat.history', { sessionId: key, limit: 20 }, 15000);
      const rows = history.payload && Array.isArray(history.payload.messages) ? history.payload.messages : [];
      const answer = rows.find((row) => row && row.role === 'assistant'
        && (row.runId === runId || Number(row.timestamp || 0) >= sentAt));
      if (answer) {
        if (answer.errorMessage) throw new Error(`amoo_chat_error:${answer.errorMessage}`);
        const text = messageText(answer).trim();
        if (text) {
          return {
            text,
            model: answer.responseModel || answer.model || 'amoo-native',
            provider: answer.provider || 'default',
            sessionKey: key,
          };
        }
      }
    }
    throw new Error('amoo_chat_timeout');
  } finally {
    client.close();
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}

function createAmooOpenAiServer(options = {}) {
  const env = options.env || process.env;
  const token = String(options.token || env.KHY_AMOO_API_TOKEN || DEFAULT_TOKEN);
  const agentBusPort = Number(options.agentBusPort || env.KHY_AMOO_AGENTBUS_PORT || DEFAULT_AGENTBUS_PORT);
  return http.createServer(async (req, res) => {
    const auth = String(req.headers.authorization || '');
    if (auth !== `Bearer ${token}`) {
      sendJson(res, 401, { ok: false, code: 'invalid_token' });
      return;
    }
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: MODELS.map((id) => ({ id })) });
      return;
    }
    if (pathname !== '/v1/chat/completions') {
      sendJson(res, 404, { ok: false, code: 'not_found' });
      return;
    }
    let payload;
    try { payload = await readJsonBody(req); }
    catch (error) {
      sendJson(res, error.message === 'body_too_large' ? 413 : 400, { ok: false, code: error.message });
      return;
    }
    try {
      const result = await chatWithAmoo(agentBusPort, payload.messages || []);
      const created = Math.floor(Date.now() / 1000);
      if (payload.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const chunk = {
          id: `chatcmpl-${randomHex(8)}`, object: 'chat.completion.chunk', created,
          model: result.model,
          choices: [{ index: 0, delta: { role: 'assistant', content: result.text }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      sendJson(res, 200, {
        id: `chatcmpl-${randomHex(8)}`,
        object: 'chat.completion',
        created,
        model: result.model,
        choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (error) {
      sendJson(res, 502, { ok: false, code: 'amoo_native_unavailable', error: String(error.message || error) });
    }
  });
}

function ensureAgentBusForward(options = {}) {
  const env = options.env || process.env;
  const adb = options.adb || env.KHY_PHONE_BRIDGE_ADB || 'adb';
  const serial = options.serial || env.KHY_PHONE_BRIDGE_SERIAL || '';
  const port = Number(options.agentBusPort || env.KHY_AMOO_AGENTBUS_PORT || DEFAULT_AGENTBUS_PORT);
  const args = serial ? ['-s', serial, 'forward', `tcp:${port}`, 'localabstract:agentbus'] : ['forward', `tcp:${port}`, 'localabstract:agentbus'];
  execFileSync(adb, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 });
}

if (require.main === module) {
  ensureAgentBusForward();
  const port = Number.parseInt(process.env.KHY_OPENCLAW_LOCAL_PORT || String(DEFAULT_PORT), 10);
  createAmooOpenAiServer().listen(port, '127.0.0.1', () => {
    console.log(`[amoo-native] OpenAI-compatible adapter listening on http://127.0.0.1:${port}/v1`);
  });
}

module.exports = {
  AgentBusClient,
  connectAgentBus,
  buildAmooPrompt,
  chatWithAmoo,
  createAmooOpenAiServer,
  ensureAgentBusForward,
  DEFAULT_PORT,
  DEFAULT_AGENTBUS_PORT,
};
