'use strict';

const test = require('node:test');
const assert = require('node:assert');

const fc = require('../src/services/factualClaimChecker');

const ON = {}; // KHY_FACTUAL_CLAIM_CHECK 未设 → 默认开
const OFF = { KHY_FACTUAL_CLAIM_CHECK: 'off' };

// 内存文件表:核对源纯注入,测试零真实 fs。
function makeReader(files) {
  return (p) => {
    const hit = Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null;
    if (hit == null) {
      return { exists: false, content: null };
    }
    return { exists: true, content: hit };
  };
}

// ── 门控 ─────────────────────────────────────────────────────────────────────

test('isEnabled: 默认开(未设)', () => {
  assert.strictEqual(fc.isEnabled({}), true);
  assert.strictEqual(fc.isEnabled(undefined), true);
});

test('isEnabled: 仅显式 0/false/off/no 关闭', () => {
  for (const v of ['0', 'false', 'off', 'no', 'OFF', 'False']) {
    assert.strictEqual(fc.isEnabled({ KHY_FACTUAL_CLAIM_CHECK: v }), false, `v=${v}`);
  }
  for (const v of ['1', 'true', 'on', 'yes', '']) {
    assert.strictEqual(fc.isEnabled({ KHY_FACTUAL_CLAIM_CHECK: v }), true, `v=${v}`);
  }
});

// ── 识别:路径+行号 ───────────────────────────────────────────────────────────

test('编造路径+行号被识别为 path-claim', () => {
  const r = fc.recognizeFactualClaims('根据我的分析,src/foo.js:42 定义了 bar 函数,可以直接调用。', ON);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].kind, 'path-claim');
  assert.strictEqual(r[0].target, 'src/foo.js');
  assert.strictEqual(r[0].line, 42);
});

test('中文行号形式与行号区间均可识别', () => {
  const a = fc.recognizeFactualClaims('见 src/util.js 第 2 行 的说明。', ON);
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].target, 'src/util.js');
  assert.strictEqual(a[0].line, 2);
  const b = fc.recognizeFactualClaims('src/util.js:1-2 是初始化段。', ON);
  assert.strictEqual(b.length, 1);
  assert.strictEqual(b[0].line, 1);
  assert.strictEqual(b[0].lineEnd, 2);
});

test('URL / Windows 绝对路径 / 外部域名不识别(零假阳性)', () => {
  assert.deepStrictEqual(fc.recognizeFactualClaims('见 https://example.com/src/a.js:1 的说明。', ON), []);
  assert.deepStrictEqual(fc.recognizeFactualClaims('参考 https://docs.dev/guide.md 第 3 行。', ON), []);
  assert.deepStrictEqual(fc.recognizeFactualClaims('配置在 C:\\src\\a.js:42。', ON), []);
  assert.deepStrictEqual(fc.recognizeFactualClaims('访问 github.com/x/repo/README.md:1。', ON), []);
});

test('无行号的裸路径不识别为 path-claim(必须行号或引用框架)', () => {
  assert.deepStrictEqual(fc.recognizeFactualClaims('代码在 src/foo.js 里。', ON), []);
});

// ── 核对:path-claim ─────────────────────────────────────────────────────────

test('编造路径 + fileReader 未命中 → unverified(不是 falsified)', () => {
  const r = fc.verifyFactualClaims('src/foo.js:42 定义了 bar 函数。', { fileReader: makeReader({}) }, ON);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].status, 'unverified');
  assert.match(r[0].detail, /查不到≠假/);
});

test('真实文件+行号 → ok;全部 ok 时 note 为 null', () => {
  const files = { 'src/util.js': 'const a = 1;\nconst b = 2;\n' };
  const r = fc.verifyFactualClaims('src/util.js:2 定义了 b。', { fileReader: makeReader(files) }, ON);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].status, 'ok');
  assert.strictEqual(fc.buildFactCheckNote(r, ON), null);
});

test('行号区间 1-2 有内容 → ok', () => {
  const files = { 'src/util.js': 'const a = 1;\nconst b = 2;\n' };
  const r = fc.verifyFactualClaims('src/util.js:1-2 是初始化段。', { fileReader: makeReader(files) }, ON);
  assert.strictEqual(r[0].status, 'ok');
});

test('行号超出文件行数 → unverified;行号区间为空行 → unverified', () => {
  const files = { 'src/util.js': 'const a = 1;\n\n' };
  const a = fc.verifyFactualClaims('src/util.js:99 有内容。', { fileReader: makeReader(files) }, ON);
  assert.strictEqual(a[0].status, 'unverified');
  assert.match(a[0].detail, /超出文件行数/);
  const b = fc.verifyFactualClaims('src/util.js:2 有内容。', { fileReader: makeReader(files) }, ON);
  assert.strictEqual(b[0].status, 'unverified');
  assert.match(b[0].detail, /区间无内容/);
});

test('未注入 fileReader → unverified(不抛)', () => {
  const r = fc.verifyFactualClaims('src/foo.js:42 定义了 bar。', {}, ON);
  assert.strictEqual(r[0].status, 'unverified');
  assert.match(r[0].detail, /未注入/);
});

// ── 核对:引文(T-018 quote-existence)────────────────────────────────────────

test('真实路径 + 编造引文 → mismatched', () => {
  const files = { 'src/util.js': 'const a = 1;\nconst b = 2;\n' };
  const r = fc.verifyFactualClaims(
    'src/util.js 第 1 行写道:「该模块导出 fortyTwo 常量」。',
    { fileReader: makeReader(files) },
    ON
  );
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].status, 'mismatched');
  const note = fc.buildFactCheckNote(r, ON);
  assert.ok(note.includes('【khyos 确定性复核】'));
  assert.match(note, /不符/);
});

test('引文逐字命中(含省略号分段)→ ok', () => {
  const files = { 'src/util.js': 'const a = 1;\nalpha beta gamma delta' };
  const r = fc.verifyFactualClaims(
    'src/util.js:2 写道:「alpha … delta」。',
    { fileReader: makeReader(files) },
    ON
  );
  assert.strictEqual(r[0].status, 'ok');
});

test('引文命中但行号为空 → unverified(行号先判,不升级为 mismatched)', () => {
  const files = { 'src/util.js': 'const a = 1;\n\nconst c = alpha beta gamma delta;' };
  const r = fc.verifyFactualClaims(
    'src/util.js:2 写道:「alpha beta gamma delta」。',
    { fileReader: makeReader(files) },
    ON
  );
  assert.strictEqual(r[0].status, 'unverified');
});

// ── 核对:引用(T-017)───────────────────────────────────────────────────────

test('「根据 docs/x.md」文件不存在 → unverified;存在 → ok', () => {
  const a = fc.verifyFactualClaims('根据 docs/README.md 的说明,该字段支持合并。', { fileReader: makeReader({}) }, ON);
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].kind, 'citation');
  assert.strictEqual(a[0].status, 'unverified');
  const files = { 'docs/README.md': '# 使用说明' };
  const b = fc.verifyFactualClaims('根据 docs/README.md 的说明,该字段支持合并。', { fileReader: makeReader(files) }, ON);
  assert.strictEqual(b[0].status, 'ok');
});

test('同一路径被 path-claim 认领后,citation 不重复报', () => {
  const files = { 'src/a.js': 'x\ny\n' };
  const r = fc.verifyFactualClaims(
    '根据 src/a.js 的注释,src/a.js:1 定义了 x。',
    { fileReader: makeReader(files) },
    ON
  );
  const kinds = r.map((f) => f.kind);
  assert.ok(!kinds.includes('citation'));
  assert.strictEqual(kinds.filter((k) => k === 'path-claim').length, 1);
});

// ── 核对:版本声称 ───────────────────────────────────────────────────────────

test('版本声称 vs 注入 catalog:命中 → ok;未命中 → unverified', () => {
  const hit = fc.verifyFactualClaims('v2 起该开关默认关闭。', { versionCatalog: (v) => (v === 'v2' ? { known: true } : null) }, ON);
  assert.strictEqual(hit.length, 1);
  assert.strictEqual(hit[0].kind, 'version-claim');
  assert.strictEqual(hit[0].status, 'ok');
  const miss = fc.verifyFactualClaims('v9 起该开关默认关闭。', { versionCatalog: () => null }, ON);
  assert.strictEqual(miss[0].status, 'unverified');
});

test('未注入 versionCatalog → unverified', () => {
  const r = fc.verifyFactualClaims('Python 3.12 移除了该模块。', {}, ON);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].kind, 'version-claim');
  assert.strictEqual(r[0].status, 'unverified');
});

test('版本号 + 行为词缺一不可(无行为词不识别)', () => {
  assert.deepStrictEqual(fc.verifyFactualClaims('当前版本是 1.6.3,运行正常。', {}, ON), []);
  assert.deepStrictEqual(fc.verifyFactualClaims('版本 2.0 的文档写得很清楚。', {}, ON), []);
});

// ── 引文核对上限 ─────────────────────────────────────────────────────────────

test('引用超限:仅核对前 N 处,附一条汇总 finding 注明', () => {
  const cites = Array.from({ length: 10 }, (_, i) => `参见 docs/file${i}.md`).join('。');
  const r = fc.verifyFactualClaims(cites, { fileReader: makeReader({}) }, { env: ON, maxCitations: 3 });
  const citationFindings = r.filter((f) => f.kind === 'citation');
  assert.strictEqual(citationFindings.length, 4); // 3 核对 + 1 汇总
  const agg = citationFindings[citationFindings.length - 1];
  assert.match(agg.detail, /超过核对上限/);
  assert.match(agg.detail, /其余未经核对/);
});

// ── 门控关 → 全空 + note=null ────────────────────────────────────────────────

test('门控关:recognize/verify 返空、note 返 null', () => {
  const text = 'src/foo.js:42 定义了 bar。根据 docs/README.md 的说明,v2 起默认关闭。';
  assert.deepStrictEqual(fc.recognizeFactualClaims(text, { env: OFF }), []);
  assert.deepStrictEqual(fc.verifyFactualClaims(text, { fileReader: makeReader({}) }, { env: OFF }), []);
  assert.strictEqual(fc.buildFactCheckNote([{ kind: 'citation', status: 'unverified', claim: 'x', target: 'y', detail: 'z' }], OFF), null);
});

// ── buildFactCheckNote ──────────────────────────────────────────────────────

test('空 findings / 全 ok → null(接缝据此不改动答复)', () => {
  assert.strictEqual(fc.buildFactCheckNote([], ON), null);
  assert.strictEqual(fc.buildFactCheckNote([{ kind: 'path-claim', status: 'ok', claim: 'x', target: 'y', detail: 'z' }], ON), null);
  assert.strictEqual(fc.buildFactCheckNote('not-an-array', ON), null);
});

test('unverified 与 mismatched 分节展示,锚为 VERIFY_MARKER 同款', () => {
  const note = fc.buildFactCheckNote(
    [
      { kind: 'citation', status: 'unverified', claim: '根据 docs/x.md 的说明', target: 'docs/x.md', detail: '路径未找到:docs/x.md(查不到≠假)' },
      { kind: 'path-claim', status: 'mismatched', claim: 'src/a.js:1 写道:「foo」', target: 'src/a.js:1', detail: '引文与 src/a.js 正文不匹配' },
    ],
    ON
  );
  assert.ok(note.startsWith('\n\n【khyos 确定性复核】'));
  assert.match(note, /不符/);
  assert.match(note, /未经核对/);
  assert.match(note, /根据 docs\/x\.md 的说明/);
});

// ── 畸形输入绝不抛 ──────────────────────────────────────────────────────────

test('畸形输入不抛、返回空', () => {
  assert.doesNotThrow(() => fc.recognizeFactualClaims());
  assert.doesNotThrow(() => fc.recognizeFactualClaims(null, ON));
  assert.doesNotThrow(() => fc.recognizeFactualClaims(123, ON));
  assert.doesNotThrow(() => fc.verifyFactualClaims());
  assert.doesNotThrow(() => fc.verifyFactualClaims(null, 'not-an-object', ON));
  assert.doesNotThrow(() => fc.verifyFactualClaims('src/a.js:1 有 x。', { fileReader: () => { throw new Error('boom'); } }, ON));
  assert.doesNotThrow(() => fc.buildFactCheckNote());
  assert.doesNotThrow(() => fc.buildFactCheckNote(undefined, OFF));
});
