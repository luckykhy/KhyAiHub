'use strict';

/**
 * ai-gateway.test.js — Markdown 面板与终端/桌面共用网关的接线测试（node:test）。
 *
 * 两层：① 桥接器能在仓库树里找到共享网关模块（找不到就老实返回 null 降级）；
 * ② /api/ai 的请求/回执契约（生成实现注入，零外联）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bridge = require('../khyos-md-bridge.js');

function post(port, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: urlPath,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => { const ch = []; res.on('data', (c) => ch.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(ch).toString('utf8') })); }
    );
    r.on('error', reject);
    r.write(data);
    r.end();
  });
}

async function withBridge(callAIImpl, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khyosmd-ai-'));
  const htmlPath = path.join(tmp, 'khyosMarkdown.html');
  fs.writeFileSync(htmlPath, '<!doctype html><title>stub</title>');
  const token = 'tk_ai_test';
  const server = http.createServer(bridge.createHandler({ token, htmlPath, projectRoot: tmp, callAIImpl }));
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    await fn({ port: server.address().port, token });
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('共用网关接线：仓库树内找到的是后端的同一模块', () => {
  const modPath = bridge.findSharedGatewayPath();
  assert.ok(modPath, '未找到共享网关模块（树解析断了）');
  assert.match(modPath, /runtime[\\/]node[\\/]backend[\\/]src[\\/]services[\\/]gateway[\\/]sharedGatewayAccess\.js$/);
  const mod = require(modPath);
  assert.equal(typeof mod.generate, 'function');
  assert.equal(typeof mod.resolveOsRoot, 'function');
});

test('/api/ai：生成实现拿到的是「指令 + 正文」，回执包在 result 里', async () => {
  let seen = '';
  await withBridge(async (prompt) => { seen = prompt; return '改写结果'; }, async ({ port, token }) => {
    const r = await post(port, '/api/ai?token=' + token, { action: 'rewrite', text: '原文' });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, true);
    assert.equal(j.result, '改写结果');
    assert.match(seen, /改写/);
    assert.match(seen, /原文$/);
  });
});

test('/api/ai：生成失败 → ok:false 且带原始错误（不吞、不假装成功）', async () => {
  await withBridge(async () => { throw new Error('未配置 AI 服务：请运行 khy gateway config'); }, async ({ port, token }) => {
    const r = await post(port, '/api/ai?token=' + token, { action: 'summarize', text: '正文' });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, false);
    assert.match(j.error, /khy gateway config/);
  });
});

test('/api/ai：缺 text → 400', async () => {
  await withBridge(async () => 'x', async ({ port, token }) => {
    const r = await post(port, '/api/ai?token=' + token, { action: 'rewrite' });
    assert.equal(r.status, 400);
  });
});

// ── 共享网关子进程协议（桩 worker，零外联）─────────────────────────────────────
function writeStubWorker(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-gw-stub-'));
  const file = path.join(dir, 'stub-worker.js');
  fs.writeFileSync(file, body);
  return file;
}

function withStubGateway(stubBody, fn) {
  const file = writeStubWorker(stubBody);
  const prev = process.env.KHY_MD_SHARED_GATEWAY_PATH;
  process.env.KHY_MD_SHARED_GATEWAY_PATH = file;
  bridge.disposeGatewayWorker();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      bridge.disposeGatewayWorker();
      if (prev === undefined) delete process.env.KHY_MD_SHARED_GATEWAY_PATH;
      else process.env.KHY_MD_SHARED_GATEWAY_PATH = prev;
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    });
}

const REPLY_STUB = [
  "const rl = require('readline').createInterface({ input: process.stdin });",
  "rl.on('line', (line) => {",
  "  const msg = JSON.parse(line);",
  "  process.stdout.write('\\u001e' + JSON.stringify({ id: msg.id, ok: true, text: 'stub:' + msg.prompt, model: 'stub-model' }) + '\\n');",
  "});",
].join('\n');

test('共享网关子进程：逐行协议往返（回执带 id/text/model）', async () => {
  await withStubGateway(REPLY_STUB, async () => {
    const a = await bridge.requestSharedGateway('甲');
    assert.deepEqual({ ok: a.ok, text: a.text, model: a.model }, { ok: true, text: 'stub:甲', model: 'stub-model' });
    const b = await bridge.requestSharedGateway('乙'); // 同一子进程复用
    assert.equal(b.text, 'stub:乙');
  });
});

test('共享网关子进程：ok:false 原样上交（不吞网关的错误）', async () => {
  const stub = [
    "const rl = require('readline').createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    "  const msg = JSON.parse(line);",
    "  process.stdout.write('\\u001e' + JSON.stringify({ id: msg.id, ok: false, error: '未配置 AI 服务：请运行 khy gateway config' }) + '\\n');",
    "});",
  ].join('\n');
  await withStubGateway(stub, async () => {
    const r = await bridge.requestSharedGateway('x');
    assert.equal(r.ok, false);
    assert.match(r.error, /khy gateway config/);
  });
});

test('共享网关子进程：子进程退出 → 挂起请求收到明确失败（不无限等）', async () => {
  const stub = [
    "const rl = require('readline').createInterface({ input: process.stdin });",
    "rl.on('line', () => { process.exit(3); });",
  ].join('\n');
  await withStubGateway(stub, async () => {
    await assert.rejects(() => bridge.requestSharedGateway('x'), /子进程已退出/);
  });
});

