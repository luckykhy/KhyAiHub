'use strict';

// failureCardParse.test.cjs — 失败卡片解析（failureCard.ts）的钉住用例。
//
// 后端真源是 core/runtime/node/backend/src/services/gateway/failureCardModel.js 的
// renderFailureCard（那边有测试锁格式）。本仓桌面端在渲染层把卡片文本解析回
// 结构化字段，用例里的卡片样本取自该叶子真跑输出（2026-11-28 探针实测逐字节），
// 后端格式演进时这里会先红——这正是钉住的意义。
//
// 风格说明照 sessionLoadState.test.cjs 成例：纯逻辑模块用仓内 TypeScript 转译
// 手法加载真函数跑行为；runner 用 node:test，不碰 jest 方言。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const ts = require('typescript');

const projectRoot = join(__dirname, '..');
const parserPath = join(
  projectRoot,
  'src',
  'renderer',
  'components',
  'message',
  'failureCard.ts'
);

function read(p) {
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

function transpile(src) {
  return ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function loadCjs(src) {
  const js = transpile(src);
  const module = { exports: {} };
  const req = (id) => require(id);
  new Function('exports', 'module', 'require', js)(module.exports, module, req);
  return module.exports;
}

const { parseFailureCard } = loadCjs(read(parserPath));

// 与 failureCardModel.renderFailureCard 输出逐字节一致（探针实测），含尾随
// 对齐空格——解析必须容忍它们。
const CARD = [
  '┌─ 本次请求未能完成 —— 模型不存在            [MODEL_NOT_FOUND]',
  '│ ✗ api                                                       ',
  '│   原因: model not found on this endpoint · HTTP 404          ',
  '│   来源: opencode-zen · https://api.example.inva… · api:openco…',
  '│',
  '│ 下一步',
  '│   1. 运行 `/model` 查看可用模型并切换                      ',
  '│   2. 或在厂商控制台领取/开通该模型                         ',
  '│',
  '│ ▸ 另有 3 个通道未安装/未启用（kiro, cursor, trae）——与本轮失败无关',
  '└──────────────────────────────────────────────────────────────',
].join('\n');

test('完整卡片：全部字段解析到位', () => {
  const parsed = parseFailureCard(CARD);
  assert.ok(parsed, '真格式必须能解析');
  const c = parsed.card;
  assert.equal(c.title, '本次请求未能完成 —— 模型不存在');
  assert.equal(c.code, 'MODEL_NOT_FOUND');
  assert.equal(c.channel, 'api');
  assert.equal(c.statusCode, 404);
  assert.equal(c.reason, 'model not found on this endpoint');
  assert.deepEqual(c.source, {
    pool: 'opencode-zen',
    endpoint: 'https://api.example.inva…',
    model: 'api:openco…',
  });
  assert.equal(c.virtualSkip, false);
  assert.deepEqual(c.actions, ['运行 `/model` 查看可用模型并切换', '或在厂商控制台领取/开通该模型']);
  assert.deepEqual(c.alternatives, []);
  assert.equal(c.noiseCount, 3);
  assert.deepEqual(c.noiseNames, ['kiro', 'cursor', 'trae']);
  assert.equal(c.resumable, false);
});

test('卡片后的恢复注记进 rest，卡片块整体从正文摘除', () => {
  const content = CARD + '\n\n内部已尝试 12 次请求，均未成功.\n\n输入「继续」重试；属瞬态.';
  const parsed = parseFailureCard(content);
  assert.ok(parsed);
  assert.ok(parsed.card.channel === 'api');
  assert.equal(parsed.rest, '内部已尝试 12 次请求，均未成功.\n\n输入「继续」重试；属瞬态.');
});

test('卡片前无正文时 rest 为空串', () => {
  const parsed = parseFailureCard(CARD + '\n');
  assert.ok(parsed);
  assert.equal(parsed.rest, '');
});

test('流式期 └ 未到：吃到最后一行框线为止，后续正文不吞', () => {
  const streaming = CARD.split('└')[0] + '\n\n后续恢复注记原文';
  const parsed = parseFailureCard(streaming);
  assert.ok(parsed, '流式部分卡片也要认');
  assert.equal(parsed.card.code, 'MODEL_NOT_FOUND');
  assert.equal(parsed.rest, '后续恢复注记原文');
});

test('冷却缓存跳过行 → virtualSkip', () => {
  const card = [
    '┌─ 本次请求未能完成            [NONE]',
    '│ ✗ api                       ',
    '│   原因: 该模型当前不可用      ',
    '│   ⚠ 该通道此前失败，处于冷却中——这是缓存跳过，不是新的上游拒绝',
    '└────────────────────────────',
  ].join('\n');
  const parsed = parseFailureCard(card);
  assert.ok(parsed);
  assert.equal(parsed.card.virtualSkip, true);
  assert.equal(parsed.card.code, 'NONE');
  assert.equal(parsed.card.statusCode, 0);
});

test('冷却剩余秒数行 → cooldownSeconds', () => {
  const card = [
    '┌─ 本次请求未能完成            [NONE]',
    '│ ✗ kiro                       ',
    '│   原因: 通道不可用            ',
    '│   ⚠ 该通道此前失败，处于冷却中——这是缓存跳过，不是新的上游拒绝',
    '│   冷却时间剩余: 87 秒         ',
    '└────────────────────────────',
  ].join('\n');
  const parsed = parseFailureCard(card);
  assert.ok(parsed);
  assert.equal(parsed.card.virtualSkip, true);
  assert.equal(parsed.card.cooldownSeconds, 87);
});

test('可换候选与折叠计数（等 N 个）', () => {
  const card = [
    '┌─ 本次请求未能完成            [NONE]',
    '│ ✗ api                       ',
    '│   原因: 上游不提供这个模型    ',
    '│ 可换: api:opencode-zen:mimo-v2.6-flash-free · api:stepfun-step-plan:step-5-preview',
    '│ ▸ 另有 9 个通道未安装/未启用（kiro, cursor, trae 等 6 个）——与本轮失败无关',
    '└────────────────────────────',
  ].join('\n');
  const parsed = parseFailureCard(card);
  assert.ok(parsed);
  assert.deepEqual(parsed.card.alternatives, [
    'api:opencode-zen:mimo-v2.6-flash-free',
    'api:stepfun-step-plan:step-5-preview',
  ]);
  assert.equal(parsed.card.noiseCount, 9);
  assert.deepEqual(parsed.card.noiseNames, ['kiro', 'cursor', 'trae']);
});

test('本轮可恢复行 → resumable', () => {
  const card = [
    '┌─ 本次请求未能完成 —— 请求超时            [TIMEOUT]',
    '│ ✗ api                                    ',
    '│   原因: 网关链路空闲保护触发               ',
    '│   本轮可恢复：重试或继续即可，不必重新开始',
    '└────────────────────────────────────────',
  ].join('\n');
  const parsed = parseFailureCard(card);
  assert.ok(parsed);
  assert.equal(parsed.card.resumable, true);
  assert.equal(parsed.card.title, '本次请求未能完成 —— 请求超时');
});

test('模型自己画的 ASCII 框（无标题签名）不劫持', () => {
  const art = ['┌─ 自绘框', '│ 内容在这里', '└────────'].join('\n');
  assert.equal(parseFailureCard(art), null);
});

test('普通正文 / 空正文 / 无框线 → null 走原有渲染', () => {
  assert.equal(parseFailureCard('正常回答正文'), null);
  assert.equal(parseFailureCard(''), null);
  assert.equal(parseFailureCard('⚠ 本次请求未能完成 [NONE]\n→ 运行 khy doctor 自检'), null);
});
