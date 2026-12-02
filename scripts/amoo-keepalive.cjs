'use strict';

/**
 * Always-on supervisor for the APK's Amoo OpenAI endpoint.
 *
 * The APK owns 127.0.0.1:8899; this process only keeps the host adb forward
 * alive and verifies the authenticated /v1/models endpoint. It never logs the
 * token, prompts, replies, certificates, or private keys.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { createPhoneBridgeClient } = require('../runtime/node/backend/src/services/domain/network/phone/phoneBridgeClient');
const { resolveAmooApiToken } = require('../runtime/node/backend/src/services/domain/network/phone/amooTokenSource');
const { upsertAmooProvider } = require('../runtime/node/backend/src/services/domain/network/phone/zcodeAmooProvider');

const DEFAULT_PORT = 8899;
const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULT_PORT}/v1`;
const DEFAULT_INTERVAL_MS = 15_000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

function runtimePaths(env = process.env) {
  const base = env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, 'KhyAIHub', 'amoo-keepalive')
    : path.join(os.homedir(), '.khyaihub', 'amoo-keepalive');
  return {
    dir: base,
    runtime: path.join(base, 'runtime.json'),
    log: path.join(base, 'keepalive.log'),
  };
}

function startupPath(env = process.env) {
  const appData = env.APPDATA || (env.USERPROFILE && path.join(env.USERPROFILE, 'AppData', 'Roaming'));
  if (!appData) return '';
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'khy-amoo-keepalive.cmd');
}

function ensureZcodeAmoo8899Provider(env = process.env) {
  const home = String(env.USERPROFILE || env.HOME || '').trim();
  if (!home) return { ok: true, repaired: false, code: 'zcode_home_unavailable' };
  const file = path.join(home, '.zcode', 'v2', 'provider_config.json');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return { ok: true, repaired: false, code: 'zcode_provider_config_unavailable' }; }
  const config = doc && doc.config;
  if (!config || !Array.isArray(config.providerConfigRules && config.providerConfigRules.providerRules)) {
    return { ok: true, repaired: false, code: 'zcode_provider_schema_unavailable' };
  }
  const rules = config.providerConfigRules.providerRules;
  const existing = rules.find((rule) => rule && rule.providerId === 'amoo-api-8899');
  const expectedToken = String(env.KHY_AMOO_API_TOKEN || 'sk-real-token').trim();
  const modelRules = config.modelConfigRules && Array.isArray(config.modelConfigRules.providerModelRules)
    ? config.modelConfigRules.providerModelRules : [];
  const expectedModels = existing && existing.config && Array.isArray(existing.config.personalModelIds)
    && existing.config.personalModelIds.length
    ? existing.config.personalModelIds
    : ['openclaw/default', 'openclaw/main', 'openclaw/proactive', 'openclaw/task-bot'];
  const valid = existing
    && existing.config && existing.config.api && existing.config.api.baseUrl === DEFAULT_BASE_URL
    && existing.config.access && existing.config.access.apiKey === expectedToken
    && expectedModels.every((modelId) => modelRules.some((rule) => (
      rule && rule.providerId === 'amoo-api-8899' && rule.modelId === modelId
      && rule.config && rule.config.properties && rule.config.properties.supportsToolCall === true
    )));
  if (valid) return { ok: true, repaired: false, providerId: 'amoo-api-8899' };
  const result = upsertAmooProvider(env, {
    token: expectedToken,
    providerId: 'amoo-api-8899',
    providerName: 'Amoo API 8899',
    baseUrl: DEFAULT_BASE_URL,
    models: expectedModels,
  });
  return result.ok
    ? { ok: true, repaired: true, providerId: result.providerId, backup: result.backup }
    : { ok: false, repaired: false, code: result.code || 'zcode_provider_repair_failed' };
}

function processAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

function readRuntime(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function appendLog(file, message) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
      fs.renameSync(file, `${file}.old`);
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch {
    // Logging must never take down the supervisor.
  }
}

function errorCode(error) {
  const code = error && error.code;
  return typeof code === 'string' && /^[a-z0-9_:-]+$/i.test(code) ? code : 'keepalive_error';
}

function safeArtifactPath(input) {
  let value = String(input || '').trim().replace(/\\/g, '/');
  const prefix = '/root/.openclaw/workspace-main/';
  if (value.startsWith(prefix)) value = value.slice(prefix.length);
  if (!value || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.includes('\0')
      || value.length > 240 || value === 'manifest.json') return '';
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return '';
  return parts.join('/');
}

function readArtifactState(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && value.files && typeof value.files === 'object' ? value.files : {};
  } catch {
    return {};
  }
}

function writeArtifactState(file, files) {
  writeAtomic(file, { version: 1, updatedAt: new Date().toISOString(), files });
}

function fileSha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function conflictPath(target) {
  const ext = path.extname(target);
  const base = ext ? target.slice(0, -ext.length) : target;
  return `${base}.amoo-${Date.now()}${ext}`;
}

async function syncAmooArtifacts(options = {}) {
  const env = options.env || process.env;
  const client = options.client || createPhoneBridgeClient({ env });
  const paths = options.paths || runtimePaths(env);
  const localDir = path.resolve(String(options.localDir || env.KHY_AMOO_ARTIFACT_DIR
    || path.join(os.homedir(), 'Downloads', 'Amoo')));
  const workspace = await client.ensureAmooWorkspacePath(localDir);
  if (!workspace.ok) return { ok: false, code: workspace.code || 'amoo_workspace_push_failed' };
  const result = await client.readAmooArtifactManifest();
  if (!result.ok) return { ok: false, code: result.code || 'amoo_artifact_manifest_failed' };
  if (!result.manifest) return { ok: true, synced: [], conflicts: [], skipped: 0, localDir };

  fs.mkdirSync(localDir, { recursive: true });
  const stateFile = path.join(paths.dir, 'artifacts.json');
  const state = readArtifactState(stateFile);
  const synced = [];
  const conflicts = [];
  const errors = [];
  let skipped = 0;
  const root = path.resolve(localDir) + path.sep;

  for (const entry of result.manifest.files || []) {
    const relative = safeArtifactPath(entry && entry.path);
    const sha = String(entry && entry.sha256 || '');
    const size = Number(entry && entry.size);
    if (!relative || !/^[a-f0-9]{64}$/i.test(sha) || !Number.isInteger(size)
        || size < 0 || size > 16 * 1024 * 1024) {
      errors.push('invalid_manifest_entry');
      continue;
    }
    const target = path.resolve(localDir, ...relative.split('/'));
    if (!target.startsWith(root)) {
      errors.push('path_escape_rejected');
      continue;
    }
    const managed = state[relative] && state[relative].localPath === target;
    if (managed && state[relative].sha256 === sha && fs.existsSync(target)) {
      skipped += 1;
      continue;
    }
    let destination = target;
    if (fs.existsSync(target) && !managed) {
      destination = conflictPath(target);
      conflicts.push({ path: relative, localPath: destination });
    }
    const tmp = `${destination}.amoo-tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const pulled = await client.pullFile({
        remotePath: `/sdcard/bridge-amoobridge/amoo-artifacts/${relative}`,
        localPath: tmp,
        maxBytes: 16 * 1024 * 1024,
      });
      if (!pulled.ok) {
        errors.push(pulled.code || 'artifact_pull_failed');
        continue;
      }
      if (fileSha256(tmp) !== sha) {
        errors.push('artifact_hash_mismatch');
        continue;
      }
      if (fs.existsSync(destination)) fs.copyFileSync(tmp, destination);
      else fs.renameSync(tmp, destination);
      state[relative] = { sha256: sha, localPath: destination, size, updatedAt: new Date().toISOString() };
      synced.push({ path: relative, localPath: destination, size });
    } catch (error) {
      errors.push(errorCode(error));
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
  }
  writeArtifactState(stateFile, state);
  return { ok: errors.length === 0, synced, conflicts, skipped, errors, localDir };
}

function probeModels(options = {}) {
  const port = Number(options.port || DEFAULT_PORT);
  const token = String(options.token || '');
  const request = options.request || http.request;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = request({
        host: '127.0.0.1',
        port,
        path: '/v1/models',
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) req.destroy();
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish({ ok: false, code: `http_${res.statusCode}` });
            return;
          }
          try {
            const parsed = JSON.parse(body);
            const models = parsed && Array.isArray(parsed.data) ? parsed.data : [];
            finish(models.length > 0
              ? { ok: true, modelCount: models.length }
              : { ok: false, code: 'models_empty' });
          } catch {
            finish({ ok: false, code: 'models_invalid_json' });
          }
        });
      });
    } catch (error) {
      finish({ ok: false, code: errorCode(error) });
      return;
    }
    req.setTimeout(4000, () => req.destroy());
    req.on('error', (error) => finish({ ok: false, code: errorCode(error) }));
    req.end();
  });
}

async function ensureHealthy(options = {}) {
  const env = options.env || process.env;
  const client = options.client || createPhoneBridgeClient({ env });
  const port = Number(options.port || DEFAULT_PORT);
  const resolved = resolveAmooApiToken(env);
  if (!resolved.ok) return { ok: false, code: resolved.code || 'amoo_token_not_configured' };

  let forward = await client.ensureAmooForward();
  if (!forward.ok) return { ok: false, code: forward.code || 'adb_amoo_forward_failed' };
  let health = await probeModels({ port, token: resolved.token, request: options.request });
  if (health.ok) return { ok: true, port, modelCount: health.modelCount };

  const revived = await client.revive();
  if (!revived.ok) return { ok: false, code: revived.code || 'amoo_revive_failed' };
  forward = await client.ensureAmooForward();
  if (!forward.ok) return { ok: false, code: forward.code || 'adb_amoo_forward_failed' };
  health = await probeModels({ port, token: resolved.token, request: options.request });
  return health.ok
    ? { ok: true, port, modelCount: health.modelCount, revived: true }
    : { ok: false, code: health.code || 'amoo_models_unavailable' };
}

function installStartup(options = {}) {
  if (process.platform !== 'win32') return { ok: false, code: 'startup_requires_windows' };
  const env = options.env || process.env;
  const file = startupPath(env);
  if (!file) return { ok: false, code: 'startup_path_unavailable' };
  const script = path.resolve(__filename);
  const adb = String(env.KHY_PHONE_BRIDGE_ADB || '').trim();
  const artifactDir = String(env.KHY_AMOO_ARTIFACT_DIR || '').trim();
  if ((adb && /[\r\n&|<>^"]/.test(adb)) || (artifactDir && /[\r\n&|<>^"]/.test(artifactDir))) {
    return { ok: false, code: 'startup_path_invalid' };
  }
  const prefix = `${adb ? `set "KHY_PHONE_BRIDGE_ADB=${adb}"\r\n` : ''}`
    + `${artifactDir ? `set "KHY_AMOO_ARTIFACT_DIR=${artifactDir}"\r\n` : ''}`;
  const command = `@echo off\r\n${prefix}start "" /b "${process.execPath}" "${script}" run\r\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, command, { mode: 0o600 });
  return { ok: true, file };
}

function uninstallStartup(options = {}) {
  const file = startupPath(options.env || process.env);
  if (!file) return { ok: false, code: 'startup_path_unavailable' };
  try { fs.unlinkSync(file); } catch (error) {
    if (error.code !== 'ENOENT') return { ok: false, code: 'startup_remove_failed' };
  }
  return { ok: true, file, removed: true };
}

function startDaemon(options = {}) {
  const env = options.env || process.env;
  const paths = options.paths || runtimePaths(env);
  const current = readRuntime(paths.runtime);
  if (current && processAlive(current.pid)) {
    return { ok: true, alreadyRunning: true, pid: current.pid, ...paths };
  }
  fs.mkdirSync(paths.dir, { recursive: true });
  const fd = fs.openSync(paths.log, 'a');
  let child;
  try {
    child = spawn(process.execPath, [__filename, 'run'], {
      cwd: path.resolve(__dirname, '..'),
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } finally {
    fs.closeSync(fd);
  }
  child.unref();
  return { ok: true, started: true, pid: child.pid, ...paths };
}

function stopDaemon(options = {}) {
  const paths = options.paths || runtimePaths(options.env || process.env);
  const current = readRuntime(paths.runtime);
  if (!current || !processAlive(current.pid)) {
    try { fs.unlinkSync(paths.runtime); } catch { /* already absent */ }
    return { ok: true, running: false };
  }
  try { process.kill(current.pid, 'SIGTERM'); } catch { /* already gone */ }
  return { ok: true, running: false, stoppingPid: current.pid };
}

function statusDaemon(options = {}) {
  const paths = options.paths || runtimePaths(options.env || process.env);
  const current = readRuntime(paths.runtime);
  return {
    ok: true,
    running: Boolean(current && processAlive(current.pid)),
    ...paths,
    runtimeFile: paths.runtime,
    runtime: current,
  };
}

async function runDaemon(options = {}) {
  const env = options.env || process.env;
  const paths = options.paths || runtimePaths(env);
  const intervalMs = Number(options.intervalMs || env.KHY_AMOO_KEEPALIVE_INTERVAL_MS || DEFAULT_INTERVAL_MS);
  const current = readRuntime(paths.runtime);
  if (current && processAlive(current.pid) && current.pid !== process.pid) {
    appendLog(paths.log, 'duplicate_instance_skipped');
    return { ok: false, code: 'already_running' };
  }
  const startedAt = new Date().toISOString();
  const snapshot = {
    pid: process.pid,
    startedAt,
    port: DEFAULT_PORT,
    healthy: false,
    lastCheckAt: null,
    lastError: 'starting',
  };
  writeAtomic(paths.runtime, snapshot);
  appendLog(paths.log, 'started');
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let failures = 0;
  while (!stopping) {
    let result;
    try {
      const provider = ensureZcodeAmoo8899Provider(env);
      snapshot.zcodeProvider = provider.repaired ? 'repaired' : 'ready';
      if (provider.repaired) appendLog(paths.log, 'zcode_provider_repaired');
      result = await ensureHealthy({ env, request: options.request });
    } catch (error) {
      result = { ok: false, code: errorCode(error) };
    }
    failures = result.ok ? 0 : failures + 1;
    snapshot.healthy = result.ok;
    snapshot.lastCheckAt = new Date().toISOString();
    snapshot.lastError = result.ok ? '' : result.code;
    snapshot.consecutiveFailures = failures;
    if (result.ok) {
      try {
        const artifacts = await syncAmooArtifacts({ env, paths, request: options.request });
        snapshot.lastArtifactSyncAt = new Date().toISOString();
        snapshot.lastArtifactError = artifacts.ok ? '' : (artifacts.errors || [])[0] || artifacts.code || 'artifact_sync_failed';
        snapshot.artifactsSynced = (artifacts.synced || []).length;
        if (!artifacts.ok) appendLog(paths.log, `artifact_sync_failed:${snapshot.lastArtifactError}`);
      } catch (error) {
        snapshot.lastArtifactSyncAt = new Date().toISOString();
        snapshot.lastArtifactError = errorCode(error);
        appendLog(paths.log, `artifact_sync_failed:${snapshot.lastArtifactError}`);
      }
    }
    writeAtomic(paths.runtime, snapshot);
    appendLog(paths.log, result.ok ? 'healthy' : `unhealthy:${result.code}`);
    const backoff = result.ok
      ? intervalMs
      : Math.min(60_000, intervalMs * Math.max(1, failures));
    const deadline = Date.now() + backoff;
    while (!stopping && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
    }
  }
  snapshot.healthy = false;
  snapshot.lastError = 'stopped';
  snapshot.stoppedAt = new Date().toISOString();
  writeAtomic(paths.runtime, snapshot);
  appendLog(paths.log, 'stopped');
  const latest = readRuntime(paths.runtime);
  if (latest && latest.pid === process.pid) {
    try { fs.unlinkSync(paths.runtime); } catch { /* already absent */ }
  }
  return { ok: true };
}

async function main(argv = process.argv.slice(2)) {
  const command = String(argv[0] || 'status').trim();
  const env = process.env;
  const paths = runtimePaths(env);
  if (command === 'run') return runDaemon({ env, paths });
  if (command === 'start') {
    const result = startDaemon({ env, paths });
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (command === 'stop') {
    const result = stopDaemon({ env, paths });
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (command === 'status') {
    const result = statusDaemon({ env, paths });
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (command === 'once') {
    const provider = ensureZcodeAmoo8899Provider(env);
    const result = await ensureHealthy({ env });
    result.zcodeProvider = provider;
    if (result.ok) {
      try { result.artifacts = await syncAmooArtifacts({ env, paths }); }
      catch (error) { result.artifacts = { ok: false, code: errorCode(error) }; }
    }
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return result;
  }
  if (command === 'install-startup') {
    const result = installStartup({ env });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return result;
  }
  if (command === 'uninstall-startup') {
    const result = uninstallStartup({ env });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return result;
  }
  console.error('Usage: amoo-keepalive.cjs start|stop|status|once|run|install-startup|uninstall-startup');
  process.exitCode = 2;
  return { ok: false, code: 'unknown_command' };
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, code: errorCode(error) }));
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_PORT,
  runtimePaths,
  startupPath,
  ensureZcodeAmoo8899Provider,
  processAlive,
  safeArtifactPath,
  syncAmooArtifacts,
  probeModels,
  ensureHealthy,
  installStartup,
  uninstallStartup,
  startDaemon,
  stopDaemon,
  statusDaemon,
  runDaemon,
};
