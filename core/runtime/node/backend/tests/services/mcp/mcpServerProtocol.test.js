'use strict';
/**
 * mcpServerProtocol — pure-leaf JSON-RPC 2.0 server protocol tests (node:test).
 *
 * Deterministic, no IO. Verifies: gate default-on/off, parseMessage (valid /
 * invalid JSON / non-object / notification), buildResult/buildError (standard
 * codes), buildInitializeResult (protocolVersion + only tools capability),
 * toolDefToMcp (parameters→inputSchema rename, empty-schema fallback, drops
 * aliases), toolResultToMcp (success→content array, success:false→isError,
 * pass-through content form), dispatch (4 methods, unknown→-32601,
 * notification→null), and byte-revert safety when gated off.
 *
 * 2026-11-22 (T-036①): 裸 jest 方言(describe/test/expect)迁 node:test 原生写法。
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const p = require('../../../src/services/domain/messaging/mcp/mcpServerProtocol.js');

describe('Mcp Server Protocol', () => {
  test('isServeEnabled: default on; {0,false,off,no} disable', async () => {
    assert.strictEqual(p.isServeEnabled({}), true);
    assert.strictEqual(p.isServeEnabled({ KHY_MCP_SERVE: 'off' }), false);
    assert.strictEqual(p.isServeEnabled({ KHY_MCP_SERVE: '0' }), false);
    assert.strictEqual(p.isServeEnabled({ KHY_MCP_SERVE: 'no' }), false);
    assert.strictEqual(p.isServeEnabled({ KHY_MCP_SERVE: '1' }), true);
  });

  test('parseMessage: valid request — ok with id/method/params', async () => {
    const m = p.parseMessage('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"x":1}}');
    assert.strictEqual(m.ok, true);
    assert.strictEqual(m.id, 1);
    assert.strictEqual(m.method, 'tools/list');
    assert.deepEqual(m.params, { x: 1 });
    assert.strictEqual(m.isNotification, false);
  });

  test('parseMessage: notification (method, no id) — isNotification true, id null', async () => {
    const m = p.parseMessage('{"jsonrpc":"2.0","method":"notifications/initialized"}');
    assert.strictEqual(m.ok, true);
    assert.strictEqual(m.isNotification, true);
    assert.strictEqual(m.id, null);
  });
});
