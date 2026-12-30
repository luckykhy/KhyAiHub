'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f04-phone-push-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const deviceLinkRuntime = require('../../src/utils/deviceLinkRuntime');
const phoneFacade = require('../../src/services/domain/network/phone');
const { handlePhone } = require('../../src/cli/handlers/phone');

const ENV_KEYS = ['KHY_PHONE_BRIDGE', 'KHY_PHONE_BRIDGE_SERIAL'];
const savedEnv = {};
for (const key of ENV_KEYS) {
  savedEnv[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
  delete process.env[key];
}

let caseSeq = 0;
function tmpDir(name) {
  const dir = path.join(TMP, `${name}-${++caseSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test.after(() => {
  try { deviceLinkRuntime.clearDeviceLinkRuntime(); } catch { /* noop */ }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

function stripAnsi(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u009b[0-9;?]*[ -/]*[@-~]/g, '');
}

function writeRuntime(port, token = 'tok-cli-admin') {
  deviceLinkRuntime.writeDeviceLinkRuntime({
    adminPort: port,
    wssPort: 18792,
    adminToken: token,
    fingerprint: 'f'.repeat(64),
    publicKeyB64: 'pub',
    pinMatch: true,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  });
}

function makeFakeClient({ serial = '', pushResult = null, detectThrows = false } = {}) {
  const calls = { detectSerial: 0, pushFile: [] };
  return {
    calls,
    async detectSerial() {
      calls.detectSerial += 1;
      if (detectThrows) throw new Error('adb unavailable');
      return { ok: true, serial, serialSource: 'env' };
    },
    async pushFile(options) {
      calls.pushFile.push(options);
      if (pushResult) return pushResult(options);
      const stat = fs.statSync(options.localPath);
      return { ok: true, localPath: options.localPath, remotePath: options.remotePath, bytes: stat.size };
    },
  };
}

async function withPushHarness(fakeClient, fn) {
  const originalGet = phoneFacade.getPhoneBridgeClient;
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  let captured = '';
  const capture = (...args) => {
    captured += `${args.map((a) => String(a)).join(' ')}\n`;
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  phoneFacade.getPhoneBridgeClient = () => fakeClient;
  try {
    const result = await fn();
    return { result, output: stripAnsi(captured) };
  } finally {
    phoneFacade.getPhoneBridgeClient = originalGet;
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}

function createMockAdmin({
  devices = [],
  token = 'tok-cli-admin',
  failState = false,
  failPush = false,
  failManifest = false,
} = {}) {
  const jobs = new Map();
  const requests = { state: 0, manifest: [], push: [], jobGets: 0, unauthorized: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const address = server.address();
      const expectedHost = `127.0.0.1:${address ? address.port : 0}`;
      const host = String(req.headers.host || '').toLowerCase();
      if (req.headers['x-khy-admin-token'] !== token || host !== expectedHost) {
        requests.unauthorized += 1;
        return send(401, { ok: false, error: 'unauthorized' });
      }
      if (req.method === 'GET' && url.pathname === '/state') {
        requests.state += 1;
        if (failState) return send(503, { ok: false, error: 'admin unavailable' });
        return send(200, {
          ok: true,
          devices,
          link: { state: devices.length > 0 ? 'connected' : 'idle', auth: devices.length > 0 ? 'ok' : 'none' },
        });
      }
      if (req.method === 'POST' && url.pathname === '/transfer/manifest') {
        if (failManifest) return send(500, { ok: false, error: 'admin transfer error' });
        let body;
        try { body = JSON.parse(raw.toString('utf8')); } catch { return send(400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON' }); }
        const manifest = body.manifest && typeof body.manifest === 'object' ? body.manifest : body;
        const jobId = body.jobId || body.job_id;
        const page = Number(manifest.page) || 1;
        const pageCount = Number(manifest.page_count) || 1;
        const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
        requests.manifest.push({
          deviceId: body.deviceId,
          jobId,
          page,
          page_count: pageCount,
          total_entries: manifest.total_entries,
          total_bytes: manifest.total_bytes,
          final: manifest.final === true,
          entries,
          rawLength: raw.length,
          contentType: req.headers['content-type'],
        });
        let job = jobs.get(jobId);
        if (!job) {
          job = {
            jobId,
            deviceId: body.deviceId,
            state: 'manifest',
            page_count: pageCount,
            pages_received: 0,
            pages_acked: 0,
            entries: Number(manifest.total_entries) || entries.length,
            total_bytes: Number(manifest.total_bytes) || 0,
            offset: 0,
            progress: 0,
            error: null,
            items: [],
          };
          jobs.set(jobId, job);
        }
        job.pages_received += 1;
        for (const entry of entries) {
          if (!job.items.some((i) => i.path === entry.path)) {
            job.items.push({
              path: entry.path,
              size: Number(entry.size) || 0,
              state: 'pending',
              offset: 0,
              error: null,
            });
          }
        }
        return send(202, {
          ok: true,
          jobId,
          manifestId: manifest.manifest_id,
          page,
          pageCount,
          state: job.state,
          forwarded: true,
        });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/transfer/job/')) {
        requests.jobGets += 1;
        const id = decodeURIComponent(url.pathname.slice('/transfer/job/'.length));
        const job = jobs.get(id);
        if (!job) return send(404, { ok: false, code: 'NOT_FOUND', error: '传输任务不存在或已过期' });
        if (job.state === 'manifest') {
          if (job.pages_acked < job.page_count && job.pages_received > job.pages_acked) {
            job.pages_acked += 1;
            if (job.pages_acked === job.page_count) job.state = 'ready';
          }
        } else if (job.state === 'transferring') {
          for (const item of job.items) {
            if (item.state === 'offered') {
              item.state = 'done';
              item.offset = item.size;
            }
          }
          job.offset = job.items.reduce((sum, item) => sum + (item.state === 'done' ? item.size : item.offset || 0), 0);
          job.progress = job.total_bytes > 0 ? Math.min(1, job.offset / job.total_bytes) : 0;
          if (job.items.length > 0 && job.items.every((item) => item.state === 'done')) {
            job.state = 'complete';
            job.offset = job.total_bytes;
            job.progress = 1;
          }
        }
        return send(200, { ok: true, job, ...job });
      }
      if (req.method === 'POST' && url.pathname === '/transfer/push') {
        const jobId = url.searchParams.get('jobId');
        const entryPath = url.searchParams.get('path');
        const job = jobs.get(jobId);
        if (job && job.state === 'manifest') {
          return send(409, { ok: false, code: 'INVALID_STATE', error: '清单尚未全部确认：请等待 job ready 后再上传' });
        }
        if (failPush) {
          return send(404, { ok: false, code: 'DEVICE_NOT_CONNECTED', error: '目标设备不在线：请确认手机已连接后重试' });
        }
        if (!job) return send(404, { ok: false, code: 'NOT_FOUND', error: '任务不存在' });
        const entry = job.items.find((item) => item.path === entryPath);
        if (!entry) return send(404, { ok: false, code: 'NOT_FOUND', error: '清单条目不存在' });
        if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/octet-stream') {
          return send(415, { ok: false, code: 'unsupported_media_type', error: '需要 application/octet-stream' });
        }
        const declared = Number(req.headers['content-length']);
        if (!Number.isInteger(declared) || declared !== raw.length || declared !== entry.size) {
          return send(400, { ok: false, code: 'content_length_mismatch', error: 'Content-Length 与条目大小不一致' });
        }
        requests.push.push({
          jobId,
          path: entryPath,
          bytes: raw.length,
          content: raw,
          sha256: crypto.createHash('sha256').update(raw).digest('hex'),
        });
        entry.state = 'offered';
        entry.offset = 0;
        job.state = 'transferring';
        return send(200, {
          ok: true,
          jobId,
          path: entryPath,
          received: raw.length,
          sha256: requests.push[requests.push.length - 1].sha256,
          state: 'transferring',
          entry: { path: entryPath, state: 'offered', offset: 0 },
        });
      }
      return send(404, { ok: false, error: 'not_found' });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        token,
        jobs,
        requests,
        close: () => new Promise((res) => server.close(res)),
      });
    });
  });
}

test('在线单文件：读 runtime adminPort/adminToken，经 /state 选唯一在线设备 → manifest → push → 轮询完成，不走 adb', async (t) => {
  const local = path.join(tmpDir('single'), 'hello.txt');
  fs.writeFileSync(local, 'hello world');
  const mock = await createMockAdmin({
    devices: [{ deviceId: 'dev-one', platform: 'android', deviceName: 'Pixel 8', serial: 'SER-1' }],
  });
  t.after(async () => { await mock.close(); });
  writeRuntime(mock.port, mock.token);
  const client = makeFakeClient();

  const { result, output } = await withPushHarness(client, () => handlePhone('push', [local, '/sdcard/Download/hi.txt']));
  assert.equal(result, true);
  assert.match(output, /已通过设备直连推送/);
  assert.match(output, /dev-one/);
  assert.equal(client.calls.pushFile.length, 0, '直连成功不得回落 adb');
  assert.equal(mock.requests.unauthorized, 0, 'adminToken/Host 必须正确');
  assert.equal(mock.requests.state, 1);
  assert.equal(mock.requests.manifest.length, 1);
  const sent = mock.requests.manifest[0];
  assert.equal(sent.deviceId, 'dev-one');
  assert.equal(sent.page, 1);
  assert.equal(sent.page_count, 1);
  assert.equal(sent.final, true);
  assert.deepEqual(sent.entries, [{ path: 'hi.txt', size: 11, is_dir: false }]);
  assert.equal(mock.requests.push.length, 1);
  assert.equal(mock.requests.push[0].path, 'hi.txt');
  assert.equal(mock.requests.push[0].bytes, 11);
  assert.equal(mock.requests.push[0].content.toString('utf8'), 'hello world');
  assert.equal(mock.jobs.get(sent.jobId).state, 'complete');
});

test('在线目录分页 manifest：501 个文件 → 2 页（500+1）逐页提交，等 job ready 后逐 entry 上传并轮询', { timeout: 60000 }, async (t) => {
  const localDir = tmpDir('dir-501');
  for (let i = 0; i < 501; i++) {
    const name = `file-${String(i).padStart(4, '0')}.txt`;
    fs.writeFileSync(path.join(localDir, name), 'x');
  }
  const mock = await createMockAdmin({
    devices: [{ deviceId: 'dev-dir', platform: 'android', deviceName: 'DirPhone' }],
  });
  t.after(async () => { await mock.close(); });
  writeRuntime(mock.port, mock.token);
  const client = makeFakeClient();

  const startedAt = Date.now();
  const { result, output } = await withPushHarness(
    client,
    () => handlePhone('push', [localDir, '/sdcard/Download/bulk']),
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result, true);
  assert.match(output, /已通过设备直连推送/);
  assert.match(output, /501 个文件/);
  assert.equal(client.calls.pushFile.length, 0);
  assert.equal(mock.requests.manifest.length, 2, '501 条必须拆成 2 页');
  assert.equal(mock.requests.manifest[0].page, 1);
  assert.equal(mock.requests.manifest[0].page_count, 2);
  assert.equal(mock.requests.manifest[0].entries.length, 500);
  assert.equal(mock.requests.manifest[0].final, false);
  assert.equal(mock.requests.manifest[1].page, 2);
  assert.equal(mock.requests.manifest[1].page_count, 2);
  assert.equal(mock.requests.manifest[1].entries.length, 1);
  assert.equal(mock.requests.manifest[1].final, true);
  assert.ok(mock.requests.manifest[0].entries.every((e) => e.path.startsWith('bulk/')));
  assert.equal(mock.requests.push.length, 501);
  assert.equal(mock.requests.push[0].path, 'bulk/file-0000.txt');
  assert.equal(mock.requests.push[500].path, 'bulk/file-0500.txt');
  assert.ok(mock.requests.push.every((p) => p.bytes === 1));
  const jobId = mock.requests.manifest[0].jobId;
  assert.equal(mock.jobs.get(jobId).state, 'complete');
  assert.equal(mock.requests.manifest[0].deviceId, 'dev-dir');
  assert.ok(elapsedMs < 30000, `501 文件在线推送耗时 ${elapsedMs}ms`);
});

test('离线/服务失败/无 runtime 回落 adb：文件可用 adb 完成，目录不回落并如实说明', async (t) => {
  const local = path.join(tmpDir('fallback'), 'data.bin');
  fs.writeFileSync(local, '1234567890');

  // 1) 在线设备 0 台 → 回落 adb。
  const offline = await createMockAdmin({ devices: [] });
  t.after(async () => { await offline.close(); });
  writeRuntime(offline.port, offline.token);
  let client = makeFakeClient();
  let run = await withPushHarness(client, () => handlePhone('push', [local, '/sdcard/Download/data.bin']));
  assert.equal(run.result, true);
  assert.match(run.output, /回落 adb/);
  assert.match(run.output, /已回落 adb 推送/);
  assert.equal(client.calls.pushFile.length, 1);
  assert.equal(client.calls.pushFile[0].localPath, local);
  assert.equal(client.calls.pushFile[0].remotePath, '/sdcard/Download/data.bin');
  assert.equal(offline.requests.manifest.length, 0);

  // 2) admin /state 503 → 回落 adb。
  const failed = await createMockAdmin({
    devices: [{ deviceId: 'dev-one', platform: 'android' }],
    failState: true,
  });
  t.after(async () => { await failed.close(); });
  writeRuntime(failed.port, failed.token);
  client = makeFakeClient();
  run = await withPushHarness(client, () => handlePhone('push', [local, '/sdcard/Download/data.bin']));
  assert.match(run.output, /回落 adb/);
  assert.match(run.output, /已回落 adb 推送/);
  assert.equal(client.calls.pushFile.length, 1);
  assert.equal(failed.requests.manifest.length, 0);

  // 3) runtime 缺失（无 adminToken） → 回落 adb。
  deviceLinkRuntime.clearDeviceLinkRuntime();
  client = makeFakeClient();
  run = await withPushHarness(client, () => handlePhone('push', [local, '/sdcard/Download/data.bin']));
  assert.match(run.output, /回落 adb/);
  assert.match(run.output, /已回落 adb 推送/);
  assert.equal(client.calls.pushFile.length, 1);

  // 4) 目录 + 离线：不回落 adb（adb push 不承接目录），说明下一步。
  const dir = tmpDir('dir-offline');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
  writeRuntime(offline.port, offline.token);
  client = makeFakeClient();
  run = await withPushHarness(client, () => handlePhone('push', [dir, '/sdcard/Download/dir-offline']));
  assert.match(run.output, /目录推送无法回落 adb/);
  assert.equal(client.calls.pushFile.length, 0);
  assert.equal(offline.requests.manifest.length, 0);
});

test('在线推送失败回落 adb：push 返回 DEVICE_NOT_CONNECTED 时文件回落 adb', async (t) => {
  const local = path.join(tmpDir('pushfail'), 'retry.bin');
  fs.writeFileSync(local, 'abcdef');
  const mock = await createMockAdmin({
    devices: [{ deviceId: 'dev-one', platform: 'android' }],
    failPush: true,
  });
  t.after(async () => { await mock.close(); });
  writeRuntime(mock.port, mock.token);
  const client = makeFakeClient();
  const { output } = await withPushHarness(client, () => handlePhone('push', [local, '/sdcard/Download/retry.bin']));
  assert.match(output, /回落 adb/);
  assert.match(output, /已回落 adb 推送/);
  assert.equal(mock.requests.manifest.length, 1);
  assert.equal(client.calls.pushFile.length, 1);
  assert.equal(client.calls.pushFile[0].remotePath, '/sdcard/Download/retry.bin');
});

test('多设备在线：按 serial 精确匹配；匹配不到报 multiple_devices_online 列候选且不猜、不推送', async (t) => {
  const local = path.join(tmpDir('multi'), 'multi.txt');
  fs.writeFileSync(local, 'multi');
  const devices = [
    { deviceId: 'dev-a', platform: 'android', deviceName: 'Phone A', serial: 'SERIAL-A' },
    { deviceId: 'dev-b', platform: 'android', deviceName: 'Phone B', serial: 'SERIAL-B' },
  ];
  const mock1 = await createMockAdmin({ devices });
  t.after(async () => { await mock1.close(); });
  writeRuntime(mock1.port, mock1.token);

  // 串号不匹配任何在线候选 → 报错并列出候选，不提交 manifest、不回落 adb。
  let client = makeFakeClient({ serial: 'UNKNOWN-999' });
  let run = await withPushHarness(client, () => handlePhone('push', [local, '/sdcard/Download/multi.txt']));
  assert.match(run.output, /multiple_devices_online/);
  assert.match(run.output, /dev-a/);
  assert.match(run.output, /dev-b/);
  assert.match(run.output, /KHY_PHONE_BRIDGE_SERIAL/);
  assert.equal(mock1.requests.manifest.length, 0);
  assert.equal(mock1.requests.push.length, 0);
  assert.equal(client.calls.pushFile.length, 0);

  // 串号精确匹配 dev-b 时使用 dev-b，不猜第一台。
  const mock2 = await createMockAdmin({ devices });
  t.after(async () => { await mock2.close(); });
  writeRuntime(mock2.port, mock2.token);
  client = makeFakeClient({ serial: 'SERIAL-B' });
  run = await withPushHarness(client, () => handlePhone('push', [local, '/sdcard/Download/multi.txt']));
  assert.match(run.output, /已通过设备直连推送/);
  assert.match(run.output, /dev-b/);
  assert.equal(mock2.requests.manifest.length, 1);
  assert.equal(mock2.requests.manifest[0].deviceId, 'dev-b');
  assert.equal(client.calls.pushFile.length, 0);
  assert.equal(mock2.jobs.get(mock2.requests.manifest[0].jobId).state, 'complete');
});
