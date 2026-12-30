'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-idle-keepalive-'));

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function portOpen(port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); resolve(false); });
  });
}

function hasKeytool() {
  try { wssMod.findKeytool(); return true; } catch { return false; }
}

function makeSpawner() {
  return function spawnServer(extraEnv, port) {
    const envFile = path.join(TMP, `env-${port}.env`);
    fs.writeFileSync(envFile, '');
    const childEnv = { ...process.env };
    delete childEnv.DOCKER;
    delete childEnv.IDLE_SHUTDOWN;
    delete childEnv.KHY_DEVICE_LINK_AUTOSTART;
    delete childEnv.KHY_PHONE_BRIDGE;
    Object.assign(childEnv, {
      PORT: String(port),
      KHY_ENV_FILE: envFile,
      KHY_DATA_HOME: path.join(TMP, `data-${port}`),
      KHY_PROJECT_DATA_HOME: path.join(TMP, `project-${port}`),
      KHY_QUIET_STARTUP: '1',
      KHY_SESSION_WATCHDOG: '0',
      IDLE_SHUTDOWN_MS: '700',
      ...extraEnv,
    });
    const child = spawn(process.execPath, [path.join(BACKEND_ROOT, 'server.js')], {
      cwd: BACKEND_ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', (c) => { output += String(c); if (output.length > 20000) output = output.slice(-20000); });
    child.stderr.on('data', (c) => { output += String(c); if (output.length > 20000) output = output.slice(-20000); });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    return {
      child,
      output: () => output,
      exited,
      async waitPortOpen(timeoutMs = 15000) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (child.exitCode !== null) return false;
          if (await portOpen(port)) return true;
          await new Promise((r) => setTimeout(r, 120));
        }
        return false;
      },
      async waitExit(timeoutMs) {
        return Promise.race([
          exited,
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), timeoutMs)),
        ]);
      },
      kill() {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      },
    };
  };
}

test('子进程集成：autostart 启用时无客户端 > IDLE_SHUTDOWN_MS 仍存活；AUTOSTART=0 恢复旧的空闲退出', { timeout: 120000 }, async (t) => {
  const spawnServer = makeSpawner();
  const portA = await freePort();
  const keepAlive = spawnServer({
    KHY_DEVICE_LINK_AUTOSTART: '1',
  }, portA);
  t.after(() => { keepAlive.kill(); });
  const opened = await keepAlive.waitPortOpen();
  assert.equal(opened, true, `server 未监听端口 ${portA}\n${keepAlive.output().slice(-1500)}`);
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(keepAlive.child.exitCode, null, `autostart 启用时不应 idle 退出\n${keepAlive.output().slice(-1500)}`);
  assert.equal(await portOpen(portA), true, '超过 IDLE_SHUTDOWN_MS 后端口仍应可连');
  keepAlive.kill();
  await keepAlive.waitExit(5000);

  const portB = await freePort();
  const idleExit = spawnServer({
    KHY_DEVICE_LINK_AUTOSTART: '0',
  }, portB);
  t.after(() => { idleExit.kill(); });
  const openedB = await idleExit.waitPortOpen();
  assert.equal(openedB, true, `server 未监听端口 ${portB}\n${idleExit.output().slice(-1500)}`);
  const exitInfo = await idleExit.waitExit(8000);
  assert.notEqual(exitInfo.timeout, true, `AUTOSTART=0 时应按旧行为 idle 退出\n${idleExit.output().slice(-1500)}`);
  assert.equal(exitInfo.code, 0, `idle 退出码应为 0，实际 ${JSON.stringify(exitInfo)}`);
});

test('子进程集成：无客户端仍存活，随后模拟手机经 admin 登记 + WSS auth:ok 成功', { timeout: 180000 }, async (t) => {
  const certFixture = copyLocalPinnedCertFixture();
  if (!certFixture && !hasKeytool()) {
    t.skip('本机没有 keytool（JDK）也没有 legacy 证书夹具，生成不了 TLS 证书；不是实现问题');
    return;
  }
  if (certFixture) t.after(() => { try { fs.rmSync(certFixture, { recursive: true, force: true }); } catch { /* noop */ } });
  const spawnServer = makeSpawner();
  const port = await freePort();
  const wssPort = await freePort();
  const adminPort = await freePort();
  const certEnv = certFixture
    ? { KHY_DEVICE_LINK_DATA_DIR: certFixture }
    : {
      KHY_DEVICE_LINK_ALLOW_NEW_CERT: '1',
      KHY_DEVICE_LINK_DATA_DIR: path.join(TMP, `cert-${port}`),
    };
  const server = spawnServer({
    KHY_DEVICE_LINK_AUTOSTART: '1',
    ...certEnv,
    KHY_DEVICE_LINK_PORT: String(wssPort),
    KHY_DEVICE_LINK_ADMIN_PORT: String(adminPort),
    KHY_DEVICE_LINK_MAX_DEVICES: '8',
    IDLE_SHUTDOWN_MS: '600',
  }, port);
  t.after(() => { server.kill(); });
  assert.equal(await server.waitPortOpen(), true, `server 未监听\n${server.output().slice(-1500)}`);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(server.child.exitCode, null, `无客户端超过阈值仍应存活\n${server.output().slice(-1500)}`);

  // 等设备链路 runtime 文件落盘（证书已由 ALLOW_NEW_CERT 生成 + WSS 已监听）
  const runtimeFile = path.join(TMP, `project-${port}`, 'T1-domains', '_unsorted', 'bridge', 'device-link-runtime.json');
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(runtimeFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(fs.existsSync(runtimeFile), true, `runtime 文件未生成\n${server.output().slice(-2000)}`);
  const rt = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  assert.equal(rt.pid, server.child.pid);
  assert.ok(rt.adminPort > 0 && rt.wssPort > 0 && rt.adminToken);
  assert.equal(JSON.stringify(rt).includes(undefined), false);

  // 模拟手机：经 admin 登记（带 token）→ WSS auth:ok
  const crypto = require('node:crypto');
  const http = require('node:http');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = der.toString('base64');
  const deviceId = crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
  const reg = await new Promise((resolve) => {
    const payload = JSON.stringify({ deviceId, publicKey: publicKeyB64, platform: 'android' });
    const req = http.request({
      host: '127.0.0.1',
      port: rt.adminPort,
      path: '/devices/register',
      method: 'POST',
      timeout: 5000,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-khy-admin-token': rt.adminToken,
      },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); } catch { resolve({ status: res.statusCode, body: null }); } });
    });
    req.on('error', (err) => resolve({ status: 0, body: String(err && err.message) }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
    req.end(payload);
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));

  const WebSocket = require('ws');
  const authMsg = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${rt.wssPort}`, { rejectUnauthorized: false });
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* gone */ } reject(new Error('auth timeout')); }, 8000);
    ws.on('open', () => {
      const ts = Date.now();
      const sig = crypto
        .sign('sha256', Buffer.from(`${deviceId}|${ts}`, 'utf8'), { key: privateKey, dsaEncoding: 'der' })
        .toString('base64');
      ws.send(JSON.stringify({ type: 'auth', deviceId, publicKey: publicKeyB64, ts, sig, platform: 'android', deviceName: 'Sim' }));
    });
    ws.on('message', (buf) => {
      let msg = null;
      try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
      if (!msg || (msg.type !== 'auth:ok' && msg.type !== 'auth:error')) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* gone */ }
      resolve(msg);
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  assert.equal(authMsg.type, 'auth:ok', JSON.stringify(authMsg));
  assert.equal(authMsg.userId, '0');
});
