'use strict';

/**
 * zenModelStability.test.js — Zen 免费模型「抖动评分」账本契约。
 *
 * 背景（用户实测 2026-10-09，存证 works/data/khy/feedback/upstream-truth-label-20261009/）：
 * step-5-preview-free 同日 429/200 交替，mimo-v2.6-flash-free 稳定，但用户选中前零知情。
 * 本套件锁死：冷启动无样本不打标（绝不误报）、样本足时按失败率判 stable/flappy、
 * 24h 窗口外的样本不参与、门控关读写全停、垃圾输入绝不抛。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  MIN_SAMPLES,
  isEnabled,
  recordOutcome,
  classify,
  suggestStableAlternative,
  _reset,
} = require('../../src/services/zenModelStability');

function _tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-stab-${t.name.replace(/\W/g, '')}-`));
  return path.join(dir, 'stability.json');
}

function _fresh(t) {
  _reset();
  const file = _tmpFile(t);
  process.env.KHY_ZEN_STABILITY_FILE = file;
  return file;
}

// ── 门控 ────────────────────────────────────────────────────────────────────

test('isEnabled: 默认开；0/false/off/no 关', () => {
  assert.strictEqual(isEnabled({}), true);
  for (const v of ['0', 'false', 'OFF', 'no']) {
    assert.strictEqual(isEnabled({ KHY_ZEN_MODEL_STABILITY: v }), false, v);
  }
});

test('门关：record 不落盘、classify 恒 null', () => {
  const file = _fresh({ name: 'gateoff' });
  delete process.env.KHY_ZEN_STABILITY_FILE;
  process.env.KHY_ZEN_STABILITY_FILE = file;
  process.env.KHY_ZEN_MODEL_STABILITY = '0';
  try {
    recordOutcome('m-free', false, { env: process.env });
    assert.strictEqual(fs.existsSync(file), false, '门关不应写盘');
    assert.strictEqual(classify('m-free', { env: process.env }), null);
  } finally {
    delete process.env.KHY_ZEN_MODEL_STABILITY;
  }
});

// ── 冷启动 / 判级 ───────────────────────────────────────────────────────────

test('冷启动无样本 → classify null（列表不打标，不误报）', () => {
  _fresh({ name: 'cold' });
  assert.strictEqual(classify('never-seen-free', { env: process.env }), null);
});

test(`样本 < ${MIN_SAMPLES} → null（宁可无标记不误报）`, () => {
  _fresh({ name: 'few' });
  for (let i = 0; i < MIN_SAMPLES - 1; i++) {
    recordOutcome('m-free', false, { env: process.env });
  }
  assert.strictEqual(classify('m-free', { env: process.env }), null);
});

test('连续 5 次失败 → flappy，失败率 1.0', () => {
  _fresh({ name: 'flappy' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('step-5-preview-free', false, { env: process.env, statusCode: 429 });
  }
  const d = classify('step-5-preview-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'flappy');
  assert.strictEqual(d.failRate, 1);
  assert.strictEqual(d.samples, 5);
  assert.ok(/抖动/.test(d.label), 'flappy 标签应含「抖动」');
});

test('4 成功 + 1 失败（率 0.2）→ stable', () => {
  _fresh({ name: 'stable' });
  for (let i = 0; i < 4; i++) {
    recordOutcome('mimo-v2.6-flash-free', true, { env: process.env });
  }
  recordOutcome('mimo-v2.6-flash-free', false, { env: process.env, statusCode: 429 });
  const d = classify('mimo-v2.6-flash-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'stable');
  assert.ok(Math.abs(d.failRate - 0.2) < 1e-9);
});

// ── 配额墙档 'exhausted'（2026-11-25 断桥）──────────────────────────────────
//
// 断桥：OpenCode Zen 匿名免费额度按出口 IP 计，mimo-v2.6-flash-free 与
// deepseek-v4.1-flash-free 同时 429 FreeUsageLimitError（retry-after ≈ 62337s ≈ 17.3h）。
// 那是**配额墙**不是抖动，但 classify 只看 ok/at → 18/18 全失败仍报「（抖动）」。
// 本组锁死：配额墙单独一档、真抖动不受影响、ETA 只在未到时才说、门关逐字节回退。

/** 上游免费额度用尽的真实错误体（探针实录，勿改成泛泛一句——判据认的是这个词族）。 */
const QUOTA_BODY =
  'FreeUsageLimitError Free usage limit reached. Free models work in OpenCode (https://opencode.ai)';

test('连续 5 次全失败且末次带免费额度语义 → exhausted + 恢复 ETA', () => {
  _fresh({ name: 'exhausted' });
  const now = Date.now();
  for (let i = 0; i < 5; i++) {
    recordOutcome('mimo-v2.6-flash-free', false, {
      env: process.env,
      statusCode: 429,
      errorType: 'network',
      errorMsg: QUOTA_BODY,
      quotaResetAt: now + 62337 * 1000,
    });
  }
  const d = classify('mimo-v2.6-flash-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'exhausted');
  assert.strictEqual(d.failRate, 1);
  assert.strictEqual(d.samples, 5);
  assert.ok(/免费额度已用尽/.test(d.label), 'label 应点名真因: ' + d.label);
  assert.ok(/5\/5 次全失败/.test(d.label), 'label 应给出样本: ' + d.label);
  assert.ok(/约 17 小时后恢复/.test(d.label), 'label 应给出 ETA: ' + d.label);
  assert.ok(d.quotaResetAt > now, 'quotaResetAt 应为 epoch ms 而非字符串');
});

test('反假阳：5 次全失败但是「Endpoint is unavailable」→ 仍 flappy（不是 exhausted）', () => {
  _fresh({ name: 'notquota' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('step-5-preview-free', false, {
      env: process.env,
      statusCode: 429,
      errorType: 'network',
      errorMsg: 'server_error Upstream request failed: Endpoint is unavailable.',
    });
  }
  const d = classify('step-5-preview-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'flappy', '瞬态 429 必须留在 flappy，不能被误报成配额墙');
  assert.ok(/抖动/.test(d.label));
});

test('4 成功 + 1 次额度失败 → stable（「全失败」合取生效）', () => {
  _fresh({ name: 'mixed' });
  for (let i = 0; i < 4; i++) {
    recordOutcome('mimo-v2.6-flash-free', true, { env: process.env });
  }
  recordOutcome('mimo-v2.6-flash-free', false, {
    env: process.env,
    errorMsg: QUOTA_BODY,
    quotaResetAt: Date.now() + 62337 * 1000,
  });
  const d = classify('mimo-v2.6-flash-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'stable');
});

test('retry-after 缺失 → exhausted 但 label 不含 ETA 子句', () => {
  _fresh({ name: 'noeta' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('mimo-v2.6-flash-free', false, { env: process.env, errorMsg: QUOTA_BODY });
  }
  const d = classify('mimo-v2.6-flash-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'exhausted');
  assert.ok(!/小时后恢复/.test(d.label), '没有 ETA 就不该印: ' + d.label);
  assert.ok(!/约 -\d+/.test(d.label), '绝不印负时长: ' + d.label);
});

test('quotaResetAt 已过期 → 仍 exhausted 但不印 ETA 子句', () => {
  _fresh({ name: 'staleeta' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('mimo-v2.6-flash-free', false, {
      env: process.env,
      errorMsg: QUOTA_BODY,
      quotaResetAt: Date.now() - 60 * 60 * 1000,
    });
  }
  const d = classify('mimo-v2.6-flash-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'exhausted');
  assert.ok(!/小时后恢复/.test(d.label), '过期 ETA 应整个省掉: ' + d.label);
});

test('成功后清空配额证据：1 次成功即可退出 exhausted', () => {
  _fresh({ name: 'recover' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('mimo-v2.6-flash-free', false, {
      env: process.env,
      errorMsg: QUOTA_BODY,
      quotaResetAt: Date.now() + 62337 * 1000,
    });
  }
  assert.strictEqual(classify('mimo-v2.6-flash-free', { env: process.env }).tier, 'exhausted');
  recordOutcome('mimo-v2.6-flash-free', true, { env: process.env });
  const d = classify('mimo-v2.6-flash-free', { env: process.env });
  // 5 失败 + 1 成功 ⇒ failRate 5/6 ≈ 0.83,仍 ≥ FLAPPY_FAIL_RATE ⇒ 落 flappy 是对的
  // (要多几次成功才洗干净)。本条要钉的是「**离开了 exhausted**」,不是「一步回到 stable」。
  assert.notStrictEqual(d.tier, 'exhausted', '恢复后不该背着上一堵墙过日子');
  assert.strictEqual(d.tier, 'flappy');
});

test('门关 KHY_ZEN_QUOTA_WALL=0 → 逐字节回退：同样 5 次额度失败仍判 flappy', () => {
  _fresh({ name: 'walloff' });
  process.env.KHY_ZEN_QUOTA_WALL = '0';
  try {
    for (let i = 0; i < 5; i++) {
      recordOutcome('mimo-v2.6-flash-free', false, {
        env: process.env,
        errorMsg: QUOTA_BODY,
        quotaResetAt: Date.now() + 62337 * 1000,
      });
    }
    const d = classify('mimo-v2.6-flash-free', { env: process.env });
    assert.ok(d);
    assert.strictEqual(d.tier, 'flappy', '门关必须回到今日行为');
    assert.ok(/抖动/.test(d.label));
  } finally {
    delete process.env.KHY_ZEN_QUOTA_WALL;
  }
});

test('旧账本（无 errorMsg 字段）→ 不会因新代码误判 exhausted', () => {
  // 兼容性契约:recordOutcome 的 schema 是增量的,老账本没有 errorMsg/quotaResetAt,
  // classify 必须把它们当「无配额证据」处理,否则升级后所有人的免费模型一起变 exhausted。
  _fresh({ name: 'legacy' });
  const state = { 'legacy-free': { outcomes: Array.from({ length: 6 }, () => ({ ok: false, at: Date.now() })) } };
  require('fs').writeFileSync(process.env.KHY_ZEN_STABILITY_FILE, JSON.stringify(state), 'utf-8');
  _reset();
  const d = classify('legacy-free', { env: process.env });
  assert.ok(d);
  assert.strictEqual(d.tier, 'flappy');
});

test('suggestStableAlternative: exhausted 候选不被推荐', () => {
  // 注:这一条**今天也通过**(exhausted 的 failRate 恒 1,本来就不可能是 stable),
  // 它是把「不推荐配额墙模型」钉成不变量,不是修复。
  _fresh({ name: 'altexhausted' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('walled-free', false, {
      env: process.env,
      errorMsg: QUOTA_BODY,
      quotaResetAt: Date.now() + 62337 * 1000,
    });
  }
  for (let i = 0; i < 5; i++) {
    recordOutcome('good-free', true, { env: process.env });
  }
  assert.strictEqual(suggestStableAlternative('walled-free', { env: process.env }), 'good-free');
});

test('24h 窗口外的旧样本不参与判级', () => {
  const file = _fresh({ name: 'window' });
  const stale = { 'old-free': { outcomes: [{ ok: false, at: Date.now() - 25 * 60 * 60 * 1000 }] } };
  fs.writeFileSync(file, JSON.stringify(stale), 'utf-8');
  _reset();
  recordOutcome('old-free', true, { env: process.env });
  assert.strictEqual(classify('old-free', { env: process.env }), null, '旧样本应被剪掉');
});

// ── suggestStableAlternative ────────────────────────────────────────────────

test('suggestStableAlternative: 排除自身，挑样本最多且失败的 stable 项', () => {
  _fresh({ name: 'alt1' });
  for (let i = 0; i < 6; i++) {
    recordOutcome('mimo-v2.6-flash-free', true, { env: process.env });
  }
  for (let i = 0; i < 5; i++) {
    recordOutcome('qwen-something-free', true, { env: process.env });
  }
  for (let i = 0; i < 5; i++) {
    recordOutcome('step-5-preview-free', false, { env: process.env, statusCode: 429 });
  }
  assert.strictEqual(
    suggestStableAlternative('step-5-preview-free', { env: process.env }),
    'mimo-v2.6-flash-free',
    '样本最多的 stable 项胜出'
  );
});

test('suggestStableAlternative: 只剩自己一个 stable 项时 → null（不推荐自己）', () => {
  _fresh({ name: 'alt2' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('mimo-v2.6-flash-free', true, { env: process.env });
  }
  assert.strictEqual(suggestStableAlternative('mimo-v2.6-flash-free', { env: process.env }), null);
  assert.strictEqual(
    suggestStableAlternative('mimo-v2.6-flash-free', { env: process.env }),
    null
  );
});

test('suggestStableAlternative: 无 stable 候选 / 门关 / 垃圾输入 → null，绝不抛', () => {
  _fresh({ name: 'alt3' });
  for (let i = 0; i < 5; i++) {
    recordOutcome('a-free', false, { env: process.env });
  }
  assert.strictEqual(suggestStableAlternative('a-free', { env: process.env }), null);
  assert.strictEqual(
    suggestStableAlternative('a-free', { env: { KHY_ZEN_MODEL_STABILITY: '0' } }),
    null
  );
  assert.doesNotThrow(() => suggestStableAlternative('', { env: process.env }));
  assert.doesNotThrow(() => suggestStableAlternative(null, { env: process.env }));
});

// ── 健壮性 ──────────────────────────────────────────────────────────────────

test('垃圾输入绝不抛：空 id / 非布尔 ok / 重复记录去重到窗口上限', () => {
  _fresh({ name: 'robust' });
  assert.doesNotThrow(() => recordOutcome('', false, { env: process.env }));
  assert.doesNotThrow(() => recordOutcome(null, true, { env: process.env }));
  assert.doesNotThrow(() => classify('', { env: process.env }));
  assert.doesNotThrow(() => recordOutcome('m-free', 'not-a-bool', { env: process.env }));
  assert.strictEqual(classify('m-free', { env: process.env }), null);
});

test('滚动窗口：只留最近 MAX_OUTCOMES 条，账本不无限增长', () => {
  _fresh({ name: 'roll' });
  for (let i = 0; i < 50; i++) {
    recordOutcome('m-free', i % 2 === 0, { env: process.env });
  }
  const state = JSON.parse(fs.readFileSync(process.env.KHY_ZEN_STABILITY_FILE, 'utf-8'));
  assert.ok(state['m-free'].outcomes.length <= 30, '窗口应封顶');
});
