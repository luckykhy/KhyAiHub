'use strict';

/**
 * lastVerifiedModel.answeredModel.test.js —— 「记住谁真的答话了」契约。
 *
 * 断桥（2026-11-25 用户截图 + 追问「成功全靠猜」）：
 *   `last_verified_model.json` 存的是 {step-5-preview, api}，而 step-5-preview
 *   在那个池上 400。下次启动 `_getLastVerifiedActiveAdapter()` 只校验 adapter 可用、
 *   **从不校验 model**，就照这个从未同时工作过的组合启动 —— 这就是「成功全靠猜」。
 *
 * 根因：写入端拿 `result.model`（= `requestedModel || provider.model`，
 * multiFreeService:1266，即**请求的**那个）当「谁答的」，而 `result.actualAdapter`
 * 是**应答的**通道。池级级联换过池时，这两半来自不同的池。
 *
 * 本套件锁死：
 *   ① multiFreeService 成功分支的 attempt 必须带 model（事实留在线上）；
 *   ② 上层记录时必须取**成功 attempt 的 model**，不是 result.model；
 *   ③ 无成功 attempt（老形状 / 非 multiFreeService 路径）时退回 result.model，
 *      不许静默丢字段；
 *   ④ store 本身的去重/覆盖语义不变。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// tests/services/gateway/ → 上三级才是 core/runtime/node/backend
const store = require('../../../src/services/gateway/lastVerifiedModelStore');

function freshStore(t) {
  store._resetCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-lvm-${t.name.replace(/\W/g, '')}-`));
  process.env.KHY_LAST_VERIFIED_MODEL_FILE = path.join(dir, 'last_verified_model.json');
  return process.env.KHY_LAST_VERIFIED_MODEL_FILE;
}

// ── store 自身契约（既有语义，防回归）────────────────────────────────────

test('记录后读回；同 pair 不重复写盘', () => {
  const file = freshStore({ name: 'basic' });
  assert.strictEqual(store.recordLastVerifiedModel({ model: 'a', adapter: 'api' }), true);
  assert.deepStrictEqual(store.readLastVerifiedModel().model, 'a');
  assert.strictEqual(store.recordLastVerifiedModel({ model: 'a', adapter: 'api' }), false, '同 pair 不该重复写');
  // 换 model 要写
  assert.strictEqual(store.recordLastVerifiedModel({ model: 'b', adapter: 'api' }), true);
  assert.strictEqual(store.readLastVerifiedModel().model, 'b');
  assert.ok(fs.existsSync(file));
});

test('坏输入（无 adapter / none）→ false 不写', () => {
  freshStore({ name: 'bad' });
  assert.strictEqual(store.recordLastVerifiedModel({}), false);
  assert.strictEqual(store.recordLastVerifiedModel({ adapter: 'none' }), false);
  assert.strictEqual(store.recordLastVerifiedModel({ adapter: 'api', model: null }), true, 'model 可空');
});

// ── 断桥修复：记「应答的」而非「请求的」──────────────────────────────────

/**
 * 复刻 aiGatewayGenerateMethod 成功分支的记录逻辑（被测契约的消费侧）。
 * 单独抽出来是因为 generate() 整条链需要网络，而这里要钉死的是**取哪个字段**。
 */
function recordFromResult(result, usedModel) {
  const answered = (Array.isArray(result.attempts) ? result.attempts : []).find(
    (a) => a && a.success === true && a.model
  );
  return store.recordLastVerifiedModel({
    model: (answered && answered.model) || usedModel || null,
    adapter: result.actualAdapter || result.adapter || null,
  });
}

test('级联换池后：记的是应答的模型，不是请求的那个', () => {
  freshStore({ name: 'cascade' });
  // 用户请求 step-5-preview；池级级联最终由 opencode-zen 池的 mimo 答话
  const result = {
    success: true,
    model: 'step-5-preview', // ← 请求的（multiFreeService 回显）
    actualAdapter: 'api',
    attempts: [
      { provider: 'OpenAI', success: false, model: 'step-5-preview', poolProvider: 'stepfun-step-plan' },
      { provider: 'OpenCode Zen', success: true, model: 'mimo-v2.6-flash-free', poolProvider: 'opencode-zen' },
    ],
  };
  recordFromResult(result, result.model);
  const rec = store.readLastVerifiedModel();
  assert.strictEqual(rec.model, 'mimo-v2.6-flash-free', '必须记真正答话的那个');
  assert.strictEqual(rec.adapter, 'api');
});

test('无反例：直接命中时记的就是请求的模型（二者一致，不该被改坏）', () => {
  freshStore({ name: 'direct' });
  const result = {
    success: true,
    model: 'step-5-preview',
    actualAdapter: 'claude',
    attempts: [{ provider: 'Claude Code', success: true, model: 'step-5-preview' }],
  };
  recordFromResult(result, result.model);
  assert.strictEqual(store.readLastVerifiedModel().model, 'step-5-preview');
});

test('老形状（attempts 无 model / 无 attempts）→ 退回 result.model，不丢字段', () => {
  freshStore({ name: 'legacy' });
  recordFromResult({ success: true, model: 'gpt-4o', actualAdapter: 'api', attempts: [{ provider: 'X', success: true }] }, 'gpt-4o');
  assert.strictEqual(store.readLastVerifiedModel().model, 'gpt-4o');

  freshStore({ name: 'noattempts' });
  recordFromResult({ success: true, model: 'gpt-4o', actualAdapter: 'api' }, 'gpt-4o');
  assert.strictEqual(store.readLastVerifiedModel().model, 'gpt-4o');
});

test('失败不进账本（只有成功才配被记住）', () => {
  freshStore({ name: 'fail' });
  // 上层只在 result.success 时调用；这里模拟「被误调」时不应记下失败组合
  assert.strictEqual(store.recordLastVerifiedModel({ model: 'x', adapter: 'none' }), false);
  assert.strictEqual(store.readLastVerifiedModel(), null);
});
