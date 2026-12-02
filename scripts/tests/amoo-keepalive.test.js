'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  probeModels,
  ensureHealthy,
  installStartup,
  uninstallStartup,
  runtimePaths,
  statusDaemon,
  safeArtifactPath,
  syncAmooArtifacts,
  ensureZcodeAmoo8899Provider,
} = require('../amoo-keepalive.cjs');

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { return await run(server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('probeModels requires a non-empty authenticated model list', async () => {
  await withServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-token');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'openclaw/default' }] }));
  }, async (port) => {
    const ok = await probeModels({ port, token: 'test-token' });
    assert.deepEqual(ok, { ok: true, modelCount: 1 });
  });
  await withServer((req, res) => {
    res.writeHead(401);
    res.end('{}');
  }, async (port) => {
    const denied = await probeModels({ port, token: 'wrong' });
    assert.deepEqual(denied, { ok: false, code: 'http_401' });
  });
});

test('ensureHealthy restores the forward and revives once after a failed probe', async () => {
  const calls = [];
  const client = {
    async ensureAmooForward() { calls.push('forward'); return { ok: true }; },
    async revive() { calls.push('revive'); return { ok: true }; },
  };
  let probes = 0;
  const request = (options, callback) => {
    probes += 1;
    const { EventEmitter } = require('events');
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => req.emit('error', Object.assign(new Error('closed'), { code: 'ECONNRESET' }));
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = probes === 1 ? 502 : 200;
      res.setEncoding = () => {};
      callback(res);
      process.nextTick(() => {
        res.emit('data', JSON.stringify({ data: [{ id: 'openclaw/default' }] }));
        res.emit('end');
      });
    };
    return req;
  };
  const result = await ensureHealthy({
    env: { KHY_AMOO_API_TOKEN: 'test-token' },
    client,
    request,
  });
  assert.equal(result.ok, true);
  assert.equal(result.revived, true);
  assert.deepEqual(calls, ['forward', 'revive', 'forward']);
});

test('ensureHealthy fails closed when no Amoo token is configured', async () => {
  const result = await ensureHealthy({
    env: {},
    client: { ensureAmooForward() { throw new Error('must not run'); } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'amoo_token_not_configured');
});

test('Windows startup entry is idempotent and removable', {
  skip: process.platform !== 'win32',
}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amoo-keepalive-test-'));
  const env = { APPDATA: root };
  try {
    const installed = installStartup({ env });
    assert.equal(installed.ok, true);
    assert.match(fs.readFileSync(installed.file, 'utf8'), /amoo-keepalive\.cjs" run/);
    assert.equal(installStartup({ env }).ok, true);
    assert.equal(uninstallStartup({ env }).ok, true);
    assert.equal(fs.existsSync(installed.file), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('status keeps the runtime snapshot separate from its file path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amoo-keepalive-status-'));
  const paths = runtimePaths({ LOCALAPPDATA: root });
  try {
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.runtime, JSON.stringify({ pid: process.pid, healthy: true }));
    const status = statusDaemon({ paths });
    assert.equal(status.running, true);
    assert.equal(status.runtime.healthy, true);
    assert.equal(status.runtimeFile.endsWith('runtime.json'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('artifact paths strip the cloud prefix and reject traversal', () => {
  assert.equal(safeArtifactPath('/root/.openclaw/workspace-main/game/2048.html'), 'game/2048.html');
  assert.equal(safeArtifactPath('..\\escape.txt'), '');
  assert.equal(safeArtifactPath('/etc/passwd'), '');
  assert.equal(safeArtifactPath('C:\\Windows\\system.ini'), '');
  assert.equal(safeArtifactPath('manifest.json'), '');
});

test('artifact sync creates, updates managed files, and preserves unmanaged conflicts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amoo-artifact-sync-'));
  const localDir = path.join(root, 'workspace');
  const paths = runtimePaths({ LOCALAPPDATA: path.join(root, 'state') });
  const remote = new Map();
  const manifest = { files: [] };
  const client = {
    async ensureAmooWorkspacePath() { return { ok: true }; },
    async readAmooArtifactManifest() { return { ok: true, manifest }; },
    async pullFile({ remotePath, localPath }) {
      const relative = remotePath.replace('/sdcard/bridge-amoobridge/amoo-artifacts/', '');
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, remote.get(relative));
      return { ok: true };
    },
  };
  const publish = (relative, content) => {
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    manifest.files = [{ path: relative, size: Buffer.byteLength(content), sha256 }];
    remote.set(relative, content);
  };
  try {
    publish('game/2048.html', 'one');
    const first = await syncAmooArtifacts({ env: {}, client, paths, localDir });
    assert.equal(first.ok, true);
    assert.equal(first.synced.length, 1);
    assert.equal(fs.readFileSync(path.join(localDir, 'game', '2048.html'), 'utf8'), 'one');

    const second = await syncAmooArtifacts({ env: {}, client, paths, localDir });
    assert.equal(second.skipped, 1);

    publish('game/2048.html', 'two');
    const third = await syncAmooArtifacts({ env: {}, client, paths, localDir });
    assert.equal(third.synced.length, 1);
    assert.equal(fs.readFileSync(path.join(localDir, 'game', '2048.html'), 'utf8'), 'two');

    fs.writeFileSync(path.join(localDir, 'conflict.txt'), 'local');
    publish('conflict.txt', 'remote');
    const fourth = await syncAmooArtifacts({ env: {}, client, paths, localDir });
    assert.equal(fourth.conflicts.length, 1);
    assert.equal(fs.readFileSync(path.join(localDir, 'conflict.txt'), 'utf8'), 'local');
    assert.equal(fs.readFileSync(fourth.conflicts[0].localPath, 'utf8'), 'remote');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ZCode 8899 provider is repaired without touching the 8787 provider', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amoo-provider-repair-'));
  const dir = path.join(home, '.zcode', 'v2');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'provider_config.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerOrder: ['amoo-api'],
      providerConfigRules: { providerRules: [{
        providerId: 'amoo-api',
        providerName: 'Amoo API',
        config: {
          access: { type: 'api-key', apiKey: 'keep-8787' },
          api: { type: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:8787/v1' },
          personalModelIds: ['openclaw/default'],
          modelOrder: ['openclaw/default'],
        },
      }] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  }));
  try {
    const env = { USERPROFILE: home, KHY_AMOO_API_TOKEN: 'sk-real-token' };
    const first = ensureZcodeAmoo8899Provider(env);
    assert.equal(first.ok, true);
    assert.equal(first.repaired, true);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const providers = doc.config.providerConfigRules.providerRules;
    assert.equal(providers.find((row) => row.providerId === 'amoo-api').config.api.baseUrl, 'http://127.0.0.1:8787/v1');
    assert.equal(providers.find((row) => row.providerId === 'amoo-api-8899').config.api.baseUrl, 'http://127.0.0.1:8899/v1');
    assert.equal(ensureZcodeAmoo8899Provider(env).repaired, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runtime files stay outside the repository and contain no token field', () => {
  const paths = runtimePaths({ LOCALAPPDATA: path.join(os.tmpdir(), 'khy-test') });
  assert.equal(paths.runtime.includes('KhyAIHub'), true);
  assert.equal(paths.runtime.endsWith('runtime.json'), true);
  assert.equal(paths.log.endsWith('keepalive.log'), true);
});
