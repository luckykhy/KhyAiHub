'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-web-collab-'));
process.env.KHY_DATA_HOME = dataHome;
process.env.KHY_PROJECT_DATA_HOME = dataHome;
process.env.KHY_TEST_USE_REAL_DATA_HOME = '0';

const { __test__: host } = require('../../src/services/aiManagementServer');
const leaf = require('../../src/services/aiManagementChatHttp');
const core = require('@khy/core');
const policy = require('../../src/services/tool/loop/collaborationPolicy');
const interaction = require('../../src/services/tool/loop/interaction');

function jsonResponse(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

async function withHttpHarness(chat, run) {
  let seq = 0;
  leaf.setChatHttpDeps({
    _genChatRequestId: () => `run-${++seq}`,
    authenticateRequest: async () => ({ ok: true, user: { id: 'user-1' } }),
    getAi: () => ({ chat }),
    getSecurity: () => ({ analyzeInput: () => ({ safe: true }) }),
    parseBody: readBody,
    sendJson: jsonResponse,
  });
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/ai/chat/stream') return leaf.handleChatStreamHttp(req, res);
    if (req.method === 'POST' && req.url === '/api/ai/control-response') return leaf.handleControlResponse(req, res);
    return jsonResponse(res, 404, { success: false });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function readUntilControl(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const seen = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream ended before control_request: ${JSON.stringify(seen)}`);
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const raw of events) {
      const data = raw.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const event = JSON.parse(data);
      seen.push(event);
      if (event.type === 'control_request') return { event, reader, decoder, buffer };
    }
  }
}

async function readRemaining(reader, decoder, initialBuffer) {
  let buffer = initialBuffer;
  let output = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) return output + buffer;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const raw of events) {
      const data = raw.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const event = JSON.parse(data);
      if (event.type === 'done' || event.type === 'error') output += JSON.stringify(event);
    }
  }
}

async function postControl(base, body) {
  const res = await fetch(`${base}/api/ai/control-response`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function approvalPayload(requestId = 'approval-1') {
  return {
    requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command: 'echo approved', risk: 'high', reason: 'test approval' },
    },
  };
}

test('SSE HTTP: a real pending request resolves and the same turn continues', async () => {
  let calls = 0;
  let observed;
  await withHttpHarness(async (_message, opts) => {
    calls += 1;
    observed = await opts.onControlRequest(approvalPayload());
    return { reply: observed.behavior === 'allow' ? 'executed' : 'denied' };
  }, async (base) => {
    const res = await fetch(`${base}/api/ai/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'run it', sessionId: 'sse-session' }),
    });
    const { event, reader, decoder, buffer } = await readUntilControl(res);
    assert.equal(event.type, 'control_request');
    assert.equal(event.controlRequest.kind, 'approval');
    assert.equal(event.runId, 'run-1');
    const body = {
      requestId: event.requestId,
      sessionId: event.sessionId,
      runId: event.runId,
      response: { version: 1, requestId: event.requestId, decision: 'allow', scope: 'once', actionId: 'allow-once' },
    };
    const answered = await postControl(base, body);
    assert.equal(answered.status, 200);
    assert.equal(answered.body.duplicate, false);
    const duplicate = await postControl(base, body);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    const tail = await readRemaining(reader, decoder, buffer);
    assert.match(tail, /executed/);
    assert.equal(calls, 1);
    assert.equal(observed.behavior, 'allow');
  });
});

test('SSE HTTP: wrong session/requestId/user cannot resolve a pending request', async () => {
  let observed;
  await withHttpHarness(async (_message, opts) => {
    observed = await opts.onControlRequest(approvalPayload());
    return { reply: 'done' };
  }, async (base) => {
    const res = await fetch(`${base}/api/ai/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'run it', sessionId: 'sse-session' }),
    });
    const { event, reader, decoder, buffer } = await readUntilControl(res);
    const good = { requestId: event.requestId, sessionId: event.sessionId, runId: event.runId, response: { decision: 'allow', scope: 'once' } };
    const wrongSession = await postControl(base, { ...good, sessionId: 'other' });
    const wrongRequest = await postControl(base, { ...good, requestId: 'other' });
    assert.equal(wrongSession.status, 404);
    assert.equal(wrongRequest.status, 404);
    const wrongUser = leaf.resolveControlResponse(good, { id: 'user-2' });
    assert.equal(wrongUser.ok, false);
    const answered = await postControl(base, good);
    assert.equal(answered.status, 200);
    await readRemaining(reader, decoder, buffer);
    assert.equal(observed.behavior, 'allow');
  });
});

test('SSE HTTP: disconnect closes pending fail-closed and does not execute', async () => {
  let observed;
  let release;
  const chatFinished = new Promise((resolve) => { release = resolve; });
  await withHttpHarness(async (_message, opts) => {
    observed = await opts.onControlRequest(approvalPayload());
    release();
    return { reply: observed.behavior === 'allow' ? 'executed' : 'denied' };
  }, async (base) => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/ai/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'run it', sessionId: 'sse-disconnect' }),
      signal: controller.signal,
    });
    await readUntilControl(res);
    controller.abort();
    await chatFinished;
    assert.equal(observed.behavior, 'deny');
  });
});

test('SSE HTTP: clarification answers continue the same chat call without a new user message', async () => {
  let calls = 0;
  await withHttpHarness(async (_message, opts) => {
    calls += 1;
    const answer = await opts.onControlRequest({
      requestId: 'question-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: {
          questions: [{ questionId: 'q1', header: '范围', question: '选择范围', options: [{ id: 'o1', label: '全部' }], multiSelect: false, allowCustom: true }],
        },
      },
    });
    assert.deepEqual(answer.updatedInput.answers, { q1: '全部' });
    return { reply: 'continued' };
  }, async (base) => {
    const res = await fetch(`${base}/api/ai/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'original task', sessionId: 'sse-clarify' }),
    });
    const { event, reader, decoder, buffer } = await readUntilControl(res);
    const answered = await postControl(base, {
      requestId: event.requestId,
      sessionId: event.sessionId,
      runId: event.runId,
      response: { version: 1, requestId: event.requestId, decision: 'answer', scope: 'once', answers: { q1: '全部' } },
    });
    assert.equal(answered.status, 200);
    const tail = await readRemaining(reader, decoder, buffer);
    assert.match(tail, /continued/);
    assert.equal(calls, 1);
  });
});

test('control transport redacts sensitive request fields', async () => {
  let observed;
  await withHttpHarness(async (_message, opts) => {
    observed = await opts.onControlRequest({
      requestId: 'secret-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'echo ok', api_key: 'sk-abcdefghijklmnopqrstuv', password: 'hunter2' },
      },
    });
    return { reply: 'done' };
  }, async (base) => {
    const res = await fetch(`${base}/api/ai/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'run it', sessionId: 'sse-secret' }),
    });
    const { event, reader, decoder, buffer } = await readUntilControl(res);
    const wire = JSON.stringify(event);
    assert.doesNotMatch(wire, /sk-abcdefghijklmnopqrstuv/);
    assert.doesNotMatch(wire, /hunter2/);
    await postControl(base, {
      requestId: event.requestId,
      sessionId: event.sessionId,
      runId: event.runId,
      response: { decision: 'deny', scope: 'once' },
    });
    await readRemaining(reader, decoder, buffer);
    assert.equal(observed.behavior, 'deny');
  });
});

test('expired control requests resolve deny and late responses are rejected', async () => {
  const turn = leaf.createControlTurn({
    sessionId: 'expiry-session',
    runId: 'expiry-run',
    userId: 'user-1',
    send: () => {},
    ttlMs: 10,
  });
  try {
    const pending = turn.onControlRequest(approvalPayload('expiry-request'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    const late = turn.resolveResponse({
      requestId: 'expiry-request',
      sessionId: 'expiry-session',
      runId: 'expiry-run',
      response: { decision: 'allow', scope: 'once' },
    });
    assert.equal(late.status, 410);
    assert.equal((await pending).behavior, 'deny');
  } finally {
    turn.close('test-finished');
  }
});

test('Web control transport preserves v2 wire requests and task-scoped owner binding', async () => {
  const events = [];
  const turn = leaf.createControlTurn({
    sessionId: 'v2-session',
    runId: 'v2-run',
    userId: 'user-1',
    send: (event) => events.push(event),
  });
  try {
    const context = {
      mode: policy.MODES.CONFIRM,
      stage: policy.STAGES.ENFORCE,
      cwd: process.cwd(),
      workspaceRoot: process.cwd(),
      sessionId: 'v2-session',
      turnId: 'v2-turn',
      runId: 'v2-run',
      taskId: 'v2-task',
      callId: 'v2-call',
      policyVersion: 'policy-2',
      userId: 'user-1',
      wireVersion: 2,
    };
    const params = { file_path: path.join(process.cwd(), 'package.json'), content: 'x' };
    const assessment = policy.classify('Write', params, context);
    const binding = interaction.makeBinding('Write', params, assessment, context);
    const request = interaction.buildApprovalRequestV2({ requestId: 'v2-request', assessment, binding, owner: context });
    turn.broker.register({ request, binding, owner: context });
    const pending = turn.broker.runWithContext(context, () => turn.onControlRequest(request));
    assert.equal(events[0].controlRequest.version, 2);
    assert.equal(events[0].controlRequest.server, undefined);
    const response = {
      version: 2,
      requestId: request.requestId,
      correlationId: request.correlationId,
      requestDigest: request.requestDigest,
      decision: 'allow',
      actionId: 'allow-once',
      scope: 'once',
      argsDigest: request.binding.argsDigest,
    };
    const resolved = turn.resolveResponse({ requestId: request.requestId, response });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal((await pending).behavior, 'allow');
  } finally {
    turn.close('test-finished');
  }
});

test('Web control transport validates v2 clarification responses without mutating request digest', async () => {
  const events = [];
  const turn = leaf.createControlTurn({
    sessionId: 'v2-question-session',
    runId: 'v2-question-run',
    userId: 'user-1',
    send: (event) => events.push(event),
  });
  try {
    const context = { sessionId: 'v2-question-session', turnId: 'v2-question-turn', runId: 'v2-question-run', taskId: 'v2-question-task' };
    const request = interaction.buildQuestionRequestV2({
      requestId: 'v2-question',
      correlationId: context,
      owner: context,
      input: { questions: [{ questionId: 'q1', question: '选择范围', options: [{ id: 'o1', label: '全部' }], multiSelect: false }] },
    });
    const pending = turn.onControlRequest(request);
    assert.equal(events[0].controlRequest.version, 2);
    const response = {
      version: 2,
      requestId: request.requestId,
      correlationId: request.correlationId,
      decision: 'answer',
      actionId: 'answer',
      answers: { q1: 'o1' },
    };
    assert.equal(turn.resolveResponse({ requestId: request.requestId, response }).ok, true);
    assert.deepEqual((await pending).updatedInput.answers, { q1: 'o1' });
  } finally {
    turn.close('test-finished');
  }
});

test('L2 typed confirmation is enforced by the shared broker', async () => {
  const turn = leaf.createControlTurn({
    sessionId: 'typed-session',
    runId: 'typed-run',
    userId: 'user-1',
    send: () => {},
  });
  try {
    const pending = turn.onControlRequest({
      requestId: 'typed-request',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'rm -rf build', risk: 'critical', requireTyped: true },
      },
    });
    const rejected = turn.resolveResponse({
      requestId: 'typed-request',
      sessionId: 'typed-session',
      runId: 'typed-run',
      response: { decision: 'allow', scope: 'once', typed: 'NO' },
    });
    assert.equal(rejected.ok, false);
    assert.equal((await pending).behavior, 'deny');
  } finally {
    turn.close('test-finished');
  }
});

test('WS control_response resolves the same pending broker and duplicates are idempotent', async () => {
  const sent = [];
  const acks = [];
  const turn = host.createControlTurn({
    sessionId: 'ws-session',
    runId: 'ws-run',
    userId: 'user-1',
    send: (event) => sent.push(event),
  });
  const session = {
    id: 'ws-session',
    authenticated: true,
    user: { id: 'user-1' },
    controlTurn: turn,
    ws: { readyState: 1, send: (raw) => acks.push(JSON.parse(raw)) },
  };
  try {
    const pending = turn.onControlRequest(approvalPayload('ws-approval'));
    const msg = {
      type: 'control_response',
      requestId: 'ws-approval',
      sessionId: 'ws-session',
      runId: 'ws-run',
      response: { decision: 'allow', scope: 'once' },
    };
    host.handleWsControlResponse(session, { ...msg, sessionId: 'wrong' });
    assert.equal(acks.at(-1).success, false);
    host.handleWsControlResponse(session, msg);
    assert.equal(acks.at(-1).success, true);
    host.handleWsControlResponse(session, msg);
    assert.equal(acks.at(-1).duplicate, true);
    const result = await pending;
    assert.equal(result.behavior, 'allow');
    assert.equal(sent.length, 1);
  } finally {
    turn.close('test-finished');
  }
});
