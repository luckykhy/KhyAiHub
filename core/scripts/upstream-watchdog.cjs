'use strict';

/**
 * Long-lived supervisor for the Khyaihub web backend, AI daemon and Amoo
 * AgentBus upstream. Started by the Portable-KhyUpstreamWatch scheduled task.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_INTERVAL_MS = 15000;
const FAILURE_THRESHOLD = 3;
const MAX_RESTART_ATTEMPTS = 5;
const INITIAL_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 60000;

function resolveRepoRoot(env = process.env) {
  const explicit = env.KHY_REPO_ROOT || env.KHYOS_DESKTOP_REPO_ROOT;
  if (explicit) return path.resolve(explicit);
  return path.resolve(__dirname, '../..');
}

function resolveStateDir(env = process.env) {
  return env.KHY_UPSTREAM_WATCH_STATE_DIR
    || (env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'KhyAIHub', 'upstream-watchdog')
      : path.join(os.homedir(), '.khyaihub', 'upstream-watchdog'));
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function probeHttp(url, options = {}) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(url); } catch { resolve({ ok: false, error: 'invalid_url' }); return; }
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'GET',
      headers: options.headers || {},
      timeout: options.timeoutMs || 5000,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; if (body.length > 65536) req.destroy(); });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ ok: false, error: error.code || error.message }));
    req.end();
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) < 1) return false;
  try { process.kill(Number(pid), 0); return true; } catch { return false; }
}

function killTree(pid) {
  if (!isPidAlive(pid)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(Number(pid), 'SIGTERM'); } catch { /* already gone */ }
  }
}

function createWatchdog(options = {}) {
  const env = options.env || process.env;
  const repoRoot = options.repoRoot || resolveRepoRoot(env);
  const stateDir = options.stateDir || resolveStateDir(env);
  const statusFile = path.join(stateDir, 'status.json');
  const logFile = path.join(stateDir, 'watchdog.log');
  const lockFile = path.join(stateDir, 'watchdog.lock');
  const webRuntimeFile = path.join(stateDir, 'web-backend.json');
  const intervalMs = Math.max(5000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS);
  const spawnImpl = options.spawnImpl || spawn;
  const probe = options.probe || probeHttp;
  const logger = options.logger || ((line) => {
    const stamped = `[${new Date().toISOString()}] ${line}`;
    try { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(logFile, stamped + '\n'); } catch { /* logging must not kill supervision */ }
    console.error(stamped);
  });
  const now = options.now || (() => new Date());
  const upstream = options.upstreamService || require(path.join(repoRoot, 'core/runtime/node/backend/src/services/upstreamService.js')).createUpstreamService({ env, repoRoot });
  const lifecycle = options.lifecycle || require(path.join(repoRoot, 'core/runtime/node/backend/src/services/aiManageDaemonLifecycle.js'));
  const amooTokenFile = path.join(stateDir, 'amoo-token.txt');
  let amooToken = String(env.KHY_AMOO_API_TOKEN || '').trim();
  if (!amooToken) {
    try { amooToken = fs.readFileSync(amooTokenFile, 'utf8').trim(); } catch { /* not configured */ }
  }
  const amooHeaders = amooToken ? { Authorization: `Bearer ${amooToken}` } : {};
  const loopbackHost = String(env.KHY_UPSTREAM_WATCH_HOST || '127.0.0.1');
  const webPort = Number(env.KHY_WEB_BACKEND_PORT) || 3000;
  const daemonPort = Number(env.KHY_AI_MANAGE_PORT) || 9090;
  const amooPort = Number(env.KHY_AMOO_OPENAI_PORT) || 8897;
  const webHealthUrl = `http://${loopbackHost}:${webPort}/healthz`;
  const daemonHealthUrl = `http://${loopbackHost}:${daemonPort}/api/health`;
  const amooModelsUrl = `http://${loopbackHost}:${amooPort}/v1/models`;
  const components = {
    web: { healthy: false, consecutiveFailures: 0, restartAttempts: 0, backoffMs: INITIAL_BACKOFF_MS, nextRetryAt: 0, lastError: null },
    daemon: { healthy: false, consecutiveFailures: 0, restartAttempts: 0, backoffMs: INITIAL_BACKOFF_MS, nextRetryAt: 0, lastError: null },
    amoo: { healthy: false, consecutiveFailures: 0, restartAttempts: 0, backoffMs: INITIAL_BACKOFF_MS, nextRetryAt: 0, lastError: null },
  };
  let timer = null;
  let running = false;
  let inFlight = false;
  let lastTickAt = null;
  let lastResult = null;

  function snapshot(extra = {}) {
    return {
      ok: Object.values(components).every((component) => component.healthy),
      running,
      pid: process.pid,
      checkedAt: lastTickAt,
      intervalMs,
      intentionalStop: upstream.isIntentionallyStopped(),
      components: JSON.parse(JSON.stringify(components)),
      ...extra,
    };
  }

  function persist(extra = {}) {
    const value = snapshot(extra);
    try { writeJsonAtomic(statusFile, value); } catch { /* best-effort status */ }
    return value;
  }

  function reset(component) {
    component.healthy = true;
    component.consecutiveFailures = 0;
    component.restartAttempts = 0;
    component.backoffMs = INITIAL_BACKOFF_MS;
    component.nextRetryAt = 0;
    component.lastError = null;
  }

  function fail(component, error) {
    component.healthy = false;
    component.consecutiveFailures += 1;
    component.lastError = String(error?.message || error || 'unknown_error');
  }

  function canRecover(component) {
    return component.consecutiveFailures >= FAILURE_THRESHOLD
      && component.restartAttempts < MAX_RESTART_ATTEMPTS
      && Date.now() >= component.nextRetryAt;
  }

  function markAttempt(component) {
    component.restartAttempts += 1;
    component.nextRetryAt = Date.now() + component.backoffMs;
    component.backoffMs = Math.min(component.backoffMs * 2, MAX_BACKOFF_MS);
  }

  async function ensureWebBackend() {
    const previous = readJson(webRuntimeFile, null);
    if (previous?.pid && isPidAlive(previous.pid)) killTree(previous.pid);
    const backendRoot = path.join(repoRoot, 'core/runtime/node/backend');
    const logPath = path.join(stateDir, 'web-backend.log');
    const fd = fs.openSync(logPath, 'a');
    // 子进程只继承父进程 env 时，父进程没注入 APP_* 就会让 server 的自检 fail-fast；
    // 与 npm scripts 的包装器共用同一个注入真源，不在这里复制第二套默认值。
    const { injectDataLayout } = require(path.join(repoRoot, 'core/runtime/node/backend/scripts/with-data-layout.js'));
    const childEnv = injectDataLayout({ ...env, IDLE_SHUTDOWN: 'false' });
    if (childEnv.APP_ENV === 'prod' && (!childEnv.APP_DATA_DIR || !childEnv.APP_CONFIG_DIR)) {
      throw new Error('DATA_DIR_NOT_INJECTED: prod 需显式注入 APP_DATA_DIR / APP_CONFIG_DIR');
    }
    if (process.versions.electron) childEnv.ELECTRON_RUN_AS_NODE = '1';
    let child;
    try {
      child = spawnImpl(process.execPath, ['server.js'], {
        cwd: backendRoot,
        detached: true,
        windowsHide: true,
        env: childEnv,
        stdio: ['ignore', fd, fd],
      });
    } finally {
      fs.closeSync(fd);
    }
    child.unref();
    writeJsonAtomic(webRuntimeFile, { pid: child.pid, port: 3000, startedAt: now().toISOString() });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const health = await probe(webHealthUrl, { timeoutMs: 2000 });
      if (health.ok) return { pid: child.pid, port: 3000 };
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('web_backend_start_timeout');
  }

  async function recover(componentName) {
    const component = components[componentName];
    markAttempt(component);
    logger(`recovering ${componentName} (attempt ${component.restartAttempts}/${MAX_RESTART_ATTEMPTS})`);
    if (componentName === 'web') return ensureWebBackend();
    if (componentName === 'daemon') {
      const result = await lifecycle.ensureStarted();
      if (!['running', 'skipped'].includes(result.state)) throw new Error(`daemon_${result.state}`);
      return result;
    }
    const result = await upstream.keepalive();
    if (!result.ok && result.errors && Object.keys(result.errors).length) {
      throw new Error(Object.values(result.errors).join('; '));
    }
    return result;
  }

  async function tick() {
    if (inFlight) return snapshot({ skipped: true, reason: 'tick_in_flight' });
    inFlight = true;
    try {
      if (upstream.isIntentionallyStopped()) {
        lastTickAt = now().toISOString();
        lastResult = persist({ skipped: true, reason: 'intentional_stop' });
        return lastResult;
      }
      const [web, daemon, amoo] = await Promise.all([
        probe(webHealthUrl, { timeoutMs: 5000 }),
        probe(daemonHealthUrl, { timeoutMs: 5000 }),
        amooToken
          ? probe(amooModelsUrl, { headers: amooHeaders, timeoutMs: 5000 })
          : { ok: true, skipped: true, code: 'not_configured' },
      ]);
      for (const [name, result] of Object.entries({ web, daemon, amoo })) {
        if (result.ok) reset(components[name]);
        else fail(components[name], result.error || `http_${result.status || 0}`);
      }
      for (const name of ['web', 'daemon', 'amoo']) {
        const component = components[name];
        if (component.healthy || !canRecover(component)) continue;
        try {
          await recover(name);
          const verified = name === 'web'
            ? await probe(webHealthUrl, { timeoutMs: 3000 })
            : name === 'daemon'
              ? await probe(daemonHealthUrl, { timeoutMs: 3000 })
              : amooToken
                ? await probe(amooModelsUrl, { headers: amooHeaders, timeoutMs: 3000 })
                : { ok: true, skipped: true, code: 'not_configured' };
          if (verified.ok) reset(component);
          else fail(component, `recovery_unhealthy_${verified.status || verified.error || 'unknown'}`);
        } catch (error) {
          fail(component, error);
          logger(`recovery ${name} failed: ${component.lastError}`);
        }
      }
      lastTickAt = now().toISOString();
      lastResult = persist();
      return lastResult;
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (running) return;
    fs.mkdirSync(stateDir, { recursive: true });
    const lock = readJson(lockFile, null);
    if (lock?.pid && isPidAlive(lock.pid) && lock.pid !== process.pid) {
      throw new Error(`watchdog_already_running:${lock.pid}`);
    }
    writeJsonAtomic(lockFile, { pid: process.pid, startedAt: now().toISOString() });
    running = true;
    logger(`watchdog started pid=${process.pid} interval=${intervalMs}ms`);
    void tick();
    timer = setInterval(() => void tick(), intervalMs);
  }

  function stop() {
    running = false;
    if (timer) clearInterval(timer);
    timer = null;
    try { fs.unlinkSync(lockFile); } catch { /* already gone */ }
    logger('watchdog stopped');
  }

  return { start, stop, tick, status: () => lastResult || snapshot(), snapshot };
}

async function main(argv = process.argv.slice(2)) {
  const command = String(argv[0] || 'run');
  if (command === 'status') {
    const file = path.join(resolveStateDir(), 'status.json');
    const value = readJson(file, null);
    console.log(JSON.stringify(value || { ok: false, running: false, reason: 'status_missing' }, null, 2));
    return;
  }
  const watchdog = createWatchdog();
  if (command === 'once') {
    const value = await watchdog.tick();
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  if (command !== 'run') throw new Error(`unknown command: ${command}`);
  watchdog.start();
  process.once('SIGINT', () => watchdog.stop());
  process.once('SIGTERM', () => watchdog.stop());
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[upstream-watchdog] ${error.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = {
  createWatchdog,
  probeHttp,
  resolveRepoRoot,
  resolveStateDir,
  DEFAULT_INTERVAL_MS,
  FAILURE_THRESHOLD,
  MAX_RESTART_ATTEMPTS,
};
