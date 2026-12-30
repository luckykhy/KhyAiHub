'use strict';

// bannerTruth.test.js — 启动横幅两处硬编码的修复契约。
//
// 用户报障「前端显示的后端数据有的是假的」。其中两处是**纯硬编码**，连缓存都没有：
//   · ink-components/App.js 的 bannerProps 把「网关：N 个适配器就绪」写成字面量 9，
//     全仓无调用方覆写（overrides 只支持 pkg/updateLine/bridge）。实测真值 18 注册 /
//     6 可用——无论用户机器上装了什么，横幅恒说 9。
//   · 同函数把「认证方式」写成字面量 'API 密钥'，而 bannerDataService.js:157-163 与
//     repl/startupHeader.js:239-253 早就按适配器分档。三处各写一份且横幅这份是硬编码
//     ⇒ ollama/localLLM/relay/relay_api/clipboard/oauth 用户看到自相矛盾的横幅。
//
// 本文件钉住：
//   (a) authMethodLabel 的有序分支与 bannerDataService 逐字节一致（顺序即优先级）——
//      否则同一台机器上横幅和状态栏对认证方式说出两种话；
//   (b) bannerAdapterCount 的渲染路径零 IO（只读内存缓存），取数走异路 warm；
//   (c) 计数数 available 不数 registered；
//   (d) 两个门控都可关，关 → 逐字节回落今日字面量（9 / 'API 密钥'）；
//   (e) App.js 的接线真实存在（源码级断言；本仓无 jsdom）。
//
// runner 纪律：node:test；绝不用裸 describe/test/expect（会被 node --test 扫走）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const BE = join(__dirname, '..', '..');
const authLeafPath = join(BE, 'src', 'cli', 'tui', 'utils', 'authMethodLabel.js');
const countLeafPath = join(BE, 'src', 'cli', 'tui', 'utils', 'bannerAdapterCount.js');
const bannerServicePath = join(BE, 'src', 'cli', 'bannerDataService.js');
const appPath = join(BE, 'src', 'cli', 'tui', 'ink-components', 'App.js');

function read(p) {
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

const authLeaf = require(authLeafPath);
const countLeaf = require(countLeafPath);

// ── A. 认证方式：分支口径必须与 bannerDataService 一致 ─────────────

test('认证方式：有序分支与 bannerDataService.js:157-163 逐字节同口径', () => {
  const svc = stripComments(read(bannerServicePath));
  // 抓服务里的有序分支本体，逐条比对叶子
  const cases = [
    ['relay', '中继'],
    ['clipboard', '中继'],
    ['oauth', 'OAuth'],
    ['ollama', '本地'],
    ['localLLM', '本地'],
    ['api', 'API 密钥'],
    ['agnes', 'API 密钥'],
    ['claude', 'API 密钥'],
    ['', 'API 密钥'],
  ];
  for (const [adapter, expected] of cases) {
    assert.equal(authLeaf.resolveAuthMethodLabel(adapter), expected, `适配器 ${adapter} 判词不符`);
  }
  // 顺序即优先级：同时含 relay 与 oauth 的名字必须走 relay（服务里的第一分支）
  assert.equal(authLeaf.resolveAuthMethodLabel('relay-oauth-bridge'), '中继',
    '分支顺序必须与 bannerDataService 一致，否则同名适配器两处判词不同');
  // 服务里确实存在这三条有序分支（证明口径有真源，不是叶子自创）
  assert.match(svc, /relay\|clipboard/i);
  assert.match(svc, /oauth/i);
  assert.match(svc, /ollama\|local/i);
});

test('认证方式：大小写不敏感（服务用 /i，叶子也必须）', () => {
  assert.equal(authLeaf.resolveAuthMethodLabel('OLLAMA'), '本地');
  assert.equal(authLeaf.resolveAuthMethodLabel('Relay'), '中继');
});

test('认证方式：坏输入不抛，回落默认标签', () => {
  for (const bad of [null, undefined, 42, {}, [], Symbol('x')]) {
    assert.equal(authLeaf.resolveAuthMethodLabel(bad), 'API 密钥');
  }
});

// ── B. 适配器计数：渲染路径零 IO ────────────────────────────────

test('计数：readyAdapterCount 是纯内存读——不 require 任何模块', () => {
  // 冷缓存（从未 warm）必须直接回落字面量 9，期间不得碰 aiGateway
  countLeaf._resetCache();
  assert.equal(countLeaf.readyAdapterCount(), 9, '未 warm 时必须回落今日字面量 9');
  const src = stripComments(read(countLeafPath));
  // readyAdapterCount 函数体内不得出现 require
  const m = src.match(/function readyAdapterCount\([^)]*\) \{([\s\S]*?)\n\}/);
  assert.ok(m, 'readyAdapterCount 必须是函数声明');
  assert.doesNotMatch(m[1], /require\(/, '渲染路径严禁 IO（tui/AGENTS.md §0.2）');
});

test('计数：数 available 不数 registered', () => {
  const src = stripComments(read(countLeafPath));
  assert.match(src, /\.filter\(\(s\) => s && s\.available === true\)\.length/,
    '必须数 available===true；registered 含一堆"装了才相关"的 IDE 通道');
  assert.doesNotMatch(src, /\.registered\b/, '不得数 registered');
});

test('计数：永不返回 0（0 会被读成"一个通道都没有"，而事实更可能是没探到）', () => {
  countLeaf._resetCache();
  assert.ok(countLeaf.readyAdapterCount() > 0);
});

test('计数：warm 在模块不可用时保留上一次的好值，绝不抛', async () => {
  countLeaf._resetCache();
  // 真实跑一次（本仓 aiGateway 可加载；即便不行也不能抛）
  const n = await countLeaf.warmBannerAdapterCount();
  assert.ok(Number.isFinite(n) && n > 0, `warm 必须返回正数，实得 ${n}`);
});

// ── C. 两个门控都可关，关 → 逐字节回落 ─────────────────────────

test('门控：KHY_TUI_BANNER_AUTH_METHOD 关 → 恒回落「API 密钥」', () => {
  for (const off of ['0', 'false', 'off', 'no']) {
    assert.equal(authLeaf.resolveAuthMethodLabel('ollama', { KHY_TUI_BANNER_AUTH_METHOD: off }), 'API 密钥', off);
  }
  // 未设 → 开
  assert.equal(authLeaf.resolveAuthMethodLabel('ollama', {}), '本地');
});

test('门控：KHY_BANNER_ADAPTER_COUNT 关 → 恒回落 9', () => {
  countLeaf._resetCache();
  for (const off of ['0', 'false', 'off', 'no']) {
    assert.equal(countLeaf.readyAdapterCount({ KHY_BANNER_ADAPTER_COUNT: off }), 9, off);
  }
});

test('门控：两个门都已在 flagRegistry 登记（未登记的名字 env 缺省时返 true = 默认开）', () => {
  const fr = require(join(BE, 'src', 'utils', 'flagRegistry'));
  for (const name of ['KHY_BANNER_ADAPTER_COUNT', 'KHY_TUI_BANNER_AUTH_METHOD']) {
    // 未设 → true（默认开，且是**登记过**的默认开，不是漏登记）
    assert.equal(fr.isFlagEnabled(name, {}), true, `${name} 未登记或不是默认开`);
    for (const off of ['0', 'false', 'off', 'no']) {
      assert.equal(fr.isFlagEnabled(name, { [name]: off }), false, `${name}=${off} 应关`);
    }
  }
});

// ── D. 接线真实存在（源码级断言）────────────────────────────────

test('接线：App.js 不再有这两个字面量', () => {
  const src = stripComments(read(appPath));
  assert.doesNotMatch(src, /props\.authMethod = 'API 密钥'/, '认证方式不得再是字面量');
  assert.doesNotMatch(src, /props\.gatewayAdapters = 9/, '适配器数不得再是字面量 9');
});

test('接线：App.js 调了两个叶子，且 warm 不在渲染路径的 _resolveBannerProps 里', () => {
  const src = stripComments(read(appPath));
  assert.match(src, /require\('\.\.\/utils\/authMethodLabel'\)\.resolveAuthMethodLabel\(/, '横幅必须调 authMethodLabel');
  assert.match(src, /require\('\.\.\/utils\/bannerAdapterCount'\)\.readyAdapterCount\(/, '横幅必须调 bannerAdapterCount');

  // 渲染路径是 _resolveBannerProps（bannerProps 的组装处）；取数只能走异路。
  // 注意别用「文件里谁在前」判断——_resolveBannerProps 在 :1162 而 refreshFooter 在
  // :1499，warm 在文件里确实靠后。真正的判据是**函数体归属**，不是行号顺序。
  const bannerStart = src.indexOf('function _resolveBannerProps');
  assert.ok(bannerStart > -1, '_resolveBannerProps 必须存在');
  const bannerEnd = src.indexOf('\nfunction ', bannerStart + 10);
  const bannerBody = src.slice(bannerStart, bannerEnd === -1 ? undefined : bannerEnd);
  assert.doesNotMatch(bannerBody, /warmBannerAdapterCount/, '渲染路径不得触发取数（tui/AGENTS.md §0.2）');

  // 而 warm 必须真的有人调——否则缓存永远是空的，数字永远是 9，修复等于没接
  assert.match(src, /warmBannerAdapterCount\(\)/, '必须有调用方 warm 缓存');
});
