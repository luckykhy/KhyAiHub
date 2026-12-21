'use strict';

/**
 * autoModelRouting.delegation.test.js — 需用户批准的委派入口不进自动候选池。
 *
 * 背景：claude 适配器的 `::auto` 入口在无 Anthropic key 时落 bridge（本地 CLI 委派），
 * 委派必须先获用户批准，而 auto 档不豁免这道闸 → 选中必然被拒
 * （errorType=delegation_denied）。该错误不在健康账本 transient 白名单里，账本记
 * ignore 不熔断，冷却也不收（gatewaySkipFastFail）→ 每轮重蹈覆辙，每次白付一次
 * 往返（本机实测约 4.7s）。
 *
 * 本文件钉住三条：
 *   ① 委派型适配器的入口出池，skipped 点名 delegation_pending；
 *   ② 非委派型适配器照常进池（别把池清空）；
 *   ③ 判不了时 fail-soft 放行（gateway 没有 getAdapters → 辅助判定失败不误伤）。
 */

const test = require('node:test');
const assert = require('node:assert');

const SHELL = require.resolve('./autoModelRouting');
function freshShell() {
  delete require.cache[SHELL];
  return require(SHELL);
}

const ENV = { KHY_AUTO_MODEL_HEALTH_AWARE: '1' };

// claude 在委派闸的外部智能体名单里；api 是普通 api 通道。
const DELEGATION_KEY = 'claude';
const PLAIN_KEY = 'api';

function fakeGw(adapterKeys, opts = {}) {
  const list = {};
  for (const key of adapterKeys) {
    list[key] = (opts.models && opts.models[key]) || [`${key}-model`];
  }
  const entries = adapterKeys.map((key, i) => ({
    key,
    enabled: true,
    available: true,
    priority: i,
    // claude 通道自述：bridge 模式需要委派审批。
    adapter:
      key === DELEGATION_KEY && opts.declaresDelegation !== false
        ? {
            declaresDelegation: () => true,
            getStatus: () => ({ name: 'Claude Code' }),
          }
        : {
            declaresDelegation: () => false,
            getStatus: () => ({ name: key }),
          },
  }));
  const gw = {
    listModels: async (key) => list[key].map((m) => ({ model: m })),
    getModelContextWindow: () => 0,
    _getRecentFastFail: () => null,
  };
  if (opts.withAdapters !== false) {
    gw._adapters = entries;
  }
  return gw;
}

test('委派型入口出池:skipped 点名 delegation_pending', async () => {
  const amr = freshShell();
  const gw = fakeGw([DELEGATION_KEY, PLAIN_KEY], {
    models: { [DELEGATION_KEY]: ['claude-opus-4-8::auto'], [PLAIN_KEY]: ['glm-5.3'] },
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r && r.winner, '应有赢家');
  assert.strictEqual(r.winner.adapter, PLAIN_KEY, `应选非委派通道:${JSON.stringify(r.ranked)}`);
  assert.ok(
    r.skipped.some((s) => s.reason === 'delegation_pending' && s.adapter === DELEGATION_KEY),
    `skipped 必须点名 delegation_pending:${JSON.stringify(r.skipped)}`
  );
  assert.ok(
    !r.ranked.some((c) => c.adapter === DELEGATION_KEY),
    '委派通道不得留在 ranked 里'
  );
});

test('非委派通道照常进池:过滤不能把候选清空', async () => {
  const amr = freshShell();
  const gw = fakeGw([PLAIN_KEY], { models: { [PLAIN_KEY]: ['glm-5.3'] } });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r && r.winner, '应有赢家');
  assert.strictEqual(r.winner.adapter, PLAIN_KEY);
  assert.ok(!r.skipped.some((s) => s.reason === 'delegation_pending'), '非委派通道不该被跳过');
});

test('没自述的适配器不拦（无从判断走 HTTP 还是本地进程，交给运行时闸门）', async () => {
  const amr = freshShell();
  const gw = fakeGw([DELEGATION_KEY], {
    models: { [DELEGATION_KEY]: ['claude-opus-4-8::auto'] },
    withAdapters: false,
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r, 'rank 不应崩');
  assert.ok(
    !r.skipped.some((s) => s.reason === 'delegation_pending'),
    '没自述时放行,不误伤候选'
  );
});

test('适配器自述走 direct（不需委派）时仍进池', async () => {
  const amr = freshShell();
  const gw = fakeGw([DELEGATION_KEY], {
    models: { [DELEGATION_KEY]: ['claude-opus-4-8::direct'] },
    declaresDelegation: false,
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r && r.winner, '应有赢家');
  assert.ok(!r.skipped.some((s) => s.reason === 'delegation_pending'), 'direct 不该被跳过');
});

// ── 凭据被拒的通道排除 ────────────────────────────────────────────────────
// auth 类失败在健康账本里归 ignore（不熔断），快失败冷却又只 30s —— 于是
// 自动选路每轮都先撞一次认证失败才回退。凭据排除窗口补上这一段。

function gwWithAuthFailure(adapterKeys, opts = {}) {
  const gw = fakeGw(adapterKeys, opts);
  const failAt = opts.failAt !== undefined ? opts.failAt : Date.now();
  gw._adapterLastError = {
    [opts.failingKey || DELEGATION_KEY]: {
      at: failAt,
      errorType: opts.errorType || 'auth',
      error: '401 unauthorized',
      cooldownMs: 30000,
      circuitOpen: false,
    },
  };
  return gw;
}

test('凭据刚被拒的通道出池:skipped 点名 credential_rejected', async () => {
  const amr = freshShell();
  // 该通道自述走 direct(不需委派)——凭据被拒是另一条独立的排除理由,
  // 两道过滤互不遮蔽,这里只验后者。
  const gw = gwWithAuthFailure([DELEGATION_KEY, PLAIN_KEY], {
    models: { [DELEGATION_KEY]: ['claude-opus-4-8::auto'], [PLAIN_KEY]: ['glm-5.3'] },
    declaresDelegation: false,
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r && r.winner, '应有赢家');
  assert.strictEqual(r.winner.adapter, PLAIN_KEY, `应选未被拒的通道:${JSON.stringify(r.ranked)}`);
  assert.ok(
    r.skipped.some((s) => s.reason === 'credential_rejected' && s.adapter === DELEGATION_KEY),
    `skipped 必须点名 credential_rejected:${JSON.stringify(r.skipped)}`
  );
});

test('凭据排除窗口过期后通道重新进池', async () => {
  const amr = freshShell();
  const gw = gwWithAuthFailure([DELEGATION_KEY], {
    models: { [DELEGATION_KEY]: ['claude-opus-4-8::auto'] },
    declaresDelegation: false,
    failAt: Date.now() - 11 * 60 * 1000, // 超过默认 10min 窗口
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(
    !r.skipped.some((s) => s.reason === 'credential_rejected'),
    '窗口过期后不该再排除'
  );
});

test('非凭据类失败（timeout）不触发凭据排除', async () => {
  const amr = freshShell();
  const gw = gwWithAuthFailure([DELEGATION_KEY], {
    models: { [DELEGATION_KEY]: ['claude-opus-4-8::auto'] },
    declaresDelegation: false,
    errorType: 'timeout',
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(
    !r.skipped.some((s) => s.reason === 'credential_rejected'),
    'timeout 不是凭据问题'
  );
});

test('env 把窗口配成 0 即关闭凭据排除', async () => {
  const amr = freshShell();
  const gw = gwWithAuthFailure([DELEGATION_KEY], {
    models: { [DELEGATION_KEY]: ['claude-opus-4-8::auto'] },
    declaresDelegation: false,
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, { ...ENV, KHY_AUTO_CREDENTIAL_EXCLUDE_MS: '0' });
  assert.ok(
    !r.skipped.some((s) => s.reason === 'credential_rejected'),
    '窗口配 0 时不排除'
  );
});
