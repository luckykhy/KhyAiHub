'use strict';

/** Extension-owned keepalive and Amoo artifact landing. No core imports. */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const C = require('./contracts');
const {
  resolveAmooLocalConfig,
  resolveAmooToken,
  hasExternalToken,
  ensureZcodeProvider,
} = require('./amoo-local-config');

const silentLogger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function safeRelativePath(input) {
  let value = String(input || '').trim().replace(/\\/g, '/');
  const prefix = '/root/.openclaw/workspace-main/';
  if (value.startsWith(prefix)) value = value.slice(prefix.length);
  if (!value || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.includes('\0')
      || value.length > 240 || value === 'manifest.json') return '';
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return '';
  return parts.join('/');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function conflictPath(target) {
  const ext = path.extname(target);
  const base = ext ? target.slice(0, -ext.length) : target;
  return `${base}.amoo-${Date.now()}${ext}`;
}

function probeModels(options = {}) {
  const port = Number(options.port || 8899);
  const token = String(options.token || '');
  const request = options.request || http.request;
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = request({
        host: '127.0.0.1', port, path: '/v1/models', method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) req.destroy();
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return done({ ok: false, code: `http_${res.statusCode}` });
          try {
            const parsed = JSON.parse(body);
            const models = parsed && Array.isArray(parsed.data) ? parsed.data : [];
            done(models.length ? { ok: true, modelCount: models.length } : { ok: false, code: 'models_empty' });
          } catch {
            done({ ok: false, code: 'models_invalid_json' });
          }
        });
      });
    } catch (error) {
      done({ ok: false, code: String(error.code || 'probe_failed') });
      return;
    }
    req.setTimeout(4000, () => req.destroy());
    req.on('error', (error) => done({ ok: false, code: String(error.code || 'probe_failed') }));
    req.end();
  });
}

function createAmooLocal(options = {}) {
  const env = options.env || process.env;
  const config = options.config || {};
  const local = options.localConfig || resolveAmooLocalConfig({ env });
  const adb = options.adb || null;
  const logger = options.logger || silentLogger;
  const audit = options.audit || null;
  const clock = options.clock || Date.now;
  const request = options.request || http.request;
  const stateFile = path.join(config.stateDir || process.cwd(), 'amoo-artifacts.json');
  let timer = null;
  let running = false;
  let inFlight = null;
  let failures = 0;
  let snapshot = {
    running: false,
    healthy: false,
    last_check_at: null,
    last_error: null,
    consecutive_failures: 0,
    artifacts_synced: 0,
    artifact_dir: local.artifactDir,
    openai_port: local.port,
  };

  function record(event, data) {
    if (audit && typeof audit.write === 'function') {
      try { audit.write({ event, ...data }); } catch { /* audit must not break sync */ }
    }
  }

  function requireAdb() {
    if (!adb || typeof adb.host !== 'function' || typeof adb.shell !== 'function'
        || typeof adb.pull !== 'function' || typeof adb.push !== 'function') {
      throw new C.BridgeError('adb_unavailable', 'Amoo 本地保活需要 ADB transport');
    }
    if (!adb.getSerial || adb.getSerial()) {
      if (typeof adb.getSerial === 'function' && !adb.getSerial()) {
        throw new C.BridgeError('adb_unavailable', '尚未解析出设备 serial');
      }
    }
    return adb;
  }

  async function ensureForward() {
    const transport = requireAdb();
    const result = await transport.host(['forward', `tcp:${local.port}`, `tcp:${local.port}`], {
      timeoutMs: 8000,
    });
    if (result.exit !== 0) {
      throw new C.BridgeError('adb_unavailable', '无法建立 Amoo 8899 forward');
    }
    return { ok: true, port: local.port };
  }

  async function revive() {
    const transport = requireAdb();
    const result = await transport.shell(
      'am broadcast -n com.khyos.khy_os_client/com.khyos.khy_os_client.bridge.ReviveReceiver'
        + ' -a com.khyos.khy_os_client.bridge.REVIVE',
      { timeoutMs: 8000, maxBytes: 16 * 1024 },
    );
    if (result.exit !== 0) throw new C.BridgeError('adb_unavailable', 'Amoo REVIVE 广播失败');
    return { ok: true };
  }

  async function publishWorkspace() {
    const transport = requireAdb();
    const remoteDir = local.remoteRoot;
    const made = await transport.shell(`mkdir -p '${remoteDir}'`, { timeoutMs: 8000, maxBytes: 4096 });
    if (made.exit !== 0) throw new C.BridgeError('internal_error', '无法创建 Amoo artifact 目录');
    const tmp = path.join(config.stateDir, `amoo-workspace-${process.pid}.txt`);
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    try {
      fs.writeFileSync(tmp, local.artifactDir, { mode: 0o600 });
      await transport.push(tmp, `${remoteDir}/workspace.txt`, { timeoutMs: 15000 });
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
  }

  async function readManifest() {
    const transport = requireAdb();
    const result = await transport.shell(`cat '${local.remoteRoot}/manifest.json'`, {
      timeoutMs: 8000,
      maxBytes: 2 * 1024 * 1024,
    });
    if (result.exit !== 0 || !String(result.stdout || '').trim()) return null;
    try {
      const manifest = JSON.parse(result.stdout);
      return manifest && Array.isArray(manifest.files) ? manifest : null;
    } catch {
      throw new C.BridgeError('internal_error', 'Amoo artifact manifest 不是合法 JSON');
    }
  }

  async function syncArtifacts() {
    const transport = requireAdb();
    await publishWorkspace();
    const manifest = await readManifest();
    if (!manifest) return { ok: true, synced: [], conflicts: [], skipped: 0, errors: [] };
    fs.mkdirSync(local.artifactDir, { recursive: true });
    const state = readJson(stateFile, { files: {} });
    if (!state.files || typeof state.files !== 'object') state.files = {};
    const synced = [];
    const conflicts = [];
    const errors = [];
    let skipped = 0;
    const root = path.resolve(local.artifactDir) + path.sep;

    for (const entry of manifest.files) {
      const relative = safeRelativePath(entry && entry.path);
      const expectedSha = String(entry && entry.sha256 || '');
      const size = Number(entry && entry.size);
      if (!relative || !/^[a-f0-9]{64}$/i.test(expectedSha)
          || !Number.isInteger(size) || size < 0 || size > local.maxArtifactBytes) {
        errors.push('invalid_manifest_entry');
        continue;
      }
      const target = path.resolve(local.artifactDir, ...relative.split('/'));
      if (!target.startsWith(root)) {
        errors.push('path_escape_rejected');
        continue;
      }
      const managed = state.files[relative] && state.files[relative].localPath === target;
      if (managed && state.files[relative].sha256 === expectedSha && fs.existsSync(target)) {
        skipped += 1;
        continue;
      }
      if (!managed && fs.existsSync(target) && sha256(target) === expectedSha) {
        state.files[relative] = {
          sha256: expectedSha,
          localPath: target,
          size,
          updatedAt: new Date(clock()).toISOString(),
        };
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
        const pulled = await transport.pull(`${local.remoteRoot}/${relative}`, tmp, {
          maxBytes: local.maxArtifactBytes,
          timeoutMs: 120000,
        });
        if (!pulled || pulled.sha256 !== expectedSha) {
          errors.push('artifact_hash_mismatch');
          continue;
        }
        if (fs.existsSync(destination)) fs.copyFileSync(tmp, destination);
        else fs.renameSync(tmp, destination);
        state.files[relative] = {
          sha256: expectedSha,
          localPath: destination,
          size,
          updatedAt: new Date(clock()).toISOString(),
        };
        synced.push({ path: relative, localPath: destination, size });
      } catch (error) {
        errors.push(error && error.code ? error.code : 'artifact_pull_failed');
      } finally {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best effort */ }
      }
    }
    writeJsonAtomic(stateFile, state);
    return { ok: errors.length === 0, synced, conflicts, skipped, errors };
  }

  async function tick() {
    const tokenOpts = { env, stateDir: config.stateDir, config };
    const provider = ensureZcodeProvider(tokenOpts);
    if (provider.repaired) logger.info('amoo local provider repaired', { providerId: provider.providerId, providerIds: provider.providerIds, source: provider.source });
    let result;
    try {
      if (!local.enabled) {
        result = { ok: false, code: 'disabled' };
      } else {
        await ensureForward();
        let health = hasExternalToken(tokenOpts)
          ? await probeModels({ port: local.port, token: resolveAmooToken(tokenOpts), request })
          : { ok: false, code: 'not_configured', skipped: true };
        if (hasExternalToken(tokenOpts) && !health.ok) {
          await revive();
          await ensureForward();
          health = await probeModels({ port: local.port, token: resolveAmooToken(tokenOpts), request });
        }
        // The APK may use a per-install bearer that is intentionally not shared
        // with the PC. A 401 must not block artifact pulling; report external
        // health separately while keeping file landing operational.
        const artifacts = await syncArtifacts();
        result = {
          ok: artifacts.ok,
          code: artifacts.ok ? (health.ok ? null : `external_${health.code}`) : 'artifact_sync_failed',
          port: local.port,
          modelCount: health.ok ? health.modelCount : null,
          external_health: health,
          artifacts,
        };
      }
    } catch (error) {
      result = { ok: false, code: error && error.code ? error.code : 'amoo_local_failed' };
    }
    failures = result.ok ? 0 : failures + 1;
    snapshot = {
      running,
      healthy: result.ok,
      last_check_at: new Date(clock()).toISOString(),
      last_error: result.code || null,
      external_health: result.external_health || null,
      consecutive_failures: failures,
      artifacts_synced: result.artifacts ? result.artifacts.synced.length : 0,
      artifact_dir: local.artifactDir,
      openai_port: local.port,
      zcode_provider: provider.repaired ? 'repaired' : 'ready',
      zcode_provider_source: provider.source || null,
      zcode_provider_ids: provider.providerIds || [],
    };
    record('amoo_local_tick', {
      healthy: result.ok,
      code: result.ok ? null : result.code,
      artifacts: result.artifacts ? result.artifacts.synced.length : 0,
    });
    if (!result.ok) logger.warn('amoo local tick failed', { code: result.code, failures });
    return result;
  }

  function start() {
    if (running || !local.enabled) return { ok: true, already: running };
    running = true;
    snapshot.running = true;
    const loop = async () => {
      if (!running) return;
      if (!inFlight) {
        inFlight = tick().catch((error) => ({ ok: false, code: error.code || 'amoo_local_failed' }))
          .finally(() => { inFlight = null; });
      }
      await inFlight;
      if (!running) return;
      const delay = failures > 0 ? Math.min(60_000, local.intervalMs * failures) : local.intervalMs;
      timer = setTimeout(loop, delay);
      if (timer.unref) timer.unref();
    };
    loop().catch(() => {});
    return { ok: true, started: true };
  }

  function stop() {
    running = false;
    snapshot.running = false;
    if (timer) clearTimeout(timer);
    timer = null;
    return { ok: true };
  }

  return {
    config: local,
    start,
    stop,
    tick,
    ensureForward,
    revive,
    syncArtifacts,
    status() {
      const state = readJson(stateFile, { files: {} });
      return {
        ...snapshot,
        artifacts: Object.values(state.files || {}).map((row) => ({
          path: row.localPath,
          sha256: row.sha256,
          size: row.size,
          updatedAt: row.updatedAt,
        })),
      };
    },
    listArtifacts() {
      const state = readJson(stateFile, { files: {} });
      return Object.entries(state.files || {}).map(([relative, row]) => ({ relative, ...row }));
    },
  };
}

module.exports = {
  DEFAULTS: require('./amoo-local-config').DEFAULTS,
  safeRelativePath,
  probeModels,
  createAmooLocal,
};
