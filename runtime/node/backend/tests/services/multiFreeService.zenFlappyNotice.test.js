'use strict';

/**
 * multiFreeService.zenFlappyNotice.test.js — 「选中抖动模型的提前告知」接线守卫。
 *
 * 方案 P3.1 收尾：用户选中 flappy 的 Zen 免费模型时，在真正发请求**之前**经 onChunk
 * notice 告知近期失败率与更稳的替代（tools 剥离提示同一条既有通道），而不是等撞上
 * 429 才知道。本套件锁死：flappy → notice 点名替代；stable/无样本 → 静默；门关 → 静默。
 *
 * 测试手法：KHY_ZEN_BASE_URL（SSOT env 覆盖）指向本地 HTTP 服务器，且必须在**首次
 * require** multiFreeService 之前设置——serviceDefaults 在模块加载时读 env 缓存。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 共享本地服务器：恒回 500 + Zen 同款错误体（notice 在请求前发，结果成败无所谓）。
let _srv = null;
const srvReady = new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(
      '{"error":{"type":"server_error","message":"Upstream request failed: Endpoint is unavailable."}}'
    );
  });
  server.listen(0, '127.0.0.1', () => {
    server.unref(); // 不让共享服务器把测试进程钉在事件循环上
    _srv = server;
    resolve(server);
  });
});

function seedLedger(spec) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'khy-flap-')), 's.json');
  const now = Date.now();
  const state = {};
  for (const [id, ok, n, meta] of spec) {
    // 既有 3 元组契约不变:只有传了第 4 个元素才写 lastErrorMsg/lastQuotaResetAt,
    // 所以三个既有用例的 seed 逐字节保持原样(它们不打元数据 ⇒ 不会误判 exhausted)。
    const rec = { outcomes: Array.from({ length: n }, () => ({ ok, at: now })) };
    if (meta && meta.errorMsg) rec.lastErrorMsg = meta.errorMsg;
    if (meta && meta.quotaResetAt) rec.lastQuotaResetAt = meta.quotaResetAt;
    state[id] = rec;
  }
  fs.writeFileSync(file, JSON.stringify(state), 'utf-8');
  return file;
}

let MultiFreeService = null;
let stab = null;

test('setup: SSOT env 覆盖指向本地服务器后再懒加载被测模块', async () => {
  const server = await srvReady;
  process.env.KHY_ZEN_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  MultiFreeService = require('../../src/services/multiFreeService');
  stab = require('../../src/services/zenModelStability');
  assert.ok(typeof MultiFreeService === 'function');
  assert.ok(stab && typeof stab.classify === 'function');
});

test('选中 flappy 模型：请求前经 onChunk notice 告知失败率与更稳替代', async () => {
  process.env.KHY_ZEN_STABILITY_FILE = seedLedger([
    ['step-5-preview-free', false, 5],
    ['mimo-v2.6-flash-free', true, 5],
  ]);
  stab._reset();
  const svc = new MultiFreeService();
  svc.providers = {
    'opencode-zen': {
      name: 'ZenFake',
      apiKey: 'public',
      enabled: true,
      model: 'step-5-preview-free',
      priority: 0,
      supportsVision: false,
      baseUrl: process.env.KHY_ZEN_BASE_URL,
    },
  };
  const notices = [];
  const out = await svc.generateResponse('hi', {
    temperature: 0,
    maxTokens: 16,
    onChunk: (c) => {
      if (c && c.type === 'notice') {
        notices.push(c.text);
      }
    },
  });
  assert.strictEqual(out.success, false);
  const hit = notices.find((t) => /step-5-preview-free/.test(t) && /抖动/.test(t));
  assert.ok(hit, '应有 flappy notice: ' + JSON.stringify(notices));
  assert.ok(
    /更稳的免费模型：mimo-v2\.6-flash-free/.test(hit),
    '应点名更稳替代: ' + hit
  );
  assert.ok(/仍继续尝试/.test(hit), '告知不打断原请求: ' + hit);
});

test('stable 模型与冷启动模型 → 静默（不打扰）', async () => {
  process.env.KHY_ZEN_STABILITY_FILE = seedLedger([['mimo-v2.6-flash-free', true, 5]]);
  stab._reset();
  const mk = (model) => {
    const svc = new MultiFreeService();
    svc.providers = {
      'opencode-zen': {
        name: 'ZenFake',
        apiKey: 'public',
        enabled: true,
        model,
        priority: 0,
        supportsVision: false,
        baseUrl: process.env.KHY_ZEN_BASE_URL,
      },
    };
    return svc;
  };
  const notices = [];
  await mk('mimo-v2.6-flash-free').generateResponse('hi', {
    temperature: 0,
    maxTokens: 16,
    onChunk: (c) => {
      if (c && c.type === 'notice') {
        notices.push(c.text);
      }
    },
  });
  const notices2 = [];
  await mk('never-seen-free').generateResponse('hi', {
    temperature: 0,
    maxTokens: 16,
    onChunk: (c) => {
      if (c && c.type === 'notice') {
        notices2.push(c.text);
      }
    },
  });
  assert.strictEqual(
    notices.concat(notices2).filter((t) => /抖动/.test(t)).length,
    0,
    'stable/无样本不应打 flappy notice'
  );
});

test('门关（KHY_ZEN_MODEL_STABILITY=0）→ flappy 也静默', async () => {
  process.env.KHY_ZEN_STABILITY_FILE = seedLedger([
    ['step-5-preview-free', false, 5],
    ['mimo-v2.6-flash-free', true, 5],
  ]);
  process.env.KHY_ZEN_MODEL_STABILITY = '0';
  stab._reset();
  try {
    const svc = new MultiFreeService();
    svc.providers = {
      'opencode-zen': {
        name: 'ZenFake',
        apiKey: 'public',
        enabled: true,
        model: 'step-5-preview-free',
        priority: 0,
        supportsVision: false,
        baseUrl: process.env.KHY_ZEN_BASE_URL,
      },
    };
    const notices = [];
    await svc.generateResponse('hi', {
      temperature: 0,
      maxTokens: 16,
      onChunk: (c) => {
        if (c && c.type === 'notice') {
          notices.push(c.text);
        }
      },
    });
    assert.strictEqual(notices.filter((t) => /抖动/.test(t)).length, 0);
  } finally {
    delete process.env.KHY_ZEN_MODEL_STABILITY;
  }
});

// ── 配额墙档（2026-11-25 断桥）──────────────────────────────────────────────
//
// 断桥：mimo 18/18 全失败是 OpenCode Zen 匿名免费额度按出口 IP 用尽
// （retry-after ≈ 17.3h），不是抖动。旧文案报「近期失败 16/16（抖动），仍继续尝试」，
// 还把用户引去换一个共享同一份额度的 *-free 模型。本组锁死新行为：
// 点名真因 + ETA + 换通道建议，不写「仍继续尝试」，不给免费替代，且不再真发请求。

/** 上游免费额度用尽的真实错误体（探针实录）。 */
const QUOTA_BODY =
  'FreeUsageLimitError Free usage limit reached. Free models work in OpenCode (https://opencode.ai)';

function _mkZen(model, extra = {}) {
  const svc = new MultiFreeService();
  svc.providers = {
    'opencode-zen': {
      name: 'ZenFake',
      apiKey: 'public',
      enabled: true,
      model,
      priority: 0,
      supportsVision: false,
      baseUrl: process.env.KHY_ZEN_BASE_URL,
      ...extra,
    },
  };
  return svc;
}

test('选中配额墙模型：notice 点名真因与恢复 ETA，不写「仍继续尝试」，不推荐免费替代', async () => {
  process.env.KHY_ZEN_STABILITY_FILE = seedLedger([
    // 墙上的模型
    ['mimo-v2.6-flash-free', false, 5, { errorMsg: QUOTA_BODY, quotaResetAt: Date.now() + 62337 * 1000 }],
    // 旁边放一个 stable 候选——重点正在于此:即便有可推荐项也**故意不推**
    ['step-5-preview-free', true, 5],
  ]);
  stab._reset();
  const notices = [];
  await _mkZen('mimo-v2.6-flash-free').generateResponse('hi', {
    temperature: 0,
    maxTokens: 16,
    onChunk: (c) => {
      if (c && c.type === 'notice') notices.push(c.text);
    },
  });
  const hit = notices.find((t) => /mimo-v2\.6-flash-free/.test(t));
  assert.ok(hit, '应有配额墙 notice: ' + JSON.stringify(notices));
  assert.ok(/免费额度已用尽/.test(hit), '应点名真因: ' + hit);
  assert.ok(/约 17 小时后恢复/.test(hit), '应给出恢复 ETA: ' + hit);
  assert.ok(/\/model/.test(hit), '应给换通道建议: ' + hit);
  assert.ok(!/仍继续尝试/.test(hit), '重试无用时不许写「仍继续尝试」: ' + hit);
  assert.ok(!/更稳的免费模型/.test(hit), '不许推荐共享同一份额度的 *-free: ' + hit);
  assert.ok(!/抖动/.test(hit), '配额墙不是抖动: ' + hit);
});

test('配额墙模型本次不真发请求：attempts 记 virtualSkip，且未打到服务器', async () => {
  process.env.KHY_ZEN_STABILITY_FILE = seedLedger([
    ['mimo-v2.6-flash-free', false, 5, { errorMsg: QUOTA_BODY, quotaResetAt: Date.now() + 62337 * 1000 }],
  ]);
  stab._reset();
  let serverHits = 0;
  // 复用共享服务器但加一层计数:探针只看这一轮有没有真的发出去。
  const srv = await srvReady;
  const counter = (req, res) => {
    serverHits++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":{"type":"server_error","message":"Upstream request failed: Endpoint is unavailable."}}');
  };
  srv.removeAllListeners('request');
  srv.on('request', counter);
  try {
    const out = await _mkZen('mimo-v2.6-flash-free').generateResponse('hi', {
      temperature: 0,
      maxTokens: 16,
    });
    assert.strictEqual(out.success, false);
    assert.strictEqual(serverHits, 0, '配额墙期间不该真发请求');
    const skip = out.attempts.find((a) => a.virtualSkip);
    assert.ok(skip, '应记一条 virtualSkip: ' + JSON.stringify(out.attempts));
    assert.ok(/免费额度已用尽/.test(skip.error), '失败原因应说人话: ' + skip.error);
    assert.strictEqual(skip.errorType, 'rate_limit', 'request-scoped:不甩远端、不熔断');
  } finally {
    srv.removeAllListeners('request');
    srv.on('request', (req, res) => {
      req.resume();
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":{"type":"server_error","message":"Upstream request failed: Endpoint is unavailable."}}');
    });
  }
});

test('非免费层 key（用户自配真 zen key）→ 墙不误伤，照常尝试', async () => {
  process.env.KHY_ZEN_STABILITY_FILE = seedLedger([
    ['mimo-v2.6-flash-free', false, 5, { errorMsg: QUOTA_BODY, quotaResetAt: Date.now() + 62337 * 1000 }],
  ]);
  stab._reset();
  const out = await _mkZen('mimo-v2.6-flash-free', { apiKey: 'sk-user-own-real-key' }).generateResponse('hi', {
    temperature: 0,
    maxTokens: 16,
  });
  assert.strictEqual(out.success, false);
  assert.ok(
    !out.attempts.some((a) => a.virtualSkip && /免费额度已用尽/.test(a.error || '')),
    '自配 key 有它自己的账户与配额,不能被匿名墙拦掉: ' + JSON.stringify(out.attempts)
  );
});
