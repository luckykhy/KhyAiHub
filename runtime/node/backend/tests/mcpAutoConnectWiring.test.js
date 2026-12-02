'use strict';
/**
 * MCP auto-connect wiring: the default manager must actually be the MCP client.
 *
 * Bug (RED until F7): `autoConnect.js` sets its default manager to
 * `../../../../agents/index` — the AGENT registry, which has no `loadConfig` /
 * `connectAll`. So `ensureMcpConnected()` with the default (i.e. the two
 * production call sites: the 9090 management server and the tool-loop) never
 * reaches the real MCP client, and configured external MCP servers are silently
 * never connected.
 *
 * This test mocks the MCP client module and drives `ensureMcpConnected()` with
 * its DEFAULT manager, then asserts the client's `connectAll` is actually
 * invoked. Today the default points elsewhere, so the mock is never called.
 *
 * 2026-11-22 (T-036①): jest 方言(jest.mock/beforeEach/expect)迁 node:test 原生写法。
 * 原 jest.mock('../src/services/domain/messaging/mcp/index', factory) 由「require
 * autoConnect 前往 require.cache 注入假 manager」等价替代——autoConnect.js:34 顶层
 * require('./index') 解析路径相同 → 命中同一 cache key;beforeEach 的缓存重置改为
 * 逐用例删除 autoConnect 自身的 cache 条目再重 require。
 */

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// HOME 钉临时目录(require 前,MCP 单元测试惯例;假 manager 本身零 IO)。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mcp-autowire-'));
process.env.HOME = TMP;

// ── Fake MCP client module(require.cache 注入,替代 jest.mock)─────────────────
const indexPath = require.resolve('../src/services/domain/messaging/mcp/index');
const autoConnectPath = require.resolve('../src/services/domain/messaging/mcp/autoConnect');
const connectAllCalls = [];
const fakeIndex = {
  loadConfig(projectDir) {
    return { mcpServers: { srv: { command: 'node', args: ['x'] } } };
  },
  async connectAll(projectDir, onProgress) {
    connectAllCalls.push({ projectDir, onProgress });
    return { connected: ['srv'], failed: [] };
  },
};
require.cache[indexPath] = {
  id: indexPath,
  filename: indexPath,
  loaded: true,
  exports: fakeIndex,
};

let autoConnect;

beforeEach(() => {
  connectAllCalls.length = 0;
  delete require.cache[autoConnectPath];
  autoConnect = require('../src/services/domain/messaging/mcp/autoConnect');
});

test.after(() => {
  delete require.cache[autoConnectPath];
  delete require.cache[indexPath];
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
});

describe('MCP auto-connect default-manager wiring', () => {
  test('ensureMcpConnected() with the default manager dispatches to the MCP client connectAll', async () => {
    const result = await autoConnect.ensureMcpConnected({
      env: { ...process.env, KHY_MCP_AUTOCONNECT: 'true' },
      projectDir: 'C:\\proj',
      state: { started: false },
    });

    // The real MCP client must have been invoked (not the agent registry).
    assert.strictEqual(connectAllCalls.length, 1);
    assert.strictEqual(connectAllCalls[0].projectDir, 'C:\\proj');
    assert.deepEqual(result.connected, ['srv']);
    assert.strictEqual(result.skipped, undefined);
  });

  test('the default manager is capable (exposes loadConfig + connectAll)', () => {
    // Reach the default manager through the public surface: when a config has
    // servers, ensureMcpConnected must NOT report a "no-servers"/"unsupported"
    // skip — those are exactly what the mis-pointed default produces.
    const result = autoConnect.ensureMcpConnected({
      env: { ...process.env, KHY_MCP_AUTOCONNECT: 'true' },
      state: { started: false },
    });
    // await it (the function is async)
    return result.then((r) => {
      assert.strictEqual(r.skipped, undefined);
      assert.strictEqual(Array.isArray(r.connected), true);
    });
  });

  test('gate off still yields legacy no-connect (regression pin)', async () => {
    const result = await autoConnect.ensureMcpConnected({
      env: { KHY_MCP_AUTOCONNECT: 'false' },
      state: { started: false },
    });
    assert.strictEqual(result.skipped, 'disabled');
    assert.strictEqual(connectAllCalls.length, 0);
  });
});
