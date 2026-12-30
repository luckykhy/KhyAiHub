'use strict';

/**
 * Tests for mcp/oauthTokenStore.js — multi-backend OAuth token storage.
 *
 * 2026-11-22 (T-036①): jest 方言(jest.mock/jest.fn/expect)迁 node:test 原生写法。
 * 原 jest.mock('../src/utils/logger') 由「require 后对单例 logger 打桩、test.after
 * 还原」等价替代——oauthTokenStore.js:28 顶层拿到的是同一单例,调用点属性访问发生在
 * 运行时,打桩生效;winston 的文件 transport 则由 KHY_DATA_HOME 钉进临时目录兜住。
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ── 数据主目录隔离：require 前钉住(MCP 单元测试惯例;logger 的 LOG_DIR 随之入临时目录) ──
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mcp-tokenstore-'));
const savedEnv = {
  KHY_DATA_HOME: process.env.KHY_DATA_HOME,
  KHY_PROJECT_DATA_HOME: process.env.KHY_PROJECT_DATA_HOME,
  HOME: process.env.HOME,
};
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'proj');
process.env.HOME = TMP;

// Logger stub:静音 winston 的控制台 echo 与文件落盘(内存后端用例本不该有日志,静音即断言)。
const log = require('../src/utils/logger');
const _origLog = {};
for (const m of ['info', 'debug', 'warn', 'error']) {
  _origLog[m] = log[m];
  log[m] = () => {};
}

const { McpOAuthTokenStore, getTokenStore } = require('../src/services/domain/messaging/mcp/oauthTokenStore');

test.after(() => {
  for (const m of ['info', 'debug', 'warn', 'error']) {
    log[m] = _origLog[m];
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
});

describe('McpOAuthTokenStore', () => {
  // ── Constructor ──

  describe('constructor', () => {
    test('defaults to "file" backend when no options given', () => {
      const store = new McpOAuthTokenStore();
      assert.strictEqual(store._backend, 'file');
    });

    test('accepts "memory" backend', () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      assert.strictEqual(store._backend, 'memory');
    });

    test('accepts "keychain" backend', () => {
      const store = new McpOAuthTokenStore({ backend: 'keychain' });
      assert.strictEqual(store._backend, 'keychain');
    });

    test('initializes an empty memoryStore map', () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      assert.ok(store._memoryStore instanceof Map);
      assert.strictEqual(store._memoryStore.size, 0);
    });
  });

  // ── store() + getToken() round-trip with memory backend ──

  describe('store() + getToken() round-trip (memory)', () => {
    test('stores and retrieves an access token', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      await store.store('srv-1', {
        accessToken: 'tok_abc123',
        tokenType: 'Bearer',
      });

      const token = await store.getToken('srv-1');
      assert.strictEqual(token, 'tok_abc123');
      store.destroy();
    });

    test('returns null for an unknown server', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      const token = await store.getToken('nonexistent');
      assert.strictEqual(token, null);
      store.destroy();
    });
  });

  // ── getEntry() ──

  describe('getEntry()', () => {
    test('returns the full entry object with all fields', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      const now = Date.now();
      await store.store('srv-2', {
        accessToken: 'tok_full',
        refreshToken: 'ref_full',
        expiresAt: now + 3600_000,
        tokenType: 'Bearer',
        scope: 'read write',
      });

      const entry = await store.getEntry('srv-2');
      assert.notStrictEqual(entry, undefined);
      assert.strictEqual(entry.accessToken, 'tok_full');
      assert.strictEqual(entry.refreshToken, 'ref_full');
      assert.strictEqual(entry.tokenType, 'Bearer');
      assert.strictEqual(entry.scope, 'read write');
      assert.ok(entry.storedAt > 0);
      store.destroy();
    });
  });

  // ── listServers() ──

  describe('listServers()', () => {
    test('returns stored server IDs', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      await store.store('alpha', { accessToken: 'a' });
      await store.store('beta', { accessToken: 'b' });
      await store.store('gamma', { accessToken: 'c' });

      const servers = await store.listServers();
      for (const id of ['alpha', 'beta', 'gamma']) {
        assert.ok(servers.includes(id), `expected ${id} in ${JSON.stringify(servers)}`);
      }
      assert.strictEqual(servers.length, 3);
      store.destroy();
    });

    test('returns empty array when nothing stored', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      const servers = await store.listServers();
      assert.deepEqual(servers, []);
      store.destroy();
    });
  });

  // ── revoke() ──

  describe('revoke()', () => {
    test('removes the token from memory store', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      await store.store('srv-del', { accessToken: 'tok_remove' });

      assert.strictEqual(await store.getToken('srv-del'), 'tok_remove');
      await store.revoke('srv-del');
      assert.strictEqual(await store.getToken('srv-del'), null);

      const servers = await store.listServers();
      assert.ok(!servers.includes('srv-del'));
      store.destroy();
    });
  });

  // ── getStatus() ──

  describe('getStatus()', () => {
    test('returns correct status for a valid (non-expired) token', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      const futureTs = Date.now() + 3600_000;
      await store.store('status-valid', {
        accessToken: 'tok_status',
        expiresAt: futureTs,
        tokenType: 'Bearer',
      });

      const status = await store.getStatus();
      assert.strictEqual(status.length, 1);
      assert.strictEqual(status[0].serverId, 'status-valid');
      assert.strictEqual(status[0].hasToken, true);
      assert.strictEqual(status[0].expired, false);
      assert.strictEqual(status[0].tokenType, 'Bearer');
      store.destroy();
    });

    test('reports expired=true for a token with past expiresAt', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      const pastTs = Date.now() - 60_000;
      await store.store('status-expired', {
        accessToken: 'tok_old',
        expiresAt: pastTs,
      });

      const status = await store.getStatus();
      const entry = status.find((s) => s.serverId === 'status-expired');
      assert.notStrictEqual(entry, undefined);
      assert.strictEqual(entry.expired, true);
      store.destroy();
    });
  });

  // ── Token expiry detection ──

  describe('token expiry detection', () => {
    test('getToken returns stale token when expired and no refresh/config', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      // Store a token that is already expired (past the refresh buffer)
      await store.store('srv-expired', {
        accessToken: 'tok_expired',
        expiresAt: Date.now() - 600_000, // 10 min ago
      });

      // Since there is no refreshToken/oauthConfig, it should return the stale token
      const token = await store.getToken('srv-expired');
      assert.strictEqual(token, 'tok_expired');
      store.destroy();
    });
  });

  // ── startAuthCodeFlow() ──

  describe('startAuthCodeFlow()', () => {
    test('returns authUrl, state, and codeVerifier with valid PKCE', () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });
      const redirectHost = 'localhost';
      const redirectPort = 9999;
      const result = store.startAuthCodeFlow('srv-oauth', {
        authorizationEndpoint: 'https://auth.example.com/authorize',
        tokenEndpoint: 'https://auth.example.com/token',
        clientId: 'client-123',
        redirectUri: `http://${redirectHost}:${redirectPort}/callback`,
        scope: 'openid profile',
      });

      assert.ok('authUrl' in result);
      assert.ok('state' in result);
      assert.ok('codeVerifier' in result);

      // state should be a 32-char hex string
      assert.match(result.state, /^[0-9a-f]{32}$/);

      // codeVerifier is base64url from 32 random bytes
      assert.ok(result.codeVerifier.length >= 32);

      // authUrl should contain key OAuth params
      assert.ok(result.authUrl.includes('response_type=code'));
      assert.ok(result.authUrl.includes('client_id=client-123'));
      assert.ok(result.authUrl.includes('code_challenge_method=S256'));
      assert.ok(result.authUrl.includes('scope=openid+profile'));
      store.destroy();
    });
  });

  // ── destroy() ──

  describe('destroy()', () => {
    test('clears all refresh timers', async () => {
      const store = new McpOAuthTokenStore({ backend: 'memory' });

      // Store tokens with future expiry and refresh tokens to trigger timer scheduling
      await store.store('timer-1', {
        accessToken: 'a',
        refreshToken: 'r1',
        expiresAt: Date.now() + 3600_000,
      });
      await store.store('timer-2', {
        accessToken: 'b',
        refreshToken: 'r2',
        expiresAt: Date.now() + 7200_000,
      });

      assert.strictEqual(store._refreshTimers.size, 2);

      store.destroy();
      assert.strictEqual(store._refreshTimers.size, 0);
    });
  });

  // ── getTokenStore() singleton ──

  describe('getTokenStore()', () => {
    test('returns the same instance on repeated calls', () => {
      // Note: the singleton is module-level so these tests share it.
      // We access it via the named export.
      const s1 = getTokenStore({ backend: 'memory' });
      const s2 = getTokenStore({ backend: 'file' }); // options ignored on second call
      assert.strictEqual(s1, s2);
      s1.destroy();
    });
  });
});
