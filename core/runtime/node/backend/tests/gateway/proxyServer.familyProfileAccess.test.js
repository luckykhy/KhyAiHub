'use strict';

/**
 * Family-profile authorization at the authenticated proxy boundary.
 *
 * Primary/PROXY_AUTH_TOKENS callers are trusted internal channels. Managed
 * tokens must carry an explicit profileIds binding, or inherit one from their
 * customer; familyIds is accepted only when the unlocked local vault proves
 * that the requested profile belongs to that family.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function postJson(port, token, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...extraHeaders,
        },
        timeout: 3000,
      },
      (response) => {
        let raw = '';
        response.on('data', (chunk) => {
          raw += String(chunk);
        });
        response.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            /* keep raw for diagnostics */
          }
          resolve({ statusCode: response.statusCode, json, raw });
        });
      }
    );
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('request timeout')));
    request.end(payload);
  });
}

describe('proxyServer family profile authorization', () => {
  const originalEnv = { ...process.env };
  let tempHome;
  let homedirSpy;
  let proxy;
  let started;
  let gatewayMock;
  let vaultRuntime;

  beforeEach(() => {
    jest.resetModules();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-proxy-family-access-'));
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(tempHome);
    process.env.HOME = tempHome;
    process.env.KHY_DATA_HOME = path.join(tempHome, '.khy');
    process.env.PROXY_AUTH_TOKEN = 'khy-primary';
    delete process.env.PROXY_AUTH_TOKENS;
    delete process.env.KHY_QUOTA_FAIL_OPEN;

    gatewayMock = {
      _initialized: true,
      isInitialized() {
        return this._initialized;
      },
      init: jest.fn(async () => {}),
      generate: jest.fn(async () => ({ success: true, content: 'ok' })),
      listModels: jest.fn(async () => []),
    };
    vaultRuntime = {
      familyId: 'fam-1',
      getProfile: jest.fn((profileId) => (profileId === 'p1' ? { profileId: 'p1' } : null)),
    };
    jest.doMock('../../src/services/gateway/aiGateway', () => gatewayMock);
    jest.doMock('../../src/services/familyVaultRuntime', () => ({
      getDefaultRuntime: () => vaultRuntime,
    }));
    jest.doMock('../../src/services/modelTrainingService', () => ({
      recordConversation: jest.fn(() => ({ accepted: true })),
    }));
    jest.doMock('../../src/services/usageHabitService', () => ({
      recordModelUsage: jest.fn(),
      recordInteraction: jest.fn(),
    }));
    proxy = require('../../src/services/gateway/proxyServer');
  });

  afterEach(async () => {
    if (proxy && typeof proxy.stop === 'function') {
      try {
        await proxy.stop();
      } catch {
        /* ignore */
      }
    }
    if (homedirSpy) {
      homedirSpy.mockRestore();
      homedirSpy = null;
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      process.env[key] = value;
    }
    if (tempHome && fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    proxy = null;
    started = null;
  });

  async function start() {
    const port = await getFreePort();
    started = await proxy.start({ host: '127.0.0.1', port });
    return started.port;
  }

  function writeCustomer({ profileIds = [], familyIds = [], tokenIds = [] } = {}) {
    fs.writeFileSync(
      path.join(process.env.KHY_DATA_HOME, 'ai_gateway_customers.json'),
      JSON.stringify({
        version: 1,
        customers: [
          {
            id: 'cus_family',
            name: 'Family customer',
            enabled: true,
            tokenIds,
            profileIds,
            familyIds,
            quota: {},
          },
        ],
      }),
      'utf8'
    );
  }

  const chatBody = {
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hello' }],
  };

  test('primary token keeps the trusted internal profile path', async () => {
    const port = await start();
    const response = await postJson(port, 'khy-primary', chatBody, {
      'x-khy-profile-id': 'p1',
    });
    expect(response.statusCode).toBe(200);
    expect(gatewayMock.generate).toHaveBeenCalledTimes(1);
  });

  test('managed token inherits an explicit customer profileIds binding', async () => {
    const token = proxy.createManagedToken({ label: 'customer token' });
    writeCustomer({ tokenIds: [token.id], profileIds: ['p1'] });
    const port = await start();

    const allowed = await postJson(port, token.token, chatBody, {
      'x-khy-profile-id': 'p1',
    });
    expect(allowed.statusCode).toBe(200);
    expect(gatewayMock.generate).toHaveBeenCalledTimes(1);

    gatewayMock.generate.mockClear();
    const denied = await postJson(port, token.token, chatBody, {
      'x-khy-profile-id': 'p2',
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json.error.message).toContain('not bound');
    expect(gatewayMock.generate).not.toHaveBeenCalled();
  });

  test('managed token without any profile binding fails closed', async () => {
    const token = proxy.createManagedToken({ label: 'unbound token' });
    writeCustomer({ tokenIds: [token.id] });
    const port = await start();

    const response = await postJson(port, token.token, chatBody, {
      'x-khy-profile-id': 'p1',
    });
    expect(response.statusCode).toBe(403);
    expect(gatewayMock.generate).not.toHaveBeenCalled();
  });

  test('token-level profileIds narrows the customer list instead of unioning it', async () => {
    const bound = proxy.createManagedToken({ label: 'bound', profileIds: ['p1'] });
    const inheriting = proxy.createManagedToken({ label: 'inheriting' });
    writeCustomer({ tokenIds: [bound.id, inheriting.id], profileIds: ['p1', 'p2'] });
    const port = await start();

    const allowed = await postJson(port, bound.token, chatBody, {
      'x-khy-profile-id': 'p1',
    });
    expect(allowed.statusCode).toBe(200);

    gatewayMock.generate.mockClear();
    const denied = await postJson(port, bound.token, chatBody, {
      'x-khy-profile-id': 'p2',
    });
    expect(denied.statusCode).toBe(403);
    expect(gatewayMock.generate).not.toHaveBeenCalled();

    const inherited = await postJson(port, inheriting.token, chatBody, {
      'x-khy-profile-id': 'p2',
    });
    expect(inherited.statusCode).toBe(200);
  });

  test('token-level familyIds narrows the customer list independently', async () => {
    const token = proxy.createManagedToken({ label: 'family-scoped', familyIds: ['fam-1'] });
    writeCustomer({ tokenIds: [token.id], familyIds: ['fam-1', 'fam-2'] });
    const port = await start();

    vaultRuntime.familyId = 'fam-1';
    const allowed = await postJson(port, token.token, chatBody, {
      'x-khy-profile-id': 'p1',
    });
    expect(allowed.statusCode).toBe(200);

    gatewayMock.generate.mockClear();
    vaultRuntime.familyId = 'fam-2';
    const denied = await postJson(port, token.token, chatBody, {
      'x-khy-profile-id': 'p1',
    });
    expect(denied.statusCode).toBe(403);
    expect(gatewayMock.generate).not.toHaveBeenCalled();
  });

  test('familyIds binding requires vault proof and ignores caller-supplied familyId', async () => {
    const token = proxy.createManagedToken({ label: 'family token' });
    writeCustomer({ tokenIds: [token.id], familyIds: ['fam-1'] });
    const port = await start();

    const allowed = await postJson(port, token.token, chatBody, {
      'x-khy-profile-id': 'p1',
      'x-khy-family-id': 'caller-cannot-forge-this',
    });
    expect(allowed.statusCode).toBe(200);
    expect(vaultRuntime.getProfile).toHaveBeenCalledWith('p1');
    expect(gatewayMock.generate.mock.calls[0][1].familyId).toBe('fam-1');

    gatewayMock.generate.mockClear();
    const denied = await postJson(port, token.token, chatBody, {
      'x-khy-profile-id': 'p2',
      'x-khy-family-id': 'fam-1',
    });
    expect(denied.statusCode).toBe(403);
    expect(gatewayMock.generate).not.toHaveBeenCalled();
  });

  test('body.profileId is authorized by the same gate as the header', async () => {
    const token = proxy.createManagedToken({ label: 'body token', profileIds: ['p1'] });
    writeCustomer({ tokenIds: [token.id] });
    const port = await start();

    const allowed = await postJson(port, token.token, {
      ...chatBody,
      profileId: 'p1',
    });
    expect(allowed.statusCode).toBe(200);

    gatewayMock.generate.mockClear();
    const denied = await postJson(port, token.token, {
      ...chatBody,
      profileId: 'p2',
    });
    expect(denied.statusCode).toBe(403);
    expect(gatewayMock.generate).not.toHaveBeenCalled();
  });

  test('a family budget rejection is returned as HTTP 429', async () => {
    gatewayMock.generate.mockResolvedValue({
      success: false,
      error: 'Family profile budget exceeded',
      errorType: 'family_budget_exceeded',
      status: 429,
    });
    const port = await start();

    const response = await postJson(port, 'khy-primary', chatBody, {
      'x-khy-profile-id': 'p1',
    });
    expect(response.statusCode).toBe(429);
    expect(response.json.error.type).toBe('family_budget_exceeded');
  });
});
