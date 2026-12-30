'use strict';

/**
 * footerRouteMismatch.test.js — 页脚「本轮实际没用你选的那个模型」判据契约。
 *
 * 断桥（2026-11-25 用户实测）：页脚显示 `step-5-preview(claude 桥)`，请求却实际打在
 * `mimo-v2.6-flash-free` 上，四小时无人看得出为什么。根因是页脚模型名只从偏好链投影
 * （refreshFooter → getActiveAdapter() → GATEWAY_PREFERRED_*），从来不用回合结果回写；
 * 而级联在跨适配器那一跳会**故意丢掉**只属于首选通道的模型名
 * （cascadeModelScope.shouldCarryPreferredModel），由目标池用自己的默认模型补位。
 *
 * 本套件锁死：有证据才说、没证据闭嘴、成功回合不抢话、垃圾输入绝不抛。
 */

const test = require('node:test');
const assert = require('node:assert');

const rf = require('../../../src/services/gateway/routeFact');
const store = require('../../../../../../../terminal/src/cli/tui/lastRouteFactStore');
const mm = require('../../../../../../../terminal/src/cli/tui/footerRouteMismatch');

const ENV = {
  GATEWAY_PREFERRED_ADAPTER: 'claude',
  GATEWAY_PREFERRED_MODEL: 'step-5-preview',
  GATEWAY_PREFERRED_STRICT: 'false',
};

/** 用户那一轮的真实形状：claude 先失败 → 级联到 api → 池内落到 zen → mimo → 429。 */
function userTurnFact() {
  return rf.buildRouteFact(
    {
      success: false,
      actualAdapter: 'api',
      preferredAdapter: 'claude',
      errorType: 'rate_limit',
      attempts: [
        { provider: 'Claude Code', adapterKey: 'claude', success: false, errorType: 'process' },
        {
          provider: 'OpenCode Zen',
          adapterKey: 'api',
          success: false,
          errorType: 'network',
          model: 'api:opencode-zen:mimo-v2.6-flash-free',
          poolProvider: 'opencode-zen',
        },
      ],
    },
    { env: ENV },
  );
}

test('M-01 用户那一轮 → 点名「实际打了 api/mimo，非 step-5-preview」', () => {
  const seg = mm.buildRouteMismatch(userTurnFact(), { displayedModel: 'step-5-preview' });
  assert.ok(seg, '应有提示段');
  assert.strictEqual(seg.adapter, 'api');
  assert.strictEqual(seg.model, 'mimo-v2.6-flash-free');
  assert.strictEqual(seg.freeTier, true, '换上来的是免费层模型，必须点明');
  assert.strictEqual(
    seg.fullText,
    '⟲ 本轮实际打 api/mimo-v2.6-flash-free（免费层），非 step-5-preview',
  );
  assert.strictEqual(seg.shortMark, '⟲ mimo-v2.6-flash-free');
});

test('M-01b 换成付费模型 → 不点「免费层」（不许一律当成免费）', () => {
  const fact = rf.buildRouteFact(
    {
      success: false,
      actualAdapter: 'api',
      attempts: [
        { adapterKey: 'claude', success: false, errorType: 'process' },
        {
          adapterKey: 'api',
          success: false,
          errorType: 'model_not_found',
          model: 'api:stepfun-step-plan:step-3.7-flash',
        },
      ],
    },
    { env: ENV },
  );
  const seg = mm.buildRouteMismatch(fact, { displayedModel: 'step-5-preview' });
  assert.ok(seg);
  assert.strictEqual(seg.freeTier, false);
  assert.ok(!seg.fullText.includes('免费层'), seg.fullText);
  assert.ok(seg.fullText.includes('step-3.7-flash'), seg.fullText);
});

test('M-02 实际模型 == 页脚显示值 → 静默（不许无病呻吟）', () => {
  assert.strictEqual(
    mm.buildRouteMismatch(userTurnFact(), { displayedModel: 'mimo-v2.6-flash-free' }),
    null,
  );
  // 大小写不敏感
  assert.strictEqual(
    mm.buildRouteMismatch(userTurnFact(), { displayedModel: 'MIMO-V2.6-FLASH-FREE' }),
    null,
  );
});

test('M-03 成功回合且就在钉选模型上 → 静默（不抢 formatCascadeNotice 的话）', () => {
  const fact = rf.buildRouteFact(
    {
      success: true,
      actualAdapter: 'claude',
      model: 'step-5-preview',
      attempts: [
        {
          provider: 'Claude Code',
          adapterKey: 'claude',
          success: true,
          model: 'step-5-preview',
        },
      ],
    },
    { env: ENV },
  );
  assert.strictEqual(mm.buildRouteMismatch(fact, { displayedModel: 'step-5-preview' }), null);
});

test('M-04 全 virtualSkip（没出网）→ 静默', () => {
  assert.strictEqual(
    mm.buildRouteMismatch(
      { outcome: 'failed', cascade: [{ adapter: 'a', decision: 'skip', cause: 'virtualSkip' }] },
      { displayedModel: 'x' },
    ),
    null,
  );
  assert.strictEqual(mm.buildRouteMismatch({ outcome: 'failed', cascade: [] }, { displayedModel: 'x' }), null);
});

test('M-05 attempts 无 model 证据 → 不许猜（没有比猜错更糟）', () => {
  assert.strictEqual(
    mm.buildRouteMismatch(
      { outcome: 'failed', cascade: [{ adapter: 'api', decision: 'failed' }] },
      { displayedModel: 'step-5-preview' },
    ),
    null,
  );
});

test('M-06 未钉选（无 displayedModel）→ 不编「非 X」，只说打了什么', () => {
  const fact = rf.buildRouteFact(
    {
      success: false,
      actualAdapter: 'api',
      attempts: [
        fail2('api', 'network'),
        {
          adapter: 'opencode-zen',
          success: false,
          errorType: 'network',
          model: 'api:opencode-zen:mimo-v2.6-flash-free',
        },
      ],
    },
    { env: {} },
  );
  const seg = mm.buildRouteMismatch(fact, { displayedModel: '' });
  assert.ok(seg, '未钉选也该说实际打了什么');
  assert.ok(seg.fullText.includes('mimo-v2.6-flash-free'), seg.fullText);
  assert.ok(!seg.fullText.includes('非 '), '没有显示值就不该说「非 X」: ' + seg.fullText);
});

function fail2(adapter, errorType) {
  return { adapter, success: false, errorType };
}

test('M-07 畸形/垃圾输入 → null，绝不抛', () => {
  for (const bad of [null, undefined, {}, 42, 'x', [], { outcome: 'ok' }, { outcome: 'failed', cascade: 'x' }]) {
    assert.doesNotThrow(() => mm.buildRouteMismatch(bad, { displayedModel: 'm' }));
  }
  assert.strictEqual(mm.buildRouteMismatch(null, {}), null);
  assert.strictEqual(mm.buildRouteMismatch({}, { displayedModel: 'm' }), null);
});

// ── success 兜底：以 served 为真源，不能把失败跳当「实际打的模型」──────────────

test('M-08 成功回合以 served 为准：兜底成功不再误用失败跳的模型', () => {
  const fact = rf.buildRouteFact(
    {
      success: true,
      actualAdapter: 'api',
      preferredAdapter: 'api',
      model: 'deepseek/deepseek-v4-pro',
      attempts: [
        { provider: 'OpenAI', success: false, errorType: 'rate_limit' },
        {
          provider: 'API 云端服务',
          adapterKey: 'api',
          success: false,
          errorType: 'rate_limit',
          model: 'stealth/glyph-cluster:free',
          poolProvider: 'commandcode-free',
        },
        { provider: 'OpenAI', success: true, model: 'deepseek/deepseek-v4-pro' },
      ],
    },
    {
      env: {
        GATEWAY_PREFERRED_ADAPTER: 'api',
        GATEWAY_PREFERRED_MODEL: 'api:commandcode-free:stealth/glyph-cluster:free',
        GATEWAY_PREFERRED_STRICT: 'false',
      },
    }
  );
  const seg = mm.buildRouteMismatch(fact, {
    displayedModel: 'api:commandcode-free:stealth/glyph-cluster:free',
  });
  assert.ok(seg, '实际 served 与显示不一致 → 必须提示');
  assert.equal(seg.adapter, 'api');
  assert.equal(seg.model, 'deepseek-v4-pro');
  assert.equal(
    seg.fullText,
    '⟲ 本轮实际打 api/deepseek-v4-pro，非 glyph-cluster:free'
  );
});

test('M-09 auto 模式：展示本轮实际模型，不写「非 auto」', () => {
  const fact = rf.buildRouteFact(
    { success: true, actualAdapter: 'api', model: 'deepseek/deepseek-v4-pro' },
    { env: { GATEWAY_PREFERRED_ADAPTER: 'auto' } }
  );
  const seg = mm.buildRouteMismatch(fact, { displayedModel: 'auto' });
  assert.ok(seg);
  assert.strictEqual(seg.fullText, '⟲ 本轮实际打 api/deepseek-v4-pro');
  assert.ok(!seg.fullText.includes('非 auto'));
});

test('M-10 显示复合路由串与 served 同模型 → 归一后静默', () => {
  const fact = rf.buildRouteFact(
    {
      success: true,
      actualAdapter: 'api',
      model: 'stealth/glyph-cluster:free',
    },
    { env: ENV }
  );
  assert.strictEqual(
    mm.buildRouteMismatch(fact, {
      displayedModel: 'api:commandcode-free:stealth/glyph-cluster:free',
    }),
    null
  );
});

// ── lastRouteFactStore ──────────────────────────────────────────────────────

test('S-01 store：写入 → 读回；无 routeFact 的回合 → 清空', () => {
  store.reset();
  assert.strictEqual(store.get().fact, null);
  const fact = userTurnFact();
  store.set(fact);
  assert.strictEqual(store.get().fact, fact);
  assert.ok(store.get().at > 0, '带时间戳');
  store.set(null);
  assert.strictEqual(store.get().fact, null, '没有 routeFact 的回合必须清空，不能挂着上一轮结论');
  store.set(undefined);
  assert.strictEqual(store.get().fact, null);
});

test('S-02 store：垃圾输入不抛，且 normalize 成空', () => {
  store.reset();
  assert.doesNotThrow(() => store.set('x'));
  assert.doesNotThrow(() => store.set(42));
  assert.doesNotThrow(() => store.set([]));
  assert.strictEqual(store.get().fact, null);
  // 真对象才收
  store.set({ outcome: 'failed' });
  assert.deepStrictEqual(store.get().fact, { outcome: 'failed' });
});

test('S-03 store + 叶子闭环：写入后页脚判据立刻能读到', () => {
  store.reset();
  store.set(userTurnFact());
  const seg = mm.buildRouteMismatch(store.get().fact, { displayedModel: 'step-5-preview' });
  assert.ok(seg && seg.model === 'mimo-v2.6-flash-free');
  store.reset();
  assert.strictEqual(mm.buildRouteMismatch(store.get().fact, { displayedModel: 'step-5-preview' }), null);
});
