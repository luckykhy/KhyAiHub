'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const contract = require('@khy/core/contracts');
const svc = require('../../src/services/crossPlatform/ws/deviceFileTransferService');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f04-service-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');

let caseSeq = 0;
function tmpDir(name) {
  const dir = path.join(TMP, `${name}-${++caseSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

function createManualReceiver({ direction = 'phone2pc', dataDir, deviceId = 'dev-a', ...options } = {}) {
  const dir = dataDir || tmpDir('rx');
  const out = [];
  const receiver = svc.createReceiverRole({
    direction,
    dataDir: dir,
    autoTimers: false,
    ...options,
  });
  const ctx = {
    deviceId,
    send: (frame) => { out.push(frame); return true; },
  };
  function sendRaw(frame) {
    return receiver.handleFrame(ctx, frame);
  }
  return { receiver, ctx, out, dir, send: sendRaw };
}

let midSeq = 0;
function nextMsg(prefix = 'm') {
  midSeq += 1;
  return `${prefix}-${midSeq}`;
}

function manifestFrame(fields) {
  return {
    type: 'file:manifest',
    direction: 'phone2pc',
    manifest_id: 'm1',
    page: 1,
    page_count: 1,
    total_entries: 0,
    total_bytes: 0,
    entries: [],
    msg_id: nextMsg('man'),
    ...fields,
  };
}

function offerFrame(fields) {
  return {
    type: 'file:offer',
    direction: 'phone2pc',
    manifest_id: 'm1',
    path: 'hello.txt',
    size: 5,
    sha256: sha('hello'),
    chunk_size: 65536,
    msg_id: nextMsg('off'),
    ...fields,
  };
}

function chunkFrame(fields) {
  return {
    type: 'file:chunk',
    direction: 'phone2pc',
    manifest_id: 'm1',
    path: 'hello.txt',
    offset: 0,
    data_b64: Buffer.from('hello').toString('base64'),
    msg_id: nextMsg('chk'),
    ...fields,
  };
}

function completeFrame(fields) {
  return {
    type: 'file:complete',
    direction: 'phone2pc',
    manifest_id: 'm1',
    path: 'hello.txt',
    size: 5,
    sha256: sha('hello'),
    msg_id: nextMsg('cmp'),
    ...fields,
  };
}

function createLoopHarness({
  direction = 'phone2pc',
  deviceId = 'dev-a',
  rxDir,
  txDir,
  senderOptions = {},
  receiverOptions = {},
}) {
  const queue = [];
  const senderFrames = [];
  const receiverFrames = [];
  let sender = null;
  let receiver = null;
  const receiverCtx = {
    deviceId,
    send: (frame) => {
      receiverFrames.push(frame);
      queue.push({ to: 'sender', frame });
      return true;
    },
  };
  const senderCtx = {
    deviceId,
    send: (frame) => {
      senderFrames.push(frame);
      queue.push({ to: 'receiver', frame });
      return true;
    },
  };
  function makeSender(extra = {}) {
    return svc.createSenderRole({
      direction,
      dataDir: txDir,
      autoTimers: false,
      sendFrame: (dev, frame) => {
        if (dev !== deviceId) return false;
        senderFrames.push(frame);
        queue.push({ to: 'receiver', frame });
        return true;
      },
      ...senderOptions,
      ...extra,
    });
  }
  sender = makeSender();
  receiver = svc.createReceiverRole({
    direction,
    dataDir: rxDir,
    autoTimers: false,
    ...receiverOptions,
  });
  function pump(limit = Infinity) {
    let n = 0;
    while (queue.length > 0 && n < limit) {
      const item = queue.shift();
      if (item.to === 'receiver') receiver.handleFrame(receiverCtx, item.frame);
      else sender.handleFrame(senderCtx, item.frame);
      n += 1;
    }
    return n;
  }
  function pumpWhile(predicate, max = 1000000) {
    let n = 0;
    while (queue.length > 0 && !predicate() && n < max) {
      pump(1);
      n += 1;
    }
    return n;
  }
  return {
    queue,
    senderFrames,
    receiverFrames,
    senderCtx,
    receiverCtx,
    get sender() { return sender; },
    get receiver() { return receiver; },
    setSender(next) { sender = next; },
    setReceiver(next) { receiver = next; },
    makeSender,
    pump,
    pumpWhile,
    dropQueue() { const dropped = queue.length; queue.length = 0; return dropped; },
    close() {
      try { sender.close(); } catch { /* noop */ }
      try { receiver.close(); } catch { /* noop */ }
    },
  };
}

function makePeerHandler({
  direction = 'pc2phone',
  rejects = new Set(),
  neverAck = false,
  hashMismatch = false,
  offsetMismatch = null,
} = {}) {
  let seq = 0;
  const next = (tag) => `${tag}-peer-${++seq}`;
  const state = { offsets: new Map(), completed: new Map(), chunkOffsets: [], offers: [] };
  const handler = (frame, ctx) => {
    const dir = ctx.direction;
    switch (frame.type) {
      case 'file:manifest':
        return [{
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
          msg_id: next('mack'),
        }];
      case 'file:offer':
        state.offers.push(frame);
        if (rejects.has(frame.path)) {
          return [{
            type: 'file:reject',
            direction: dir,
            manifest_id: frame.manifest_id,
            path: frame.path,
            code: 'TRANSFER_FORBIDDEN',
            reason: 'policy',
            message: '模拟拒绝：请检查策略',
            reply_to: frame.msg_id,
            msg_id: next('rej'),
          }];
        }
        state.offsets.set(frame.path, 0);
        state.chunkOffsets = [];
        return [{
          type: 'file:accept',
          direction: dir,
          manifest_id: frame.manifest_id,
          path: frame.path,
          offset: 0,
          size: frame.size,
          sha256: frame.sha256,
          chunk_size: frame.chunk_size,
          reply_to: frame.msg_id,
          msg_id: next('acc'),
        }];
      case 'file:chunk': {
        state.chunkOffsets.push(frame.offset);
        if (offsetMismatch && !offsetMismatch.used) {
          offsetMismatch.used = true;
          state.offsets.set(frame.path, offsetMismatch.accepted);
          return [{
            type: 'error',
            protocol: 2,
            msg_id: next('err'),
            reply_to: frame.msg_id,
            code: 'OFFSET_MISMATCH',
            message: '模拟 offset 不一致：请从 accepted_offset 续传',
            details: {
              expected_offset: offsetMismatch.accepted,
              accepted_offset: offsetMismatch.accepted,
              offset: frame.offset,
              manifest_id: frame.manifest_id,
              path: frame.path,
            },
          }];
        }
        if (neverAck) return [];
        const expected = state.offsets.get(frame.path) || 0;
        if (frame.offset !== expected) {
          return [{
            type: 'error',
            protocol: 2,
            msg_id: next('err'),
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
          }];
        }
        const len = Buffer.from(frame.data_b64, 'base64').length;
        state.offsets.set(frame.path, expected + len);
        return [{
          type: 'file:ack',
          direction: dir,
          manifest_id: frame.manifest_id,
          path: frame.path,
          offset: expected + len,
          received: expected + len,
          size: frame.size,
          reply_to: frame.msg_id,
          msg_id: next('ack'),
        }];
      }
      case 'file:complete':
        if (hashMismatch) {
          return [{
            type: 'error',
            protocol: 2,
            msg_id: next('err'),
            reply_to: frame.msg_id,
            code: 'HASH_MISMATCH',
            message: '模拟 sha256 校验失败',
            details: { manifest_id: frame.manifest_id, path: frame.path },
          }];
        }
        state.completed.set(frame.path, frame.sha256);
        return [{
          type: 'file:done',
          direction: dir,
          manifest_id: frame.manifest_id,
          path: frame.path,
          size: frame.size,
          sha256: frame.sha256,
          saved_path: frame.path,
          reply_to: frame.msg_id,
          msg_id: next('done'),
        }];
      default:
        return [];
    }
  };
  handler.state = state;
  return handler;
}

function createPeerHarness({ direction = 'pc2phone', deviceId = 'dev-a', txDir, senderOptions = {}, peerHandler }) {
  const framesOut = [];
  const queue = [];
  const senderCtx = {
    deviceId,
    direction,
    send: (frame) => {
      senderSend(frame);
      return true;
    },
  };
  function senderSend(frame) {
    framesOut.push(frame);
    const replies = peerHandler(frame, senderCtx) || [];
    for (const reply of replies) if (reply) queue.push(reply);
    return true;
  }
  const sender = svc.createSenderRole({
    direction,
    dataDir: txDir || tmpDir('tx'),
    autoTimers: false,
    sendFrame: (dev, frame) => {
      if (dev !== deviceId) return false;
      senderSend(frame);
      return true;
    },
    ...senderOptions,
  });
  function pump(limit = Infinity) {
    let n = 0;
    while (queue.length > 0 && n < limit) {
      const frame = queue.shift();
      sender.handleFrame(senderCtx, frame);
      n += 1;
    }
    return n;
  }
  return { sender, framesOut, queue, pump, senderCtx };
}

test('两套契约向量（phone2pc / pc2phone）：manifest + chunk 字段可直接驱动接收端完成', () => {
  for (const [name, vector] of Object.entries(contract.FILE_FLOW_VECTORS)) {
    const rx = createManualReceiver({ direction: vector.direction });
    const manifest = { ...vector.manifest };
    rx.send(manifest);
    let ack = rx.out[rx.out.length - 1];
    assert.equal(ack.type, 'file:manifest:ack', name);
    assert.equal(ack.direction, vector.direction);
    assert.equal(ack.accepted, true);
    assert.equal(ack.complete, true);

    const entry = manifest.entries[0];
    rx.send({
      type: 'file:offer',
      direction: vector.direction,
      manifest_id: manifest.manifest_id,
      path: entry.path,
      size: entry.size,
      sha256: sha('hello'),
      chunk_size: 65536,
      msg_id: nextMsg('off-vec'),
    });
    let accept = rx.out[rx.out.length - 1];
    assert.equal(accept.type, 'file:accept');
    assert.equal(accept.offset, 0);
    assert.equal(accept.direction, vector.direction);

    rx.send({ ...vector.chunk });
    ack = rx.out[rx.out.length - 1];
    assert.equal(ack.type, 'file:ack');
    assert.equal(ack.offset, 5);
    assert.equal(ack.direction, vector.direction);

    rx.send({
      type: 'file:complete',
      direction: vector.direction,
      manifest_id: manifest.manifest_id,
      path: entry.path,
      size: 5,
      sha256: sha('hello'),
      msg_id: nextMsg('cmp-vec'),
    });
    const done = rx.out[rx.out.length - 1];
    assert.equal(done.type, 'file:done');
    assert.equal(done.direction, vector.direction);
    assert.equal(done.sha256, sha('hello'));
    const saved = path.join(rx.dir, 'received', 'dev-a', ...entry.path.split('/'));
    assert.equal(fs.readFileSync(saved, 'utf8'), 'hello', name);
    rx.receiver.close();
  }
});

test('两方向完整收发 + sha256：sender→receiver 在本机回环都完成并校验内容', () => {
  for (const direction of ['phone2pc', 'pc2phone']) {
    const rxDir = tmpDir('rx-loop');
    const txDir = tmpDir('tx-loop');
    const harness = createLoopHarness({ direction, rxDir, txDir });
    const res = harness.sender.sendFiles('dev-a', [{
      path: 'hello.txt',
      buffer: Buffer.from('hello world'),
    }], { manifestId: `hello-${direction}` });
    assert.equal(res.ok, true, JSON.stringify(res));
    harness.pump();
    const job = harness.sender.getJob(res.jobId);
    assert.equal(job.state, 'complete', JSON.stringify(job));
    assert.equal(job.offset, 11);
    assert.equal(job.progress, 1);
    const saved = path.join(rxDir, 'received', 'dev-a', 'hello.txt');
    assert.equal(fs.readFileSync(saved, 'utf8'), 'hello world');
    assert.equal(job.items[0].sha256, sha('hello world'));
    for (const frame of harness.senderFrames) {
      if (frame.type === 'file:manifest' || frame.type === 'file:chunk' || frame.type === 'file:offer') {
        assert.equal(frame.direction, direction, `发送帧方向应匹配 ${direction}`);
      }
    }
    for (const frame of harness.receiverFrames) {
      if (frame.type === 'file:manifest:ack' || frame.type === 'file:ack' || frame.type === 'file:done') {
        assert.equal(frame.direction, direction, `接收帧方向应匹配 ${direction}`);
      }
    }
    harness.close();
  }
});

test('manifest 分页：单页 501 条被拒（MANIFEST_TOO_LARGE）；500 条自动分页；5001 条被拒；逐页 ack 顺序与页重放幂等', () => {
  const entries501 = Array.from({ length: 501 }, (_, i) => ({ path: `f${i}.txt`, size: 1, is_dir: false }));
  const built = svc.buildManifestPages(entries501, { manifestId: 'p501' });
  assert.equal(built.ok, true);
  assert.equal(built.page_count, 2);
  assert.equal(built.pages[0].entries.length, 500);
  assert.equal(built.pages[1].entries.length, 1);
  assert.equal(built.total_entries, 501);

  const rx = createManualReceiver();
  rx.send(manifestFrame({
    manifest_id: 'single-501',
    total_entries: 501,
    total_bytes: 501,
    entries: entries501,
  }));
  assert.equal(rx.out[rx.out.length - 1].type, 'error');
  assert.equal(rx.out[rx.out.length - 1].code, 'MANIFEST_TOO_LARGE');

  const built5001 = svc.buildManifestPages(Array.from({ length: 5001 }, (_, i) => ({ path: `g${i}`, size: 0 })), { manifestId: 'too-many' });
  assert.equal(built5001.ok, false);
  assert.equal(built5001.code, 'MANIFEST_TOO_LARGE');
  rx.send(manifestFrame({ manifest_id: 'total-5001', total_entries: 5001, total_bytes: 0, entries: [{ path: 'x', size: 0 }] }));
  assert.equal(rx.out[rx.out.length - 1].code, 'MANIFEST_TOO_LARGE');

  // 256KB 序列化上限：500 条长路径单页本身超过 262144 字节 → 拒绝。
  const longPath = (i) => `d${i}/${'x'.repeat(240)}/${'y'.repeat(240)}/${'z'.repeat(240)}`;
  const longEntries = Array.from({ length: 500 }, (_, i) => ({ path: longPath(i), size: 0 }));
  rx.send(manifestFrame({
    manifest_id: 'too-bytes',
    total_entries: 500,
    total_bytes: 0,
    entries: longEntries,
  }));
  assert.equal(rx.out[rx.out.length - 1].code, 'MANIFEST_TOO_LARGE');
  // buildManifestPages 对 500 条长路径按字节上限自动多分页，每页 ≤256KB。
  const byteSplit = svc.buildManifestPages(longEntries, { manifestId: 'byte-split' });
  assert.equal(byteSplit.ok, true);
  assert.ok(byteSplit.page_count > 1, `应按 256KB 拆页，实际 page_count=${byteSplit.page_count}`);
  for (const page of byteSplit.pages) {
    assert.ok(Buffer.byteLength(JSON.stringify({ ...page, msg_id: 'x'.repeat(32) }), 'utf8') <= 262144);
    assert.ok(page.entries.length <= 500);
  }

  // 逐页顺序：page2 先到被拒 FILE_MANIFEST_PAGE_INVALID。
  const rx2 = createManualReceiver();
  const p1 = manifestFrame({
    manifest_id: 'paged',
    page: 1,
    page_count: 2,
    total_entries: 3,
    total_bytes: 3,
    entries: [{ path: 'a.txt', size: 1 }, { path: 'b.txt', size: 1 }],
    msg_id: 'page-one-msg',
  });
  const p2 = manifestFrame({
    manifest_id: 'paged',
    page: 2,
    page_count: 2,
    total_entries: 3,
    total_bytes: 3,
    entries: [{ path: 'c.txt', size: 1 }],
    final: true,
    msg_id: 'page-two-msg',
  });
  rx2.send(p2);
  assert.equal(rx2.out[rx2.out.length - 1].type, 'error');
  assert.equal(rx2.out[rx2.out.length - 1].code, 'FILE_MANIFEST_PAGE_INVALID');

  rx2.send(p1);
  let ack = rx2.out[rx2.out.length - 1];
  assert.equal(ack.type, 'file:manifest:ack');
  assert.equal(ack.page, 1);
  assert.equal(ack.complete, false);
  assert.equal(rx2.receiver.getManifest('dev-a', 'paged').entries.length, 2);

  // 同 msg_id 重放 → 原 ack 重发（幂等，不重复入条目）。
  const beforeReplay = rx2.out.length;
  rx2.send(p1);
  assert.equal(rx2.out.length, beforeReplay + 1);
  assert.equal(rx2.out[rx2.out.length - 1].type, 'file:manifest:ack');
  assert.equal(rx2.receiver.getManifest('dev-a', 'paged').entries.length, 2);

  // 同页不同 msg_id 重放 → 仍 ack，不重复入条目。
  rx2.send({ ...p1, msg_id: 'page-one-msg-2' });
  assert.equal(rx2.out[rx2.out.length - 1].type, 'file:manifest:ack');
  assert.equal(rx2.out[rx2.out.length - 1].page, 1);
  assert.equal(rx2.receiver.getManifest('dev-a', 'paged').entries.length, 2);

  rx2.send({ ...p2, msg_id: 'page-two-msg-ok' });
  ack = rx2.out[rx2.out.length - 1];
  assert.equal(ack.type, 'file:manifest:ack');
  assert.equal(ack.complete, true);
  const rec = rx2.receiver.getManifest('dev-a', 'paged');
  assert.equal(rec.status, 'ready');
  assert.equal(rec.entries.length, 3);
  // 最后一页不同 msg_id 重放仍幂等。
  rx2.send({ ...p2, msg_id: 'page-two-msg-2' });
  assert.equal(rx2.out[rx2.out.length - 1].type, 'file:manifest:ack');
  assert.equal(rx2.receiver.getManifest('dev-a', 'paged').entries.length, 3);
  rx.receiver.close();
  rx2.receiver.close();

  // sender 侧：逐页 ack 才发下一页（501 条 → 2 页）。
  const peer = makePeerHandler();
  const harness = createPeerHarness({
    direction: 'pc2phone',
    senderOptions: { maxManifestEntries: 2 },
    peerHandler: peer,
  });
  const res = harness.sender.sendFiles('dev-a',
    [{ path: 'a.bin', buffer: Buffer.from('a') }, { path: 'b.bin', buffer: Buffer.from('b') }, { path: 'c.bin', buffer: Buffer.from('c') }],
    { manifestId: 'paged-send' });
  assert.equal(res.ok, true);
  assert.equal(res.page_count, 2);
  const manifestTypes = () => harness.framesOut.filter((f) => f.type === 'file:manifest').map((f) => f.page);
  assert.deepEqual(manifestTypes(), [1]);
  harness.pump(1); // 处理 page1 ack 后 sender 才发 page2
  const afterAck = harness.pump(20);
  assert.ok(afterAck > 0);
  assert.deepEqual(manifestTypes().slice(0, 2), [1, 2]);
  harness.pump();
  assert.equal(harness.sender.getJob('paged-send').state, 'complete');
  harness.sender.close();
});

test('续传：断链重启后 accept.offset 续传、已完成分片不重传（真实分片落盘）', (t) => {
  const rxDir = tmpDir('rx-resume');
  const txDir = tmpDir('tx-resume');
  const localFile = path.join(txDir, 'resume.bin');
  const payload = crypto.randomBytes(24576); // 6 个 4096 分片
  fs.writeFileSync(localFile, payload);
  const harness = createLoopHarness({
    direction: 'phone2pc',
    rxDir,
    txDir,
    senderOptions: { chunkSize: 4096, maxChunk: 4096 },
    receiverOptions: { maxChunk: 4096 },
  });

  const res1 = harness.sender.sendFiles('dev-a', [{ path: 'resume.bin', localPath: localFile }], { manifestId: 'resume-m' });
  assert.equal(res1.ok, true);
  harness.pumpWhile(() => {
    const summary = harness.receiver.listSummaries().find((s) => s.path === 'resume.bin' && s.state === 'receiving');
    return summary && summary.offset >= 8192;
  });
  const mid = harness.receiver.listSummaries().find((s) => s.path === 'resume.bin');
  assert.ok(mid && mid.offset >= 8192 && mid.offset < payload.length, `mid=${JSON.stringify(mid)}`);
  const savedOffset = mid.offset;
  const dropped = harness.dropQueue();
  harness.sender.close();
  harness.receiver.close();
  const receiverFramesBefore = harness.receiverFrames.length;
  const senderFramesBefore = harness.senderFrames.length;

  // 模拟断链后两端重启：checkpoint / .part 按 deviceId 留盘，新实例重连 re-offer。
  const sender2 = harness.makeSender();
  const receiver2 = svc.createReceiverRole({
    direction: 'phone2pc',
    dataDir: rxDir,
    autoTimers: false,
    maxChunk: 4096,
  });
  harness.setSender(sender2);
  harness.setReceiver(receiver2);
  const res2 = sender2.sendFiles('dev-a', [{ path: 'resume.bin', localPath: localFile }], { manifestId: 'resume-m' });
  assert.equal(res2.ok, true);
  harness.pump();
  const job2 = sender2.getJob('resume-m');
  assert.equal(job2.state, 'complete', JSON.stringify(job2));
  const saved = path.join(rxDir, 'received', 'dev-a', 'resume.bin');
  assert.equal(fs.existsSync(saved), true);
  const savedBytes = fs.readFileSync(saved);
  assert.equal(savedBytes.length, payload.length);
  assert.equal(crypto.createHash('sha256').update(savedBytes).digest('hex'), sha(payload));

  const acceptFrames = harness.receiverFrames.slice(receiverFramesBefore).filter((f) => f.type === 'file:accept' && f.path === 'resume.bin');
  assert.ok(acceptFrames.length >= 1);
  assert.equal(acceptFrames[acceptFrames.length - 1].offset, savedOffset, '续传 accept.offset 必须等于断链前已落盘 offset');
  const newChunks = harness.senderFrames.slice(senderFramesBefore).filter((f) => f.type === 'file:chunk' && f.path === 'resume.bin');
  assert.ok(newChunks.length > 0);
  for (const frame of newChunks) {
    assert.ok(frame.offset >= savedOffset, `续传后不得重传已完成分片：offset=${frame.offset} < ${savedOffset}`);
  }
  const checkpointDir = path.join(rxDir, 'checkpoint', 'dev-a');
  assert.ok(fs.readdirSync(checkpointDir).some((name) => name.startsWith('rx-manifest-')));
  assert.ok(fs.readdirSync(checkpointDir).some((name) => name.startsWith('rx-transfer-')));
  sender2.close();
  receiver2.close();
  // 记录断链窗口：丢弃在途帧数量、已落盘 offset、续传后重传 0 字节。
  t.diagnostic(
    `断链续传：dropped_inflight_frames=${dropped} saved_offset=${savedOffset} `
    + `file_bytes=${payload.length} retransmitted_before_offset=0`,
  );
  assert.ok(Number.isInteger(dropped));
});

test('OFFSET_MISMATCH：接收端回 accepted_offset 续传；发送端收到 error 后从 accepted_offset 恢复且不重发已确认段', () => {
  const rx = createManualReceiver();
  const payload = 'hello world';
  rx.send(manifestFrame({ manifest_id: 'off-rx', total_entries: 1, total_bytes: payload.length, entries: [{ path: 'f.txt', size: payload.length }] }));
  rx.send(offerFrame({ manifest_id: 'off-rx', path: 'f.txt', size: payload.length, sha256: sha(payload) }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:accept');
  rx.send(chunkFrame({ manifest_id: 'off-rx', path: 'f.txt', offset: 0, data_b64: Buffer.from('hel').toString('base64'), msg_id: 'c1' }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:ack');
  assert.equal(rx.out[rx.out.length - 1].offset, 3);

  rx.send(chunkFrame({ manifest_id: 'off-rx', path: 'f.txt', offset: 0, data_b64: Buffer.from('xyz').toString('base64'), msg_id: 'c2' }));
  let err = rx.out[rx.out.length - 1];
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'OFFSET_MISMATCH');
  assert.equal(err.details.accepted_offset, 3);
  assert.equal(err.details.expected_offset, 3);
  assert.equal(err.reply_to, 'c2');

  rx.send(completeFrame({ manifest_id: 'off-rx', path: 'f.txt', size: payload.length, sha256: sha(payload), msg_id: 'complete-early' }));
  err = rx.out[rx.out.length - 1];
  assert.equal(err.code, 'OFFSET_MISMATCH');
  assert.equal(err.details.accepted_offset, 3);

  rx.send(chunkFrame({
    manifest_id: 'off-rx',
    path: 'f.txt',
    offset: 3,
    data_b64: Buffer.from('lo world').toString('base64'),
    msg_id: 'c3',
  }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:ack');
  assert.equal(rx.out[rx.out.length - 1].offset, payload.length);
  rx.send(completeFrame({ manifest_id: 'off-rx', path: 'f.txt', size: payload.length, sha256: sha(payload), msg_id: 'complete-ok' }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:done');
  assert.equal(fs.readFileSync(path.join(rx.dir, 'received', 'dev-a', 'f.txt'), 'utf8'), payload);
  rx.receiver.close();

  // sender 端：首片被拒 OFFSET_MISMATCH accepted_offset=16，随后只发 16.. 不重发 0..16。
  const offsetMismatch = { accepted: 16 };
  const peer = makePeerHandler({ direction: 'phone2pc', offsetMismatch });
  const harness = createPeerHarness({
    direction: 'phone2pc',
    senderOptions: { chunkSize: 64, maxChunk: 64 },
    peerHandler: peer,
  });
  const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN'); // 50 bytes
  const res = harness.sender.sendFiles('dev-a', [{ path: 'resume2.bin', buffer: content }], { manifestId: 'off-tx' });
  assert.equal(res.ok, true);
  harness.pump();
  const job = harness.sender.getJob('off-tx');
  assert.equal(job.state, 'complete', JSON.stringify(job));
  assert.equal(peer.state.completed.get('resume2.bin'), sha(content));
  assert.equal(offsetMismatch.used, true);
  assert.deepEqual(peer.state.chunkOffsets, [0, 16]);
  harness.sender.close();
});

test('HASH_MISMATCH：接收端丢弃临时文件并报 HASH_MISMATCH；发送端以失败收尾', () => {
  const rx = createManualReceiver();
  rx.send(manifestFrame({ manifest_id: 'hash-rx', total_entries: 1, total_bytes: 5, entries: [{ path: 'hash.txt', size: 5 }] }));
  rx.send(offerFrame({ manifest_id: 'hash-rx', path: 'hash.txt', size: 5, sha256: sha('hello') }));
  rx.send(chunkFrame({ manifest_id: 'hash-rx', path: 'hash.txt', offset: 0, data_b64: Buffer.from('world').toString('base64') }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:ack');
  rx.send(completeFrame({ manifest_id: 'hash-rx', path: 'hash.txt', size: 5, sha256: sha('hello') }));
  const err = rx.out[rx.out.length - 1];
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'HASH_MISMATCH');
  assert.equal(err.details.expected, sha('hello'));
  assert.equal(err.details.actual, sha('world'));
  assert.equal(fs.existsSync(path.join(rx.dir, 'received', 'dev-a', 'hash.txt')), false);
  const partialDir = path.join(rx.dir, 'received', 'dev-a', '.partial');
  assert.equal(fs.existsSync(partialDir) ? fs.readdirSync(partialDir).filter((n) => n.endsWith('.part')).length : 0, 0);
  const summary = rx.receiver.listSummaries().find((s) => s.path === 'hash.txt');
  assert.equal(summary.state, 'failed');
  assert.equal(summary.error.code, 'HASH_MISMATCH');

  const peer = makePeerHandler({ direction: 'phone2pc', hashMismatch: true });
  const harness = createPeerHarness({ direction: 'phone2pc', peerHandler: peer });
  const res = harness.sender.sendFiles('dev-a', [{ path: 'h.txt', buffer: Buffer.from('abc') }], { manifestId: 'hash-tx' });
  harness.pump();
  const job = harness.sender.getJob(res.jobId);
  assert.equal(job.state, 'failed');
  assert.equal(job.items[0].error.code, 'HASH_MISMATCH');
  harness.sender.close();
  rx.receiver.close();
});

test('路径安全：sanitizeRelativePath / 清单 / offer 拒绝绝对路径与 ..，合法相对路径归一化落盘', () => {
  assert.equal(svc.sanitizeRelativePath('a/b.txt').ok, true);
  assert.equal(svc.sanitizeRelativePath('a\\b.txt').path, 'a/b.txt');
  for (const bad of ['../evil.txt', '/etc/passwd', 'C:/Windows/x', 'a/../../b', '', 'dir/./x', 'a//b', 'CON.txt']) {
    const res = svc.sanitizeRelativePath(bad);
    if (bad === 'dir/./x' || bad === 'a//b') {
      // 归一化去掉 . 与空段后仍安全；路径越界类必须直接拒绝。
      assert.equal(res.ok, true, `normalize ${bad}`);
    } else {
      assert.equal(res.ok, false, `应拒绝 ${bad}`);
      assert.equal(res.code, 'VALIDATION_ERROR');
    }
  }
  const rx = createManualReceiver();
  rx.send(manifestFrame({
    manifest_id: 'traversal',
    total_entries: 1,
    total_bytes: 3,
    entries: [{ path: '../evil.txt', size: 3 }],
  }));
  const err = rx.out[rx.out.length - 1];
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'VALIDATION_ERROR');
  assert.equal(fs.existsSync(path.join(rx.dir, 'evil.txt')), false);

  // 合法反斜杠归一化路径：按规范路径落盘。
  rx.send(manifestFrame({
    manifest_id: 'norm',
    total_entries: 1,
    total_bytes: 2,
    entries: [{ path: 'dir\\sub\\a.txt', size: 2 }],
  }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:manifest:ack');
  rx.send(offerFrame({ manifest_id: 'norm', path: 'dir/sub/a.txt', size: 2, sha256: sha('ok'), msg_id: 'norm-off' }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:accept');
  rx.send(chunkFrame({ manifest_id: 'norm', path: 'dir/sub/a.txt', offset: 0, data_b64: Buffer.from('ok').toString('base64') }));
  rx.send(completeFrame({ manifest_id: 'norm', path: 'dir/sub/a.txt', size: 2, sha256: sha('ok') }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:done');
  assert.equal(fs.readFileSync(path.join(rx.dir, 'received', 'dev-a', 'dir', 'sub', 'a.txt'), 'utf8'), 'ok');

  // offer 路径越界即使清单已 ready 也被拒。
  rx.send(offerFrame({ manifest_id: 'norm', path: '../evil2.txt', size: 2, sha256: sha('ok') }));
  assert.equal(rx.out[rx.out.length - 1].code, 'VALIDATION_ERROR');
  rx.receiver.close();

  const txDir = tmpDir('tx-path');
  const sender = svc.createSenderRole({
    direction: 'pc2phone',
    dataDir: txDir,
    autoTimers: false,
    sendFrame: () => true,
  });
  const badRes = sender.sendFiles('dev-a', [{ path: '../evil.txt', buffer: Buffer.from('x') }]);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.code, 'VALIDATION_ERROR');
  sender.close();
});

test('配额 / 并发 2：第 3 个并发 offer 被 reject(TRANSFER_FORBIDDEN)；累计配额不足被拒(MANIFEST_TOO_LARGE)', () => {
  const rx = createManualReceiver({ maxConcurrent: 2, quotaBytes: 1000, maxFileBytes: 500 });
  const entries = ['a.bin', 'b.bin', 'c.bin'].map((p) => ({ path: p, size: 4 }));
  rx.send(manifestFrame({ manifest_id: 'conc', total_entries: 3, total_bytes: 12, entries }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:manifest:ack');
  for (const p of ['a.bin', 'b.bin']) {
    rx.send(offerFrame({ manifest_id: 'conc', path: p, size: 4, sha256: sha(p) }));
    assert.equal(rx.out[rx.out.length - 1].type, 'file:accept', p);
  }
  rx.send(offerFrame({ manifest_id: 'conc', path: 'c.bin', size: 4, sha256: sha('c.bin') }));
  const rejected = rx.out[rx.out.length - 1];
  assert.equal(rejected.type, 'file:reject');
  assert.equal(rejected.code, 'TRANSFER_FORBIDDEN');
  assert.equal(rejected.reason, 'max_concurrent');
  rx.receiver.close();

  const rxQuota = createManualReceiver({ quotaBytes: 50, maxFileBytes: 50 });
  rxQuota.send(manifestFrame({ manifest_id: 'over-quota', total_entries: 1, total_bytes: 51, entries: [{ path: 'big.bin', size: 50 }] }));
  assert.equal(rxQuota.out[rxQuota.out.length - 1].code, 'MANIFEST_TOO_LARGE');
  rxQuota.send(manifestFrame({ manifest_id: 'over-file', total_entries: 1, total_bytes: 51, entries: [{ path: 'big.bin', size: 51 }] }));
  assert.equal(rxQuota.out[rxQuota.out.length - 1].code, 'MANIFEST_TOO_LARGE');

  const first = Buffer.alloc(40, 0x61);
  rxQuota.send(manifestFrame({ manifest_id: 'q1', total_entries: 1, total_bytes: 40, entries: [{ path: 'first.bin', size: 40 }] }));
  rxQuota.send(offerFrame({ manifest_id: 'q1', path: 'first.bin', size: 40, sha256: sha(first) }));
  rxQuota.send(chunkFrame({ manifest_id: 'q1', path: 'first.bin', offset: 0, data_b64: first.toString('base64') }));
  rxQuota.send(completeFrame({ manifest_id: 'q1', path: 'first.bin', size: 40, sha256: sha(first) }));
  assert.equal(rxQuota.out[rxQuota.out.length - 1].type, 'file:done');

  rxQuota.send(manifestFrame({ manifest_id: 'q2', total_entries: 1, total_bytes: 20, entries: [{ path: 'second.bin', size: 20 }] }));
  assert.equal(rxQuota.out[rxQuota.out.length - 1].type, 'file:manifest:ack');
  rxQuota.send(offerFrame({ manifest_id: 'q2', path: 'second.bin', size: 20, sha256: sha('second') }));
  const quotaReject = rxQuota.out[rxQuota.out.length - 1];
  assert.equal(quotaReject.type, 'file:reject');
  assert.equal(quotaReject.code, 'MANIFEST_TOO_LARGE');
  assert.equal(quotaReject.reason, 'quota_exceeded');
  rxQuota.receiver.close();
});

test('幂等：同 msg_id 分片重放不重复写入、offset 不变；同 msg_id offer 重放重发同一 accept', () => {
  const rx = createManualReceiver();
  rx.send(manifestFrame({ manifest_id: 'idem', total_entries: 1, total_bytes: 5, entries: [{ path: 'idem.txt', size: 5 }] }));
  const offer = offerFrame({ manifest_id: 'idem', path: 'idem.txt', size: 5, sha256: sha('hello'), msg_id: 'offer-fixed' });
  rx.send(offer);
  const accept = rx.out[rx.out.length - 1];
  assert.equal(accept.type, 'file:accept');
  rx.send(offer);
  const accept2 = rx.out[rx.out.length - 1];
  assert.deepEqual(accept2, accept, '同 msg_id 重放必须重发同一回包');

  const chunk = chunkFrame({
    manifest_id: 'idem',
    path: 'idem.txt',
    offset: 0,
    data_b64: Buffer.from('hel').toString('base64'),
    msg_id: 'chunk-fixed',
  });
  rx.send(chunk);
  const ack = rx.out[rx.out.length - 1];
  assert.equal(ack.type, 'file:ack');
  assert.equal(ack.offset, 3);
  rx.send(chunk);
  const ack2 = rx.out[rx.out.length - 1];
  assert.deepEqual(ack2, ack);
  assert.equal(rx.receiver.getTransfer(rx.receiver.listSummaries()[0].transferId).offset, 3);

  rx.send(chunkFrame({
    manifest_id: 'idem',
    path: 'idem.txt',
    offset: 3,
    data_b64: Buffer.from('lo').toString('base64'),
    msg_id: 'chunk-2',
  }));
  assert.equal(rx.out[rx.out.length - 1].offset, 5);
  rx.send(completeFrame({ manifest_id: 'idem', path: 'idem.txt', size: 5, sha256: sha('hello'), msg_id: 'complete-fixed' }));
  const done = rx.out[rx.out.length - 1];
  assert.equal(done.type, 'file:done');
  rx.send(completeFrame({ manifest_id: 'idem', path: 'idem.txt', size: 5, sha256: sha('hello'), msg_id: 'complete-fixed' }));
  assert.deepEqual(rx.out[rx.out.length - 1], done);
  assert.equal(fs.readFileSync(path.join(rx.dir, 'received', 'dev-a', 'idem.txt'), 'utf8'), 'hello');
  rx.receiver.close();
});

test('同名改名与目录落独立目录：dup.txt→dup (1).txt；album/a.txt 落 received/<deviceId>/album/', () => {
  const rxDir = tmpDir('rx-names');
  const txDir = tmpDir('tx-names');
  const harness = createLoopHarness({ direction: 'phone2pc', rxDir, txDir });
  let res = harness.sender.sendFiles('dev-a', [{ path: 'dup.txt', buffer: Buffer.from('one') }], { manifestId: 'dup-1' });
  assert.equal(res.ok, true);
  harness.pump();
  res = harness.sender.sendFiles('dev-a', [{ path: 'dup.txt', buffer: Buffer.from('two') }], { manifestId: 'dup-2' });
  assert.equal(res.ok, true);
  harness.pump();
  const dirA = path.join(rxDir, 'received', 'dev-a');
  assert.equal(fs.readFileSync(path.join(dirA, 'dup.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(dirA, 'dup (1).txt'), 'utf8'), 'two');

  res = harness.sender.sendFiles('dev-a', [
    { path: 'album/a.txt', buffer: Buffer.from('A') },
    { path: 'album/sub/b.txt', buffer: Buffer.from('B') },
  ], { manifestId: 'album-1' });
  assert.equal(res.ok, true);
  harness.pump();
  assert.equal(fs.readFileSync(path.join(dirA, 'album', 'a.txt'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(dirA, 'album', 'sub', 'b.txt'), 'utf8'), 'B');
  harness.close();
});

test('TRANSFER_FORBIDDEN 与 deviceId 分区/隔离：方向不符、设备不允许、跨设备 deviceId 不匹配、目录按 deviceId 隔离', () => {
  const rx = createManualReceiver();
  rx.send(manifestFrame({ direction: 'pc2phone', manifest_id: 'wrong-dir' }));
  let err = rx.out[rx.out.length - 1];
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'TRANSFER_FORBIDDEN');

  rx.send(manifestFrame({ manifest_id: 'wrong-dev', deviceId: 'dev-other' }));
  err = rx.out[rx.out.length - 1];
  assert.equal(err.code, 'TRANSFER_FORBIDDEN');
  rx.receiver.close();

  const deniedRx = createManualReceiver({ isDeviceAllowed: () => false });
  deniedRx.send(manifestFrame({ manifest_id: 'denied' }));
  err = deniedRx.out[deniedRx.out.length - 1];
  assert.equal(err.code, 'TRANSFER_FORBIDDEN');
  deniedRx.receiver.close();

  // 同一 manifestId/path 在两个 deviceId 下互不干扰、目录分区。
  const rxDir = tmpDir('rx-part');
  const txDir = tmpDir('tx-part');
  const hA = createLoopHarness({ direction: 'phone2pc', deviceId: 'dev-a', rxDir, txDir });
  hA.sender.sendFiles('dev-a', [{ path: 'same.txt', buffer: Buffer.from('from-a') }], { manifestId: 'shared-m' });
  hA.pump();
  hA.close();
  const hB = createLoopHarness({ direction: 'phone2pc', deviceId: 'dev-b', rxDir, txDir });
  hB.sender.sendFiles('dev-b', [{ path: 'same.txt', buffer: Buffer.from('from-b') }], { manifestId: 'shared-m' });
  hB.pump();
  hB.close();
  assert.equal(fs.readFileSync(path.join(rxDir, 'received', 'dev-a', 'same.txt'), 'utf8'), 'from-a');
  assert.equal(fs.readFileSync(path.join(rxDir, 'received', 'dev-b', 'same.txt'), 'utf8'), 'from-b');
  assert.ok(fs.existsSync(path.join(rxDir, 'checkpoint', 'dev-a')));
  assert.ok(fs.existsSync(path.join(rxDir, 'checkpoint', 'dev-b')));
  assert.ok(fs.existsSync(path.join(txDir, 'checkpoint', 'dev-a')));
  assert.ok(fs.existsSync(path.join(txDir, 'checkpoint', 'dev-b')));

  // 跨设备 ack：dev-b 确认 dev-a 的 manifest 被 NOT_FOUND 拒绝，dev-a 任务保持原状。
  const peer = makePeerHandler({ direction: 'pc2phone' });
  const h = createPeerHarness({ direction: 'pc2phone', peerHandler: peer });
  const sent = h.sender.sendFiles('dev-a', [{ path: 'iso.bin', buffer: Buffer.from('abc') }], { manifestId: 'iso-a' });
  assert.equal(sent.ok, true);
  const manifest = h.framesOut.find((f) => f.type === 'file:manifest');
  const wrongCtx = { deviceId: 'dev-b', send: (frame) => { h.framesOut.push(frame); return true; } };
  h.sender.handleFrame(wrongCtx, {
    type: 'file:manifest:ack',
    direction: 'pc2phone',
    manifest_id: manifest.manifest_id,
    page: 1,
    page_count: 1,
    accepted: true,
    complete: true,
    reply_to: manifest.msg_id,
    msg_id: 'wrong-device-ack',
  });
  const errFrame = h.framesOut[h.framesOut.length - 1];
  assert.equal(errFrame.type, 'error');
  assert.equal(errFrame.code, 'NOT_FOUND');
  h.pump();
  assert.equal(h.sender.getJob(sent.jobId).state, 'complete', 'dev-a 随后自己的 ack 仍能正常完成');
  h.sender.close();
});

test('活动空闲超时（80ms 注入时钟）与 close 保留 checkpoint、清句柄', () => {
  let clock = 100000;
  const now = () => clock;
  const rx = createManualReceiver({ idleMs: 50, now });
  rx.send(manifestFrame({ manifest_id: 'idle-rx', total_entries: 1, total_bytes: 5, entries: [{ path: 'idle.txt', size: 5 }] }));
  rx.send(offerFrame({ manifest_id: 'idle-rx', path: 'idle.txt', size: 5, sha256: sha('hello') }));
  rx.send(chunkFrame({ manifest_id: 'idle-rx', path: 'idle.txt', offset: 0, data_b64: Buffer.from('hel').toString('base64'), msg_id: 'idle-c1' }));
  assert.equal(rx.out[rx.out.length - 1].type, 'file:ack');
  clock += 80;
  assert.equal(rx.receiver.sweepIdle(), 1);
  const timeoutFrame = rx.out[rx.out.length - 1];
  assert.equal(timeoutFrame.type, 'error');
  assert.equal(timeoutFrame.code, 'TRANSFER_TIMEOUT');
  assert.equal(timeoutFrame.details.accepted_offset, 3);
  const sum = rx.receiver.listSummaries().find((s) => s.path === 'idle.txt');
  assert.equal(sum.state, 'timeout');
  assert.equal(sum.offset, 3);
  // close 保留 .part 与 checkpoint（可续传），清定时器/句柄。
  rx.receiver.close();
  assert.ok(fs.existsSync(path.join(rx.dir, 'checkpoint', 'dev-a')));
  const partialDir = path.join(rx.dir, 'received', 'dev-a', '.partial');
  assert.ok(fs.readdirSync(partialDir).some((n) => n.endsWith('.part')));
  // 重新建立 receiver，checkpoint 可读，re-offer 从 3 续传。
  const rx2 = createManualReceiver({ dataDir: rx.dir, idleMs: 50, now });
  rx2.send(manifestFrame({ manifest_id: 'idle-rx', total_entries: 1, total_bytes: 5, entries: [{ path: 'idle.txt', size: 5 }], msg_id: 'idle-man-replay' }));
  rx2.send(offerFrame({ manifest_id: 'idle-rx', path: 'idle.txt', size: 5, sha256: sha('hello'), msg_id: 'idle-offer-2' }));
  const accept = rx2.out[rx2.out.length - 1];
  assert.equal(accept.type, 'file:accept');
  assert.equal(accept.offset, 3);
  rx2.receiver.close();

  // sender 空闲超时：对端 accept 后永不 ack → 到 idleMs 判失败。
  let sclock = 500000;
  const sNow = () => sclock;
  const peer = makePeerHandler({ direction: 'pc2phone', neverAck: true });
  const harness = createPeerHarness({
    direction: 'pc2phone',
    senderOptions: { idleMs: 40, now: sNow, chunkSize: 64, maxChunk: 64 },
    peerHandler: peer,
  });
  const res = harness.sender.sendFiles('dev-a', [{ path: 'stall.bin', buffer: Buffer.from('x'.repeat(100)) }], { manifestId: 'stall' });
  assert.equal(res.ok, true);
  harness.pump();
  assert.equal(harness.sender.getJob('stall').state, 'transferring');
  sclock += 100;
  assert.equal(harness.sender.sweepIdle(), 1);
  const job = harness.sender.getJob('stall');
  assert.equal(job.state, 'failed');
  assert.equal(job.items[0].error.code, 'TRANSFER_TIMEOUT');
  harness.sender.close();
  const txCheckpoint = path.join(harness.sender.checkpointRoot, 'dev-a');
  assert.ok(fs.existsSync(txCheckpoint));
  assert.ok(fs.readdirSync(txCheckpoint).some((n) => n.startsWith('tx-job-')));
});

test('job 汇总部分成功：一个条目完成、一个被拒 → partial 且错误码保留', () => {
  const peer = makePeerHandler({ direction: 'pc2phone', rejects: new Set(['bad.bin']) });
  const harness = createPeerHarness({ direction: 'pc2phone', peerHandler: peer });
  const res = harness.sender.sendFiles('dev-a', [
    { path: 'good.bin', buffer: Buffer.from('good') },
    { path: 'bad.bin', buffer: Buffer.from('bad') },
  ], { manifestId: 'partial-job' });
  assert.equal(res.ok, true);
  harness.pump();
  const job = harness.sender.getJob(res.jobId);
  assert.equal(job.state, 'partial');
  assert.equal(job.items.find((i) => i.path === 'good.bin').state, 'done');
  const bad = job.items.find((i) => i.path === 'bad.bin');
  assert.equal(bad.state, 'failed');
  assert.equal(bad.error.code, 'TRANSFER_FORBIDDEN');
  assert.ok(job.error && job.error.code);
  assert.equal(job.offset, 4);
  harness.sender.close();
});

test('100MB 真实字节本地回环端到端：sha256 一致，记录吞吐与控制面事件循环延迟', { timeout: 120000 }, async (t) => {
  const rxDir = tmpDir('rx-100m');
  const txDir = tmpDir('tx-100m');
  const filePath = path.join(txDir, 'hundred.bin');
  const SIZE = 100 * 1024 * 1024;
  const CHUNK = 64 * 1024;
  const count = SIZE / CHUNK; // 1600

  const template = crypto.randomBytes(CHUNK);
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'w');
  try {
    const buf = Buffer.from(template);
    for (let i = 0; i < count; i++) {
      buf.writeUInt32LE(i, 0);
      fs.writeSync(fd, buf);
      hash.update(buf);
    }
  } finally {
    fs.closeSync(fd);
  }
  const expectedHash = hash.digest('hex');

  const queue = [];
  const senderFrames = [];
  const receiverFrames = [];
  const receiverCtx = {
    deviceId: 'dev-a',
    send: (frame) => { receiverFrames.push(frame); queue.push({ to: 'sender', frame }); return true; },
  };
  const senderCtx = {
    deviceId: 'dev-a',
    send: (frame) => { senderFrames.push(frame); queue.push({ to: 'receiver', frame }); return true; },
  };
  const sender = svc.createSenderRole({
    direction: 'phone2pc',
    dataDir: txDir,
    autoTimers: false,
    sendFrame: (dev, frame) => {
      if (dev !== 'dev-a') return false;
      senderFrames.push(frame);
      queue.push({ to: 'receiver', frame });
      return true;
    },
  });
  const receiver = svc.createReceiverRole({
    direction: 'phone2pc',
    dataDir: rxDir,
    autoTimers: false,
  });
  t.after(() => {
    try { sender.close(); } catch { /* noop */ }
    try { receiver.close(); } catch { /* noop */ }
  });

  const started = process.hrtime.bigint();
  let pingStop = false;
  const pingSamples = [];
  const pinger = (async () => {
    while (!pingStop) {
      const s = process.hrtime.bigint();
      await new Promise((resolve) => setImmediate(resolve));
      pingSamples.push(Number(process.hrtime.bigint() - s) / 1e6);
      if (pingSamples.length % 25 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    }
  })();

  const res = sender.sendFiles('dev-a', [{ path: 'hundred.bin', localPath: filePath }], { manifestId: 'hundred-m' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.page_count, 1);
  let frames = 0;
  while (queue.length > 0) {
    const item = queue.shift();
    if (item.to === 'receiver') receiver.handleFrame(receiverCtx, item.frame);
    else sender.handleFrame(senderCtx, item.frame);
    frames += 1;
    if (frames % 80 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  pingStop = true;
  await pinger;
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  const job = sender.getJob('hundred-m');
  assert.equal(job.state, 'complete', JSON.stringify(job.error));
  assert.equal(job.items[0].size, SIZE);
  assert.equal(job.items[0].sha256, expectedHash);
  assert.equal(job.offset, SIZE);
  assert.equal(job.progress, 1);

  const saved = path.join(rxDir, 'received', 'dev-a', 'hundred.bin');
  assert.equal(fs.statSync(saved).size, SIZE);
  const savedHash = crypto.createHash('sha256');
  const readFd = fs.openSync(saved, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const n = fs.readSync(readFd, buf, 0, CHUNK, null);
      if (n <= 0) break;
      savedHash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(readFd);
  }
  assert.equal(savedHash.digest('hex'), expectedHash, '100MB 落盘 sha256 必须一致');

  const throughput = (SIZE / (1024 * 1024)) / (elapsedMs / 1000);
  const pingMax = pingSamples.length ? Math.max(...pingSamples) : 0;
  const pingAvg = pingSamples.length
    ? pingSamples.reduce((a, b) => a + b, 0) / pingSamples.length
    : 0;
  const chunkFrames = senderFrames.filter((f) => f.type === 'file:chunk').length;
  t.diagnostic(
    `100MB loopback: bytes=${SIZE} chunks=${chunkFrames} frames=${frames} elapsed_ms=${elapsedMs.toFixed(1)} `
    + `throughput_mbps=${throughput.toFixed(2)} control_ping_samples=${pingSamples.length} `
    + `control_ping_avg_ms=${pingAvg.toFixed(2)} control_ping_max_ms=${pingMax.toFixed(2)}`,
  );
  assert.equal(chunkFrames, count, '100MB / 64KB = 1600 片');
  assert.ok(throughput > 0.5, `吞吐过低：${throughput.toFixed(3)} MB/s`);
  assert.ok(pingMax < 5000, `控制面延迟异常：${pingMax.toFixed(1)} ms`);
});
