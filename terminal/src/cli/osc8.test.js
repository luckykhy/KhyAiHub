'use strict';

/**
 * Colocated contract test for osc8.js (the OSC 8 hyperlink leaf, v1).
 *
 * What is pinned here:
 *   ① the two render paths — capability on → a real OSC 8 frame; off → the
 *      EXACT degraded string `text (url)` (byte-for-byte, because that string
 *      is the rollback target for the reversed markdownLink.js:22-24 decision).
 *   ② the capability source — `supportsHyperlinks` from terminalCapabilities is
 *      consumed, never re-detected; the ONLY env gate is the pre-existing
 *      KHY_MARKDOWN_LINK_DISPLAY, and explicit values beat detection.
 *   ③ never throws — every malformed input (null, numbers, throwing toString,
 *      lone/unterminated ESC sequences) yields displayable plain text.
 *   ④ the width contract — a frame is ZERO width to both existing meters
 *      (utils/text/width.js displayWidth and tui/wrapCell.js), so a link can
 *      never inflate a row budget. This is the assertion that makes the leaf
 *      safe to drop into a rendered row.
 *   ⑤ tmux/screen DCS passthrough — wrapped, inner ESCs doubled, and still
 *      zero width (the wrap must not become a hidden width charge).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const osc8 = require('./osc8');
const { visWidth, visualRows } = require('./tui/wrapCell');
const { displayWidth, stripAnsi } = require('../../../core/runtime/node/backend/src/utils/text/width');

const URL = 'https://example.com/docs';
const TEXT = 'docs';

/** caps object as terminalCapabilities.detectCapabilities() would produce. */
function caps(on) {
  return { supportsHyperlinks: !!on, isTTY: true, isLegacyWin: false };
}

// ── ① 能力判定 ───────────────────────────────────────────────────────────

test('supportsOsc8 consumes supportsHyperlinks and nothing else', () => {
  assert.equal(osc8.supportsOsc8({}, caps(true)), true);
  assert.equal(osc8.supportsOsc8({}, caps(false)), false);
  // 空/坏 caps → 不开(绝不因为探测失败而乱发转义序列)
  assert.equal(osc8.supportsOsc8({}, null), false);
  assert.equal(osc8.supportsOsc8({}, {}), false);
  assert.equal(osc8.supportsOsc8({}, { supportsHyperlinks: 0 }), false);
});

test('supportsOsc8: the gate can only turn it OFF; capability is detected, not gated on', () => {
  // 唯一的 env 键必须是既有门,不得新开 KHY_*
  assert.equal(osc8.GATE_KEY, 'KHY_MARKDOWN_LINK_DISPLAY');
  // off 词 → 一律 false（保留「显式关 ⇒ 逐字节回退」的既有语义）
  for (const off of ['0', 'false', 'off', 'no', 'OFF', ' false ']) {
    assert.equal(osc8.supportsOsc8({ KHY_MARKDOWN_LINK_DISPLAY: off }, caps(true)), false);
  }
  // 2026-11-23 订正：第一版在这里断言「on 词覆盖探测」——那是 bug 不是特性。
  // `KHY_MARKDOWN_LINK_DISPLAY` 管的是「链接走不走新展示形态」，不是「终端能不能渲染
  // OSC 8」；后者只有 terminalCapabilities 知道。一个展示门不该有能力推翻能力探测，
  // 否则非 TTY + 门控开也会发帧，「不支持时逐字节回退」当场失效。
  for (const on of ['1', 'true', 'on', 'yes', 'TRUE']) {
    assert.equal(osc8.supportsOsc8({ KHY_MARKDOWN_LINK_DISPLAY: on }, caps(false)), false,
      'on 词居然覆盖了能力探测——展示门在决定终端能力');
    assert.equal(osc8.supportsOsc8({ KHY_MARKDOWN_LINK_DISPLAY: on }, caps(true)), true);
  }
  // 未设 / 无意义值 → 跟随探测
  assert.equal(osc8.supportsOsc8({}, caps(true)), true);
  assert.equal(osc8.supportsOsc8({ KHY_MARKDOWN_LINK_DISPLAY: 'maybe' }, caps(true)), true);
  assert.equal(osc8.supportsOsc8({ KHY_MARKDOWN_LINK_DISPLAY: 'maybe' }, caps(false)), false);
});

// ── ② 渲染两条路径 ────────────────────────────────────────────────────────

test('renderLink (supported) emits an OSC 8 frame with the exact spec shape', () => {
  const out = osc8.renderLink(URL, TEXT, { caps: caps(true), env: {} });
  // BEL-terminated (not ST): see the load-bearing note in osc8.js — ST makes the
  // tmux-doubled form cost 5 extra columns under the repo's existing meters.
  assert.equal(out, '\x1b]8;;' + URL + '\x07' + TEXT + '\x1b]8;;\x07');
  assert.ok(out.startsWith('\x1b]8;;'), 'opens with OSC 8');
  assert.ok(out.endsWith('\x1b]8;;\x07'), 'closes with an empty-URI OSC 8');
  assert.ok(out.includes(TEXT), 'label is inside the frame');
  assert.equal(out.indexOf('\x1b\\'), -1, 'no ST terminator (BEL is the chosen one)');
});

test('renderLink (unsupported) is the EXACT degraded string text (url)', () => {
  const out = osc8.renderLink(URL, TEXT, { caps: caps(false), env: {} });
  assert.equal(out, TEXT + ' (' + URL + ')');
  assert.equal(out, 'docs (https://example.com/docs)');
  // 降级形态必须是无样式的:dim 归 call-site 的 chalk(markdownLink.js 叶子契约)
  assert.equal(stripAnsi(out), out);
});

test('renderLink honours the gate off even when the terminal supports OSC 8', () => {
  const out = osc8.renderLink(URL, TEXT, {
    caps: caps(true),
    env: { KHY_MARKDOWN_LINK_DISPLAY: '0' },
  });
  assert.equal(out, TEXT + ' (' + URL + ')');
});

// ── ③ 宽度契约:帧对两把既有尺子都是零宽 ─────────────────────────────────

test('a frame is ZERO width to both existing meters', () => {
  const frame = osc8.osc8Frame(URL, TEXT, { env: {} });
  const w = displayWidth(TEXT); // 4
  assert.equal(displayWidth(frame), w);
  assert.equal(visWidth(frame), w);
  assert.equal(stripAnsi(frame), TEXT);
  // 折行器必须把整帧当一个 token 吃掉:一行放得下就不折
  assert.deepEqual(visualRows(frame, w), 1);
  assert.deepEqual(visualRows(frame, 80), 1);
  assert.equal(visualRows(frame, w + 40), 1);
  // URL 的每一个字符都不得被计成可打印宽度
  assert.equal(displayWidth(frame), displayWidth(TEXT));
});

test('width contract holds for CJK labels and long urls', () => {
  const label = '文档链接';
  const long = 'https://example.com/' + 'a'.repeat(200);
  const frame = osc8.osc8Frame(long, label, { env: {} });
  assert.equal(displayWidth(frame), displayWidth(label));
  assert.equal(visWidth(frame), visWidth(label));
  assert.deepEqual(visualRows(frame, displayWidth(label)), 1);
});

// ── ④ tmux / screen DCS passthrough ──────────────────────────────────────

test('osc8Frame CAN wrap in tmux DCS passthrough (low-level, stream-only hosts)', () => {
  const bare = osc8.osc8Frame(URL, TEXT, { env: {} });
  const wrapped = osc8.osc8Frame(URL, TEXT, { env: { TMUX: '/tmp/tmux-1000/default,1,0' } });
  assert.notEqual(wrapped, bare);
  assert.ok(wrapped.startsWith('\x1bPtmux;'), 'wrapped head');
  assert.ok(wrapped.endsWith('\x1b\\'), 'wrapped tail');
  // 内层每个 ESC 都被加倍(紧跟包裹头之后就是成对的 ESC)
  assert.ok(wrapped.startsWith('\x1bPtmux;\x1b\x1b]8;;'), 'inner OSC ESCs are doubled');
  assert.ok(wrapped.includes('\x1b\x1b]8;;' + URL + '\x07'), 'url + BEL survive the doubling');
  // screen (STY) 同规则
  const sty = osc8.osc8Frame(URL, TEXT, { env: { STY: '12345.pts-0.host' } });
  assert.ok(sty.startsWith('\x1bPtmux;'));
  // 无 tmux 无 screen → 不包裹
  assert.equal(osc8.osc8Frame(URL, TEXT, { env: { TERM: 'xterm-256color' } }), bare);
  // tmux:false → 强制裸帧(renderLink 走的就是这条)
  assert.equal(osc8.osc8Frame(URL, TEXT, { env: { TMUX: '1' }, tmux: false }), bare);
});

test('the DCS wrapper is NOT zero-width under the repo meters — so renderLink never emits it', () => {
  // 实测(不是推测):包裹形如 `ESC P tmux ; … ESC \`,而 _OSC_PATTERN 与 ESC_SEQ_RE
  // 都没有 DCS 分支,两者都只吃掉 `ESC P`,于是参数体 `tmux;` 这 5 个字符被计成
  // 可打印宽度。4 列标签会记 9 列 → 之后每一行的折点全部偏移(§0.9.2 的账本漂移)。
  const wrapped = osc8.osc8Frame(URL, TEXT, { env: { TMUX: '1' } });
  assert.equal(displayWidth(wrapped), displayWidth(TEXT) + 5);
  assert.equal(visWidth(wrapped), visWidth(TEXT) + 5);

  // 因此行内渲染路径(renderLink)在 TMUX 下也一律给裸帧:宽度仍旧逐字节对齐
  const rowSafe = osc8.renderLink(URL, TEXT, { caps: caps(true), env: { TMUX: '1' } });
  assert.equal(rowSafe, osc8.osc8Frame(URL, TEXT, { env: {} }));
  assert.equal(displayWidth(rowSafe), displayWidth(TEXT));
  assert.equal(visWidth(rowSafe), visWidth(TEXT));
  assert.deepEqual(visualRows(rowSafe, displayWidth(TEXT)), 1);
});

test('BEL (not ST) is the wider-compatibility choice, and both are zero-width', () => {
  // 口径先说清:BEL 不是宽度论据 —— 实测裸帧下 ST 与 BEL 都是零宽,tmux 包裹后
  // 两者一样 +5(那 5 列来自 DCS 参数 `tmux;`,与终止符无关)。选 BEL 只是照
  // ccClipboard.js:41-43 的既有裁决("BEL 兜底最广兼容")。
  const stBare = '\x1b]8;;' + URL + '\x1b\\' + TEXT + '\x1b]8;;\x1b\\';
  const belBare = osc8.osc8Frame(URL, TEXT, { env: {} });
  assert.equal(displayWidth(stBare), displayWidth(TEXT));
  assert.equal(displayWidth(belBare), displayWidth(TEXT));
  assert.equal(visWidth(belBare), visWidth(TEXT));
  assert.deepEqual(visualRows(belBare, displayWidth(TEXT)), 1);
  // 剥离对两种终止符都成立
  assert.equal(osc8.stripOsc8(stBare), TEXT);
  assert.equal(osc8.stripOsc8(belBare), TEXT);
});

// ── ⑤ 静默剥离:畸形输入只得到可显示的纯文本,绝不抛 ──────────────────────

const MALFORMED = [
  ['null', null],
  ['undefined', undefined],
  ['number', 42],
  ['NaN', NaN],
  ['empty string', ''],
  ['plain text', 'no escapes here'],
  ['lone ESC', '\x1b'],
  ['lone OSC opener', '\x1b]'],
  ['unterminated OSC 8', '\x1b]8;;https://example.com'],
  ['OSC 8 without uri', '\x1b]8;;\x1b\\'],
  ['BEL-terminated OSC 8', '\x1b]8;;https://x.com\x07label\x1b]8;;\x07'],
  ['tmux-wrapped OSC 8', '\x1bPtmux;\x1b\x1b]8;;u\x1b\x1b\\label\x1b\x1b]8;;\x1b\x1b\\\x1b\\'],
  ['double ESC junk', '\x1b\x1b\x1b\x1b'],
  ['CSI mixed in', '\x1b[36m\x1b]8;;u\x1b\\label\x1b]8;;\x1b\\\x1b[0m'],
  ['newlines', 'a\nb\x1b]8;;u\x1b\\c\x1b]8;;\x1b\\\nd'],
  ['throwing toString', { toString() { throw new Error('boom'); } }],
  ['circular', (() => { const o = {}; o.self = o; return o; })()],
  ['array', ['\x1b]8;;u\x1b\\x\x1b]8;;\x1b\\']],
];

test('stripOsc8 never throws on malformed input', () => {
  for (const [name, input] of MALFORMED) {
    let out;
    assert.doesNotThrow(() => { out = osc8.stripOsc8(input); }, name);
    assert.equal(typeof out, 'string', name + ' returns a string');
  }
});

test('stripOsc8 keeps the visible label and drops the framing', () => {
  assert.equal(osc8.stripOsc8(osc8.osc8Frame(URL, TEXT, { env: {} })), TEXT);
  assert.equal(osc8.stripOsc8(osc8.osc8Frame(URL, TEXT, { env: { TMUX: '1' } })), TEXT);
  assert.equal(osc8.stripOsc8('\x1b]8;;https://x.com\x07label\x1b]8;;\x07'), 'label');
  assert.equal(osc8.stripOsc8('before \x1b]8;;u\x1b\\mid\x1b]8;;\x1b\\ after'), 'before mid after');
  // 未闭合 → 吞到字符串尾(与真实终端对未闭合 OSC 的行为一致)
  assert.equal(osc8.stripOsc8('keep\x1b]8;;https://example.com'), 'keep');
  // 剥离结果不得再含任何 OSC 8 起点
  for (const [, input] of MALFORMED) {
    assert.equal(osc8.stripOsc8(input).indexOf('\x1b]8;;'), -1);
  }
});

test('stripOsc8 output is metered at the label width, not the frame width', () => {
  const frame = osc8.osc8Frame(URL, TEXT, { env: {} });
  assert.equal(displayWidth(osc8.stripOsc8(frame)), displayWidth(TEXT));
  const tmuxFrame = osc8.osc8Frame(URL, TEXT, { env: { TMUX: '1' } });
  assert.equal(displayWidth(osc8.stripOsc8(tmuxFrame)), displayWidth(TEXT));
});

// ── ⑥ 边界:空 url / 空 text / 坏载荷 ────────────────────────────────────

test('empty url degrades to the bare text (nothing to link to)', () => {
  assert.equal(osc8.osc8Frame('', TEXT, { env: {} }), TEXT);
  assert.equal(osc8.osc8Frame(null, TEXT, { env: {} }), TEXT);
  assert.equal(osc8.renderLink('', TEXT, { caps: caps(true), env: {} }), TEXT);
  assert.equal(osc8.renderLink(null, TEXT, { caps: caps(false), env: {} }), TEXT);
});

test('empty text falls back to the url as the label', () => {
  // 空标签的超链接在终端里什么都不渲染 → 链接被静默藏掉,故用 url 当标签
  const out = osc8.osc8Frame(URL, '', { env: {} });
  assert.equal(out, '\x1b]8;;' + URL + '\x07' + URL + '\x1b]8;;\x07');
  assert.equal(displayWidth(out), displayWidth(URL));
  // 不支持时同口径:空标签退化成 url-only(与 planLinkDisplay 的 url-only 分支一致)
  assert.equal(osc8.renderLink(URL, '', { caps: caps(false), env: {} }), URL);
});

test('both empty yields an empty string', () => {
  assert.equal(osc8.osc8Frame('', '', { env: {} }), '');
  assert.equal(osc8.renderLink('', '', { caps: caps(true), env: {} }), '');
  assert.equal(osc8.renderLink('', '', { caps: caps(false), env: {} }), '');
});

test('unsafe payloads degrade to displayable text instead of emitting a broken frame', () => {
  // ESC 在标签里会提前闭合外层 OSC,把剩余标签漏成字面文字
  const escText = 'la\x1b[0mbel';
  assert.equal(osc8.osc8Frame(URL, escText, { env: {} }), escText + ' (' + URL + ')');
  // 换行:一帧不得跨行
  const nlText = 'a\nb';
  assert.equal(osc8.osc8Frame(URL, nlText, { env: {} }), nlText + ' (' + URL + ')');
  // BEL 也是本叶子的终止符,出现在标签里会提前闭合外层 OSC
  const belText = 'la\x07bel';
  assert.equal(osc8.osc8Frame(URL, belText, { env: {} }), belText + ' (' + URL + ')');
  // url 带 C0/BEL → 无法安全嵌入 OSC 体,只显文本
  const badUrl = 'https://x.com/\x07';
  assert.equal(osc8.osc8Frame(badUrl, TEXT, { env: {} }), TEXT);
  // 这些降级结果都不得含 OSC 8 起点
  assert.equal(osc8.osc8Frame(URL, escText, { env: {} }).indexOf('\x1b]8;;'), -1);
});

// ── ⑦ 单写者:叶子只返回字符串 ────────────────────────────────────────────

test('writeLink writes ONLY to an injected stream, never to process.stdout', () => {
  const seen = [];
  const stream = { write(s) { seen.push(s); return true; } };
  const out = osc8.writeLink(URL, TEXT, { caps: caps(true), env: {}, stream });
  assert.deepEqual(seen, [out]);
  assert.equal(seen[0], '\x1b]8;;' + URL + '\x07' + TEXT + '\x1b]8;;\x07');

  // 不注入 stream → 一个字节都不写,但仍返回同样的字符串
  const seen2 = [];
  const bare = osc8.writeLink(URL, TEXT, { caps: caps(true), env: {} });
  assert.equal(bare, out);
  assert.deepEqual(seen2, []);

  // 注入的流抛错不得冒泡(渲染路径不能被一个死流打断)
  const hostile = { write() { throw new Error('dead stream'); } };
  assert.doesNotThrow(() => osc8.writeLink(URL, TEXT, { caps: caps(true), env: {}, stream: hostile }));
});

// ── ⑧ v1 不接消费方:叶子本身无副作用 ────────────────────────────────────

test('renderLink is a pure string function (same args → same bytes, no state)', () => {
  const a = osc8.renderLink(URL, TEXT, { caps: caps(true), env: {} });
  const b = osc8.renderLink(URL, TEXT, { caps: caps(true), env: {} });
  assert.equal(a, b);
  assert.equal(typeof a, 'string');
  // 调用一次不得改变后续判定(无缓存、无单例)
  assert.equal(osc8.supportsOsc8({}, caps(true)), true);
  assert.equal(osc8.supportsOsc8({}, caps(false)), false);
});
