'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const { __test__ } = require('../../src/services/aiManagementServer');
const { handleBehaviorEvents } = __test__;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-behavior-events-'));
const PREV_DIR = process.env.KHY_EVENTLOG_DIR;
const PREV_ENABLED = process.env.KHY_EVENTLOG_ENABLED;
process.env.KHY_EVENTLOG_DIR = TMP;
process.env.KHY_EVENTLOG_ENABLED = '1';

after(() => {
  if (PREV_DIR === undefined) delete process.env.KHY_EVENTLOG_DIR;
  else process.env.KHY_EVENTLOG_DIR = PREV_DIR;
  if (PREV_ENABLED === undefined) delete process.env.KHY_EVENTLOG_ENABLED;
  else process.env.KHY_EVENTLOG_ENABLED = PREV_ENABLED;
  fs.rmSync(TMP, { recursive: true, force: true });
});

function req(body, method = 'POST') {
  const r = Readable.from([Buffer.from(JSON.stringify(body))]);
  r.method = method;
  return r;
}

function res() {
  const r = { statusCode: 0, body: null };
  r.writeHead = (code) => {
    r.statusCode = code;
    return r;
  };
  r.end = (text) => {
    r.body = text ? JSON.parse(text) : null;
    return r;
  };
  return r;
}

function readEvents() {
  return fs
    .readdirSync(TMP)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) =>
      fs
        .readFileSync(path.join(TMP, f), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
}

test('接收 user.behavior.* 批次，丢弃族外类型与超限载荷', async () => {
  const out = res();
  await handleBehaviorEvents(
    req({
      events: [
        {
          ts: '2026-12-17T00:00:00.000Z',
          type: 'user.behavior.click',
          source: 'web:chat',
          traceId: 't1',
          payload: { messageId: 'm1' },
        },
        { type: 'user.behavior.dwell', payload: { ms: 1000, path: '/chat' } },
        { type: 'agent.spoofed', payload: { x: 1 } },
        { type: 'user.behavior.', payload: {} },
        { type: 'user.behavior.scroll', payload: { blob: 'x'.repeat(5000) } },
        null,
        'nope',
      ],
    }),
    out,
  );
  assert.strictEqual(out.statusCode, 200);
  assert.deepStrictEqual(out.body.data, { accepted: 2, received: 7 });

  const stored = readEvents();
  assert.deepStrictEqual(
    stored.map((e) => e.type),
    ['user.behavior.click', 'user.behavior.dwell'],
  );
  assert.strictEqual(stored[0].traceId, 't1');
  assert.strictEqual(stored[0].source, 'web:chat');
});

test('routeRequest 把 /api/behavior-events 分派到处理器（不是 404）', async () => {
  const out = res();
  await __test__.routeRequest(req({ events: [] }), out, '/api/behavior-events', new URLSearchParams());
  assert.strictEqual(out.statusCode, 200);
  assert.deepStrictEqual(out.body.data, { accepted: 0, received: 0 });

  const missing = res();
  await __test__.routeRequest(req({}), missing, '/api/behavior-events-nope', new URLSearchParams());
  assert.strictEqual(missing.statusCode, 404, '未登记路径仍应 404（证明上面的 200 来自新分支）');
});

test('events 非数组 → 400', async () => {
  const out = res();
  await handleBehaviorEvents(req({ events: 'nope' }), out);
  assert.strictEqual(out.statusCode, 400);
});

test('超批上限 → 413', async () => {
  const out = res();
  await handleBehaviorEvents(
    req({ events: Array.from({ length: 51 }, () => ({ type: 'user.behavior.click' })) }),
    out,
  );
  assert.strictEqual(out.statusCode, 413);
});

test('非 POST → 405', async () => {
  const out = res();
  await handleBehaviorEvents(req({}, 'GET'), out);
  assert.strictEqual(out.statusCode, 405);
});
