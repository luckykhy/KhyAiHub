'use strict';

// uiSendButtonDisabledState.test.cjs — P0-1 发送按钮禁用态对比度契约（2026-11-23）
//
// 问题：Composer 发送按钮此前用 disabled:opacity-40 整体降透明度。浅色主题下
// --color-primary 为 #9c4116，压到 40% 后底色约 #d7b3a2，白字对比度仅 1.93:1
// （WCAG AA 要求 4.5:1），「发送」二字几乎不可读 —— 与 hover:opacity-90 被
// --color-primary-hover 语义令牌替代是同一个坑，在禁用态上又踩了一遍。
//
// 本契约守三条，全部走源码扫描（与 desktopUiContract / composerInputFrame 同款
// 做法）：源码里对应的写法一旦退回旧形态，测试即红。
//   ① 发送按钮 class 不含任何 opacity 修饰，禁用态改引 --color-primary-disabled-*；
//   ② 该令牌在 globals.css 的 @theme / :root / .theme-zai-light 三层同登记
//      （漏一层 Tailwind 4 不生成 bg-primary-disabled-bg 工具类且不报错）；
//   ③ 暗浅两套主题各自取值，前景/背景 WCAG 2.2 对比度均 ≥4.5:1 —— 这里按
//      globals.css 里登记的字面值真算，不是把数字抄进断言。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');

const projectRoot = join(__dirname, '..');
const read = (...parts) => {
  const file = join(projectRoot, ...parts);
  return existsSync(file) ? readFileSync(file, 'utf-8') : '';
};

const composerSrc = read('src', 'renderer', 'components', 'composer', 'Composer.tsx');
const globalsSrc = read('src', 'renderer', 'theme', 'globals.css');

// ── ① 发送按钮：禁用态不再整块降透明度 ──────────────────────────────────

const sendButton = composerSrc.match(/<button\s+onClick=\{\(\) => handleSend\(\)\}[\s\S]*?<\/button>/);

test('S1: 找得到发送按钮（onClick={() => handleSend()}）', () => {
  assert.ok(sendButton, 'Composer.tsx 里应能找到 onClick={() => handleSend()} 的按钮');
});

test('S1: 发送按钮 class 不含任何 opacity 修饰', () => {
  assert.doesNotMatch(
    sendButton[0],
    /opacity-\d/,
    '发送按钮不得再用 disabled:opacity-NN / hover:opacity-NN 整块降透明度 —— 浅色主题下白字对比度掉到约 1.93:1'
  );
});

test('S1: Composer.tsx 全文件不再有 disabled:opacity（同类问题一并收敛）', () => {
  assert.doesNotMatch(composerSrc, /disabled:opacity/, 'Composer.tsx 不应再出现任何 disabled:opacity 用法');
});

test('S1: 禁用态引用 --color-primary-disabled-bg / -fg 令牌', () => {
  assert.match(sendButton[0], /disabled:bg-primary-disabled-bg/, '禁用态底色应走 disabled:bg-primary-disabled-bg');
  assert.match(sendButton[0], /disabled:text-primary-disabled-fg/, '禁用态文字色应走 disabled:text-primary-disabled-fg');
});

test('S1: 禁用态保留 cursor-not-allowed，并补 aria-disabled 语义', () => {
  assert.match(sendButton[0], /disabled:cursor-not-allowed/, '禁用态必须保留 disabled:cursor-not-allowed');
  assert.match(sendButton[0], /aria-disabled=\{sendDisabled\}/, '按钮应带 aria-disabled={sendDisabled}');
  // 2026-12-11：生成中不再整颗禁用 —— 有内容时按钮变成「加入队列」，
  // 由 handleSend 的在途分支入队。禁用条件只剩「空输入且无附件」。
  assert.match(
    composerSrc,
    /const sendDisabled = !input\.trim\(\) && attachments\.length === 0/,
    'sendDisabled 应与原 disabled 表达式同源（单一真源，避免两处漂移）'
  );
});

test('S1: 悬停/激活态沿用 --color-primary-hover / -active，且禁用态悬停不漏样式', () => {
  assert.match(sendButton[0], /hover:bg-primary-hover/, 'hover 应沿用 hover:bg-primary-hover');
  assert.match(sendButton[0], /active:bg-primary-active/, 'active 应沿用 active:bg-primary-active');
  assert.match(
    sendButton[0],
    /disabled:hover:bg-primary-disabled-bg/,
    '禁用态悬停应钉在禁用底色，避免 hover 样式漏进禁用态'
  );
});

// ── ② 三层同登记（@theme / :root / .theme-zai-light）────────────────────

/** 取顶层块的块体（块以行首 } 收尾，与 globals.css 现状一致）。 */
const blockBody = (headRe) => {
  const m = new RegExp(headRe.source + '\\s*\\{([\\s\\S]*?)\\n\\}').exec(globalsSrc);
  assert.ok(m, `globals.css 应能找到匹配 ${headRe} 的块`);
  return m[1];
};

/** 从块体取令牌的不透明 hex 字面值（非 hex / var() 引用一律视为未登记）。 */
const tokenValue = (block, name) => {
  const m = new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(block);
  assert.ok(m, `块里应登记不透明 #rrggbb 字面值 ${name}（找不到或不是 hex 字面值）`);
  return m[1];
};

test('T1: @theme 层登记禁用态令牌（缺这层 Tailwind 4 不生成工具类且不报错）', () => {
  const block = blockBody(/@theme/);
  tokenValue(block, '--color-primary-disabled-bg');
  tokenValue(block, '--color-primary-disabled-fg');
});

test('T1: :root 暗色块（:root, .dark, .theme-zai-dark）登记禁用态令牌', () => {
  const block = blockBody(/:root, \.dark, \.theme-zai-dark/);
  tokenValue(block, '--color-primary-disabled-bg');
  tokenValue(block, '--color-primary-disabled-fg');
});

test('T1: .theme-zai-light 浅色块登记禁用态令牌', () => {
  const block = blockBody(/\.theme-zai-light/);
  tokenValue(block, '--color-primary-disabled-bg');
  tokenValue(block, '--color-primary-disabled-fg');
});

test('T1: @theme 默认值与暗色块一致（默认主题是暗色，默认值不能落到浅色那对）', () => {
  const atTheme = blockBody(/@theme/);
  const dark = blockBody(/:root, \.dark, \.theme-zai-dark/);
  assert.equal(
    tokenValue(atTheme, '--color-primary-disabled-bg'),
    tokenValue(dark, '--color-primary-disabled-bg'),
    '@theme 的 --color-primary-disabled-bg 默认值应与暗色块一致'
  );
  assert.equal(
    tokenValue(atTheme, '--color-primary-disabled-fg'),
    tokenValue(dark, '--color-primary-disabled-fg'),
    '@theme 的 --color-primary-disabled-fg 默认值应与暗色块一致'
  );
});

// ── ③ 对比度真算（WCAG 2.2 相对亮度比，与 check-aesthetics.js 同公式）─────

const luminance = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const f = (x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};

const contrastRatio = (fg, bg) => {
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('T2: 暗色禁用态前景/背景对比度 ≥4.5:1', () => {
  const block = blockBody(/:root, \.dark, \.theme-zai-dark/);
  const bg = tokenValue(block, '--color-primary-disabled-bg');
  const fg = tokenValue(block, '--color-primary-disabled-fg');
  const ratio = contrastRatio(fg, bg);
  assert.ok(
    ratio >= 4.5,
    `暗色禁用态 ${fg} on ${bg} 实算 ${ratio.toFixed(2)}:1，低于 WCAG AA 4.5:1`
  );
});

test('T2: 浅色禁用态前景/背景对比度 ≥4.5:1', () => {
  const block = blockBody(/\.theme-zai-light/);
  const bg = tokenValue(block, '--color-primary-disabled-bg');
  const fg = tokenValue(block, '--color-primary-disabled-fg');
  const ratio = contrastRatio(fg, bg);
  assert.ok(
    ratio >= 4.5,
    `浅色禁用态 ${fg} on ${bg} 实算 ${ratio.toFixed(2)}:1，低于 WCAG AA 4.5:1`
  );
});

test('T2: 两套主题禁用态各自取值（不是同一对抄两遍）', () => {
  const dark = blockBody(/:root, \.dark, \.theme-zai-dark/);
  const light = blockBody(/\.theme-zai-light/);
  assert.notEqual(
    tokenValue(dark, '--color-primary-disabled-bg'),
    tokenValue(light, '--color-primary-disabled-bg'),
    '暗浅两套主题的禁用态底色应各自取值'
  );
  assert.notEqual(
    tokenValue(dark, '--color-primary-disabled-fg'),
    tokenValue(light, '--color-primary-disabled-fg'),
    '暗浅两套主题的禁用态前景色应各自取值'
  );
});
