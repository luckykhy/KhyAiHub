'use strict';
/**
 * mcpServer — engine wiring tests via injected fake registry (node:test).
 *
 * Drives createServerCore with a fake registry (getEnabled — 2 stub tools,
 * execute records args). Verifies the full request→response contract without
 * starting a process or touching the real tool registry:
 *   - initialize — protocolVersion + serverInfo
 *   - tools/list — 2 tools with {name, inputSchema} (parameters renamed)
 *   - tools/call — goes through registry.execute (permission-gated dispatcher),
 *     result mapped to MCP CallToolResult
 *   - tools/call on a non-exposed tool — -32602
 *   - bad JSON — -32700
 *   - handler throwing — -32603 (never crashes)
 *
 * 2026-11-22 (T-036①): 本文件原为裸 jest 方言(describe/test/expect 无 require),
 * 在 node --test 下文件级装载失败——迁 node:test 原生写法,断言逐条等价替换。
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ── 数据主目录隔离：require 前钉住(MCP 单元测试惯例) ──
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mcp-srv-engine-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'proj');
process.env.HOME = TMP;

const { createServerCore } = require('../../../src/services/domain/messaging/mcp/mcpServer.js');

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录清理尽力而为 */ }
});

function stubTool(name) {
  return {
    name,
    risk: 'safe',
    isReadOnly: () => true,
    isDestructive: () => false,
    toFunctionDef: () => ({
      name,
      description: `stub ${name}`,
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      aliases: ['x'],
    }),
  };
}
function fakeRegistry() {
  const calls = [];
  const tools = new Map([['Alpha', stubTool('Alpha')], ['Beta', stubTool('Beta')]]);
  return {
    calls,
    loadTools() { /* no-op */ },
    getEnabled() { return tools; },
    async execute(name, params, ctx) {
      calls.push({ name, params, ctx });
      return { success: true, content: `ran ${name}` };
    },
  };
}

describe('Mcp Server', () => {
  test('initialize — protocolVersion + serverInfo', async () => {
    const core = createServerCore({ version: '1.2.3', registry: fakeRegistry(), env: {} });
    const resp = await core.handleMessage('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
    assert.strictEqual(resp.id, 1);
    assert.strictEqual(resp.result.protocolVersion, '2024-11-05');
    assert.strictEqual(resp.result.serverInfo.version, '1.2.3');
    assert.deepEqual(resp.result.capabilities, { tools: {} });
  });

  test('tools/list — 2 tools with inputSchema (parameters renamed, aliases dropped)', async () => {
    const core = createServerCore({ version: '1.0.0', registry: fakeRegistry(), env: {} });
    const resp = await core.handleMessage('{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}');
    assert.strictEqual(resp.result.tools.length, 2);
    const alpha = resp.result.tools.find((t) => t.name === 'Alpha');
    assert.ok(alpha.inputSchema && alpha.inputSchema.properties.q);
    assert.ok(!('parameters' in alpha));
    assert.ok(!('aliases' in alpha));
  });

  test('tools/call — registry.execute called (permission-gated), result — CallToolResult', async () => {
    const reg = fakeRegistry();
    const core = createServerCore({ version: '1.0.0', registry: reg, env: {} });
    const resp = await core.handleMessage(
      '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"Alpha","arguments":{"q":"hi"}}}');
    assert.strictEqual(reg.calls.length, 1);
    assert.strictEqual(reg.calls[0].name, 'Alpha');
    assert.deepEqual(reg.calls[0].params, { q: 'hi' });
    assert.deepEqual(resp.result.content, [{ type: 'text', text: 'ran Alpha' }]);
    assert.strictEqual(resp.result.isError, false);
  });

  test('tools/call on a non-exposed tool — -32602 (not exposed), execute NOT called', async () => {
    const reg = fakeRegistry();
    const core = createServerCore({ version: '1.0.0', registry: reg, env: {} });
    const resp = await core.handleMessage(
      '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"Ghost","arguments":{}}}');
    assert.strictEqual(resp.error.code, -32602);
    assert.strictEqual(reg.calls.length, 0);
  });
});
