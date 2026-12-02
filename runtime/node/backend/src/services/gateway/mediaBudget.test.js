'use strict';

/**
 * mediaBudget.test.js — 媒体预算三元组的契约测试（node:test，共置）。
 *
 * 锁住的东西（每条都写成「实现退回到旧行为就会红」）：
 *   ① 开关关 → enabled:false 且默认值仍是**今天的那两个字面量**（2048px / 5MiB），
 *      即「打开开关但不改配置」与今日逐字节一致 —— 这是一刀切红线的机器判据。
 *   ② 每次使用时读取：改配置文件 → 不重启即生效（mtime+size 记忆化必须真的去看 mtime）。
 *   ③ 非法值**逐项**回退：一个字段写坏只坏自己，别的字段照生效，且绝不抛。
 *   ④ 请求体字节上限按接入地址取（Anthropic 28 / Google 26 / api.openai.com 64 / 其他 18 MiB）。
 *   ⑤ capImages：超限是降级不是失败 —— 保留前 N、其余进 dropped，入参不被改。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mb = require('./mediaBudget');

test('① 开关关 → enabled:false；默认值 = 今日 Khy 字面量（2048px / 5MiB）', () => {
  const off = mb.resolve({ env: { KHY_MEDIA_BUDGET: 'off' } });
  assert.equal(off.enabled, false);
  // 与 adapters/_imageTranscode.js:44-45 的 _MAX_BYTES=5MB / _MAX_DIM=2048 逐值相等
  assert.equal(off.maxDecodedBytes, 5 * 1024 * 1024);
  assert.equal(off.maxWidth, 2048);
  assert.equal(off.maxHeight, 2048);
  assert.equal(off.maxBase64Bytes, 4.5 * 1024 * 1024);
  assert.equal(off.maxBodyBytes, 18 * 1024 * 1024);
  assert.equal(off.maxImages, 20);
});

test('① 门控关的四种写法都认（0/false/off/no），默认开', () => {
  for (const v of ['0', 'false', 'off', 'no', 'OFF', 'No']) {
    assert.equal(mb.isEnabled({ KHY_MEDIA_BUDGET: v }), false, v);
  }
  assert.equal(mb.isEnabled({}), true);
  assert.equal(mb.isEnabled({ KHY_MEDIA_BUDGET: '1' }), true);
});

test('① 开关默认开 + 不改配置 → 与今日逐字节一致（默认即字面量）', () => {
  const on = mb.resolve({ env: {}, config: null, configPath: path.join(os.tmpdir(), 'definitely-missing.json') });
  assert.equal(on.enabled, true);
  assert.equal(on.maxDecodedBytes, 5 * 1024 * 1024);
  assert.equal(on.maxWidth, 2048);
  assert.equal(on.maxHeight, 2048);
  assert.equal(on.maxImages, 20);
  // 每个字段都应自报来源为 default（否则说明有隐藏的全局状态）
  for (const f of mb.INT_FIELDS) {
    assert.equal(on.sources[f], 'default', f);
  }
});

test('② 改配置文件 → 不重启即生效（同进程内二次解析读到新值）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mb-'));
  const file = path.join(dir, 'media-budget.json');
  fs.writeFileSync(file, JSON.stringify({ maxImages: 4 }), 'utf-8');
  mb._resetCache();
  try {
    const first = mb.resolve({ env: {}, configPath: file });
    assert.equal(first.maxImages, 4);
    assert.equal(first.sources.maxImages, 'file');
    // 只改一个字段，其余仍走默认
    assert.equal(first.maxWidth, 2048);

    // 改文件（mtime 会变）→ 再解析必须读到新值，不需要任何重启/清缓存调用
    fs.writeFileSync(file, JSON.stringify({ maxImages: 7, maxWidth: 1000 }), 'utf-8');
    const second = mb.resolve({ env: {}, configPath: file });
    assert.equal(second.maxImages, 7, '改配置后必须不重启即生效');
    assert.equal(second.maxWidth, 1000);
  } finally {
    mb._resetCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② 配置文件缺失 → 全是默认值，不抛', () => {
  mb._resetCache();
  const r = mb.resolve({ env: {}, configPath: path.join(os.tmpdir(), 'nope-not-here.json') });
  assert.equal(r.enabled, true);
  for (const f of mb.INT_FIELDS) {
    assert.equal(r.sources[f], 'default', f);
  }
});

test('③ 非法值逐项回退：坏字段只坏自己，且绝不抛', () => {
  const r = mb.resolve({
    env: {},
    config: { maxImages: 'abc', maxWidth: -5, maxHeight: 999999, maxBodyBytes: null, maxDecodedBytes: 1024 },
  });
  assert.equal(r.maxImages, mb.DEFAULTS.maxImages, '非数字 → 默认');
  assert.equal(r.maxWidth, mb.DEFAULTS.maxWidth, '低于下限 → 默认');
  assert.equal(r.maxHeight, mb.DEFAULTS.maxWidth, '高于上限 → 默认（maxHeight 钳到同区间）');
  assert.equal(r.maxBodyBytes, mb.DEFAULTS.maxBodyBytes, 'null → 默认');
  // 唯一合法的那个字段照生效
  assert.equal(r.maxDecodedBytes, 1024);
  assert.equal(r.sources.maxDecodedBytes, 'file');
});

test('③ 坏 JSON 文件 → 当没有配置，不抛', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mb-bad-'));
  const file = path.join(dir, 'media-budget.json');
  fs.writeFileSync(file, '{ this is not json', 'utf-8');
  mb._resetCache();
  try {
    const r = mb.resolve({ env: {}, configPath: file });
    assert.equal(r.maxImages, mb.DEFAULTS.maxImages);
    assert.equal(r.sources.maxImages, 'default');
  } finally {
    mb._resetCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('③ inline（按模型显式声明）压过配置文件', () => {
  const r = mb.resolve({ env: {}, config: { maxImages: 4 }, inline: { maxImages: 9 } });
  assert.equal(r.maxImages, 9);
  assert.equal(r.sources.maxImages, 'inline');
});

test('④ 请求体字节上限按接入地址取，不靠模型名猜', () => {
  assert.equal(mb.defaultMaxRequestBodyBytes('https://api.anthropic.com/v1/messages'), 28 * 1024 * 1024);
  assert.equal(mb.defaultMaxRequestBodyBytes('https://generativelanguage.googleapis.com/v1beta'), 26 * 1024 * 1024);
  assert.equal(mb.defaultMaxRequestBodyBytes('https://api.openai.com/v1/chat/completions'), 64 * 1024 * 1024);
  assert.equal(mb.defaultMaxRequestBodyBytes('https://some-random-proxy.example.com/v1'), 18 * 1024 * 1024);
  assert.equal(mb.defaultMaxRequestBodyBytes(''), 18 * 1024 * 1024);
  assert.equal(mb.defaultMaxRequestBodyBytes(null), 18 * 1024 * 1024);
  // 不带协议的裸 host 也认
  assert.equal(mb.defaultMaxRequestBodyBytes('api.openai.com'), 64 * 1024 * 1024);
});

test('⑤ capImages：未超限原样返回（同一引用，零改动）', () => {
  const imgs = [{ base64: 'a' }, { base64: 'b' }];
  const budget = { maxImages: 5 };
  const r = mb.capImages(imgs, budget);
  assert.equal(r.capped, false);
  assert.equal(r.images, imgs, '未超限必须返回原数组引用');
  assert.equal(r.dropped.length, 0);
});

test('⑤ capImages：超限 → 保留前 N、其余进 dropped，入参不被改', () => {
  const imgs = [{ base64: '1' }, { base64: '2' }, { base64: '3' }, { base64: '4' }, { base64: '5' }];
  const r = mb.capImages(imgs, { maxImages: 2 });
  assert.equal(r.capped, true);
  assert.equal(r.kept, 2);
  assert.equal(r.total, 5);
  assert.equal(r.images.length, 2);
  assert.equal(r.dropped.length, 3);
  assert.deepStrictEqual(r.dropped.map((i) => i.base64), ['3', '4', '5']);
  // 入参原封不动（降级路径不该污染调用方的数组）
  assert.equal(imgs.length, 5);
  assert.equal(imgs[0].base64, '1');
});

test('⑤ capImages：坏入参不抛', () => {
  assert.doesNotThrow(() => mb.capImages(null, { maxImages: 2 }));
  assert.doesNotThrow(() => mb.capImages(undefined, null));
  assert.doesNotThrow(() => mb.capImages([], {}));
  assert.equal(mb.capImages(null, { maxImages: 2 }).total, 0);
});

test('checkImage：字节超限给出可读 reason', () => {
  const budget = { maxBase64Bytes: 1000, maxDecodedBytes: 1000 };
  assert.equal(mb.checkImage({ base64: 'a'.repeat(50) }, budget).over, false);
  const over = mb.checkImage({ base64: 'a'.repeat(5000) }, budget);
  assert.equal(over.over, true);
  assert.equal(over.reason, 'base64_over_limit');
  assert.equal(mb.checkImage({}, budget).over, false, '没有 base64 → 不判超限');
});

test('approxDecodedBytes：3/4 律', () => {
  assert.equal(mb.approxDecodedBytes(''), 0);
  assert.equal(mb.approxDecodedBytes('AAAA'), 3);
  assert.equal(mb.approxDecodedBytes(null), 0);
});
