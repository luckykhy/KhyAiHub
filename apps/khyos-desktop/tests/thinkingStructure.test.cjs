'use strict';

// thinkingStructure.test.cjs — 思维链结构化纯逻辑（thinkingStructure.ts）的钉住用例。
//
// 覆盖用户本次诉求的三件事：
//   (a) 过程结构化     —— splitThinkingSteps：思维链切成可逐步扫描的编号步骤，
//                         步骤合起来仍是全文（不丢内容）；
//   (b) 关键词提得出来 —— extractThinkingKeywords：显式标记 > 强调片段 > 词频，
//                         确定性（同输入同输出）、停用词不算关键词；
//   (c) 过程与产物分离 —— isTraceEchoOfProduct：正文完整覆盖思维链时判同源，
//                         渲染层据此只展示一次；反向不判（思维链更长不算同源）。
//
// 风格说明（照 sessionLoadState.test.cjs 的成例）：本仓库是 Electron 应用，没有
// jsdom / testing-library，也不允许为此新增依赖。thinkingStructure.ts 是**纯逻辑**
// 模块（无 React、无 IO），因此这里用仓内既有的 TypeScript 转译手法把真函数加载进来
// 真跑一遍 —— 与源码级断言不同，这里验的是行为，不是形态。
//
// runner 纪律：本文件用 node:test 写、放在 tests/ 下安全。绝不用裸
// describe/test/expect —— 那是 jest 风格，会被 node --test 扫走并炸在
// 「describe is not defined」。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const ts = require('typescript');

const projectRoot = join(__dirname, '..');
const structurePath = join(
  projectRoot,
  'src',
  'renderer',
  'components',
  'message',
  'thinkingStructure.ts'
);

function read(p) {
  // 去掉 BOM：部分源文件带 UTF-8 BOM，转译后会成为正文字符
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

// 用仓内既有的 TypeScript 5.9.3 编译器把 TS 模块转成 CJS 再加载（不要引正则替换型
// 转译器 —— 那会漏类型相关语法）。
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

const {
  splitThinkingSteps,
  extractThinkingKeywords,
  isTraceEchoOfProduct,
  normalizeForCompare,
} = loadCjs(read(structurePath));

// ── (a) 过程结构化 ─────────────────────────────────────────────────────────

test('(a) 空思维链不产生步骤', () => {
  assert.deepEqual(splitThinkingSteps(''), []);
  assert.deepEqual(splitThinkingSteps('   \n  '), []);
});

test('(a) 空行分段：每一段一个步骤，序号从 1 起连续', () => {
  const steps = splitThinkingSteps('第一步：先看输入\n\n第二步：再看输出\n\n第三步：收尾');
  assert.equal(steps.length, 3);
  assert.deepEqual(steps.map((s) => s.index), [1, 2, 3]);
  assert.equal(steps[0].text, '第一步：先看输入');
  assert.equal(steps[2].text, '第三步：收尾');
});

test('(a) 步骤合起来仍是全文（切分不丢内容）', () => {
  const trace = '一\n\n二\n三\n\n四';
  const steps = splitThinkingSteps(trace);
  const joined = steps.map((s) => s.text).join('\n\n');
  assert.equal(joined, trace, '步骤拼回去必须等于原文');
});

test('(a) 段内换行与列表符原样保留（模型自己的结构不被拆散）', () => {
  const steps = splitThinkingSteps('- 要点一\n- 要点二\n\n下一段');
  assert.equal(steps.length, 2);
  assert.ok(steps[0].text.includes('- 要点一\n- 要点二'));
});

test('(a) 纯空白的段落被丢弃，不占步骤号', () => {
  const steps = splitThinkingSteps('有效\n\n   \n\n也有效');
  assert.equal(steps.length, 2);
  assert.deepEqual(steps.map((s) => s.index), [1, 2]);
});

test('(a) 摘要取首行，超长截断', () => {
  const long = 'x'.repeat(200);
  const steps = splitThinkingSteps(long);
  assert.ok(steps[0].headline.length <= 81, '摘要必须被截断（末尾一个省略号）');
  assert.ok(steps[0].headline.endsWith('…'));
});

// ── (b) 关键词 ─────────────────────────────────────────────────────────────

test('(b) 显式标记行优先：「关键词：…」里的词直接进列表', () => {
  const kws = extractThinkingKeywords('先想了想。\n关键词：上下文、思维链、渲染\n');
  assert.ok(kws.includes('上下文'), `实际：${JSON.stringify(kws)}`);
  assert.ok(kws.includes('思维链'));
  assert.ok(kws.includes('渲染'));
});

test('(b) 英文标记行同样识别（Key points: …）', () => {
  const kws = extractThinkingKeywords('Key points: context, rendering');
  assert.ok(kws.includes('context'));
  assert.ok(kws.includes('rendering'));
});

test('(b) 强调片段（**粗体** / 「引号」）算关键词', () => {
  const kws = extractThinkingKeywords('这里是 **max_tokens** 的问题，还有「空产出」判定。');
  assert.ok(kws.includes('max_tokens'), `实际：${JSON.stringify(kws)}`);
  assert.ok(kws.includes('空产出'));
});

test('(b) 词频兜底：反复出现的标识符进列表', () => {
  const kws = extractThinkingKeywords('toolUseLoop 调用 toolUseLoop，再次 toolUseLoop。');
  assert.ok(kws.includes('toolUseLoop'), `实际：${JSON.stringify(kws)}`);
});

test('(b) 停用词不算关键词', () => {
  const kws = extractThinkingKeywords('the and for that this with from have has was');
  assert.deepEqual(kws, [], `实际：${JSON.stringify(kws)}`);
});

test('(b) limit 生效', () => {
  const kws = extractThinkingKeywords('关键词：甲、乙、丙、丁、戊、己、庚、辛', 3);
  assert.equal(kws.length, 3);
});

test('(b) 抽取是确定性的（同输入同输出、同序）', () => {
  const trace = '关键词：甲、乙\n再想想 toolUseLoop 与 toolUseLoop。';
  assert.deepEqual(extractThinkingKeywords(trace), extractThinkingKeywords(trace));
});

test('(b) 空思维链抽不出关键词', () => {
  assert.deepEqual(extractThinkingKeywords(''), []);
  assert.deepEqual(extractThinkingKeywords('   '), []);
});

test('(b) limit ≤ 0 时不抽', () => {
  assert.deepEqual(extractThinkingKeywords('关键词：甲', 0), []);
});

// ── (c) 过程与产物分离 ─────────────────────────────────────────────────────

test('(c) 正文与思维链同源 → 判同源（同一段文本不展示两遍）', () => {
  assert.equal(isTraceEchoOfProduct('思考过程全文', '思考过程全文'), true);
});

test('(c) 正文完整覆盖思维链 → 判同源', () => {
  assert.equal(isTraceEchoOfProduct('思考过程', '思考过程\n\n（注：…）'), true);
});

test('(c) 空白差异不算不同源', () => {
  assert.equal(isTraceEchoOfProduct('a  b\nc', 'a b c'), true);
});

test('(c) 思维链比正文长 → 不判同源（思维链仍有正文没有的内容）', () => {
  assert.equal(isTraceEchoOfProduct('思考过程里还多说了两句', '思考过程'), false);
});

test('(c) 正文与思维链各说各话 → 不判同源', () => {
  assert.equal(isTraceEchoOfProduct('过程', '答案'), false);
});

test('(c) 任一侧为空 → 不判同源', () => {
  assert.equal(isTraceEchoOfProduct('', '答案'), false);
  assert.equal(isTraceEchoOfProduct('过程', ''), false);
});

test('(c) 归一：折叠空白、去首尾', () => {
  assert.equal(normalizeForCompare('  a\n\n b  '), 'a b');
});
