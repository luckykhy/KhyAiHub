'use strict';

/**
 * upstreamService — shared control plane for the Xiaoyue/OpenClaw upstream.
 *
 * The desktop app and the web admin use the same service so a green light means
 * the same thing in both places. Nothing here returns gateway tokens, shutdown
 * secrets, private keys, or raw credential files.
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { resolveAdbExecutableProbed, resolvePhoneBridgeConfig } = require('./domain/network/phone/phoneBridgeConfig');
const { buildAdbArgv, buildReviveArgv, redactSecrets } = require('./domain/network/phone/phoneBridgePolicy');

const PHONE_BRIDGE_PACKAGE = 'com.khyos.khy_os_client';
const PHONE_BRIDGE_STOP_COMPONENT = `${PHONE_BRIDGE_PACKAGE}/com.khyos.khy_os_client.bridge.BridgeService`;
const PHONE_BRIDGE_STOP_ACTION = 'com.khyos.khy_os_client.bridge.STOP';
const PHONE_BRIDGE_STATUS_PATH = '/sdcard/bridge-amoobridge/status.json';
const STEPCLAW_PACKAGE = 'com.stepos.stepclaw';
const STEPCLAW_GATEWAY_COMPONENT = `${STEPCLAW_PACKAGE}/.GatewayForegroundService`;
const STEPCLAW_SERVICE_COMPONENT = `${STEPCLAW_PACKAGE}/.service.StepClawService`;
const STEPCLAW_STOP_ACTION = 'com.stepos.stepclaw.action.STOP';
const GATEWAY_PORT = 18789;
const AMOO_LOCAL_PORT = 8897;
const AMOO_AGENTBUS_PORT = 18795;
const TARGETS = new Set(['local', 'phone', 'gateway', 'all']);
const MAX_ADB_OUTPUT = 64 * 1024;

function resolveRepoRoot(env = process.env) {
  const explicit = env.KHY_REPO_ROOT || env.KHYOS_DESKTOP_REPO_ROOT;
  if (explicit) return path.resolve(explicit);
  return path.resolve(__dirname, '../../../../../..');
}

function createUpstreamService(options = {}) {
  const env = options.env || process.env;
  const repoRoot = options.repoRoot || resolveRepoRoot(env);
  const spawnImpl = options.spawnImpl || spawn;
  const adbRunner = options.runAdb || null;
  const portProbe = options.probeHostPort || null;
  const modelUpstreamReader = options.modelUpstreamReader || null;
  const localProxyController = options.localProxyController || null;
  const logger = options.logger || (() => {});
  const now = options.now || (() => new Date());
  let xiaoyue = options.xiaoyue || null;

  function getXiaoyue() {
    if (xiaoyue) return xiaoyue;
    const file = path.join(repoRoot, 'core/scripts/xiaoyue-openai-proxy.cjs');
    if (!fs.existsSync(file)) throw new Error(`未找到 Xiaoyue 代理脚本：${file}`);
    xiaoyue = require(file);
    return xiaoyue;
  }

  function resolveAdbPath() {
    try {
      return getXiaoyue().resolveAdbPath(env);
    } catch {
      return resolveAdbExecutableProbed(env);
    }
  }

  function runAdb(args, timeoutMs = 10000) {
    if (adbRunner) return Promise.resolve(adbRunner(args, timeoutMs));
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(resolveAdbPath(), args, {
          windowsHide: true,
          env: { ...env, ADB_MDNS_OPENSCREEN: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(error);
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        finish(new Error(`ADB 命令超时（${timeoutMs}ms）`));
      }, Math.max(1, Number(timeoutMs) || 1));
      if (typeof timer.unref === 'function') timer.unref();
      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > MAX_ADB_OUTPUT) stdout = stdout.slice(-MAX_ADB_OUTPUT);
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > MAX_ADB_OUTPUT) stderr = stderr.slice(-MAX_ADB_OUTPUT);
      });
      child.once('error', (error) => finish(error));
      child.once('close', (code) => {
        if (code === 0) finish(null, { stdout, stderr });
        else finish(new Error(redactSecrets(stderr.trim() || stdout.trim() || `adb 退出码 ${code}`)));
      });
    });
  }

  function watchdogPaths() {
    const base = env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'KhyAIHub', 'upstream-watchdog')
      : path.join(os.homedir(), '.khyaihub', 'upstream-watchdog');
    return {
      dir: base,
      stopFile: path.join(base, 'intentional-stop.json'),
      statusFile: path.join(base, 'status.json'),
      logFile: path.join(base, 'watchdog.log'),
      tokenFile: path.join(base, 'amoo-token.txt'),
    };
  }

  function resolveAmooToken() {
    const explicit = String(env.KHY_AMOO_API_TOKEN || '').trim();
    if (explicit) return explicit;
    try {
      const stored = fs.readFileSync(watchdogPaths().tokenFile, 'utf8').trim();
      if (stored) return stored;
    } catch { /* fall through to legacy local token */ }
    return 'sk-real-token';
  }

  const amooToken = resolveAmooToken();

  function isIntentionallyStopped() {
    try { return JSON.parse(fs.readFileSync(watchdogPaths().stopFile, 'utf8')).stopped === true; }
    catch { return false; }
  }

  function setIntentionalStop(stopped) {
    const file = watchdogPaths().stopFile;
    try {
      if (!stopped) {
        fs.unlinkSync(file);
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ stopped: true, at: now().toISOString() }, null, 2) + '\n', { mode: 0o600 });
    } catch { /* best-effort latch */ }
  }

  async function ensureDevice() {
    const proxy = getXiaoyue();
    const preferred = env.KHY_PHONE_BRIDGE_SERIAL || env.XIAOYUE_ANDROID_SERIAL || env.ANDROID_SERIAL || '';
    const readRows = async () => {
      const result = await runAdb(['devices', '-l']);
      return proxy.parseAdbDevices(result.stdout);
    };
    let rows = await readRows();
    if (rows.some((row) => row.state === 'device')) {
      return { serial: proxy.selectAdbSerial(rows, preferred), config: { serial: proxy.selectAdbSerial(rows, preferred) } };
    }
    const mdns = await runAdb(['mdns', 'services']);
    const candidates = [];
    for (const line of String(mdns.stdout || '').split(/\r?\n/)) {
      if (!line.includes('_adb-tls-connect._tcp')) continue;
      const match = line.match(/([\d.]+:\d+)\s*$/);
      if (match) candidates.push(match[1]);
    }
    let lastError = null;
    for (const endpoint of candidates) {
      try {
        await runAdb(['connect', endpoint], 6000);
        rows = await readRows();
        if (rows.some((row) => row.state === 'device')) {
          const serial = proxy.selectAdbSerial(rows, preferred);
          return { serial, config: { serial } };
        }
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('没有在线的 Android 设备，且 mDNS 未发现可连接的 StepX 调试端口');
  }

  async function resolveDevice() {
    return ensureDevice();
  }

  async function readPhoneBridge() {
    try {
      const { serial, config } = await resolveDevice();
      const result = await runAdb(buildAdbArgv(config, ['shell', 'cat', PHONE_BRIDGE_STATUS_PATH]));
      let parsed = null;
      try { parsed = JSON.parse(result.stdout); } catch { /* fall back to port probe */ }
      const native = parsed?.amoo_native || parsed || {};
      const running = native.running === true || native.running === 'true';
      return {
        running,
        port: Number(native.port) || 8899,
        serial,
        backend: native.backend || null,
        agentbusLocalPort: Number(native.agentbus_local_port) || null,
        forwardError: native.agentbus_forward_error || null,
        lastError: native.last_error || null,
        lastSuccessAt: Number(native.last_success_at) || 0,
        lastModel: native.last_model || null,
        detail: running ? '手机 Khy OS Bridge 运行中' : '手机 Khy OS Bridge 未运行',
      };
    } catch (error) {
      return { running: false, port: 8899, detail: redactSecrets(error.message || String(error)) };
    }
  }

  async function portListening(port) {
    try {
      const { config } = await resolveDevice();
      const result = await runAdb(buildAdbArgv(config, ['shell', 'ss', '-ltn']));
      const needle = new RegExp(`[:.]${Number(port)}\\s`, 'm');
      return needle.test(result.stdout);
    } catch {
      return false;
    }
  }

  async function readGateway() {
    const running = await portListening(GATEWAY_PORT);
    return {
      running,
      port: GATEWAY_PORT,
      detail: running ? 'StepClaw OpenClaw 网关运行中' : 'StepClaw OpenClaw 网关未运行',
    };
  }

  function probeHostPort(port) {
    if (portProbe) return Promise.resolve(portProbe(port));
    return new Promise((resolve) => {
      if (!Number.isInteger(Number(port)) || Number(port) < 1) return resolve(false);
      const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(1200, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
  }

  function adapterRuntimePaths() {
    const base = env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'KhyAIHub', 'amoo-agentbus-proxy')
      : path.join(os.homedir(), '.khyaihub', 'amoo-agentbus-proxy');
    return {
      dir: base,
      file: path.join(base, 'runtime.json'),
      log: path.join(base, 'proxy.log'),
    };
  }

  function readAdapterRuntime() {
    try { return JSON.parse(fs.readFileSync(adapterRuntimePaths().file, 'utf8')); }
    catch { return null; }
  }

  async function readLocalProxy() {
    const running = await probeHostPort(AMOO_LOCAL_PORT);
    const runtime = readAdapterRuntime();
    return {
      running,
      forwardHealthy: running,
      port: AMOO_LOCAL_PORT,
      pid: runtime?.pid || null,
      baseUrl: `http://127.0.0.1:${AMOO_LOCAL_PORT}/v1`,
      detail: running
        ? '本机 Amoo AgentBus OpenAI 适配器运行中'
        : '本机 Amoo AgentBus OpenAI 适配器未运行',
    };
  }

  async function ensureLocalProxy() {
    if (localProxyController) return localProxyController.ensure();
    const current = await readLocalProxy();
    if (current.running) return { alreadyRunning: true, ...current };
    const { serial } = await resolveDevice();
    const script = path.join(repoRoot, 'core/scripts/amoo-agentbus-openai.cjs');
    if (!fs.existsSync(script)) throw new Error(`未找到 Amoo AgentBus 适配器：${script}`);
    const paths = adapterRuntimePaths();
    fs.mkdirSync(paths.dir, { recursive: true });
    const tokenPaths = watchdogPaths();
    fs.mkdirSync(tokenPaths.dir, { recursive: true });
    fs.writeFileSync(tokenPaths.tokenFile, amooToken + '\n', { mode: 0o600 });
    const logFd = fs.openSync(paths.log, 'a');
    const spawnEnv = {
      ...env,
      KHY_OPENCLAW_LOCAL_PORT: String(AMOO_LOCAL_PORT),
      KHY_AMOO_AGENTBUS_PORT: String(AMOO_AGENTBUS_PORT),
      KHY_PHONE_BRIDGE_ADB: resolveAdbPath(),
      KHY_PHONE_BRIDGE_SERIAL: serial,
      KHY_AMOO_API_TOKEN: amooToken,
    };
    if (process.versions.electron) spawnEnv.ELECTRON_RUN_AS_NODE = '1';
    let child;
    try {
      child = spawnImpl(process.execPath, [script], {
        detached: true,
        windowsHide: true,
        env: spawnEnv,
        stdio: ['ignore', logFd, logFd],
      });
    } finally {
      fs.closeSync(logFd);
    }
    child.unref();
    fs.writeFileSync(paths.file, JSON.stringify({
      pid: child.pid,
      port: AMOO_LOCAL_PORT,
      agentBusPort: AMOO_AGENTBUS_PORT,
      serial,
      startedAt: now().toISOString(),
    }, null, 2) + '\n', { mode: 0o600 });
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const next = await readLocalProxy();
      if (next.running) return { alreadyRunning: false, ...next };
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('Amoo AgentBus 适配器启动超时，请检查日志');
  }

  async function stopLocalProxy() {
    if (localProxyController) return localProxyController.stop();
    const runtime = readAdapterRuntime();
    if (!runtime?.pid) return { ok: true, wasRunning: false, managed: false };
    try { process.kill(runtime.pid); } catch { /* already gone */ }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && await probeHostPort(AMOO_LOCAL_PORT)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    try { fs.unlinkSync(adapterRuntimePaths().file); } catch { /* already gone */ }
    return { ok: true, wasRunning: true, managed: true };
  }

  function probeLoopbackUrl(rawUrl) {
    return new Promise((resolve) => {
      let target;
      try {
        target = new URL(rawUrl);
      } catch {
        resolve({ configuredUrl: rawUrl, reachable: false, detail: '模型上游 URL 无效' });
        return;
      }
      const host = target.hostname.replace(/^\[/, '').replace(/\]$/, '');
      if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
        resolve({ configuredUrl: rawUrl, reachable: false, detail: '非本机模型上游，跳过自动探测' });
        return;
      }
      const remotePort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
      let forwardPort;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      (async () => {
        try {
          const { config } = await resolveDevice();
          const forwarded = await runAdb(buildAdbArgv(config, ['forward', 'tcp:0', `tcp:${remotePort}`]));
          forwardPort = Number(forwarded.stdout.trim());
          if (!Number.isInteger(forwardPort) || forwardPort < 1) throw new Error('ADB 未返回模型上游转发端口');
          const pathname = `${target.pathname.replace(/\/$/, '')}/models`;
          const result = await new Promise((resolveProbe, rejectProbe) => {
            const req = http.request({
              hostname: '127.0.0.1',
              port: forwardPort,
              path: pathname,
              method: 'GET',
              timeout: 4000,
              headers: { Connection: 'close' },
            }, (res) => {
              res.resume();
              res.on('end', () => resolveProbe({ status: res.statusCode || 0 }));
            });
            req.on('timeout', () => req.destroy(new Error('模型上游探测超时')));
            req.on('error', rejectProbe);
            req.end();
          });
          finish({
            configuredUrl: rawUrl,
            reachable: true,
            httpStatus: result.status,
            detail: result.status === 200 ? '模型上游可达' : `模型上游返回 HTTP ${result.status}`,
          });
        } catch (error) {
          finish({ configuredUrl: rawUrl, reachable: false, detail: redactSecrets(error.message || String(error)) });
        } finally {
          if (forwardPort) {
            try {
              const { config } = await resolveDevice();
              await runAdb(buildAdbArgv(config, ['forward', '--remove', `tcp:${forwardPort}`]), 5000);
            } catch { /* best-effort cleanup */ }
          }
        }
      })();
    });
  }

  async function inspectOpenClawUpstream() {
    const proxy = getXiaoyue();
    const forward = await proxy.ensureGatewayForward({ env });
    let session;
    try {
      const connected = await proxy.connectGateway({ env, forwardPort: forward.forwardPort });
      session = connected.session;
      const health = await session.request('health', {}, 10000);
      let snapshot = null;
      try { snapshot = await session.request('config.get', {}, 10000); } catch { /* config may be unavailable */ }
      const root = snapshot?.config || snapshot || {};
      const providers = root?.models?.providers || {};
      const firstProvider = Object.values(providers)[0];
      const configuredUrl = firstProvider?.baseUrl || null;
      const upstream = configuredUrl
        ? await probeLoopbackUrl(configuredUrl)
        : { configuredUrl: null, reachable: false, detail: 'OpenClaw 未配置模型上游' };
      return { ...upstream, gatewayHealth: health };
    } finally {
      if (session) session.close();
      await proxy.removeGatewayForward({ ...forward, env });
    }
  }

  async function readOpenClawUpstream() {
    try {
      return await inspectOpenClawUpstream();
    } catch (error) {
      return { configuredUrl: null, reachable: false, detail: redactSecrets(error.message || String(error)) };
    }
  }

  async function inspectNativeUpstream() {
    const result = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: AMOO_LOCAL_PORT,
        path: '/v1/models',
        method: 'GET',
        timeout: 5000,
        headers: { Authorization: `Bearer ${amooToken}`, Connection: 'close' },
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; if (body.length > 4096) body = body.slice(0, 4096); });
        res.on('end', () => resolve({ status: res.statusCode || 0, body }));
      });
      req.on('timeout', () => req.destroy(new Error('Amoo 原生模型上游探测超时')));
      req.on('error', reject);
      req.end();
    });
    let models = [];
    try { models = JSON.parse(result.body).data?.map((item) => item.id).filter(Boolean) || []; } catch { /* ignore */ }
    return {
      configuredUrl: `http://127.0.0.1:${AMOO_LOCAL_PORT}/v1`,
      reachable: result.status === 200,
      httpStatus: result.status,
      models,
      detail: result.status === 200 ? 'Amoo 原生模型上游可达' : `Amoo 原生模型上游返回 HTTP ${result.status}`,
    };
  }

  async function readModelUpstream() {
    if (modelUpstreamReader) return modelUpstreamReader();
    try {
      return await inspectNativeUpstream();
    } catch (error) {
      return { configuredUrl: `http://127.0.0.1:${AMOO_LOCAL_PORT}/v1`, reachable: false, detail: redactSecrets(error.message || String(error)) };
    }
  }

  async function status() {
    const [localProxy, phoneBridge, gateway, modelUpstream] = await Promise.all([
      readLocalProxy(),
      readPhoneBridge(),
      readGateway(),
      readModelUpstream(),
    ]);
    return {
      ok: true,
      checkedAt: now().toISOString(),
      intentionalStop: isIntentionallyStopped(),
      localProxy,
      phoneBridge,
      gateway,
      modelUpstream,
    };
  }

  async function startPhoneBridge() {
    const current = await readPhoneBridge();
    if (current.running) return { alreadyRunning: true, ...current };
    const { config } = await resolveDevice();
    await runAdb(buildReviveArgv(config));
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const current = await readPhoneBridge();
      if (current.running) return current;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('手机 Khy OS Bridge 启动后仍未就绪');
  }

  async function stopPhoneBridge() {
    const { config } = await resolveDevice();
    await runAdb(buildAdbArgv(config, [
      'shell', 'am', 'start-service',
      '-n', PHONE_BRIDGE_STOP_COMPONENT,
      '-a', PHONE_BRIDGE_STOP_ACTION,
    ]));
  }

  async function startGateway() {
    const current = await readGateway();
    if (current.running) return { alreadyRunning: true, ...current };
    const { config } = await resolveDevice();
    try {
      await runAdb(buildAdbArgv(config, ['shell', 'am', 'start-service', '-n', STEPCLAW_GATEWAY_COMPONENT]));
    } catch (error) {
      logger(`[upstream] direct gateway start failed: ${error.message}`);
      await runAdb(buildAdbArgv(config, ['shell', 'am', 'start-service', '-n', STEPCLAW_SERVICE_COMPONENT]));
    }
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const current = await readGateway();
      if (current.running) return current;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('StepClaw 网关启动后仍未监听 18789');
  }

  async function stopGateway() {
    const { config } = await resolveDevice();
    await runAdb(buildAdbArgv(config, [
      'shell', 'am', 'start-service',
      '-n', STEPCLAW_GATEWAY_COMPONENT,
      '-a', STEPCLAW_STOP_ACTION,
    ]));
  }

  async function recoverModelUpstream() {
    try {
      const bridge = await startPhoneBridge();
      const local = await ensureLocalProxy();
      return { attempted: true, bridge, local, ...(await readModelUpstream()) };
    } catch (error) {
      return { attempted: true, reachable: false, detail: redactSecrets(error.message || String(error)) };
    }
  }

  async function start(target = 'all') {
    if (!TARGETS.has(target)) throw new Error(`未知上游目标：${target}`);
    if (target === 'all') setIntentionalStop(false);
    const result = { ok: true, target, actions: {} };
    if (target === 'all' || target === 'phone') result.actions.phoneBridge = await startPhoneBridge();
    if (target === 'all' || target === 'gateway') result.actions.gateway = await startGateway();
    if (target === 'all' || target === 'local') result.actions.localProxy = await ensureLocalProxy();
    result.status = await status();
    if (target === 'all' && !result.status.modelUpstream.reachable) {
      result.actions.modelUpstreamRecovery = await recoverModelUpstream();
      result.status = await status();
    }
    return result;
  }

  async function stop(target = 'all') {
    if (!TARGETS.has(target)) throw new Error(`未知上游目标：${target}`);
    if (target === 'all') setIntentionalStop(true);
    const result = { ok: true, target, actions: {} };
    if (target === 'all' || target === 'local') result.actions.localProxy = await stopLocalProxy();
    if (target === 'all' || target === 'gateway') result.actions.gateway = await stopGateway();
    if (target === 'all' || target === 'phone') result.actions.phoneBridge = await stopPhoneBridge();
    result.status = await status();
    return result;
  }

  async function keepalive() {
    if (isIntentionallyStopped()) {
      return { ok: true, skipped: true, reason: 'intentional_stop', status: await status() };
    }
    const before = await status();
    const actions = {};
    const errors = {};
    if (!before.phoneBridge.running) {
      try { actions.phoneBridge = await startPhoneBridge(); } catch (error) { errors.phoneBridge = redactSecrets(error.message || String(error)); }
    }
    if (!before.gateway.running) {
      try { actions.gateway = await startGateway(); } catch (error) { errors.gateway = redactSecrets(error.message || String(error)); }
    }
    if (!before.localProxy.running || !before.modelUpstream.reachable) {
      try {
        if (before.localProxy.running && !before.modelUpstream.reachable) await stopLocalProxy();
        actions.localProxy = await ensureLocalProxy();
      } catch (error) { errors.localProxy = redactSecrets(error.message || String(error)); }
    }
    const current = await status();
    if (!current.modelUpstream.reachable && !errors.localProxy) {
      try { actions.modelUpstreamRecovery = await recoverModelUpstream(); } catch (error) { errors.modelUpstream = redactSecrets(error.message || String(error)); }
    }
    return { ok: Object.keys(errors).length === 0, actions, errors, status: await status() };
  }

  async function diagnose() {
    const [current, openClawUpstream] = await Promise.all([status(), readOpenClawUpstream()]);
    return { ok: true, checkedAt: current.checkedAt, ...current, openClawUpstream };
  }

  return { status, start, stop, diagnose, keepalive, isIntentionallyStopped };
}

module.exports = {
  createUpstreamService,
  resolveRepoRoot,
  TARGETS,
  PHONE_BRIDGE_STATUS_PATH,
  STEPCLAW_GATEWAY_COMPONENT,
  STEPCLAW_STOP_ACTION,
};
