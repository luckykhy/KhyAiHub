// khy-canary: Khy-20261101-172-EWTWXAER
'use strict';

/**
 * aiManageDaemonLifecycle.js — start / query / shut down the khychat daemon
 * on demand.
 *
 * Why this exists
 *   The khychat page (web/ai-frontend) needs the AI management backend
 *   (`services/backend/core/scripts/ai-manage-daemon.js`, listens on 9090 by
 *   default) to serve `/api/auth/*` and the rest of the SPA routes. Until
 *   now, the only way to bring it up was an explicit `khy gateway server`.
 *   This module is the missing "auto-spawn when the user opens khychat / types
 *   `khy`" glue. It also lets a long-lived monolith backend (server.js)
 *   answer a small `/api/daemon/ensure` route so the frontend can ask "is
 *   the daemon up? if not, start it" without holding the request open.
 *
 * What it does, exactly
 *   - Reads `~/.khy/ai_manage_runtime.json` (the daemon's published state) to
 *     find an already-running instance and its control-port / control-token.
 *     If found and the control port answers, we are done — return "running".
 *   - Otherwise spawn `node services/backend/core/scripts/ai-manage-daemon.js` as
 *     a fully detached child process, wait up to N seconds for the runtime
 *     file to be published, and report "running" or "failed".
 *   - On `requestShutdown`, post to the daemon's control API
 *     (`POST /shutdown` with the X-Control-Token header). Best-effort,
 *     never throws.
 *
 * What it never does
 *   - No I/O at import time. The whole module is a state machine with
 *     on-demand process spawn.
 *   - No environment assumption: when KHY_DAEMON_AUTO_SPAWN is off, the
 *     module is a no-op (returns {state:'skipped'}).
 *   - No knowledge of HTTP, JWT, or any business surface — keeps the
 *     coupling to the daemon one-way (we read its runtime, we post to its
 *     control API; we never read its business endpoints).
 *
 * Defaults (all env-overridable)
 *   KHY_DAEMON_AUTO_SPAWN=true   master switch (default: on)
 *   KHY_DAEMON_RUNTIME_FILE     override the runtime JSON path (default:
 *                                ~/.khy/ai_manage_runtime.json)
 *   KHY_DAEMON_SCRIPT           override the spawn script (default: resolved
 *                                from this module's location)
 *   KHY_DAEMON_SPAWN_TIMEOUT_MS wait-for-runtime timeout (default 15000)
 *   KHY_DAEMON_NODE             node binary to spawn (default: process.execPath)
 *
 * Idempotency
 *   Module-level single-flight: concurrent ensureStarted() callers share one
 *   promise. If a spawn is in flight, the second caller awaits the same
 *   promise — no double spawn, no race.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { AI_BACKEND_DEFAULT_PORT, WEB_FRONTEND_PORT } = require('../constants/serviceDefaults');

const DEFAULT_RUNTIME_FILE = 'ai_manage_runtime.json';
const DEFAULT_SPAWN_TIMEOUT_MS = 15_000;
const STATUS_PROBE_TIMEOUT_MS = 1_500;

// ── Env helpers ──────────────────────────────────────────────────────────

function _boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null) return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  if (['', '1', 'true', 'yes', 'on'].includes(v)) return true;
  return fallback;
}

function _isAutoSpawnEnabled() {
  return _boolEnv('KHY_DAEMON_AUTO_SPAWN', true);
}

function _runtimeFile() {
  if (process.env.KHY_DAEMON_RUNTIME_FILE) {
    return path.resolve(process.env.KHY_DAEMON_RUNTIME_FILE);
  }
  // Single source of truth: resolve through the daemon's own data-home
  // resolver (portable-aware) so the lifecycle finds the exact file the daemon
  // writes. On a portable install the data home is `<install root>/.khy`, NOT
  // `~/.khy` — falling back to the home dir here is what made the lifecycle
  // blind to a running daemon and spawn a second one. Lazy-require keeps this
  // module I/O-free at import time.
  let baseDir;
  try {
    // eslint-disable-next-line global-require
    baseDir = require('../utils/dataHome').getDataHome();
  } catch {
    baseDir = process.env.KHY_DATA_HOME || path.join(require('os').homedir(), '.khy');
  }
  return path.resolve(path.join(baseDir, DEFAULT_RUNTIME_FILE));
}

/** 数据家目录——日志与 spawn cwd 都用它（与运行时文件同源，便携部署下不是 ~/.khy）。 */
function _runtimeFileDir() {
  return path.dirname(_runtimeFile());
}

function _scriptPath() {
  if (process.env.KHY_DAEMON_SCRIPT) {
    return path.resolve(process.env.KHY_DAEMON_SCRIPT);
  }
  // this file: services/backend/src/services/aiManageDaemonLifecycle.js
  // script:    services/backend/core/scripts/ai-manage-daemon.js
  return path.resolve(__dirname, '..', '..', 'scripts', 'ai-manage-daemon.js');
}

// ── Runtime file IO (sync, deliberately — we are about to spawn) ─────────

function readRuntime() {
  try {
    const raw = fs.readFileSync(_runtimeFile(), 'utf-8');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    return obj;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM on Windows when integrity levels differ → still "alive".
    if (e && e.code === 'EPERM') return true;
    return false;
  }
}

/**
 * Probe the daemon's control API. Best-effort, never throws.
 * Returns { ok: true, port, token, runtime } on success, { ok: false } on
 * any network / parse / auth failure. We hit `/status` (read-only) so a
 * successful probe doubles as a "daemon is healthy" signal.
 */
function probeControl(runtime) {
  return new Promise((resolve) => {
    if (!runtime || !runtime.controlPort || !runtime.controlToken) {
      return resolve({ ok: false });
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: runtime.controlPort,
        method: 'GET',
        path: '/status',
        headers: { 'x-khy-token': runtime.controlToken },
        timeout: STATUS_PROBE_TIMEOUT_MS,
      },
      (res) => {
        const ok = res.statusCode === 200;
        res.resume();
        resolve(ok ? { ok: true, runtime } : { ok: false });
      }
    );
    req.on('error', () => resolve({ ok: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.end();
  });
}

// ── Spawn ───────────────────────────────────────────────────────────────

/**
 * 前端目录/产物目录解析。
 *
 * 与 `cli/handlers/gatewayManageDaemon.js` 的 `_resolveAiFrontendDir` /
 * `_resolveAiFrontendDistDir` 是**同一套候选、同一个主候选**，但这里是独立实现。
 * 为什么没有抽成共享 service：那两个函数读 `__dirname`（CLI handler 的位置）与
 * `process.cwd()`，抽出来要参数化三个来源，等于改动一个 1841 行的 god file 的
 * 公开面——为两行解析逻辑冒那个险不值得。
 * 防漂移的办法是测试而不是抽象：`tests/aiManageDaemonLifecycle.frontendArgs.test.js`
 * 断言两边解析到同一个路径，布局再迁一次会先红在那里。
 *
 * 候选顺序与 CLI 版一致：env 显式 → forest 布局 → legacy 布局。
 */
function _resolveFrontendPaths() {
  const backendRoot = path.resolve(__dirname, '..', '..');
  const candidates = [
    process.env.KHY_AI_FRONTEND_DIR,
    process.env.AI_FRONTEND_DIR,
    // forest 布局：web/ai-frontend 在 backend 上三级。
    path.resolve(backendRoot, '..', '..', '..', '..', 'web', 'ai-frontend'),
    // legacy 布局（迁移前的 apps/ai-frontend）。
    path.resolve(backendRoot, '..', '..', 'apps', 'ai-frontend'),
    path.resolve(backendRoot, '..', 'ai-frontend'),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (fs.existsSync(path.join(dir, 'package.json'))) return { dir, dist: path.join(dir, 'dist') };
    } catch {
      /* try next */
    }
  }
  return { dir: null, dist: null };
}

/**
 * 复活的 daemon 该带的命令行参数。
 *
 * 为什么必须有：守护进程自己不解析前端目录（`resolveFrontend` 只用 argv 里的
 * `frontendDir`，见 ai-manage-daemon.js 的 `if (autoFrontend && frontendDir)`）。
 * 旧实现 `spawn(nodeBin, [script])` 一个参数都不传，于是复活出来的是**纯 API
 * 模式**的 daemon —— API 回来了，8090 照样是死的，用户看到的现象就是
 * 「重启成功了但网页还是打不开」。
 *
 * 同时补上 --idle-ms：不传的话复活 daemon 用默认 10 分钟熔断，刚复活又在十分钟后
 * 被回收，构成「复活→再断线→再复活」的循环。
 */
function _daemonArgs(script) {
  const args = [script];
  const apiPort = _defaultPort('KHY_DAEMON_PORT', AI_BACKEND_DEFAULT_PORT);
  const frontendPort = _defaultPort('AI_FRONTEND_PORT', WEB_FRONTEND_PORT);
  const frontendHost = String(process.env.AI_FRONTEND_HOST || process.env.KHY_DAEMON_FRONTEND_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const idleMs = Math.max(
    10000,
    parseInt(process.env.KHY_DAEMON_IDLE_MS || '7200000', 10) || 7200000
  );
  const { dir, dist } = _resolveFrontendPaths();

  args.push('--api-port', String(apiPort));
  args.push('--frontend-port', String(frontendPort));
  args.push('--frontend-host', frontendHost);
  args.push('--idle-ms', String(idleMs));
  if (dir) args.push('--frontend-dir', dir);
  if (dist && fs.existsSync(path.join(dist, 'index.html'))) args.push('--frontend-dist-dir', dist);
  return args;
}

function _defaultPort(envName, fallback) {
  const n = parseInt(String(process.env[envName] || ''), 10);
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : fallback;
}

/**
 * Spawn the daemon as a detached child. The child must outlive us (the
 * caller is often a one-shot HTTP handler or a CLI command), so:
 *   - detached: true
 *   - windowsHide: true (re-applied here defensively even though
 *     bin/khy.js already installs the global patch — keeps this leaf
 *     safe when imported from a non-bin path)
 *
 * stdio used to be 'ignore', which threw away every line the daemon wrote to
 * its own stdout/stderr — so a revived daemon that failed to boot was
 * undebuggable. It now inherits an append fd on
 * `<dataHome>/logs/ai_manage_daemon.log`, the same file the CLI spawner uses
 * (gatewayManageDaemon.js). Falls back to 'ignore' if the log cannot be opened.
 *
 * Returns { ok, pid } or { ok: false, error }.
 */
function spawnDaemon() {
  const script = _scriptPath();
  if (!fs.existsSync(script)) {
    return { ok: false, error: `daemon script not found: ${script}` };
  }
  const nodeBin = process.env.KHY_DAEMON_NODE || process.execPath;
  const args = _daemonArgs(script);

  let fd = null;
  let stdio = 'ignore';
  try {
    const logDir = path.join(_runtimeFileDir(), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fd = fs.openSync(path.join(logDir, 'ai_manage_daemon.log'), 'a');
    stdio = ['ignore', fd, fd];
  } catch {
    stdio = 'ignore';
  }

  let child;
  try {
    child = spawn(nodeBin, args, {
      detached: true,
      stdio,
      windowsHide: true,
      // cwd 迁出站点包目录：运行中的进程会把 cwd 锁住，pip 升级时撞 WinError 32。
      // 与 gatewayManageDaemon.js 经 daemonSpawnLocation 做的是同一件事。
      cwd: _runtimeFileDir(),
    });
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'spawn_failed' };
  } finally {
    // fd 只在本进程这边用，交给子进程后立刻关掉父进程这一份。
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
  // Allow the parent to exit without taking the daemon with it.
  if (typeof child.unref === 'function') child.unref();
  return { ok: true, pid: child.pid || 0, args };
}

/**
 * Wait for the daemon to publish its runtime file. Polls every 250 ms.
 * Returns the runtime object on success, or null on timeout.
 */
async function waitForRuntime(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rt = readRuntime();
    if (rt && rt.pid && isPidAlive(rt.pid)) {
      // Give the control listener a beat to bind too.
      const probed = await probeControl(rt);
      if (probed.ok) return rt;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

// ── Module state (single-flight) ──────────────────────────────────────────

let _state = {
  status: 'idle', // 'idle' | 'pending' | 'running' | 'failed' | 'skipped'
  runtime: null, // last known runtime JSON
  lastError: null,
  lastCheckedAt: 0,
  // Single-flight: if ensureStarted() is called while a spawn is in flight,
  // all callers share the same promise. Once resolved/rejected, the next
  // ensureStarted() call starts a new attempt.
  inflight: null,
};

function _record(status, extra = {}) {
  _state = {
    ..._state,
    status,
    lastCheckedAt: Date.now(),
    ...extra,
  };
  return _state;
}

/**
 * Idempotent entry point. If the daemon is already up, returns
 * {state:'running', runtime} immediately. If not, spawns + waits. Concurrent
 * callers share one promise. Returns one of:
 *
 *   { state: 'running', runtime }
 *   { state: 'skipped', reason: 'disabled' }   — KHY_DAEMON_AUTO_SPAWN=false
 *   { state: 'failed',  reason: string, error: string }
 */
async function ensureStarted(opts = {}) {
  if (!_isAutoSpawnEnabled()) {
    _record('skipped', { lastError: null, runtime: null });
    return { state: 'skipped' };
  }

  // Fast path: if a recent probe already found the daemon running, skip the
  // probe for 2 seconds. The runtime file is mtime-stable in that window.
  const now = Date.now();
  if (_state.status === 'running' && _state.runtime && now - _state.lastCheckedAt < 2000) {
    return { state: 'running', runtime: _state.runtime, lastError: null };
  }

  // Already running per the runtime file? Cheap probe before any spawn.
  const liveRuntime = readRuntime();
  if (liveRuntime && liveRuntime.pid && isPidAlive(liveRuntime.pid)) {
    const probed = await probeControl(liveRuntime);
    if (probed.ok) {
      _record('running', { runtime: liveRuntime, lastError: null });
      return { state: 'running', runtime: liveRuntime, lastError: null };
    }
  }

  // Single-flight: a concurrent caller may already be spawning.
  if (_state.inflight) {
    return _state.inflight;
  }

  // Build the in-flight promise as a Promise that resolves when the IIFE
  // finishes. The IIFE is scheduled to run on the next microtask so the
  // outer call's `return _state.inflight` is reached BEFORE any code in
  // the IIFE body starts — guaranteeing the caller's awaited reference is
  // never null and never gets cleared before it resolves.
  let resolveOuter;
  const inflight = new Promise((resolve) => {
    resolveOuter = resolve;
  });
  _state.inflight = inflight;

  // Defer body to a microtask so the outer `return inflight` runs first.
  queueMicrotask(() => {
    Promise.resolve()
      .then(() => _runInflight(opts, resolveOuter))
      .catch((e) => {
        // Belt-and-suspenders: _runInflight already has its own try/catch,
        // but if anything escapes (programming error, infra panic) we still
        // owe the caller a settled promise.
        const err = (e && e.message) || 'inflight_panic';
        _record('failed', { lastError: err });
        try {
          resolveOuter({ state: 'failed', runtime: null, lastError: err });
        } catch {
          /* resolveOuter may already have been called; ignore */
        }
      })
      .finally(() => {
        if (_state.inflight === inflight) _state.inflight = null;
      });
  });

  return inflight;
}

async function _runInflight(opts, resolveOuter) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_SPAWN_TIMEOUT_MS;
  try {
    _record('pending', { lastError: null });
    const spawned = spawnDaemon();
    if (!spawned.ok) {
      _record('failed', { lastError: spawned.error });
      resolveOuter({ state: 'failed', runtime: null, lastError: spawned.error });
      return;
    }
    const rt = await waitForRuntime(timeoutMs);
    if (!rt) {
      _record('failed', { lastError: 'startup_timeout' });
      resolveOuter({ state: 'failed', runtime: null, lastError: 'startup_timeout' });
      return;
    }
    _record('running', { runtime: rt });
    resolveOuter({ state: 'running', runtime: rt, lastError: null });
  } catch (e) {
    const err = (e && e.message) || 'unknown';
    _record('failed', { lastError: err });
    resolveOuter({ state: 'failed', runtime: null, lastError: err });
  }
}

/**
 * Best-effort shutdown. Talks to the daemon's control API; if no daemon is
 * running, returns { ok: true, reason: 'not_running' }. Never throws.
 */
async function requestShutdown() {
  const rt = readRuntime();
  if (!rt || !rt.controlPort || !rt.controlToken || !isPidAlive(rt.pid)) {
    _record('idle', { runtime: null, lastError: null });
    return { ok: true, reason: 'not_running' };
  }
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: rt.controlPort,
        method: 'POST',
        path: '/shutdown',
        headers: { 'X-Control-Token': rt.controlToken },
        timeout: STATUS_PROBE_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        _record('idle', { runtime: null, lastError: null });
        resolve({ ok: res.statusCode === 200, reason: 'requested' });
      }
    );
    req.on('error', () => resolve({ ok: false, reason: 'control_unreachable' }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'control_timeout' });
    });
    req.end();
  });
}

/**
 * Non-blocking kick. Used by CLI bin/khy.js hooks and Vue mount handlers.
 * Errors are swallowed (the caller never awaits anything); only an stderr
 * line is written when something went wrong.
 */
function kickstartInBackground(reason = 'unknown') {
  ensureStarted().then(
    (result) => {
      if (result.state === 'failed' && process.env.KHY_DAEMON_DEBUG === '1') {
        // eslint-disable-next-line no-console
        console.warn(`[aiManageDaemonLifecycle] kickstart(${reason}) failed: ${result.lastError || 'unknown'}`);
      }
    },
    () => {
      /* ensureStarted() never throws, but be paranoid */
    }
  );
}

/**
 * Status snapshot for /api/daemon/status and CLI introspection.
 */
function snapshot() {
  return {
    state: _state.status,
    runtime: _state.runtime,
    lastError: _state.lastError,
    lastCheckedAt: _state.lastCheckedAt,
    enabled: _isAutoSpawnEnabled(),
    script: _scriptPath(),
    runtimeFile: _runtimeFile(),
  };
}

// For tests: reset module state between cases.
function _resetForTests() {
  _state = {
    status: 'idle',
    runtime: null,
    lastError: null,
    lastCheckedAt: 0,
    inflight: null,
  };
}

module.exports = {
  ensureStarted,
  requestShutdown,
  kickstartInBackground,
  snapshot,
  readRuntime,
  probeControl,
  isPidAlive,
  // Exposed for tests / advanced callers
  _resetForTests,
  _scriptPath,
  _runtimeFile,
  _isAutoSpawnEnabled,
  // 复活的 daemon 该带的命令行参数。导出是为了让测试能钉住「复活出来的 daemon
  // 不是纯 API 模式」——旧实现一个参数都不传，那个缺陷正是这样悄悄存在的。
  _daemonArgs,
  _resolveFrontendPaths,
};
