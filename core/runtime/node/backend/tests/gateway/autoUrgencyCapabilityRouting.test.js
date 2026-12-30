'use strict';

/**
 * autoUrgencyCapabilityRouting.test.js — T-050「auto 任务感知路由」三模块验收(node:test)。
 *
 * 覆盖(方案文档第六节):
 *   模块一 KHY_AUTO_URGENCY_ROUTING 紧急延迟优先:
 *     - manual 类(relay/clipboard)被滤出紧急候选;
 *     - EWMA 升序选最快;样本不足/陈旧按 basePriority 插在有效样本之后;
 *     - 只改首次选择,不动 fallback 顺序(orderedAdapters 原序不变);
 *     - /fast 解析 + 关键词正反例(含"不急"类否定句);
 *     - 门控关 → 无 urgency 分支,逐字节回退今日选择。
 *   模块二 KHY_AUTO_CAPABILITY_ROUTING 能力路由:
 *     - 带图 → vision 通道;生图关键词 → image_gen 声明通道;
 *     - 全不满足 → capabilityGap 明示文案(不静默失败);
 *     - 关键词正反例;门控关 → 不注入需求。
 *   模块三 KHY_AUTO_SWITCH_NOTICE 切换播报分级:
 *     - auto 本轮选择播报 + 降噪音条件(仅变化或 urgency/能力路由生效才播);
 *     - 换 key 静默(retryByErrorKind 送 {type:'key_rotation'} 对象载荷,门控关回 2 参旧形态);
 *     - 钉选通道被迫切换显著提示;换模型统一 step line 文案;
 *     - 三门控逐一关闭的回退断言。
 *
 * 数据家隔离:routeLatencyStore 落盘 route_latency.json,必须在 require 之前钉 KHY_DATA_HOME
 * （批36 已钉；批43 补 KHY_PROJECT_DATA_HOME 成对，见下）。
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 't050-auto-routing-'));
process.env.KHY_DATA_HOME = TMP;
// [T-059 批43] 补 KHY_PROJECT_DATA_HOME（与 nodeTestEnvPin.cjs / jest 全局钉选
// 同布局）：getProjectDataHome() 无该变量时会 established-wins 钉
// <appRoot>/works/data/khy（本机便携部署下即仓内真实项目家）并参与指针解析；
// 单文件裸跑（无 --require 预置）时与 KHY_DATA_HOME 成对隔离。routeLatencyStore
// 的 getDataDir('gateway') 侧本文件批36 起已由上面 KHY_DATA_HOME 兜住。
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');

const store = require('../../src/services/gateway/routeLatencyStore');
const methods = require('../../src/services/gateway/aiGatewayModelMethods');
const { CapabilityRegistry } = require('../../src/services/gateway/capabilityRegistry');
const bic = require('../../../../../../terminal/src/cli/repl/busyInputClassifiers');
const { retryByErrorKind } = require('../../src/services/retryWithBackoff');

const { AIGatewayModelMethods } = methods;

after(() => {
  store._reset();
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// ── 夹具 ────────────────────────────────────────────────────────────────────
/** 造一个最小可跑的 gateway `this`：autoSelectModel 只用到这几个面。 */
function makeGw(adapterSpecs, opts = {}) {
  const adapters = adapterSpecs.map((s) => ({
    key: s.key,
    enabled: s.enabled !== false,
    available: s.available !== false,
    priority: s.priority || 99,
    adapter: {
      detect: () => s.available !== false,
      getStatus: () => ({
        name: s.name || s.key,
        type: s.key,
        available: s.configured === false ? false : true,
      }),
    },
  }));
  // 与真实原型同构:把 AIGatewayModelMethods 混进来(autoSelectModel 是壳,核心/
  // 门控/播报方法都在同一对象上),再覆写本夹具需要的少量面。
  // noRegistry: 造一个「无能力登记表」的网关——step 3 整段跳过,用来断言今日的
  // legacy/priority_order 路径(有表面 conversation 也会命中 capability_match)。
  const gw = {
    ...AIGatewayModelMethods,
    _adapters: adapters,
    _initialized: true,
    _capabilityRegistry: opts.noRegistry ? null : opts.registry || new CapabilityRegistry(),
    _orderAdaptersByDefaultRoutePreference: (entries) =>
      [...entries].sort((a, b) => a.priority - b.priority || String(a.key).localeCompare(b.key)),
    _getDefaultRouteBasePriority: (key) => {
      const e = adapters.find((a) => a.key === key);
      return e ? e.priority : 99;
    },
  };
  return gw;
}

const BASE_ADAPTERS = [
  { key: 'api', priority: 1 },
  { key: 'claude', priority: 2 },
  { key: 'codex', priority: 3 },
  { key: 'clipboard', priority: 98 },
];

function seedLatency(samples) {
  for (const [key, ms] of samples) {
    for (let i = 0; i < 3; i++) {
      store.record(`adapter:${key}`, ms);
    }
  }
}

function withEnv(overrides, fn) {
  const saved = {};
  const keys = ['KHY_AUTO_URGENCY_ROUTING', 'KHY_AUTO_CAPABILITY_ROUTING', 'KHY_AUTO_SWITCH_NOTICE'];
  for (const k of keys) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = overrides[k];
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        if (saved[k] === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = saved[k];
        }
      }
    });
}

// ── 模块一:紧急延迟优先 ──────────────────────────────────────────────────────

test(' urgency: EWMA 升序选最快可用通道,manual 类被滤出', async () => {
  await withEnv({}, async () => {
    store._reset();
    seedLatency([
      ['api', 5000],
      ['claude', 800],
      ['codex', 3000],
      ['clipboard', 100], // 最快但 manual_fallback_only → 不许进紧急候选
    ]);
    const gw = makeGw(BASE_ADAPTERS);
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', { urgency: true });
    assert.equal(r.adapter, 'claude', '应选 EWMA 最快的 claude(800ms),不是 manual 的 clipboard');
    assert.equal(r.reason, 'urgency_latency_first');
    assert.ok(r.urgencyLatencyMs >= 700 && r.urgencyLatencyMs <= 900, `实测延迟应≈800ms,实际 ${r.urgencyLatencyMs}`);
  });
});

test(' urgency: 样本不足按 basePriority 插在有效样本之后(冷启动不假装有数据)', async () => {
  await withEnv({}, async () => {
    store._reset();
    // api 只有 1 个样本(不足 3)→ 冷启动桶;claude/codex 各 3 个有效样本。
    store.record('adapter:api', 100); // 最快但样本不足
    seedLatency([
      ['claude', 2500],
      ['codex', 1200],
    ]);
    const gw = makeGw(BASE_ADAPTERS);
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', { urgency: true });
    assert.equal(r.adapter, 'codex', '有效样本里 codex(1200ms)最快;api 样本不足应排其后');
    assert.equal(r.reason, 'urgency_latency_first');
  });
});

test(' urgency: 全部样本不足 → 按 basePriority 回落', async () => {
  await withEnv({}, async () => {
    store._reset();
    store.record('adapter:api', 100);
    store.record('adapter:claude', 200);
    const gw = makeGw(BASE_ADAPTERS);
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', { urgency: true });
    assert.equal(r.adapter, 'api', '无有效 EWMA 样本时按 basePriority(api=1)回落');
    assert.equal(r.urgencyLatencyMs, null, '无实测样本 → 不报延迟');
  });
});

test(' urgency: 只改首次选择,不动 fallback 顺序', async () => {
  await withEnv({}, async () => {
    store._reset();
    seedLatency([
      ['api', 5000],
      ['claude', 800],
    ]);
    const gw = makeGw(BASE_ADAPTERS);
    const before = gw._orderAdaptersByDefaultRoutePreference(gw._adapters).map((a) => a.key);
    AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', { urgency: true });
    const after = gw._orderAdaptersByDefaultRoutePreference(gw._adapters).map((a) => a.key);
    assert.deepEqual(after, before, 'autoSelectModel 不得重排默认顺序(fallback 顺序照旧)');
    assert.deepEqual(before, ['api', 'claude', 'codex', 'clipboard']);
  });
});

test(' urgency: 无紧急信号 → 与今日逐字节一致(不走 urgency 分支)', async () => {
  await withEnv({}, async () => {
    store._reset();
    seedLatency([['claude', 800]]);
    const gw = makeGw(BASE_ADAPTERS, { noRegistry: true });
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {});
    assert.equal(r.adapter, 'api');
    assert.equal(r.reason, 'priority_order', '无 urgency 时应落今日的 priority_order');
    assert.equal(r.urgencyLatencyMs, undefined);
  });
});

test(' urgency: 门控 KHY_AUTO_URGENCY_ROUTING=0 → 分支不存在,逐字节回退', async () => {
  await withEnv({ KHY_AUTO_URGENCY_ROUTING: '0' }, async () => {
    store._reset();
    seedLatency([['claude', 800]]);
    const gw = makeGw(BASE_ADAPTERS, { noRegistry: true });
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', { urgency: true });
    assert.equal(r.adapter, 'api', '门控关时 urgency 信号被忽略');
    assert.equal(r.reason, 'priority_order');
  });
});

test(' 信号入口: parseFastCommand 三态 + 不匹配返回 null', () => {
  assert.deepEqual(bic.parseFastCommand('/fast'), { kind: 'turn', value: null });
  assert.deepEqual(bic.parseFastCommand('/fast on'), { kind: 'session', value: true });
  assert.deepEqual(bic.parseFastCommand('/fast off'), { kind: 'session', value: false });
  assert.deepEqual(bic.parseFastCommand('/fast ON'), { kind: 'session', value: true });
  assert.equal(bic.parseFastCommand('/fastx'), null);
  assert.equal(bic.parseFastCommand('帮我快点'), null);
  assert.equal(bic.parseFastCommand(''), null);
});

test(' 信号入口: 关键词正例命中,否定句不误伤', () => {
  for (const t of ['紧急:先看这个', '快点给我结果', '赶快处理', '赶紧看一下', '我很着急']) {
    assert.equal(bic.detectUrgencyKeywords(t), true, `应命中紧急语义: ${t}`);
  }
  for (const t of [
    '我不急',
    '不着急',
    '不用急',
    '别急',
    '不要急',
    '无需着急',
    '不紧急',
    '慢一点',
    '慢慢来',
    '帮我写个排序函数',
    '',
  ]) {
    assert.equal(bic.detectUrgencyKeywords(t), false, `不应命中紧急语义: ${t}`);
  }
});

// ── 模块二:能力路由 ──────────────────────────────────────────────────────────

test(' capability: 带图提问 → vision≥3 通道(能力分最高者)', async () => {
  await withEnv({}, async () => {
    store._reset();
    const gw = makeGw([
      { key: 'claude', priority: 2 }, // vision:4
      { key: 'api', priority: 1 }, // vision:3
      { key: 'warp', priority: 9 }, // 无 vision
    ]);
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {
      images: [{ base64: 'x', mimeType: 'image/png' }],
    });
    assert.equal(r.adapter, 'claude', 'claude vision:4 分最高,应选中');
    assert.equal(r.reason, 'capability_match_vision');
    assert.equal(r.capabilityGap, undefined, '命中时无缺口');
  });
});

test(' capability: 生图关键词 → image_gen 声明通道(今天只有 api)', async () => {
  await withEnv({}, async () => {
    store._reset();
    const gw = makeGw(BASE_ADAPTERS);
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {
      userMessage: '帮我画一张猫的图',
    });
    assert.equal(r.adapter, 'api', '只有 api 声明 image_gen:3');
    assert.equal(r.reason, 'capability_match_image_gen');
  });
});

test(' capability: 全不满足 → capabilityGap 明示,不静默失败', async () => {
  await withEnv({}, async () => {
    store._reset();
    const registry = new CapabilityRegistry();
    registry.updateCapability('api', 'image_gen', 0); // 表里取消 api 的生图声明
    const gw = makeGw(BASE_ADAPTERS, { registry });
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {
      userMessage: '画一张海报',
    });
    assert.equal(r.adapter, 'api', '仍按今日路径选通道(不硬失败)');
    assert.ok(r.capabilityGap, '但必须挂能力缺口,供播报层明示');
    assert.equal(r.capabilityGap.text, '当前通道均无生图能力（/model 切换）');
  });
});

test(' capability: 带图且无任何 vision 通道 → 视觉缺口明示', async () => {
  await withEnv({}, async () => {
    store._reset();
    const registry = new CapabilityRegistry();
    registry.updateCapability('claude', 'vision', 0);
    registry.updateCapability('api', 'vision', 0);
    registry.updateCapability('codex', 'vision', 0);
    const gw = makeGw(BASE_ADAPTERS, { registry });
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {
      images: [{ base64: 'x' }],
    });
    assert.ok(r.capabilityGap, '无视觉通道时必须挂缺口');
    assert.equal(r.capabilityGap.text, '当前通道均无视觉能力（/model 切换）');
  });
});

test(' capability: 关键词反例(看图片文本/写代码)不触发需求注入', async () => {
  await withEnv({}, async () => {
    store._reset();
    const gw = makeGw(BASE_ADAPTERS, { noRegistry: true });
    const r1 = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {
      userMessage: '帮我 review 这段代码',
    });
    assert.equal(r1.reason, 'priority_order', '无能力需求 → 今日路径');
    const gw2 = makeGw(BASE_ADAPTERS, { noRegistry: true });
    const r2 = AIGatewayModelMethods.autoSelectModel.call(gw2, 'conversation', {
      userMessage: '解释一下什么是闭包',
    });
    assert.equal(r2.reason, 'priority_order');
  });
});

test(' capability: 门控 KHY_AUTO_CAPABILITY_ROUTING=0 → 不注入需求,逐字节回退', async () => {
  await withEnv({ KHY_AUTO_CAPABILITY_ROUTING: '0' }, async () => {
    store._reset();
    const gw = makeGw(BASE_ADAPTERS, { noRegistry: true });
    const r = AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {
      images: [{ base64: 'x' }],
      userMessage: '画一张图',
    });
    assert.equal(r.adapter, 'api');
    assert.equal(r.reason, 'priority_order', '门控关时 images/image_gen 都不改选路');
    assert.equal(r.capabilityGap, undefined);
  });
});

// ── 模块三:切换播报分级 ──────────────────────────────────────────────────────

test(' 播报: 本轮选择仅在「与上轮不同」或「特殊路由生效」时播(降噪音)', async () => {
  await withEnv({}, async () => {
    store._reset();
    const gw = makeGw(BASE_ADAPTERS, { noRegistry: true });
    const seen = [];
    gw.setSelectionListener((sel) => seen.push(sel));
    AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {});
    assert.equal(seen.length, 1, '首次选择必播');
    AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {});
    assert.equal(seen.length, 1, '同通道同模型的常规选择不重复播(降噪音)');
    // 真的换了通道(api 变不可用 → claude 顶上)→ 播
    gw._adapters.find((a) => a.key === 'api').available = false;
    AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', {});
    assert.equal(seen.length, 2, '选择变化 → 播');
    assert.equal(seen[1].adapter, 'claude');
  });
});

test(' 播报: urgency / 能力路由生效时每轮都播(不因降噪音被吞)', async () => {
  await withEnv({}, async () => {
    store._reset();
    seedLatency([['claude', 800]]);
    const gw = makeGw(BASE_ADAPTERS);
    const seen = [];
    gw.setSelectionListener((sel) => seen.push(sel));
    AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', { urgency: true });
    AIGatewayModelMethods.autoSelectModel.call(gw, 'conversation', { urgency: true });
    assert.equal(seen.length, 2, '紧急选择是特殊路由,每轮都播');
    assert.equal(seen[0].reason, 'urgency_latency_first');
    assert.ok(seen[0].urgencyLatencyMs > 0);
  });
});

test(' 播报: buildAutoSelectionNotice 三种形状', () => {
  const urgency = methods.buildAutoSelectionNotice({
    adapter: 'claude',
    reason: 'urgency_latency_first',
    urgencyLatencyMs: 812,
  });
  assert.equal(urgency.kind, 'urgency');
  assert.equal(urgency.title, '⚡ 紧急');
  assert.equal(urgency.detail, '延迟优先 → claude（实测 812ms）');

  const gap = methods.buildAutoSelectionNotice({
    adapter: 'api',
    reason: 'priority_order',
    capabilityGap: { text: '当前通道均无生图能力（/model 切换）' },
  });
  assert.equal(gap.kind, 'capability_gap');
  assert.equal(gap.detail, '当前通道均无生图能力（/model 切换）');

  const plain = methods.buildAutoSelectionNotice({ adapter: 'api', model: 'gpt-5', reason: 'learned_habit' });
  assert.equal(plain.kind, 'selection');
  assert.equal(plain.detail, 'api (gpt-5)（学习习惯）');

  assert.equal(methods.buildAutoSelectionNotice(null), null);
  assert.equal(methods.buildAutoSelectionNotice({ adapter: '' }), null);
});

test(' 播报: 换 key = 静默(isKeyRotationPayload + retryByErrorKind 送对象载荷)', async () => {
  await withEnv({}, async () => {
    const payloads = [];
    const err = Object.assign(new Error('rate limited'), { status: 429 });
    const ac = new AbortController();
    await retryByErrorKind(
      async () => {
        throw err;
      },
      {
        onFallback: (info) => {
          payloads.push(info);
          // 稍后 abort:让 30s 退避被信号打断(立即 abort 赶在 sleep 注册监听器之前,
          // 反而要睡满 30s)。
          setTimeout(() => ac.abort(), 10);
        },
        signal: ac.signal,
      }
    ).catch(() => {});
    assert.ok(payloads.length >= 1, '限流重试应触发轮换播报');
    assert.equal(methods.isKeyRotationPayload(payloads[0]), true, '门控开 → 对象载荷');
    assert.equal(payloads[0].type, 'key_rotation');
    assert.equal(payloads[0].kind, 'rate_limit');
  });
});

test(' 播报: 门控 KHY_AUTO_SWITCH_NOTICE=0 → 换 key 保持 2 参旧形态', async () => {
  await withEnv({ KHY_AUTO_SWITCH_NOTICE: '0' }, async () => {
    const args = [];
    const err = Object.assign(new Error('rate limited'), { status: 429 });
    const ac = new AbortController();
    await retryByErrorKind(
      async () => {
        throw err;
      },
      {
        onFallback: (...a) => {
          args.push(a);
          setTimeout(() => ac.abort(), 10);
        },
        signal: ac.signal,
      }
    ).catch(() => {});
    assert.ok(args.length >= 1);
    assert.equal(methods.isKeyRotationPayload(args[0][0]), false, '门控关 → 仍是 (err, kind) 旧形态');
    assert.ok(args[0][0] instanceof Error, '第一参应是原始错误对象');
    assert.equal(args[0][1], 'rate_limit');
  });
});

test(' 播报: 钉选通道被迫切换 → 显著提示;未钉选/未命中/门控关 → null', () => {
  const statuses = [
    { type: 'api', name: 'API 聚合通道' },
    { type: 'claude', name: 'Claude' },
  ];
  const hit = methods.buildPinnedSwitchNotice({
    failedAdapter: 'API 聚合通道 [密钥池 main]',
    nextAdapter: 'Claude',
    pinKey: 'api',
    statuses,
  });
  assert.ok(hit, '钉了 api 且 api 失败被切换 → 必须显著提示');
  assert.equal(hit.title, '⚠ 钉选通道被切换');
  assert.match(hit.detail, /你钉选了 api/);
  assert.match(hit.detail, /→ Claude/);

  assert.equal(
    methods.buildPinnedSwitchNotice({ failedAdapter: 'Claude', pinKey: 'api', statuses }),
    null,
    '失败的不是钉选通道 → 无特例'
  );
  assert.equal(
    methods.buildPinnedSwitchNotice({ failedAdapter: 'Claude', pinKey: 'auto', statuses }),
    null,
    'auto 不算钉选'
  );
  assert.equal(
    methods.buildPinnedSwitchNotice({ failedAdapter: 'Claude', pinKey: '', statuses }),
    null,
    '无 pin → 无特例'
  );
});

test(' 播报: 门控关 → 钉选特例关闭(buildPinnedSwitchNotice 恒 null)', () => {
  const saved = process.env.KHY_AUTO_SWITCH_NOTICE;
  process.env.KHY_AUTO_SWITCH_NOTICE = 'off';
  try {
    assert.equal(
      methods.buildPinnedSwitchNotice({
        failedAdapter: 'API 聚合通道',
        pinKey: 'api',
        statuses: [{ type: 'api', name: 'API 聚合通道' }],
      }),
      null
    );
  } finally {
    if (saved === undefined) {
      delete process.env.KHY_AUTO_SWITCH_NOTICE;
    } else {
      process.env.KHY_AUTO_SWITCH_NOTICE = saved;
    }
  }
});

test(' 播报: 换模型统一 step line 文案(三种既有措辞 + 不命中)', () => {
  assert.equal(
    methods.matchModelSwitchStatus({ message: '识图方法: 模型替换 — 改选视觉模型 glm-4.6v 直接作答' }),
    '已切换模型 → glm-4.6v'
  );
  assert.equal(
    methods.matchModelSwitchStatus({ message: '已改选视觉模型 sensenova-x（MCP 不可用，api 切换）' }),
    '已切换模型 → sensenova-x'
  );
  assert.equal(methods.matchModelSwitchStatus({ message: '切换模型: gpt-4 → gpt-5' }), '已切换 gpt-4 → gpt-5');
  assert.equal(methods.matchModelSwitchStatus({ message: '密钥池不可用，切换密钥池: a → b' }), null);
  assert.equal(methods.matchModelSwitchStatus({ message: '' }), null);
});

test(' 门控语义: 显式 off 词逐一可关,缺省全开', () => {
  assert.equal(methods.isUrgencyRoutingEnabled({}), true);
  assert.equal(methods.isCapabilityRoutingEnabled({}), true);
  assert.equal(methods.isSwitchNoticeEnabled({}), true);
  for (const w of ['0', 'false', 'off', 'no']) {
    assert.equal(methods.isUrgencyRoutingEnabled({ KHY_AUTO_URGENCY_ROUTING: w }), false, w);
    assert.equal(methods.isCapabilityRoutingEnabled({ KHY_AUTO_CAPABILITY_ROUTING: w }), false, w);
    assert.equal(methods.isSwitchNoticeEnabled({ KHY_AUTO_SWITCH_NOTICE: w }), false, w);
  }
});
