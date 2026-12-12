'use strict';

/**
 * proxyServer.journalRecovery.test.js — pins restart recovery of the request
 * journal (`gateway_unfinished_requests.jsonl`):
 *   - an unfinished request from a dead process is closed with one
 *     `interrupted_after_restart` / `process_restart` record;
 *   - completed requests and truncated final lines are left alone;
 *   - a second process start does not append duplicate recovery records.
 *
 * The journal is pointed at a throwaway KHY_DATA_HOME; the gateway is mocked
 * so the suite stays hermetic (same pattern as the HTTP route matrix).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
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

describe('proxyServer request journal restart recovery', () => {
  const originalEnv = { ...process.env };
  let tempHome = null;
  let homedirSpy = null;
  let journalFile = null;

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

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-journal-'));
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(tempHome);
    process.env.HOME = tempHome;
    process.env.KHY_DATA_HOME = path.join(tempHome, '.khy');
    delete process.env.PROXY_AUTH_TOKEN;
    delete process.env.PROXY_AUTH_TOKENS;
    fs.mkdirSync(process.env.KHY_DATA_HOME, { recursive: true });
    journalFile = path.join(process.env.KHY_DATA_HOME, 'gateway_unfinished_requests.jsonl');
  });

  afterEach(() => {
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

  test('closes only unfinished requests, once, and survives a second start', async () => {
    const rows = [
      { requestId: 'req-unfinished', model: 'm1', adapter: 'relay_api', startedAt: 1, emittedChars: 42, completed: false, state: 'progress' },
      { requestId: 'req-done', model: 'm2', adapter: 'relay_api', startedAt: 2, emittedChars: 7, completed: true, state: 'completed', outcome: 'success' },
    ];
    fs.writeFileSync(
      journalFile,
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n{"requestId":"truncated',
      'utf-8'
    );

    const port = await getFreePort();
    let proxy = loadProxy();
    let started = await proxy.start({ host: '127.0.0.1', port });
    await proxy.stop();

    const readRecovered = () =>
      fs
        .readFileSync(journalFile, 'utf-8')
        .split(/\r?\n/)
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        })
        .filter((row) => row.state === 'interrupted_after_restart');

    const firstPass = readRecovered();
    expect(firstPass).toHaveLength(1);
    expect(firstPass[0].requestId).toBe('req-unfinished');
    expect(firstPass[0].outcome).toBe('process_restart');
    expect(firstPass[0].emittedChars).toBe(42);
    expect(firstPass[0].completed).toBe(true);
    expect(firstPass[0].restartRecovery).toMatch(/不可续接/);

    const port2 = await getFreePort();
    proxy = loadProxy();
    started = await proxy.start({ host: '127.0.0.1', port: port2 });
    await proxy.stop();

    expect(readRecovered()).toHaveLength(1);
    expect(started.authToken).toBeTruthy();
  });
});
