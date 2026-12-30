'use strict';

/**
 * multiFreeService.zenQuotaWallNotice.test.js — 配额墙**管线**守卫（端到端）。
 *
 * 与 multiFreeService.zenFlappyNotice.test.js 的分工：那个套件用 seed 的账本验**判级与
 * 文案**；本套件用一台真的回 429 的本地服务器验**管线**——即
 *   error.type 被抓到 → errorMsg 进账本 → quotaResetAt 从 Retry-After 解出且未被钳制
 *   → classify 判 exhausted → 下一轮 notice 与 virtualSkip 生效。
 * 这些是 seed 账本**测不到**的部分（账本里没有「怎么来的」这段路）。
 *
 * 独立成一个文件：node --test 一文件一进程，既有套件那台恒回 500 的共享服务器
 * 不会干扰这里恒回 429 的服务器；serviceDefaults 在模块加载时读 env 缓存
 * KHY_ZEN_BASE_URL，故必须在首次 require multiFreeService 之前设好。
 *
 * 上游错误体是 2026-11-25 对 https://opencode.ai/zen/v1 的探针实录（勿改成泛泛一句：
 * 判据认的是「free usage limit / FreeUsageLimitError」这个词族）。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const QUOTA_BODY = JSON.stringify({
  type: 'error',
  error: {
    type: 'FreeUsageLimitError',
    message: 'Free usage limit reached. Free models work in OpenCode (https://opencode.ai)',
  },
});
const RETRY_AFTER_SEC = 62337; // ≈ 17.3h

let _srv = null;
const srvReady = new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(RETRY_AFTER_SEC) });
    res.end(QUOTA_BODY);
  });
  server.listen(0, '127.0.0.1', () => {
    server.unref();
    _srv = server;
    resolve(server);
  });
});

function _freshLedger(t) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `khy-wall-${t.name.replace(/\W/g, '')}-`)), 's.json');
  process.env.KHY_ZEN_STABILITY_FILE = file;
  return file;
}

let MultiFreeService = null;
let stab = null;

test('setup: SSOT env 覆盖指向本地 429 服务器后再懒加载被测模块', async () => {
  const server = await srvReady;
  process.env.KHY_ZEN_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  MultiFreeService = require('../../src/services/multiFreeService');
  stab = require('../../src/services/zenModelStability');
  assert.ok(typeof MultiFreeService === 'function');
});

test('一轮真 429 后：账本记下 error.type 与未钳制的恢复时刻', async () => {
  const file = _freshLedger({ name: 'plumbing' });
  stab._reset();
  const svc = new MultiFreeService();
  svc.providers = {
    'opencode-zen': {
      name: 'ZenFake',
      apiKey: 'public',
      enabled: true,
      model: 'mimo-v2.6-flash-free',
      priority: 0,
      supportsVision: false,
      baseUrl: process.env.KHY_ZEN_BASE_URL,
    },
  };
  const before = Date.now();
  const out = await svc.generateResponse('hi', { temperature: 0, maxTokens: 16 });
  assert.strictEqual(out.success, false);

  const state = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const rec = state['mimo-v2.6-flash-free'];
  assert.ok(rec, '账本应记这一条');
  assert.ok(
    /FreeUsageLimitError/.test(rec.lastErrorMsg || ''),
    'errorMsg 必须含上游 error.type（只取 message 会漏判）: ' + rec.lastErrorMsg
  );
  assert.ok(
    /Free usage limit reached/.test(rec.lastErrorMsg || ''),
    'errorMsg 也应含 message: ' + rec.lastErrorMsg
  );
  // 关键：不能被 parseRetryAfterCooldown 夹到 10 分钟。
  const expected = before + RETRY_AFTER_SEC * 1000;
  assert.ok(
    rec.lastQuotaResetAt > expected - 60000 && rec.lastQuotaResetAt <= Date.now() + RETRY_AFTER_SEC * 1000,
    `quotaResetAt 应为 now+${RETRY_AFTER_SEC}s(≈17.3h)，实际 ${rec.lastQuotaResetAt} vs ${expected}`
  );
  // 一条样本不够 MIN_SAMPLES ⇒ 还不判 exhausted（宁可无标记不误报）
  assert.strictEqual(stab.classify('mimo-v2.6-flash-free'), null);
});

test('连续 5 轮真 429 后：notice 点名配额墙且不再真发请求', async () => {
  const file = _freshLedger({ name: 'five' });
  stab._reset();
  let hits = 0;
  _srv.removeAllListeners('request');
  _srv.on('request', (req, res) => {
    hits++;
    req.resume();
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(RETRY_AFTER_SEC) });
    res.end(QUOTA_BODY);
  });
  try {
    const mk = () => {
      const svc = new MultiFreeService();
      svc.providers = {
        'opencode-zen': {
          name: 'ZenFake',
          apiKey: 'public',
          enabled: true,
          model: 'mimo-v2.6-flash-free',
          priority: 0,
          supportsVision: false,
          baseUrl: process.env.KHY_ZEN_BASE_URL,
        },
      };
      return svc;
    };
    // 前 5 轮真的打出去（累积样本 + 配额证据）
    for (let i = 0; i < 5; i++) {
      await mk().generateResponse('hi', { temperature: 0, maxTokens: 16 });
    }
    assert.strictEqual(hits, 5, '前 5 轮应真的打到上游');
    assert.strictEqual(stab.classify('mimo-v2.6-flash-free').tier, 'exhausted');

    // 第 6 轮：notice + 跳过，且**不再有网络请求**
    const notices = [];
    const out = await mk().generateResponse('hi', {
      temperature: 0,
      maxTokens: 16,
      onChunk: (c) => {
        if (c && c.type === 'notice') notices.push(c.text);
      },
    });
    assert.strictEqual(hits, 5, '判成配额墙后不该再真发请求');
    const hit = notices.find((t) => /免费额度已用尽/.test(t));
    assert.ok(hit, '第 6 轮应收到配额墙 notice: ' + JSON.stringify(notices));
    assert.ok(!/仍继续尝试/.test(hit), '重试无用时不许写「仍继续尝试」: ' + hit);
    const skip = out.attempts.find((a) => a.virtualSkip);
    assert.ok(skip, '应记 virtualSkip');
    assert.strictEqual(skip.errorType, 'rate_limit');
  } finally {
    _srv.removeAllListeners('request');
    _srv.on('request', (req, res) => {
      req.resume();
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(RETRY_AFTER_SEC) });
      res.end(QUOTA_BODY);
    });
  }
});

test('垃圾输入绝不抛：上游没给 retry-after 也不炸', async () => {
  _freshLedger({ name: 'noretry' });
  stab._reset();
  let hits = 0;
  _srv.removeAllListeners('request');
  _srv.on('request', (req, res) => {
    hits++;
    req.resume();
    res.writeHead(429, { 'content-type': 'application/json' }); // 无 retry-after
    res.end(QUOTA_BODY);
  });
  try {
    const svc = new MultiFreeService();
    svc.providers = {
      'opencode-zen': {
        name: 'ZenFake',
        apiKey: 'public',
        enabled: true,
        model: 'mimo-v2.6-flash-free',
        priority: 0,
        supportsVision: false,
        baseUrl: process.env.KHY_ZEN_BASE_URL,
      },
    };
    await assert.doesNotReject(async () => {
      for (let i = 0; i < 5; i++) {
        await svc.generateResponse('hi', { temperature: 0, maxTokens: 16 });
      }
    });
    assert.strictEqual(hits, 5);
    const d = stab.classify('mimo-v2.6-flash-free');
    assert.strictEqual(d.tier, 'exhausted', '没有 ETA 也要能判配额墙');
    assert.ok(!/小时后恢复/.test(d.label), '没有 ETA 就不该印: ' + d.label);
  } finally {
    _srv.removeAllListeners('request');
    _srv.on('request', (req, res) => {
      req.resume();
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(RETRY_AFTER_SEC) });
      res.end(QUOTA_BODY);
    });
  }
});
