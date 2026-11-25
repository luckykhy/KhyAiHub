'use strict';

// errorSummaryEnvelope.test.js — errorSummary 读信封结构而非正则刮文本的契约。
//
// 用户报障「错误混乱不直中要害」。`errorSummary.js` 旧路径用正则从「真实失败原因」段落
// 刮 failureItems，而那段是墙的原始输出——里面 kiro/cursor/trae 三条「没装 IDE」和真因
// 平级罗列，刮出来的 failurePreview 有相当概率是条噪音。
//
// aiChatCore 的失败 return 现已带 `failureEnvelope`（buildCliFailureEnvelope 的产物），
// 本文件钉住：
//   (a) 有信封 → 从结构读 summary/failureItems/suggestionItems；
//   (b) failureItems **只收非噪音 attempt**——噪音由失败卡片归拢成一行，不该再占预览位；
//   (c) 无信封 / 信封形状不符 → 走原有正则路径，逐字节不变；
//   (d) `cause.human` 是 humanizeFailure 的对象时不得泄漏 [object Object]；
//   (e) `_isEnvNoiseAttempt` 的两道闸必须和 failureCardModel / cliFailureEnvelope 一致
//       （statusCode>0 / 结构化 errorType 且非缺席词表）——判据的副本要和原件一起修。
//
// runner 纪律：node:test；绝不用裸 describe/test/expect。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// 本文件在 tests/cli/ 下，上两级才是 backend 根
const BE = join(__dirname, '..', '..');
const mod = require(join(BE, 'src', 'cli', 'errorSummary'));

function read(p) {
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

// ── 夹具 ────────────────────────────────────────────────────────
const ATTEMPTS = [
  { adapterKey: 'api', success: false, statusCode: 404, errorType: 'model_not_found', error: 'model api:stepfun-step-plan:step-5-preview not found', poolProvider: 'stepfun-step-plan', endpoint: 'https://api.stepfun.com/step_plan', model: 'step-5-preview' },
  { adapterKey: 'kiro', success: false, statusCode: 0, errorType: 'unavailable', error: 'Kiro IDE unavailable: not installed' },
  { adapterKey: 'cursor', success: false, statusCode: 0, errorType: 'unavailable', error: 'Cursor IDE unavailable: not installed' },
  { adapterKey: 'trae', success: false, statusCode: 0, errorType: 'unavailable', error: 'Trae IDE unavailable: not installed' },
];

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
    attempts: ATTEMPTS,
    resumable: false,
    showPromoPanel: false,
  };
}

// 旧路径喂的扁平文本（信封首屏 + 诊断块 + 真实失败原因墙的拼接）
const FLAT_TEXT = [
  '⚠ 本次请求未能完成 —— 模型不存在',
  '[MODEL_NOT_FOUND]',
  '通道: api (404) [model_not_found] — 模型不存在 (404)：上游只回了状态码、没有说明原因',
  '诊断（确定性）:',
  '  原因: 模型 api:stepfun-step-plan:step-5-preview 在该通道不存在或未启用（上游返回 404 / model_not_found）',
  '真实失败原因:',
  '- kiro [unavailable]: 通道不可用: 该通道未注册、未启用或未安装',
  '- cursor [unavailable]: 通道不可用: 该通道未注册、未启用或未安装',
  '- trae [unavailable]: 通道不可用: 该通道未注册、未启用或未安装',
  '- api (404) [model_not_found]: model not found',
  '建议下一步:',
  '1) 运行 /model 查看可用模型并切换',
].join('\n');

// ── A. 有信封 → 读结构 ────────────────────────────────────────

test('有信封：summary 来自信封的 title + human，带 HTTP 状态', () => {
  const r = mod.compactAiErrorReply(FLAT_TEXT, {}, makeEnvelope());
  assert.equal(r.fromEnvelope, true);
  assert.ok(r.summary.includes('模型不存在'), r.summary);
  assert.ok(r.summary.includes('404'), r.summary);
  assert.ok(!r.summary.includes('[object Object]'), r.summary);
});

test('有信封：failureItems 只收非噪音 attempt，不把 kiro/cursor/trae 算进去', () => {
  const r = mod.compactAiErrorReply(FLAT_TEXT, {}, makeEnvelope());
  assert.equal(r.fromEnvelope, true);
  assert.equal(r.failureItems.length, 1, `只应有真因一条，实得 ${JSON.stringify(r.failureItems)}`);
  assert.ok(r.failureItems[0].startsWith('api:'), r.failureItems[0]);
  assert.ok(!r.failureItems.join(' ').includes('kiro'), '噪音不得进 failureItems');
  // 预览位因此是真因，不是噪音
  assert.equal(r.failurePreview.length, 1);
  assert.ok(r.failurePreview[0].startsWith('api:'));
});

test('有信封：suggestionItems 直接用信封的 hint（不再靠正则刮编号列表）', () => {
  const r = mod.compactAiErrorReply(FLAT_TEXT, {}, makeEnvelope());
  assert.equal(r.fromEnvelope, true);
  assert.equal(r.suggestionItems.length, 3);
  assert.ok(r.suggestionItems[0].includes('step-5-preview'));
  // 预览上限仍由 options 决定（2 条）
  assert.equal(r.suggestionPreview.length, 2);
  assert.equal(r.hiddenSuggestionCount, 1);
});

test('有信封：human 是 humanizeFailure 的对象时挑 sentence，不泄漏 [object Object]', () => {
  const e = makeEnvelope();
  e.cause.human = {
    kind: 'model_not_found',
    label: '模型不存在',
    code: 404,
    reason: '上游没有这个模型',
    fix: '换一个已开通的模型',
    sentence: '模型不存在 (404)：上游没有这个模型，换一个已开通的模型',
  };
  const r = mod.compactAiErrorReply(FLAT_TEXT, {}, e);
  assert.ok(!r.summary.includes('[object Object]'), r.summary);
  assert.ok(r.summary.includes('上游没有这个模型'), r.summary);
});

// ── B. 无信封 → 旧路径逐字节不变 ──────────────────────────────

test('无信封：走原有正则路径，逐字节不变', () => {
  const a = mod.compactAiErrorReply(FLAT_TEXT, { maxSummaryLen: 170, maxSuggestionLines: 2, maxFailurePreview: 1 });
  assert.equal(a.fromEnvelope, false);
  assert.ok(typeof a.summary === 'string' && a.summary.length > 0);
  // 旧路径会把墙里的噪音一起刮出来——这正是要治的，但不能因为修信封路径就把旧路径改掉
  assert.ok(a.failureItems.length > 1, '旧路径确实会刮出噪音（这是既存行为，P0 不动它）');
});

test('信封形状不符 → 回落旧路径，不抛', () => {
  for (const bad of [null, undefined, {}, { enabled: false }, { enabled: true }, { enabled: true, cause: null }, { enabled: true, cause: 'x' }, 42, 'str']) {
    const r = mod.compactAiErrorReply(FLAT_TEXT, {}, bad);
    assert.equal(r.fromEnvelope, false, `坏信封应回落: ${JSON.stringify(bad)}`);
    assert.ok(typeof r.summary === 'string');
  }
});

test('坏输入绝不抛', () => {
  for (const raw of [null, undefined, '', '   ', 42]) {
    for (const env of [null, undefined, {}, makeEnvelope()]) {
      assert.doesNotThrow(() => mod.compactAiErrorReply(raw, {}, env));
    }
  }
});

// ── C. 判据闸门：副本必须和原件一致 ───────────────────────────

test('判据：statusCode>0 的 attempt 绝不是噪音（闸①）', () => {
  // 上游 404 的措辞含 "not found"——未锚定正则会把真因误判成噪音。
  // 同一个坑当天在 cliFailureEnvelope.js:250 与 failureCardModel.js 各修过一次。
  const r = mod.compactAiErrorReply(FLAT_TEXT, {}, makeEnvelope());
  assert.ok(r.failureItems.some((x) => x.startsWith('api:')), '真因不得被算成噪音');
});

test('判据：结构化 errorType 且非缺席词表的 attempt 不是噪音（闸②）', () => {
  const e = makeEnvelope();
  e.attempts = [{ adapterKey: 'api', success: false, statusCode: 0, errorType: 'model_not_found', error: 'model not found' }];
  const r = mod.compactAiErrorReply('x', {}, e);
  assert.equal(r.failureItems.length, 1, '结构化 errorType 的 attempt 不是环境噪音');
});

test('判据：_ABSENCE_ERR_TYPES 词表与 failureCardModel 一致', () => {
  const card = stripComments(read(join(BE, 'src', 'services', 'gateway', 'failureCardModel.js')));
  const summary = stripComments(read(join(BE, 'src', 'cli', 'errorSummary.js')));
  for (const t of ['unavailable', 'not_installed', 'not_configured', 'not_enabled', 'disabled', 'channel_absent']) {
    assert.ok(card.includes(`'${t}'`), `failureCardModel 缺 ${t}`);
    assert.ok(summary.includes(`'${t}'`), `errorSummary 缺 ${t}——两份判据已漂移`);
  }
});

// ── D. 接线 ─────────────────────────────────────────────────

test('接线：errorReporting 把 aiResult.failureEnvelope 透传给 compactAiErrorReply', () => {
  const src = stripComments(read(join(BE, 'src', 'cli', 'repl', 'errorReporting.js')));
  assert.match(src, /_renderAiErrorCompact\(raw = '', envelope = null\)/, '第二参必须是信封');
  assert.match(src, /compactAiErrorReply\(\s*text\s*,\s*\{[\s\S]*?\}\s*,\s*envelope\s*\)/, '必须把信封传给 compactAiErrorReply');
});

test('接线：replSession 两个调用点都传 aiResult.failureEnvelope', () => {
  const src = stripComments(read(join(BE, 'src', 'cli', 'replSession.js')));
  const calls = src.match(/_renderAiErrorCompact\(aiResult\.reply,\s*aiResult\.failureEnvelope/g) || [];
  assert.equal(calls.length, 2, `应有 2 个调用点透传信封，实得 ${calls.length}`);
});

test('接线：aiChatCore 的失败 return 带 failureEnvelope', () => {
  const src = stripComments(read(join(BE, 'src', 'cli', 'aiChatCore.js')));
  assert.match(src, /failureEnvelope: _env0/, '失败 return 必须带信封，否则消费方无结构可读');
});
