'use strict';
/**
 * Mid-turn steer (中途插话) unit tests for aiManagementChatHttp.js.
 *
 * Covers the HTTP steer contract for mobile parity with desktop host semantics:
 *   - empty text -> code 'empty'
 *   - no active turn -> code 'no_active_turn' (409)
 *   - active turn -> accepted:true, queued count
 *   - security block -> code 'blocked'
 *   - KHY_STEER_DISABLE=1 -> code 'disabled'
 * Queue lifecycle (begin/end) is driven through the exported test hooks so the
 * handler's in-memory registry is exercised without a real SSE turn.
 */
const LEAF = '../../src/services/aiManagementChatHttp';

describe('Ai Management Chat Http Steer', () => {
  let leaf;
  let captured;

  beforeEach(() => {
    jest.resetModules();
    leaf = require(LEAF);
    captured = null;
    leaf.setChatHttpDeps({
      authenticateRequest: async () => ({ ok: true, user: { id: 1 } }),
      parseBody: async (req) => req.__body || {},
      sendJson: (res, code, body) => { captured = { code, body }; },
      getSecurity: () => ({ analyzeInput: () => ({ safe: true }) }),
    });
  });

  test('exports steer handler + queue lifecycle hooks', () => {
    expect(typeof leaf.handleSteerHttp).toBe('function');
    expect(typeof leaf.beginSteerTurn).toBe('function');
    expect(typeof leaf.endSteerTurn).toBe('function');
  });

  test('empty text -> code empty (400)', async () => {
    await leaf.handleSteerHttp({ __body: { text: '   ' } }, {});
    expect(captured.code).toBe(400);
    expect(captured.body.code).toBe('empty');
  });

  test('no active turn -> code no_active_turn (409)', async () => {
    await leaf.handleSteerHttp({ __body: { text: '停一下' } }, {});
    expect(captured.code).toBe(409);
    expect(captured.body.code).toBe('no_active_turn');
  });

  test('active turn -> accepted with queued count', async () => {
    leaf.beginSteerTurn('req-1', 'sess-1');
    await leaf.handleSteerHttp({ __body: { requestId: 'req-1', text: '别动那个文件' } }, {});
    expect(captured.code).toBe(200);
    expect(captured.body.success).toBe(true);
    expect(captured.body.accepted).toBe(true);
    expect(captured.body.queued).toBe(1);
    // second steer queues again
    await leaf.handleSteerHttp({ __body: { requestId: 'req-1', text: '改走另一条路' } }, {});
    expect(captured.body.queued).toBe(2);
    leaf.endSteerTurn('req-1', 'sess-1');
  });

  test('steer resolves an active turn by sessionId when requestId is absent', async () => {
    leaf.beginSteerTurn('req-2', 'sess-2');
    await leaf.handleSteerHttp({ __body: { sessionId: 'sess-2', text: '纠偏' } }, {});
    expect(captured.code).toBe(200);
    leaf.endSteerTurn('req-2', 'sess-2');
  });

  test('security block -> code blocked (400)', async () => {
    leaf.beginSteerTurn('req-3', null);
    leaf.setChatHttpDeps({
      authenticateRequest: async () => ({ ok: true, user: { id: 1 } }),
      parseBody: async (req) => req.__body || {},
      sendJson: (res, code, body) => { captured = { code, body }; },
      getSecurity: () => ({ analyzeInput: () => ({ safe: false, refusal: 'blocked by policy' }) }),
    });
    await leaf.handleSteerHttp({ __body: { requestId: 'req-3', text: '越界内容' } }, {});
    expect(captured.code).toBe(400);
    expect(captured.body.code).toBe('blocked');
    expect(captured.body.blocked).toBe(true);
    leaf.endSteerTurn('req-3', null);
  });

  test('KHY_STEER_DISABLE=1 -> code disabled (403)', async () => {
    const prev = process.env.KHY_STEER_DISABLE;
    process.env.KHY_STEER_DISABLE = '1';
    jest.resetModules();
    leaf = require(LEAF);
    leaf.setChatHttpDeps({
      authenticateRequest: async () => ({ ok: true }),
      parseBody: async (req) => req.__body || {},
      sendJson: (res, code, body) => { captured = { code, body }; },
      getSecurity: () => ({ analyzeInput: () => ({ safe: true }) }),
    });
    await leaf.handleSteerHttp({ __body: { text: 'x' } }, {});
    expect(captured.code).toBe(403);
    expect(captured.body.code).toBe('disabled');
    if (prev === undefined) delete process.env.KHY_STEER_DISABLE; else process.env.KHY_STEER_DISABLE = prev;
  });
});
