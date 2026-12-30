'use strict';

/**
 * proxyServer.listenErrors.test.js — pins the bind error classification:
 *   - EACCES means the OS refused the bind; it is NOT proof the port is taken,
 *     so start() must reject immediately with the explanatory message and must
 *     not retry or bump the port;
 *   - EADDRINUSE is a port conflict, so start() retries on the next port.
 *
 * net.Server.prototype.listen is stubbed for the first call only; everything
 * afterwards runs against a real dynamically probed port (zero hardcoding).
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

describe('proxyServer listen error classification', () => {
  const originalEnv = { ...process.env };
  let tempHome = null;
  let homedirSpy = null;
  let listenSpy = null;

  function loadProxy() {
    jest.resetModules();
    const gatewayMock = {
      _initialized: true,
      isInitialized() {
        return true;
      },
      init: jest.fn(async () => {}),
      generate: jest.fn(async () => ({ success: true, content: 'ok' })),
      listModels: jest.fn(async () => []),
    };
    jest.doMock('../../src/services/gateway/aiGateway', () => gatewayMock);
    jest.doMock('../../src/services/modelTrainingService', () => ({
      recordConversation: jest.fn(() => ({ accepted: true })),
    }));
    jest.doMock('../../src/services/usageHabitService', () => ({
      recordModelUsage: jest.fn(),
      recordInteraction: jest.fn(),
    }));
    return require('../../src/services/gateway/proxyServer');
  }

  function stubFirstListenError(code) {
    const original = net.Server.prototype.listen;
    let calls = 0;
    listenSpy = jest.spyOn(net.Server.prototype, 'listen').mockImplementation(function (...args) {
      calls += 1;
      if (calls === 1) {
        const err = Object.assign(new Error(code), { code, syscall: 'listen' });
        process.nextTick(() => this.emit('error', err));
        return this;
      }
      return original.apply(this, args);
    });
    return () => calls;
  }

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-listen-'));
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(tempHome);
    process.env.HOME = tempHome;
    process.env.KHY_DATA_HOME = path.join(tempHome, '.khy');
    delete process.env.PROXY_AUTH_TOKEN;
    delete process.env.PROXY_AUTH_TOKENS;
  });

  afterEach(() => {
    if (listenSpy) {
      listenSpy.mockRestore();
      listenSpy = null;
    }
    if (homedirSpy) {
      homedirSpy.mockRestore();
      homedirSpy = null;
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) process.env[key] = value;
    if (tempHome && fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test('EACCES rejects immediately with the "not proof of occupancy" diagnostic and never retries', async () => {
    const port = await getFreePort();
    const calls = stubFirstListenError('EACCES');
    const proxy = loadProxy();

    await expect(proxy.start({ host: '127.0.0.1', port })).rejects.toThrow(
      /does not prove the port is occupied/
    );
    expect(calls()).toBe(1);
    expect(proxy.isRunning()).toBe(false);
  });

  test('EADDRINUSE retries on the next port instead of failing', async () => {
    const port = await getFreePort();
    const calls = stubFirstListenError('EADDRINUSE');
    const proxy = loadProxy();

    const started = await proxy.start({ host: '127.0.0.1', port });
    try {
      expect(calls()).toBe(2);
      expect(started.port).not.toBe(port);
      expect(proxy.isRunning()).toBe(true);
    } finally {
      await proxy.stop();
    }
  });
});
