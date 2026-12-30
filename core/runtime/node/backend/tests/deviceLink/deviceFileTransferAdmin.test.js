'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f04-admin-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const { DeviceKeyRegistry } = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const {
  createDeviceLinkTransferPair,
} = require('../../src/services/crossPlatform/ws/deviceFileTransferService');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');

let caseSeq = 0;
function tmpDir(name) {
  const dir = path.join(TMP, `${name}-${++caseSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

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

function request(port, method, pathname, { headers = {}, body, chunked = false } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const reqHeaders = { ...headers };
    if (payload && !chunked && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = String(payload.length);
    }
    if (chunked) reqHeaders['transfer-encoding'] = 'chunked';
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      timeout: 8000,
      headers: reqHeaders,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { json = null; }
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null, raw: 'timeout' }); });
    req.on('error', (err) => resolve({ status: 0, body: null, raw: String((err && err.message) || err) }));
    if (payload) req.write(payload);
    req.end();
  });
}

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

async function setupTransferAdmin(options = {}) {
  const {
    onlineDevices = ['device-a'],
    jobTtlMs = 30 * 60 * 1000,
    maxFileBytes,
    quotaBytes,
    maxConcurrent,
    chunkSize,
    maxChunk,
  } = options;
  const port = await freePort();
  const token = crypto.randomBytes(16).toString('hex');
  const dataDir = tmpDir('admin-data');
  const frames = [];
  const events = [];
  const onlineSet = new Set(onlineDevices);
  const transferOptions = { jobTtlMs };
  if (maxFileBytes !== undefined) transferOptions.maxFileBytes = maxFileBytes;
  if (quotaBytes !== undefined) transferOptions.quotaBytes = quotaBytes;
  if (maxConcurrent !== undefined) transferOptions.maxConcurrent = maxConcurrent;
  if (chunkSize !== undefined) transferOptions.chunkSize = chunkSize;
  if (maxChunk !== undefined) transferOptions.maxChunk = maxChunk;
  const hub = createDeviceLinkTransferPair({
    dataDir,
    autoTimers: false,
    ...transferOptions,
    sendFrame: (deviceId, frame) => {
      if (!onlineSet.has(deviceId)) return false;
      frames.push({ deviceId, frame });
      return true;
    },
    onComplete: (info) => events.push(info),
  });
  const registry = new DeviceKeyRegistry({ stateFile: null });
  const state = {
    transfers: new Map(),
    notifications: [],
    features: { transfer: true, fileTransfer: true },
    devices: new Map(),
    authFailures: 0,
  };
  const handlers = {
    maxDevices: () => 8,
    noteRegistration: () => {},
    sendCommand: () => 1,
    pairWindowStatus: () => ({ open: false, reason: 'closed' }),
    openPairWindow: () => ({ ticket: 't', expiresAt: 0, ttlMs: 0 }),
    broadcastToOwner: () => 0,
    broadcastCommand: () => 0,
    addNotifications: () => 0,
    updateNotifications: () => 0,
    lostDeviceIds: new Set(),
  };
  const ctx = {
    adminPort: port,
    adminToken: token,
    cert: { fingerprint: 'f'.repeat(64), pemPath: '/tmp/device-link-cert.pem' },
    state,
    registry: () => registry,
    actualPorts: { wssPort: 18792, adminPort: port },
    getStatePayload: () => ({
      ok: true,
      wssPort: 18792,
      adminPort: port,
      devices: [],
      transfers: hub.listSummaries(),
      features: { ...state.features },
    }),
    transferService: hub,
    handlers,
  };
  const handler = wssMod.createAdminRequestHandler(ctx);
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  function phoneSim(deviceId, simOptions = {}) {
    const rejectPaths = simOptions.rejectPaths || new Set();
    const processed = new Set();
    const offsets = new Map();
    const errors = [];
    let seq = 0;
    const pctx = {
      deviceId,
      send: (frame) => {
        frames.push({ deviceId, frame });
        return true;
      },
    };
    const reply = (frame) => { hub.handleFrame(pctx, frame); };
    function handle(frame) {
      const dir = frame.direction || 'pc2phone';
      if (frame.type === 'file:manifest') {
        reply({
          type: 'file:manifest:ack',
          direction: dir,
          manifest_id: frame.manifest_id,
          page: frame.page,
          page_count: frame.page_count,
          total_entries: frame.total_entries,
          total_bytes: frame.total_bytes,
          accepted: true,
          complete: frame.page === frame.page_count,
          reply_to: frame.msg_id,
          msg_id: `sim-${deviceId}-mack-${++seq}`,
        });
      } else if (frame.type === 'file:offer') {
        if (rejectPaths.has(frame.path)) {
          reply({
            type: 'file:reject',
            direction: dir,
            manifest_id: frame.manifest_id,
            path: frame.path,
            code: 'TRANSFER_FORBIDDEN',
            reason: 'sim_reject',
            message: '模拟拒绝：请检查手机端策略',
            reply_to: frame.msg_id,
            msg_id: `sim-${deviceId}-rej-${++seq}`,
          });
        } else {
          if (!offsets.has(frame.path)) offsets.set(frame.path, 0);
          reply({
            type: 'file:accept',
            direction: dir,
            manifest_id: frame.manifest_id,
            path: frame.path,
            offset: offsets.get(frame.path),
            size: frame.size,
            sha256: frame.sha256,
            chunk_size: frame.chunk_size,
            reply_to: frame.msg_id,
            msg_id: `sim-${deviceId}-acc-${++seq}`,
          });
        }
      } else if (frame.type === 'file:chunk') {
        const expected = offsets.get(frame.path) || 0;
        if (frame.offset !== expected) {
          const err = {
            type: 'error',
            protocol: 2,
            msg_id: `sim-${deviceId}-err-${++seq}`,
            reply_to: frame.msg_id,
            code: 'OFFSET_MISMATCH',
            message: '模拟 offset 不一致',
            details: {
              expected_offset: expected,
              accepted_offset: expected,
              offset: frame.offset,
              manifest_id: frame.manifest_id,
              path: frame.path,
            },
          };
          errors.push(err);
          reply(err);
          return;
        }
        const len = Buffer.from(frame.data_b64, 'base64').length;
        offsets.set(frame.path, expected + len);
        reply({
          type: 'file:ack',
          direction: dir,
          manifest_id: frame.manifest_id,
          path: frame.path,
          offset: expected + len,
          received: expected + len,
          reply_to: frame.msg_id,
          msg_id: `sim-${deviceId}-ack-${++seq}`,
        });
      } else if (frame.type === 'file:complete') {
        const expectedSha = simOptions.shaByPath && simOptions.shaByPath[frame.path];
        if (expectedSha && frame.sha256 !== expectedSha) {
          reply({
            type: 'error',
            protocol: 2,
            msg_id: `sim-${deviceId}-err-${++seq}`,
            reply_to: frame.msg_id,
            code: 'HASH_MISMATCH',
            message: '模拟 sha256 不一致',
            details: { manifest_id: frame.manifest_id, path: frame.path, expected: expectedSha, actual: frame.sha256 },
          });
          return;
        }
        reply({
          type: 'file:done',
          direction: dir,
          manifest_id: frame.manifest_id,
          path: frame.path,
          size: frame.size,
          sha256: frame.sha256,
          saved_path: frame.path,
          reply_to: frame.msg_id,
          msg_id: `sim-${deviceId}-done-${++seq}`,
        });
      } else if (frame.type === 'error') {
        errors.push(frame);
      }
    }
    function run(maxSteps = 30000) {
      let steps = 0;
      for (;;) {
        const next = frames.find((item) => item.deviceId === deviceId && !processed.has(item.frame));
        if (!next) break;
        processed.add(next.frame);
        handle(next.frame);
        steps += 1;
        if (steps > maxSteps) throw new Error(`sim ${deviceId} 超出步数上限`);
      }
      return steps;
    }
    return { run, ctx: pctx, errors, offsets, rejectPaths };
  }

  const jsonHeaders = { 'content-type': 'application/json', 'x-khy-admin-token': token };
  function postJson(pathname, body) {
    return request(port, 'POST', pathname, {
      headers: jsonHeaders,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }
  function getJson(pathname, headers = {}) {
    return request(port, 'GET', pathname, {
      headers: { 'x-khy-admin-token': token, ...headers },
    });
  }
  async function close() {
    try { hub.close(); } catch { /* noop */ }
    await new Promise((resolve) => server.close(resolve));
  }
  return {
    port,
    token,
    dataDir,
    frames,
    events,
    hub,
    onlineSet,
    state,
    ctx,
    handler,
    phoneSim,
    jsonHeaders,
    postJson,
    getJson,
    close,
  };
}

function manifestPayload(deviceId, jobId, entries, extra = {}) {
  const totalEntries = extra.total_entries !== undefined
    ? extra.total_entries
    : entries.length;
  const totalBytes = extra.total_bytes !== undefined
    ? extra.total_bytes
    : entries.reduce((sum, e) => sum + (Number(e && e.size) || 0), 0);
  const page = extra.page !== undefined ? extra.page : 1;
  const pageCount = extra.page_count !== undefined ? extra.page_count : 1;
  return {
    deviceId,
    jobId,
    direction: extra.direction || 'pc2phone',
    manifest: {
      manifest_id: extra.manifest_id || jobId,
      direction: extra.direction || 'pc2phone',
      page,
      page_count: pageCount,
      total_entries: totalEntries,
      total_bytes: totalBytes,
      entries,
      final: extra.final !== undefined ? extra.final : page === pageCount,
    },
  };
}

test('admin 认证与中间件：新 transfer 路由同样要求 loopback + token + Host + 无 Origin + Content-Type；非 loopback 直接 403', async (t) => {
  const admin = await setupTransferAdmin();
  t.after(async () => { await admin.close(); });
  const payload = manifestPayload('device-a', 'auth-job', [{ path: 'a.txt', size: 1 }]);

  const noToken = await request(admin.port, 'POST', '/transfer/manifest', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(noToken.status, 401);

  const withOrigin = await request(admin.port, 'POST', '/transfer/manifest', {
    headers: { ...admin.jsonHeaders, origin: 'http://evil.example' },
    body: JSON.stringify(payload),
  });
  assert.equal(withOrigin.status, 403);

  const wrongHost = await request(admin.port, 'GET', '/transfer/job/nope', {
    headers: { 'x-khy-admin-token': admin.token, host: 'evil.example' },
  });
  assert.equal(wrongHost.status, 403);

  const textPlain = await request(admin.port, 'POST', '/transfer/manifest', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'text/plain' },
    body: JSON.stringify(payload),
  });
  assert.equal(textPlain.status, 415);

  const pushWrongType = await request(admin.port, 'POST', '/transfer/push?jobId=x', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(pushWrongType.status, 415);

  const noTokenJob = await request(admin.port, 'GET', '/transfer/job/nope', {});
  assert.equal(noTokenJob.status, 401);

  // 浏览器式 no-cors：Origin + text/plain 打新路由必被拒。
  const browserLike = await request(admin.port, 'POST', '/transfer/manifest', {
    headers: {
      origin: 'http://127.0.0.1:9999',
      'content-type': 'text/plain;charset=UTF-8',
      'x-khy-admin-token': admin.token,
    },
    body: JSON.stringify(payload),
  });
  assert.ok([403, 415].includes(browserLike.status), `status=${browserLike.status}`);

  // 非 loopback 来源：直接调用 handler 以 mock req.socket.remoteAddress 验证。
  let statusCode = null;
  const mockReq = {
    socket: { remoteAddress: '192.168.1.50' },
    headers: {
      host: `127.0.0.1:${admin.port}`,
      'x-khy-admin-token': admin.token,
    },
    method: 'GET',
    url: '/state',
  };
  const mockRes = {
    headersSent: false,
    writeHead(code) { statusCode = code; },
    end() {},
  };
  await admin.handler(mockReq, mockRes);
  assert.equal(statusCode, 403);
  assert.equal(admin.frames.length, 0, '被拒请求不得转发任何帧');
});

test('分页 manifest schema：两页逐页 ack 后才发下一页、202 转发、job ready 汇总；501 条/256KB/5001 条/超配额/缺 deviceId/方向不符 都被拒', async (t) => {
  const admin = await setupTransferAdmin({ quotaBytes: 1000 });
  t.after(async () => { await admin.close(); });
  const sim = admin.phoneSim('device-a');

  const page1 = manifestPayload('device-a', 'job-schema', [
    { path: 'a.txt', size: 3 },
    { path: 'b.txt', size: 4 },
  ], { page: 1, page_count: 2, total_entries: 3, total_bytes: 9, final: false });
  const page2 = manifestPayload('device-a', 'job-schema', [
    { path: 'c.txt', size: 2 },
  ], { page: 2, page_count: 2, total_entries: 3, total_bytes: 9, final: true });

  const r1 = await admin.postJson('/transfer/manifest', page1);
  assert.equal(r1.status, 202, JSON.stringify(r1.body));
  assert.equal(r1.body.ok, true);
  assert.equal(r1.body.jobId, 'job-schema');
  assert.equal(r1.body.forwarded, true);
  assert.equal(r1.body.state, 'manifest');
  assert.equal(admin.frames.filter((f) => f.frame.type === 'file:manifest').length, 1);
  const forwardedPage1 = admin.frames.find((f) => f.frame.type === 'file:manifest');
  assert.equal(forwardedPage1.deviceId, 'device-a');
  assert.equal(forwardedPage1.frame.direction, 'pc2phone');
  assert.equal(forwardedPage1.frame.page, 1);
  assert.equal(forwardedPage1.frame.page_count, 2);
  assert.equal(forwardedPage1.frame.entries.length, 2);
  assert.equal(forwardedPage1.frame.final, false);

  // 第 1 页还没 ack 时提交第 2 页：202 入队但不转发（逐页 ack 才发下一页）。
  const r2 = await admin.postJson('/transfer/manifest', page2);
  assert.equal(r2.status, 202);
  assert.equal(r2.body.forwarded, false);
  assert.equal(admin.frames.filter((f) => f.frame.type === 'file:manifest').length, 1, '未 ack 前不得转发下一页');

  sim.run();
  const manifestFrames = admin.frames.filter((f) => f.frame.type === 'file:manifest');
  assert.equal(manifestFrames.length, 2);
  assert.deepEqual(manifestFrames.map((f) => f.frame.page), [1, 2]);
  assert.equal(manifestFrames[1].frame.final, true);

  const jobRes = await admin.getJson('/transfer/job/job-schema');
  assert.equal(jobRes.status, 200, JSON.stringify(jobRes.body));
  assert.equal(jobRes.body.job.state, 'ready');
  assert.equal(jobRes.body.job.entries, 3);
  assert.equal(jobRes.body.job.total_bytes, 9);
  assert.equal(jobRes.body.job.offset, 0);
  assert.equal(jobRes.body.job.progress, 0);
  assert.equal(jobRes.body.job.error, null);
  assert.equal(jobRes.body.job.page_count, 2);
  assert.equal(jobRes.body.job.pages_acked, 2);
  assert.equal(jobRes.body.state, 'ready');
  assert.equal((await admin.getJson('/transfer/job/not-there')).status, 404);

  // 501 条单页 → MANIFEST_TOO_LARGE（400）。
  const e501 = Array.from({ length: 501 }, (_, i) => ({ path: `f${i}.txt`, size: 1 }));
  const tooMany = await admin.postJson('/transfer/manifest', manifestPayload('device-a', 'too-501', e501));
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.body.code, 'MANIFEST_TOO_LARGE');

  // 单页序列化 >256KB → MANIFEST_TOO_LARGE（请求体超 266KB 直接拒）。
  const longEntries = Array.from({ length: 500 }, (_, i) => ({
    path: `d${i}/${'x'.repeat(240)}/${'y'.repeat(240)}/${'z'.repeat(240)}`,
    size: 0,
  }));
  const bigBody = JSON.stringify(manifestPayload('device-a', 'too-bytes', longEntries));
  assert.ok(Buffer.byteLength(bigBody, 'utf8') > 262144);
  const tooBig = await admin.postJson('/transfer/manifest', bigBody);
  assert.equal(tooBig.status, 400, `status=${tooBig.status} raw=${String(tooBig.raw).slice(0, 120)}`);
  assert.equal(tooBig.body.code, 'MANIFEST_TOO_LARGE');

  const total5001 = await admin.postJson('/transfer/manifest', manifestPayload(
    'device-a', 'too-total', [{ path: 'a.txt', size: 0 }], { total_entries: 5001, total_bytes: 0 },
  ));
  assert.equal(total5001.status, 400);
  assert.equal(total5001.body.code, 'MANIFEST_TOO_LARGE');

  const overQuota = await admin.postJson('/transfer/manifest', manifestPayload(
    'device-a', 'too-quota', [{ path: 'q.bin', size: 1001 }], { total_entries: 1, total_bytes: 1001 },
  ));
  assert.equal(overQuota.status, 400);
  assert.equal(overQuota.body.code, 'MANIFEST_TOO_LARGE');

  const missingDevice = await admin.postJson('/transfer/manifest', manifestPayload('', 'no-device', [{ path: 'a.txt', size: 1 }]));
  assert.equal(missingDevice.status, 400);
  assert.equal(missingDevice.body.code, 'VALIDATION_ERROR');

  const wrongDir = await admin.postJson('/transfer/manifest', manifestPayload(
    'device-a', 'wrong-direction', [{ path: 'a.txt', size: 1 }], { direction: 'phone2pc' },
  ));
  assert.equal(wrongDir.status, 400);
  assert.equal(wrongDir.body.code, 'TRANSFER_FORBIDDEN');
});

test('离线：目标设备不在线时 manifest 返回 404 DEVICE_NOT_CONNECTED，不建 job 不转发帧', async (t) => {
  const admin = await setupTransferAdmin({ onlineDevices: ['device-a'] });
  t.after(async () => { await admin.close(); });
  const res = await admin.postJson('/transfer/manifest', manifestPayload(
    'device-offline', 'offline-job', [{ path: 'a.txt', size: 1 }],
  ));
  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'DEVICE_NOT_CONNECTED');
  assert.equal(admin.frames.length, 0);
  assert.equal((await admin.getJson('/transfer/job/offline-job')).status, 404);
});

test('POST /transfer/push：Content-Length==size<=max、写 outbox、缺长度/长度不符/超限/未 ready/重复上传都被拒；完成后 job offset/progress 与 /transfer/<id>', async (t) => {
  const admin = await setupTransferAdmin();
  t.after(async () => { await admin.close(); });
  const sim = admin.phoneSim('device-a');

  const payload = manifestPayload('device-a', 'push-job', [{ path: 'dir/hello.txt', size: 5 }], {
    total_entries: 1,
    total_bytes: 5,
  });
  assert.equal((await admin.postJson('/transfer/manifest', payload)).status, 202);

  // 未 ready（page 还没 ack）就 push → 409 INVALID_STATE。
  const early = await request(admin.port, 'POST', '/transfer/push?jobId=push-job&path=dir%2Fhello.txt', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('hello'),
  });
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'INVALID_STATE');

  sim.run();
  assert.equal((await admin.getJson('/transfer/job/push-job')).body.job.state, 'ready');

  // 缺 Content-Length（chunked）→ 400 content_length_required。
  const noLength = await request(admin.port, 'POST', '/transfer/push?jobId=push-job&path=dir%2Fhello.txt', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('hello'),
    chunked: true,
  });
  assert.equal(noLength.status, 400);
  assert.equal(noLength.body.code, 'content_length_required');
  assert.equal(admin.frames.filter((f) => f.frame.type === 'file:offer').length, 0);

  // Content-Length 与条目大小不一致 → 400 content_length_mismatch。
  const mismatch = await request(admin.port, 'POST', '/transfer/push?jobId=push-job&path=dir%2Fhello.txt', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('hell'),
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.code, 'content_length_mismatch');

  // 清单里没有的路径 → 404。
  const unknownPath = await request(admin.port, 'POST', '/transfer/push?jobId=push-job&path=nope.txt', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('hello'),
  });
  assert.equal(unknownPath.status, 404);

  const pushOk = await request(admin.port, 'POST', '/transfer/push?jobId=push-job&path=dir%2Fhello.txt', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('hello'),
  });
  assert.equal(pushOk.status, 200, JSON.stringify(pushOk.body));
  assert.equal(pushOk.body.ok, true);
  assert.equal(pushOk.body.received, 5);
  assert.equal(pushOk.body.path, 'dir/hello.txt');
  assert.equal(pushOk.body.sha256, sha('hello'));

  // 上传写入 outbox（按 deviceId 分区）且原子 rename 后留在 outbox。
  const outboxFile = path.join(admin.dataDir, 'outbox', 'device-a', 'push-job', 'dir', 'hello.txt');
  assert.equal(fs.existsSync(outboxFile), true);
  assert.equal(fs.readFileSync(outboxFile, 'utf8'), 'hello');

  sim.run();
  const jobRes = await admin.getJson('/transfer/job/push-job');
  assert.equal(jobRes.status, 200);
  assert.equal(jobRes.body.job.state, 'complete', JSON.stringify(jobRes.body.job));
  assert.equal(jobRes.body.job.offset, 5);
  assert.equal(jobRes.body.job.progress, 1);
  assert.equal(jobRes.body.job.progress_percent, 100);
  assert.equal(jobRes.body.job.error, null);
  assert.equal(jobRes.body.job.items[0].state, 'done');
  assert.equal(jobRes.body.job.items[0].saved_path, 'dir/hello.txt');

  const sentTypes = admin.frames.map((f) => f.frame.type);
  assert.ok(sentTypes.includes('file:manifest'));
  assert.ok(sentTypes.includes('file:offer'));
  assert.ok(sentTypes.includes('file:chunk'));
  assert.ok(sentTypes.includes('file:complete'));
  for (const item of admin.frames.filter((f) => f.frame.direction !== undefined)) {
    assert.equal(item.frame.direction, 'pc2phone');
  }
  assert.ok(admin.events.some((e) => e.kind === 'job' && e.ok === true && e.jobId === 'push-job'));

  const transferRes = await admin.getJson('/transfer/push-job');
  assert.equal(transferRes.status, 200);
  assert.equal(transferRes.body.transferId, 'push-job');
  assert.equal(transferRes.body.state, 'complete');
  assert.equal(transferRes.body.entries, 1);
  assert.equal((await admin.getJson('/transfer/no-such-transfer')).status, 404);

  // 已完成条目重复上传 → 409 INVALID_STATE。
  const dupPush = await request(admin.port, 'POST', '/transfer/push?jobId=push-job&path=dir%2Fhello.txt', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('hello'),
  });
  assert.equal(dupPush.status, 409);

  // checkpoint/outbox 按 deviceId 分区存在。
  assert.ok(fs.existsSync(path.join(admin.dataDir, 'checkpoint', 'device-a')));
  assert.ok(fs.readdirSync(path.join(admin.dataDir, 'checkpoint', 'device-a')).some((n) => n.startsWith('tx-job-')));
});

test('push 超过单文件上限：Content-Length > maxFileBytes 返回 413 transfer_too_large；单条目可省略 path 自动匹配', async (t) => {
  const admin = await setupTransferAdmin({ maxFileBytes: 16 });
  t.after(async () => { await admin.close(); });
  const sim = admin.phoneSim('device-a');
  const payload = manifestPayload('device-a', 'limit-job', [{ path: 'small.bin', size: 10 }], {
    total_entries: 1,
    total_bytes: 10,
  });
  assert.equal((await admin.postJson('/transfer/manifest', payload)).status, 202);
  sim.run();
  const tooLarge = await request(admin.port, 'POST', '/transfer/push?jobId=limit-job&path=small.bin', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('x'.repeat(17)),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.code, 'transfer_too_large');
  // 省略 path：单条目任务自动选唯一文件条目。
  const ok = await request(admin.port, 'POST', '/transfer/push?jobId=limit-job', {
    headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('0123456789'),
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.path, 'small.bin');
  sim.run();
  assert.equal((await admin.getJson('/transfer/job/limit-job')).body.job.state, 'complete');
});

test('多在线 deviceId 隔离：manifest/push 只发目标设备、跨设备 ack 被 NOT_FOUND 拒绝、outbox 按 deviceId 分区', async (t) => {
  const admin = await setupTransferAdmin({ onlineDevices: ['device-a', 'device-b'] });
  t.after(async () => { await admin.close(); });
  const simA = admin.phoneSim('device-a');
  const simB = admin.phoneSim('device-b');

  const pa = manifestPayload('device-a', 'job-a', [{ path: 'a.txt', size: 1 }]);
  const pb = manifestPayload('device-b', 'job-b', [{ path: 'b.txt', size: 2 }]);
  assert.equal((await admin.postJson('/transfer/manifest', pa)).body.jobId, 'job-a');
  assert.equal((await admin.postJson('/transfer/manifest', pb)).body.jobId, 'job-b');

  const manifests = () => admin.frames.filter((f) => f.frame.type === 'file:manifest');
  assert.equal(manifests().length, 2);
  assert.deepEqual(manifests().map((f) => f.deviceId).sort(), ['device-a', 'device-b']);
  assert.ok(manifests().every((f) => f.frame.manifest_id === f.deviceId.replace('device-', 'job-')));

  // device-b 试图确认 device-a 的清单 → 只给 device-b 回 NOT_FOUND，job-a 保持 manifest。
  const aManifest = manifests().find((f) => f.deviceId === 'device-a').frame;
  const wrongCtx = {
    deviceId: 'device-b',
    send: (frame) => {
      admin.frames.push({ deviceId: 'device-b', frame });
      return true;
    },
  };
  admin.hub.handleFrame(wrongCtx, {
    type: 'file:manifest:ack',
    direction: 'pc2phone',
    manifest_id: aManifest.manifest_id,
    page: 1,
    page_count: 1,
    accepted: true,
    complete: true,
    reply_to: aManifest.msg_id,
    msg_id: 'cross-device-ack',
  });
  const errFrame = admin.frames.filter((f) => f.deviceId === 'device-b').map((f) => f.frame).reverse().find((f) => f.type === 'error');
  assert.ok(errFrame);
  assert.equal(errFrame.code, 'NOT_FOUND');
  // job-a 仍停在 manifest，可由 device-a 正常确认；job-b 独立 ready。
  assert.equal(admin.hub.getJob('job-a').state, 'manifest');
  simA.run();
  assert.equal(admin.hub.getJob('job-a').state, 'ready');
  simB.run();
  assert.equal(admin.hub.getJob('job-b').state, 'ready');

  // 各自 push 写入各自 outbox 分区。
  for (const [jobId, pathName, content] of [['job-a', 'a.txt', 'A'], ['job-b', 'b.txt', 'BB']]) {
    const res = await request(admin.port, 'POST', `/transfer/push?jobId=${jobId}&path=${encodeURIComponent(pathName)}`, {
      headers: { 'x-khy-admin-token': admin.token, 'content-type': 'application/octet-stream' },
      body: Buffer.from(content),
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  simA.run();
  simB.run();
  assert.equal(fs.readFileSync(path.join(admin.dataDir, 'outbox', 'device-a', 'job-a', 'a.txt'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(admin.dataDir, 'outbox', 'device-b', 'job-b', 'b.txt'), 'utf8'), 'BB');
  assert.equal(admin.hub.getJob('job-a').state, 'complete');
  assert.equal(admin.hub.getJob('job-b').state, 'complete');
});

test('TTL 清理：过期任务从 job/transfer 查询与 /state transfers 摘要中消失', async (t) => {
  const admin = await setupTransferAdmin({ jobTtlMs: 25 });
  t.after(async () => { await admin.close(); });
  const payload = manifestPayload('device-a', 'ttl-job', [{ path: 'a.txt', size: 1 }]);
  const created = await admin.postJson('/transfer/manifest', payload);
  assert.equal(created.status, 202);
  assert.equal(admin.hub.getJob('ttl-job').state, 'manifest');
  await new Promise((resolve) => setTimeout(resolve, 70));
  const gone = await admin.getJson('/transfer/job/ttl-job');
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, 'NOT_FOUND');
  const goneTransfer = await admin.getJson('/transfer/ttl-job');
  assert.equal(goneTransfer.status, 404);
  const stateRes = await admin.getJson('/state');
  assert.equal(stateRes.status, 200);
  assert.equal(Array.isArray(stateRes.body.transfers), true);
  assert.equal(stateRes.body.transfers.some((tr) => tr.jobId === 'ttl-job' || tr.transferId === 'ttl-job'), false);
});

test('真实 WSS 双向集成：已鉴权手机的 phone2pc 帧被接收端处理并经 admin /state 可观测；admin pc2phone 清单/push 经 WSS 下发完成', { timeout: 60000 }, async (t) => {
  const fixture = copyLocalPinnedCertFixture();
  if (!fixture) {
    t.skip('本机无 pinned 证书夹具，跳过真实 WSS 双向集成用例');
    return;
  }
  t.after(() => { try { fs.rmSync(fixture, { recursive: true, force: true }); } catch { /* noop */ } });
  const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
  const WebSocket = require('ws');
  const wssPort = await freePort();
  const adminPort = await freePort();
  const transferDataDir = tmpDir('wss-e2e-transfer');
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir: fixture,
    registryFile: path.join(tmpDir('wss-registry'), 'device-keys.json'),
    maxDevices: 4,
    transferDataDir,
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  const ready = await server.ready;
  assert.ok(ready && Number(ready.wssPort) > 0);
  if (!ready.adminPort) {
    t.skip('admin 端口未绑定，跳过 WSS 集成用例');
    return;
  }
  const token = server.adminToken;

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = der.toString('base64');
  const deviceId = auth.deriveDeviceId(der);
  const reg = await request(adminPort, 'POST', '/devices/register', {
    headers: { 'content-type': 'application/json', 'x-khy-admin-token': token },
    body: JSON.stringify({ deviceId, publicKey: publicKeyB64, platform: 'android', deviceName: 'E2E Phone' }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));

  const ws = new WebSocket(`wss://127.0.0.1:${ready.wssPort}`, { rejectUnauthorized: false });
  const messages = [];
  ws.on('message', (buf) => {
    try { messages.push(JSON.parse(buf.toString('utf8'))); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  t.after(() => { try { ws.terminate(); } catch { /* noop */ } });
  async function waitFor(predicate, timeoutMs = 8000) {
    const start = Date.now();
    for (;;) {
      const hit = messages.find(predicate);
      if (hit) return hit;
      if (Date.now() - start > timeoutMs) throw new Error(`WSS wait timeout; seen=${JSON.stringify(messages.slice(-10))}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const send = (obj) => ws.send(JSON.stringify(obj));
  const ts = Date.now();
  const authSig = crypto.sign(
    'sha256',
    Buffer.from(auth.payloadOf(deviceId, ts), 'utf8'),
    { key: privateKey, dsaEncoding: 'der' },
  ).toString('base64');
  send({
    type: 'auth',
    deviceId,
    publicKey: publicKeyB64,
    ts,
    sig: authSig,
    platform: 'android',
    deviceName: 'E2E Phone',
  });
  const authOk = await waitFor((m) => m.type === 'auth:ok');
  assert.equal(authOk.deviceId, deviceId);

  // 手机 → PC（phone2pc）：真实 WSS 帧经 feature router → receiver 落盘。
  const shaHello = sha('hello');
  send({
    type: 'file:manifest',
    direction: 'phone2pc',
    manifest_id: 'wss-rx',
    page: 1,
    page_count: 1,
    total_entries: 1,
    total_bytes: 5,
    entries: [{ path: 'wss-rx.txt', size: 5, is_dir: false }],
    final: true,
    msg_id: 'wss-rx-m1',
  });
  const mack = await waitFor((m) => m.type === 'file:manifest:ack' && m.reply_to === 'wss-rx-m1');
  assert.equal(mack.accepted, true);
  assert.equal(mack.complete, true);
  assert.equal(mack.direction, 'phone2pc');
  send({
    type: 'file:offer',
    direction: 'phone2pc',
    manifest_id: 'wss-rx',
    path: 'wss-rx.txt',
    size: 5,
    sha256: shaHello,
    chunk_size: 65536,
    msg_id: 'wss-rx-o1',
  });
  const accept = await waitFor((m) => m.type === 'file:accept' && m.reply_to === 'wss-rx-o1');
  assert.equal(accept.offset, 0);
  send({
    type: 'file:chunk',
    direction: 'phone2pc',
    manifest_id: 'wss-rx',
    path: 'wss-rx.txt',
    offset: 0,
    data_b64: Buffer.from('hello').toString('base64'),
    msg_id: 'wss-rx-c1',
  });
  const ack = await waitFor((m) => m.type === 'file:ack' && m.reply_to === 'wss-rx-c1');
  assert.equal(ack.offset, 5);
  send({
    type: 'file:complete',
    direction: 'phone2pc',
    manifest_id: 'wss-rx',
    path: 'wss-rx.txt',
    size: 5,
    sha256: shaHello,
    msg_id: 'wss-rx-done1',
  });
  const done = await waitFor((m) => m.type === 'file:done' && m.reply_to === 'wss-rx-done1');
  assert.equal(done.sha256, shaHello);
  assert.equal(done.saved_path, 'wss-rx.txt');
  const savedRx = path.join(transferDataDir, 'received', deviceId, 'wss-rx.txt');
  assert.equal(fs.readFileSync(savedRx, 'utf8'), 'hello');
  const stateAfterRx = await request(adminPort, 'GET', '/state', {
    headers: { 'x-khy-admin-token': token },
  });
  assert.equal(stateAfterRx.status, 200);
  assert.ok(Array.isArray(stateAfterRx.body.transfers));
  assert.ok(stateAfterRx.body.transfers.some((tr) => tr.path === 'wss-rx.txt' && tr.state === 'done'));

  // PC → 手机（pc2phone）：admin manifest/push → WSS file:manifest/offer/chunk/complete → phone ack/done。
  const adminHeaders = { 'content-type': 'application/json', 'x-khy-admin-token': token };
  const manifestPost = await request(adminPort, 'POST', '/transfer/manifest', {
    headers: adminHeaders,
    body: JSON.stringify({
      deviceId,
      jobId: 'wss-tx',
      direction: 'pc2phone',
      manifest: {
        manifest_id: 'wss-tx',
        direction: 'pc2phone',
        page: 1,
        page_count: 1,
        total_entries: 1,
        total_bytes: 4,
        entries: [{ path: 'back.txt', size: 4, is_dir: false }],
        final: true,
      },
    }),
  });
  assert.equal(manifestPost.status, 202, JSON.stringify(manifestPost.body));
  const manifestFrame = await waitFor((m) => m.type === 'file:manifest' && m.manifest_id === 'wss-tx');
  assert.equal(manifestFrame.direction, 'pc2phone');
  assert.equal(manifestFrame.entries[0].path, 'back.txt');
  send({
    type: 'file:manifest:ack',
    direction: 'pc2phone',
    manifest_id: 'wss-tx',
    page: 1,
    page_count: 1,
    total_entries: 1,
    total_bytes: 4,
    accepted: true,
    complete: true,
    reply_to: manifestFrame.msg_id,
    msg_id: 'wss-tx-mack',
  });
  let job = null;
  for (let i = 0; i < 100; i++) {
    const res = await request(adminPort, 'GET', '/transfer/job/wss-tx', {
      headers: { 'x-khy-admin-token': token },
    });
    if (res.status === 200 && res.body.job && res.body.job.state === 'ready') {
      job = res.body.job;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(job && job.state === 'ready', `job 未 ready: ${JSON.stringify(job)}`);

  const pushRes = await request(adminPort, 'POST', '/transfer/push?jobId=wss-tx&path=back.txt', {
    headers: { 'x-khy-admin-token': token, 'content-type': 'application/octet-stream' },
    body: Buffer.from('data'),
  });
  assert.equal(pushRes.status, 200, JSON.stringify(pushRes.body));
  assert.equal(pushRes.body.received, 4);
  const offerFrame = await waitFor((m) => m.type === 'file:offer' && m.manifest_id === 'wss-tx');
  assert.equal(offerFrame.direction, 'pc2phone');
  assert.equal(offerFrame.path, 'back.txt');
  assert.equal(offerFrame.size, 4);
  assert.equal(offerFrame.sha256, sha('data'));
  send({
    type: 'file:accept',
    direction: 'pc2phone',
    manifest_id: 'wss-tx',
    path: 'back.txt',
    offset: 0,
    size: 4,
    sha256: sha('data'),
    chunk_size: offerFrame.chunk_size,
    reply_to: offerFrame.msg_id,
    msg_id: 'wss-tx-acc',
  });
  const chunkFrame = await waitFor((m) => m.type === 'file:chunk' && m.manifest_id === 'wss-tx');
  assert.equal(chunkFrame.direction, 'pc2phone');
  assert.equal(chunkFrame.offset, 0);
  assert.equal(Buffer.from(chunkFrame.data_b64, 'base64').toString('utf8'), 'data');
  send({
    type: 'file:ack',
    direction: 'pc2phone',
    manifest_id: 'wss-tx',
    path: 'back.txt',
    offset: 4,
    received: 4,
    reply_to: chunkFrame.msg_id,
    msg_id: 'wss-tx-ack',
  });
  const completeFrame = await waitFor((m) => m.type === 'file:complete' && m.manifest_id === 'wss-tx');
  assert.equal(completeFrame.size, 4);
  assert.equal(completeFrame.sha256, sha('data'));
  send({
    type: 'file:done',
    direction: 'pc2phone',
    manifest_id: 'wss-tx',
    path: 'back.txt',
    size: 4,
    sha256: sha('data'),
    saved_path: 'back.txt',
    reply_to: completeFrame.msg_id,
    msg_id: 'wss-tx-done',
  });
  let completed = null;
  for (let i = 0; i < 100; i++) {
    const res = await request(adminPort, 'GET', '/transfer/job/wss-tx', {
      headers: { 'x-khy-admin-token': token },
    });
    if (res.status === 200 && res.body.job && res.body.job.state === 'complete') {
      completed = res.body.job;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(completed && completed.state === 'complete', `job 未 complete: ${JSON.stringify(completed)}`);
  assert.equal(completed.offset, 4);
  assert.equal(completed.progress, 1);
  assert.equal(fs.readFileSync(path.join(transferDataDir, 'outbox', deviceId, 'wss-tx', 'back.txt'), 'utf8'), 'data');
  // 可选完成通知：WSS 在 job 完成时写入内存通知，admin /notifications 可见。
  const notifRes = await request(adminPort, 'GET', '/notifications', {
    headers: { 'x-khy-admin-token': token },
  });
  assert.equal(notifRes.status, 200);
  assert.ok(notifRes.body.notifications.some((n) => /文件/.test(`${n.title} ${n.body}`)));
});

test('真实 deviceLinkWss 启动：admin 仅绑 127.0.0.1、runtime adminToken 必需、/state transfers 为摘要', async (t) => {
  let fixture = copyLocalPinnedCertFixture();
  if (!fixture) {
    t.skip('本机无 pinned 证书夹具，跳过真实 TLS/admin 监听用例');
    return;
  }
  t.after(() => { try { fs.rmSync(fixture, { recursive: true, force: true }); } catch { /* noop */ } });
  const wssPort = await freePort();
  const adminPort = await freePort();
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir: fixture,
    transferDataDir: tmpDir('wss-transfer-data'),
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  const ready = await server.ready;
  assert.ok(ready && Number(ready.wssPort) > 0);
  if (ready.adminPort) {
    const addr = server.admin.address();
    assert.equal(addr.address, '127.0.0.1', 'admin 只监听 loopback');
    const stateNoToken = await request(adminPort, 'GET', '/state', {});
    assert.equal(stateNoToken.status, 401);
    const stateWithToken = await request(adminPort, 'GET', '/state', {
      headers: { 'x-khy-admin-token': server.adminToken },
    });
    assert.equal(stateWithToken.status, 200);
    assert.equal(stateWithToken.body.ok, true);
    assert.equal(Array.isArray(stateWithToken.body.transfers), true);
    assert.equal(JSON.stringify(stateWithToken.body).includes(server.adminToken), false);
  } else {
    t.skip('admin 端口未绑定（可能被占用），跳过 admin 监听断言');
  }
});
