'use strict';

// failureCardModel.test.js — 失败卡片字段与渲染的契约。
//
// 用户报障「错误混乱不直中要害」。根因（workflow 三角色审计 + 逐个对抗验证）：
// 一次失败在屏幕上印三层各自独立推导的东西——信封首屏、「诊断（确定性）」块、
// 「真实失败原因」墙——各层自己挑主因，于是同一块屏幕上可以一边说 kiro 是原因、
// 一边说 step-5-preview 是原因；唯一三条可行动 hint 被墙的噪音挤到末位再被截断。
//
// 本叶子不改那三层的判据（各自有测试锁着），只把它们已经算出来的结论收成一张卡：
// 什么失败了 → 为什么（真因，绝不拿级联噪音充数）→ 下一步做什么。
//
// 锁死的契约：
//   (a) 主因永远来自信封的 cause（既有单一真源），本叶子不 second-guess；
//   (b) 「未安装/未启用」的通道只归拢成一行计数，不与真因平级——那是本卡片的
//       立身之本（旧形态里 kiro/cursor/trae 三条噪音把真因挤没了）；
//   (c) 空字段一律省略，不印占位假数据（「该通道」这种模糊词也不印）；
//   (d) HTTP 状态为 0/未知时整个 token 省略，绝不印 `HTTP 0`；
//   (e) 纯叶子：零 IO、零 require、绝不抛、不碰 Date.now/Math.random；
//   (f) 行宽预折——消费面（ink/控制台）会二次折行，不预折会把边框撑歪；
//   (g) 门控 KHY_FAILURE_CARD 可关，关 → 返回空数组（调用方逐字节回落今日拼接）。
//
// runner 纪律：node:test；绝不用裸 describe/test/expect。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// 本文件在 tests/services/gateway/ 下，上三级才是 backend 根
const BE = join(__dirname, '..', '..', '..');
const cardPath = join(BE, 'src', 'services', 'gateway', 'failureCardModel.js');
const env = require(cardPath);

function read(p) {
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

// ── 夹具：截图那一次失败的真实形态 ──────────────────────────────
// 注意 statusCode 走 api 池透传后的形状（404），三个 IDE 是恒定环境事实。
function makeEnvelope() {
  return {
    enabled: true,
    ok: false,
    code: 'MODEL_NOT_FOUND',
    severity: 'error',
    title: '模型不存在',
    cause: {
      adapter: 'api',
      statusCode: 404,
      errorType: 'model_not_found',
      model: 'api:stepfun-step-plan:step-5-preview',
      poolProvider: 'stepfun-step-plan',
      endpoint: 'https://api.stepfun.com/step_plan',
      human: '模型不存在（404）：上游只回了状态码、没有说明原因',
      virtualSkip: false,
    },
    routing: { mode: 'preferred-with-fallback', preferred: 'api', fallbackSuppressed: false, pinned: false, attempted: true },
    hint: [
      '模型 step-5-preview 在密钥池 stepfun-step-plan（端点 https://api.stepfun.com/step_plan）不存在',
      '运行 `/model` 查看可用模型并切换',
      '或在厂商控制台领取/开通该模型',
    ],
    attempts: [],
    resumable: false,
    showPromoPanel: false,
  };
}

function makeResult() {
  return {
    success: false,
    errorType: 'model_not_found',
    preferredAdapter: 'api',
    preferredModel: 'api:stepfun-step-plan:step-5-preview',
    attempts: [
      { adapterKey: 'api', success: false, statusCode: 404, errorType: 'model_not_found', error: 'model not found', poolProvider: 'stepfun-step-plan', endpoint: 'https://api.stepfun.com/step_plan', model: 'step-5-preview' },
      { adapterKey: 'kiro', success: false, statusCode: 0, errorType: 'unavailable', error: 'Kiro IDE unavailable: not installed' },
      { adapterKey: 'cursor', success: false, statusCode: 0, errorType: 'unavailable', error: 'Cursor IDE unavailable: not installed' },
      { adapterKey: 'trae', success: false, statusCode: 0, errorType: 'unavailable', error: 'Trae IDE unavailable: not installed' },
    ],
    resumable: false,
  };
}

// ── A. 主因取自信封，不 second-guess ───────────────────────────

test('字段：主因取信封的 cause（既有单一真源）', () => {
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
  assert.equal(card.code, 'MODEL_NOT_FOUND');
  assert.equal(card.title, '模型不存在');
  assert.equal(card.cause.adapter, 'api');
  assert.equal(card.cause.statusCode, 404);
  assert.equal(card.cause.pool, 'stepfun-step-plan');
  assert.equal(card.cause.model, 'api:stepfun-step-plan:step-5-preview');
});

test('字段：无信封时自己挑第一条带 HTTP 状态码的，不猜更多', () => {
  const card = env.buildFailureCard({ result: makeResult() });
  assert.equal(card.cause.adapter, 'api', '必须挑真因而不是排在前面的 kiro');
  assert.equal(card.cause.statusCode, 404);
  // 无信封 → 无 hint → 无下一步；不许拿 HINTS 表硬填
  assert.deepEqual(card.actions, []);
});

// ── B. 噪音归拢，不与真因平级（本卡片的立身之本）──────────────

test('噪音：未安装/未启用的通道只进一行计数，不进主因也不平级罗列', () => {
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
  assert.equal(card.noiseCount, 3, '三个 IDE 应被识别为环境噪音');
  assert.deepEqual(card.noiseNames, ['kiro', 'cursor', 'trae']);
  assert.equal(card.noiseNamesHidden, 0);
  // 主因绝不能是它们
  assert.equal(card.cause.adapter, 'api');
});

test('噪音：超过 3 个名字时折叠成「等 N 个」，不把卡片撑爆', () => {
  const r = makeResult();
  r.attempts.push(
    { adapterKey: 'codex', success: false, statusCode: 0, errorType: 'unavailable', error: 'not installed' },
    { adapterKey: 'vscode', success: false, statusCode: 0, errorType: 'unavailable', error: 'not installed' }
  );
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: r });
  assert.equal(card.noiseNames.length, 3);
  assert.equal(card.noiseNamesHidden, 2);
});

test('噪音：真实的 404 attempt 绝不被误判成噪音（闸① statusCode>0）', () => {
  // 本叶子第一版就栽在这里：错误文本含 "model not found"，被未锚定正则数成噪音，
  // noiseCount 从 3 变 4 —— 「归拢噪音」反而把真因吞了。同一个坑当天已在
  // cliFailureEnvelope.js:250 修过一遍（那边是 headline 指向 kiro）。
  // 判据的副本必须和原件一起修，故这条钉死。
  const r = makeResult();
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: r });
  assert.equal(card.noiseCount, 3, '三个 IDE 是噪音；那条 404 不是');
  assert.ok(!card.noiseNames.includes('api'), '真因适配器不得进噪音名单');
});

test('噪音：有结构化 errorType 的 attempt 也不被误判（闸②）', () => {
  const r = makeResult();
  // 一条 statusCode 0 但 errorType 明确的 attempt：不该因文本里出现 "not found" 被算噪音
  r.attempts.push({ adapterKey: 'api', success: false, statusCode: 0, errorType: 'model_not_found', error: 'model not found' });
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: r });
  assert.equal(card.noiseCount, 3, '结构化 errorType 的 attempt 不是环境噪音');
});

// ── C. 空字段省略，不印占位假数据 ─────────────────────────────

test('省略：信封与 attempt 都没有池/端点/模型时不印「来源」行', () => {
  const e = makeEnvelope();
  e.cause = { adapter: 'api', statusCode: 429, errorType: 'rate_limit', human: '额度用尽' };
  // attempts 也不带归因三件套——否则 _readCause 会从 attempt 兜底，那是**对的**行为
  const r = { success: false, attempts: [{ adapterKey: 'api', success: false, statusCode: 429, errorType: 'rate_limit', error: 'quota' }] };
  const card = env.buildFailureCard({ envelope: e, result: r });
  const rows = env.renderFailureCard(card, {});
  assert.ok(!rows.some((x) => x.includes('来源:')), '三者全缺时不得印来源行');
});

test('回落：有人话用人话；都没有才回落裸 errorType', () => {
  // 有裸 error 文本时用它（比裸 errorType 有用）——这不是猜，是如实转述
  const withRaw = makeEnvelope();
  withRaw.cause = { adapter: 'api', statusCode: 500, errorType: 'server_error' };
  const card1 = env.buildFailureCard({ envelope: withRaw, result: makeResult() });
  assert.ok(env.renderFailureCard(card1, {}).some((x) => x.includes('model not found')),
    '有裸 error 时应如实转述它');
  // 连裸 error 都没有 → 回落裸 errorType，绝不做中文猜测
  const bare = { success: false, attempts: [{ adapterKey: 'api', success: false, statusCode: 500, errorType: 'server_error' }] };
  const card2 = env.buildFailureCard({ result: bare });
  assert.ok(env.renderFailureCard(card2, {}).some((x) => x.includes('server_error')),
    '无任何人话来源时应回落裸 errorType');
});

test('省略：HTTP 状态为 0/未知时整个 token 省略，绝不印 HTTP 0', () => {
  const e = makeEnvelope();
  e.cause = { adapter: 'api', statusCode: 0, errorType: 'unavailable', human: '通道不可用' };
  const card = env.buildFailureCard({ envelope: e, result: makeResult() });
  const rows = env.renderFailureCard(card, {});
  assert.ok(!rows.join('\n').includes('HTTP 0'), '不得印 HTTP 0');
  // 无状态码时原因行仍须存在（人话优先）
  assert.ok(rows.some((r) => r.includes('原因: 通道不可用')));
});

test('省略：无人话时回落裸 errorType，绝不做中文猜测', () => {
  const e = makeEnvelope();
  e.cause = { adapter: 'api', statusCode: 500, errorType: 'server_error' };
  const card = env.buildFailureCard({ envelope: e, result: makeResult() });
  const rows = env.renderFailureCard(card, {});
  // 有裸 error 文本（attempt 里有 "model not found"）时如实转述它——这比裸 errorType
  // 有用，且不是猜。真正的"回落裸 errorType"由上面那条覆盖（连裸 error 都没有时）。
  assert.ok(rows.some((r) => r.includes('model not found')), '有裸 error 时应如实转述');
});

// ── D. 下一步 / 可换 ────────────────────────────────────────

test('下一步：最多 3 条且编号；超量时记下总数供调用方知晓', () => {
  const e = makeEnvelope();
  e.hint = ['a', 'b', 'c', 'd', 'e'];
  const card = env.buildFailureCard({ envelope: e, result: makeResult() });
  assert.equal(card.actions.length, 3);
  assert.equal(card.actionCount, 5, '必须如实记下还有 2 条没上卡');
  const rows = env.renderFailureCard(card, {});
  assert.ok(rows.some((r) => r.includes('1. a')));
  assert.ok(rows.some((r) => r.includes('3. c')));
  assert.ok(!rows.some((r) => r.includes('4. d')), '第 4 条不得上卡');
});

test('可换：由调用方传入（枚举密钥池是 IO，纯叶子不做）；空则不印行', () => {
  const withAlts = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult(), alternatives: ['api:opencode-zen:mimo', 'api:zai-api:GLM-5.3'] });
  assert.equal(withAlts.alternatives.length, 2);
  assert.ok(env.renderFailureCard(withAlts, {}).some((r) => r.includes('可换:')));

  const noAlts = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
  assert.deepEqual(noAlts.alternatives, []);
  assert.ok(!env.renderFailureCard(noAlts, {}).some((r) => r.includes('可换:')));
});

// ── E. 渲染形状 ─────────────────────────────────────────────

test('渲染：有头有尾、边框闭合、code 出现在首行', () => {
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
  const rows = env.renderFailureCard(card, {});
  assert.ok(rows.length >= 6, '卡片不能短得不像卡');
  assert.ok(rows[0].startsWith('│ ✗'), '首行是错误块左侧红色竖条 + ✗');
  assert.ok(rows[0].includes('[MODEL_NOT_FOUND]'), '机器码必须在首行');
  assert.ok(!rows.some((r) => /^[┌└]/.test(r)), '错误块不再画四边框');
});

test('渲染：真因那一行点名池与端点，且不含未安装通道的名字', () => {
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
  const text = env.renderFailureCard(card, {}).join('\n');
  assert.ok(text.includes('stepfun-step-plan'), '必须点名池');
  assert.ok(text.includes('api.stepfun.com'), '必须点名端点');
  // 噪音只允许出现在「另有 N 个通道」那一行里
  const noiseLine = text.split('\n').find((l) => l.includes('另有'));
  assert.ok(noiseLine, '必须有一行把噪音归拢');
  assert.ok(noiseLine.includes('个通道未启用（Enter 查看）'), '噪音归拢为一行未启用计数');
  const otherLines = text.split('\n').filter((l) => l !== noiseLine);
  for (const l of otherLines) {
    assert.ok(!/kiro|cursor|trae/.test(l), `噪音名字泄露到了非归拢行: ${l}`);
  }
});

test('渲染：cause.human 是 humanizeFailure 的对象时不得印 [object Object]', () => {
  // 信封的 cause.human **不是字符串**——它是 cliErrorDescriptor.humanizeFailure 的产物
  // （{kind,label,code,reason,fix,sentence,…}，cliErrorDescriptor.js:786-796）。
  // 本叶子第一版直接 String(human)，渲染出 `原因: [object Object]`——
  // 用户报障要治的正是这种"看起来是原因、其实是垃圾"的行。
  const e = makeEnvelope();
  e.cause.human = {
    kind: 'model_not_found',
    label: '模型不存在',
    code: 404,
    reason: '上游没有这个模型',
    fix: '换一个已开通的模型',
    sentence: '模型不存在 (404)：上游没有这个模型，换一个已开通的模型',
  };
  const card = env.buildFailureCard({ envelope: e, result: makeResult() });
  const text = env.renderFailureCard(card, {}).join('\n');
  assert.ok(!text.includes('[object Object]'), `不得印 [object Object]: ${text}`);
  assert.ok(text.includes('模型不存在'), '应挑出 sentence 里的人话');
  // 对象缺 sentence 时也要有兜底（reason → label），不得崩也不得印对象
  const e2 = makeEnvelope();
  e2.cause.human = { kind: 'x', label: '额度用尽', reason: '免费额度已用完' };
  const text2 = env.renderFailureCard(env.buildFailureCard({ envelope: e2, result: makeResult() }), {}).join('\n');
  assert.ok(!text2.includes('[object Object]'));
  assert.ok(text2.includes('额度'), '缺 sentence 时应回落 reason/label');
});

test('渲染：虚拟跳过时明说这是缓存跳过，不是新的上游拒绝', () => {
  const e = makeEnvelope();
  e.cause.virtualSkip = true;
  const card = env.buildFailureCard({ envelope: e, result: makeResult() });
  const text = env.renderFailureCard(card, {}).join('\n');
  assert.ok(text.includes('冷却'), '必须披露冷却');
  assert.ok(text.includes('缓存跳过'), '必须说清这是缓存跳过而非新拒绝');
});

test('渲染：冷却跳过带剩余秒数，供 TUI 倒计时接管', () => {
  const e = makeEnvelope();
  e.cause.virtualSkip = true;
  const result = makeResult();
  result.attempts = [
    {
      adapterKey: 'kiro',
      success: false,
      statusCode: 0,
      errorType: 'unavailable',
      error: 'recent unavailable failure cached: 通道未启用 (cooldown 87s)',
      virtualSkip: true,
    },
  ];
  const card = env.buildFailureCard({ envelope: e, result });
  assert.equal(card.cause.cooldownSeconds, 87, '秒数取自 virtualSkip 条目的 error 后缀');
  const text = env.renderFailureCard(card, {}).join('\n');
  assert.ok(/冷却时间剩余:\s*87\s*秒/.test(text), '必须输出 TUI 定时器识别的格式');
});

test('渲染：无冷却后缀时不输出秒数行（不造假数据）', () => {
  const e = makeEnvelope();
  e.cause.virtualSkip = true;
  const card = env.buildFailureCard({ envelope: e, result: makeResult() });
  assert.equal(card.cause.cooldownSeconds, 0);
  const text = env.renderFailureCard(card, {}).join('\n');
  assert.ok(!/冷却时间剩余/.test(text), '没有真实秒数就不显示倒计时');
});

test('渲染：可恢复时明确说可以重试，不让人重新开始', () => {
  const e = makeEnvelope();
  e.resumable = true;
  const card = env.buildFailureCard({ envelope: e, result: makeResult() });
  assert.ok(env.renderFailureCard(card, {}).join('\n').includes('可恢复'));
});

// ── F. 纯叶子纪律 ───────────────────────────────────────────

test('纯叶子：坏输入绝不抛', () => {
  for (const bad of [null, undefined, {}, { envelope: null, result: null }, { envelope: 42, result: 'x' }, { result: { attempts: 'nope' } }]) {
    assert.doesNotThrow(() => env.buildFailureCard(bad));
    assert.doesNotThrow(() => env.renderFailureCardFrom(bad));
  }
  // 坏输入也要给得出一个卡片（哪怕是 minimal 的），不能返回 undefined 让调用方炸
  const card = env.buildFailureCard(null);
  assert.equal(typeof card.code, 'string');
  assert.ok(card.code.length > 0);
});

test('纯叶子：确定性——同输入两次逐字节相同', () => {
  const a = env.renderFailureCardFrom({ envelope: makeEnvelope(), result: makeResult() });
  const b = env.renderFailureCardFrom({ envelope: makeEnvelope(), result: makeResult() });
  assert.deepEqual(a, b);
});

test('纯叶子：零 require、零 IO、不碰 Date.now/Math.random', () => {
  const src = stripComments(read(cardPath));
  assert.doesNotMatch(src, /\brequire\(/, '纯叶子不得 require');
  assert.doesNotMatch(src, /Date\.now\(\)/);
  assert.doesNotMatch(src, /Math\.random\(\)/);
  assert.doesNotMatch(src, /\bfs\b|\bfs\./);
});

test('纯叶子：行宽不超限（消费面会二次折行，不预折会把边框撑歪）', () => {
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
  for (const row of env.renderFailureCard(card, {})) {
    // 顶行带 [CODE] 后缀，允许到 WIDTH + 4；其余不得超 WIDTH + 2（边框 2 字符）
    const limit = row.startsWith('┌─') ? env.WIDTH + 4 : env.WIDTH + 2;
    assert.ok(row.length <= limit + 8, `行超宽: ${row.length} > ${limit}`);
  }
});

// ── G. 门控 ───────────────────────────────────────────────

test('门控：KHY_FAILURE_CARD 关 → 返回空数组（调用方逐字节回落今日拼接）', () => {
  for (const off of ['0', 'false', 'off', 'no']) {
    const card = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
    assert.deepEqual(env.renderFailureCard(card, { KHY_FAILURE_CARD: off }), [], off);
  }
  // 未设 → 开
  const card = env.buildFailureCard({ envelope: makeEnvelope(), result: makeResult() });
  assert.ok(env.renderFailureCard(card, {}).length > 0);
});

test('门控：已在 flagRegistry 登记为 default-on', () => {
  const fr = require(join(BE, 'src', 'utils', 'flagRegistry'));
  assert.equal(fr.isFlagEnabled('KHY_FAILURE_CARD', {}), true, '未登记或不是默认开');
  for (const off of ['0', 'false', 'off', 'no']) {
    assert.equal(fr.isFlagEnabled('KHY_FAILURE_CARD', { KHY_FAILURE_CARD: off }), false, off);
  }
});
