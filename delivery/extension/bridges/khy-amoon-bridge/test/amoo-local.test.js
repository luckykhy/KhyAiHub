'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAmooLocal, safeRelativePath, probeModels } = require('../lib/amoo-local');
const { ensureZcodeProvider } = require('../lib/amoo-local-config');

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function tempDir(t, prefix = 'amoon-local-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const artifactDir = path.join(root, 'workspace');
  fs.mkdirSync(stateDir, { recursive: true });
  const remote = new Map();
  const manifest = { files: [] };
  const calls = [];
  const adb = {
    getSerial() { return 'serial-1'; },
    async host(argv) { calls.push(['host', ...argv]); return { exit: 0, stdout: '', stderr: '' }; },
    async shell(command) {
      calls.push(['shell', command]);
      if (command.startsWith('cat ')) {
        return { exit: manifest.files.length ? 0 : 1, stdout: JSON.stringify(manifest), stderr: '' };
      }
      return { exit: 0, stdout: '', stderr: '' };
    },
    async push(local, remotePath) { calls.push(['push', local, remotePath]); return { ok: true }; },
    async pull(remotePath, localPath) {
      calls.push(['pull', remotePath, localPath]);
      const relative = remotePath.replace('/sdcard/bridge-amoobridge/amoo-artifacts/', '');
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, remote.get(relative));
      return { sha256: crypto.createHash('sha256').update(remote.get(relative)).digest('hex') };
    },
  };
  const service = createAmooLocal({
    env: {},
    config: { stateDir },
    localConfig: {
      enabled: true,
      port: 8899,
      intervalMs: 15000,
      maxArtifactBytes: 16 * 1024 * 1024,
      artifactDir,
      remoteRoot: '/sdcard/bridge-amoobridge/amoo-artifacts',
    },
    adb,
    logger: silent,
  });
  const publish = (relative, content) => {
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    manifest.files = [{ path: relative, size: Buffer.byteLength(content), sha256 }];
    remote.set(relative, content);
  };
  return { root, stateDir, artifactDir, manifest, remote, calls, adb, service, publish };
}

test('artifact paths strip cloud prefix and reject traversal', () => {
  assert.equal(safeRelativePath('/root/.openclaw/workspace-main/game/2048.html'), 'game/2048.html');
  assert.equal(safeRelativePath('..\\escape.txt'), '');
  assert.equal(safeRelativePath('/etc/passwd'), '');
  assert.equal(safeRelativePath('C:\\Windows\\system.ini'), '');
});

test('probeModels requires authenticated non-empty model list', async () => {
  const request = (options, callback) => {
    const { EventEmitter } = require('events');
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setEncoding = () => {};
      callback(res);
      process.nextTick(() => {
        res.emit('data', JSON.stringify({ data: [{ id: 'openclaw/default' }] }));
        res.emit('end');
      });
    };
    return req;
  };
  assert.deepEqual(await probeModels({ token: 'test', request }), { ok: true, modelCount: 1 });
});

test('artifact sync creates, updates managed files, and preserves conflicts', async (t) => {
  const f = fixture(t);
  f.publish('game/2048.html', 'one');
  const first = await f.service.syncArtifacts();
  assert.equal(first.ok, true);
  assert.equal(fs.readFileSync(path.join(f.artifactDir, 'game', '2048.html'), 'utf8'), 'one');
  assert.equal((await f.service.syncArtifacts()).skipped, 1);

  f.publish('game/2048.html', 'two');
  await f.service.syncArtifacts();
  assert.equal(fs.readFileSync(path.join(f.artifactDir, 'game', '2048.html'), 'utf8'), 'two');

  fs.writeFileSync(path.join(f.artifactDir, 'conflict.txt'), 'local');
  f.publish('conflict.txt', 'remote');
  const fourth = await f.service.syncArtifacts();
  assert.equal(fourth.conflicts.length, 1);
  assert.equal(fs.readFileSync(path.join(f.artifactDir, 'conflict.txt'), 'utf8'), 'local');
  assert.equal(fs.readFileSync(fourth.conflicts[0].localPath, 'utf8'), 'remote');
});

test('tick restores forward and revives after failed health probe', async (t) => {
  const f = fixture(t);
  let probes = 0;
  const request = (options, callback) => {
    probes += 1;
    const { EventEmitter } = require('events');
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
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
  const service = createAmooLocal({
    env: { KHY_AMOO_API_TOKEN: 'test-token' }, config: { stateDir: f.stateDir },
    localConfig: f.service.config, adb: f.adb, logger: silent, request,
  });
  const result = await service.tick();
  assert.equal(result.ok, true);
  assert.equal(f.calls.filter((row) => row[0] === 'host' && row[1] === 'forward').length, 2);
  assert.equal(f.calls.some((row) => row[0] === 'shell' && row[1].includes('REVIVE')), true);
});

test('provider repair adds 8899 without touching 8787', (t) => {
  const home = tempDir(t, 'amoon-provider-');
  const dir = path.join(home, '.zcode', 'v2');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'provider_config.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerOrder: ['amoo-api'],
      providerConfigRules: { providerRules: [{
        providerId: 'amoo-api', providerName: 'Amoo API',
        config: {
          access: { type: 'api-key', apiKey: 'keep-8787' },
          api: { type: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:8787/v1' },
          personalModelIds: ['openclaw/default'], modelOrder: ['openclaw/default'],
        },
      }] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  }));
  const env = { USERPROFILE: home, KHY_AMOO_API_TOKEN: 'sk-real-token' };
  assert.equal(ensureZcodeProvider({ env }).repaired, true);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const providers = doc.config.providerConfigRules.providerRules;
  assert.equal(providers.find((row) => row.providerId === 'amoo-api').config.api.baseUrl, 'http://127.0.0.1:8787/v1');
  assert.equal(providers.find((row) => row.providerId === 'amoo-api-8899').config.api.baseUrl, 'http://127.0.0.1:8899/v1');
  assert.equal(ensureZcodeProvider({ env }).repaired, false);
});
