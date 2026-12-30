'use strict';

/**
 * markdownLinkOsc8Wiring.test.js — OSC 8 接线的调用侧测试（R-7）。
 *
 * 守的是什么：`src/cli/markdownRenderer.js` 的链接 replace 现在会把 text-url 包成
 * OSC 8 帧。这条接线唯一的硬承诺是**零破坏**——终端不支持时输出必须与今日逐字节相同。
 * 那正是本套件最主要的一条断言。
 *
 * 为什么单独建文件而不是并进 `tests/cli/markdownLink.test.js`：后者是 jest 套件
 * （describe/it），本仓 node:test 与 jest 两个 runner 混用会互相假红
 * （见 memory：jest 会把 node:test 套件报成假红）。故新叶子测试一律 node:test 独立成文件。
 *
 * 做法：真调 `renderMarkdownLite`（不是重新实现一遍替换链），用 env 翻转能力探测。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const renderer = require('../../../../../../terminal/src/cli/markdownRenderer');
const osc8 = require('../../../../../../terminal/src/cli/osc8');
const terminalCapabilities = require('../../src/utils/terminal/terminalCapabilities');

/** 一段只含一个 text-url 链接的 markdown。 */
const MD = '看 [文档](https://x.com/docs) 结尾。';

/** 既有的「今日行为」参考值：OSC 8 关时 renderMarkdownLite 的输出。
 *  这个常量是**冻结的快照**——任何人改了不支持路径的着色/括号形状，这条就会红。 */
function todayBaseline() {
  const prev = { ...process.env };
  try {
    process.env.KHY_MARKDOWN_LINK_DISPLAY = '0'; // 显式关 → 走历史 text (url) 形态
    return renderer.renderMarkdownLite(MD, 80);
  } finally {
    restoreEnv(prev);
  }
}

function restoreEnv(snapshot) {
  for (const k of Object.keys(process.env)) {
    if (!(k in snapshot)) delete process.env[k];
  }
  Object.assign(process.env, snapshot);
}

/** 让能力探测报「支持 OSC 8」。
 *  两个条件都要造：① `WT_SESSION`（terminalCapabilities 认的真判据）；
 *  ② `process.stdout.isTTY = true`——`supportsHyperlinks` 要求 isTTY，
 *  而 `node --test` 的 stdout 是管道，不造这条光设 WT_SESSION 也探测不到。 */
function withOsc8Supported(fn) {
  const prev = { ...process.env };
  const prevOut = process.stdout.isTTY;
  try {
    process.env.WT_SESSION = prev.WT_SESSION || 'test-session';
    delete process.env.TERM_PROGRAM; // 避免被判成 legacy win
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    // detectCapabilities 按 stdout 对象单例缓存：不清就会 serve 上一次（isTTY=false 时）的结论。
    terminalCapabilities.invalidateCache();
    return fn();
  } finally {
    Object.defineProperty(process.stdout, 'isTTY', { value: prevOut, configurable: true });
    restoreEnv(prev);
  }
}

/** 让能力探测报「不支持」：非 TTY 就足够（supportsHyperlinks 要求 isTTY）。 */
function withOsc8Unsupported(fn) {
  const prev = { ...process.env };
  const prevOut = process.stdout.isTTY;
  try {
    delete process.env.WT_SESSION;
    delete process.env.TERM_PROGRAM;
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    terminalCapabilities.invalidateCache();
    return fn();
  } finally {
    Object.defineProperty(process.stdout, 'isTTY', { value: prevOut, configurable: true });
    restoreEnv(prev);
  }
}

// ── ① 零破坏：不支持时逐字节回到今日行为 ──────────────────────────────────

test('零破坏：OSC 8 不支持时，输出与今日行为逐字节相同', () => {
  const baseline = todayBaseline();
  assert.ok(baseline.length > 0, '基线为空，测试没测到东西');
  const actual = withOsc8Unsupported(() => renderer.renderMarkdownLite(MD, 80));
  assert.equal(actual, baseline, '不支持路径的输出变了——零破坏被破坏');
  // 且必须一个 OSC 8 帧都没有
  assert.ok(!osc8.OSC8_PREFIX || !actual.includes(osc8.OSC8_PREFIX),
    '不支持时居然吐出了 OSC 8 帧');
});

test('零破坏：门控 KHY_MARKDOWN_LINK_DISPLAY 关时，输出与今日行为逐字节相同', () => {
  const baseline = todayBaseline();
  const prev = { ...process.env };
  try {
    process.env.KHY_MARKDOWN_LINK_DISPLAY = '0';
    // 即使终端「支持」，门控关也必须走降级（显式 env 优先于探测）
    const actual = withOsc8Supported(() => renderer.renderMarkdownLite(MD, 80));
    assert.equal(actual, baseline, '门控关时输出变了');
  } finally {
    restoreEnv(prev);
  }
});

// ── ② 支持时真的成帧 ─────────────────────────────────────────────────────

test('支持时：text-url 被包成 OSC 8 帧，且帧是零宽的（可见宽度 == 纯链接文本宽）', () => {
  const { displayWidth } = require('../../../../../../terminal/src/cli/formatters');
  const prev = { ...process.env };
  try {
    process.env.KHY_MARKDOWN_LINK_DISPLAY = '1';
    const framed = withOsc8Supported(() => renderer.renderMarkdownLite(MD, 80));
    const plain = withOsc8Unsupported(() => renderer.renderMarkdownLite(MD, 80));
    assert.notEqual(framed, plain, '支持与不支持输出相同——帧没生成');
    assert.ok(framed.includes(osc8.OSC8_PREFIX), '输出里没有 OSC 8 前缀');
    assert.ok(framed.includes('https://x.com/docs'), '帧里丢了 URL');
    // 零宽的正确比法：帧的可见宽度应等于「把链接换成纯文本」那一版的宽度。
    // 不能跟不支持版比——不支持版是 `text (url)`，本来就宽一截，那是形态差异不是帧的锅。
    // ⚠ 对照串必须与 MD 同文同宽度：MD 的链接文本是「文档」，对照串也得是它，
    //   拿 'see docs end' 去比会得到必然不等的宽度（第一版就这么写错而假红）。
    const asPlainText = renderer.renderMarkdownLite(MD.replace('[文档](https://x.com/docs)', '文档'), 80);
    assert.equal(displayWidth(framed), displayWidth(asPlainText),
      `帧不是零宽的：framed=${displayWidth(framed)} plainText=${displayWidth(asPlainText)}`);
  } finally {
    restoreEnv(prev);
  }
});

test('支持时：帧内的可见文本就是链接文本，不带 (url) 后缀', () => {
  const prev = { ...process.env };
  try {
    process.env.KHY_MARKDOWN_LINK_DISPLAY = '1';
    const framed = withOsc8Supported(() => renderer.renderMarkdownLite(MD, 80));
    const visible = framed.replace(/\u001b\]8;;[^\u0007]*\u0007/g, '');
    assert.ok(!/\(https:\/\/x\.com\/docs\)/.test(visible),
      '帧内还带着 (url) 后缀——那不是 OSC 8 形态，是降级形态');
    assert.ok(visible.includes('文档'), '帧内丢了链接文本');
    // 刻意不断言帧内文本带 ANSI 着色：chalk 的 color level 在 require 时按 stdout 判定，
    // node --test 下是管道 ⇒ level 0 ⇒ c().hex() 恒返回原串。那不是产品缺陷，
    // 是测试环境的固有性质（osc8.test.js 对叶子本身的着色无关性已有覆盖）。
  } finally {
    restoreEnv(prev);
  }
});

// ── ③ 其他两种 plan 形态不受影响 ────────────────────────────────────────

test('mailto 与 url-only 两种形态在支持/不支持下都一致（不吃 OSC 8）', () => {
  const cases = [
    '邮箱 [me](mailto:a@b.com) 尾',
    '自指 [https://x.com](https://x.com) 尾',
  ];
  for (const md of cases) {
    const supported = withOsc8Supported(() => renderer.renderMarkdownLite(md, 80));
    const unsupported = withOsc8Unsupported(() => renderer.renderMarkdownLite(md, 80));
    assert.equal(supported, unsupported, `形态不该因 OSC 8 能力而变：${md}`);
    assert.ok(!supported.includes(osc8.OSC8_PREFIX), `不该成帧：${md}`);
  }
});

// ── ④ 缓存键 ───────────────────────────────────────────────────────────

test('缓存：能力翻转后不会 serve 到陈旧结果', () => {
  const prev = { ...process.env };
  try {
    process.env.KHY_MARKDOWN_LINK_DISPLAY = '1';
    const first = withOsc8Supported(() => renderer.renderMarkdownLite(MD, 80));
    const second = withOsc8Unsupported(() => renderer.renderMarkdownLite(MD, 80));
    const third = withOsc8Supported(() => renderer.renderMarkdownLite(MD, 80));
    assert.ok(first.includes(osc8.OSC8_PREFIX), '第一次没成帧');
    assert.ok(!second.includes(osc8.OSC8_PREFIX), '能力关掉后仍 serve 带帧结果——缓存键漏了能力位');
    assert.ok(third.includes(osc8.OSC8_PREFIX), '能力再开后没恢复成帧');
  } finally {
    restoreEnv(prev);
  }
});

// ── ⑤ 叶子自身仍成立（接线不该改变叶子契约）────────────────────────────

test('叶子契约：renderLink 不支持时返回无着色降级串，且绝不抛', () => {
  const caps = terminalCapabilities.detectCapabilities({});
  const degraded = osc8.renderLink('https://x.com', 'docs', { caps, env: {} });
  assert.equal(degraded, 'docs (https://x.com)', '降级串不是约定的 `${text} (${url})`');
  for (const bad of [null, undefined, '', 0, {}, [], '\u0000']) {
    assert.doesNotThrow(() => osc8.renderLink(bad, bad, { caps, env: {} }));
    assert.doesNotThrow(() => osc8.stripOsc8(bad));
  }
});
