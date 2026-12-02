'use strict';

/**
 * aiBodyLimit.test.js — 请求体上限解析叶子的契约。
 *
 * 为什么值得单测：这个叶子替掉的是 aiManagementServer.js 里的字面量
 * `1 * 1024 * 1024`。上限抬到 16 MB 是为了让「带工具步骤与思考过程的转录」不再必然
 * 撞墙——实测 24 轮瘦身转录投影后 757 KB、40 轮 1.34 MB，而超限时 parseBody 是
 * `req.destroy()` 不是 413、前端 catch 只 console.warn，合起来是静默丢历史。
 * 解析器一旦把坏值当成 0 或 NaN 放过去，那道闸就消失了，所以每条边界都钉住。
 *
 * 判据对齐 docs/10_规范/registry/DOMAIN-DEPS.json 的 _entry_buffer：
 * 本文件是 src/services/khy.module.json 这个 staged 单元的「同名同目录测试」。
 */

const { test } = require('node:test');
const assert = require('node:assert');

const {
  DEFAULT_AI_BODY_LIMIT_BYTES,
  parseLimit,
  resolveBodyLimitBytes,
  resolveAiBodyLimitBytes,
} = require('./aiBodyLimit');

test('默认值是 16 MB，且与 DEFAULT 常量一致', () => {
  const saved = process.env.KHY_AI_BODY_LIMIT_BYTES;
  delete process.env.KHY_AI_BODY_LIMIT_BYTES;
  try {
    assert.strictEqual(resolveAiBodyLimitBytes(), 16 * 1024 * 1024);
    assert.strictEqual(DEFAULT_AI_BODY_LIMIT_BYTES, 16 * 1024 * 1024);
  } finally {
    if (saved !== undefined) process.env.KHY_AI_BODY_LIMIT_BYTES = saved;
  }
});

test('env 覆盖生效，且大小写与空白都被吃掉', () => {
  const saved = process.env.KHY_AI_BODY_LIMIT_BYTES;
  try {
    process.env.KHY_AI_BODY_LIMIT_BYTES = '32mb';
    assert.strictEqual(resolveAiBodyLimitBytes(), 32 * 1024 * 1024);
    process.env.KHY_AI_BODY_LIMIT_BYTES = ' 8MB ';
    assert.strictEqual(resolveAiBodyLimitBytes(), 8 * 1024 * 1024);
    process.env.KHY_AI_BODY_LIMIT_BYTES = '512kb';
    assert.strictEqual(resolveAiBodyLimitBytes(), 512 * 1024);
  } finally {
    if (saved !== undefined) process.env.KHY_AI_BODY_LIMIT_BYTES = saved;
    else delete process.env.KHY_AI_BODY_LIMIT_BYTES;
  }
});

test('parseLimit 覆盖 b / kb / mb / gb 与裸字节', () => {
  assert.strictEqual(parseLimit('1b', 0), 1);
  assert.strictEqual(parseLimit('1kb', 0), 1024);
  assert.strictEqual(parseLimit('1mb', 0), 1024 * 1024);
  assert.strictEqual(parseLimit('1gb', 0), 1024 * 1024 * 1024);
  assert.strictEqual(parseLimit('1048576', 0), 1048576);
  assert.strictEqual(parseLimit('1.5mb', 0), 1572864);
  assert.strictEqual(parseLimit('2 mb', 0), 2 * 1024 * 1024);
});

test('parseLimit 的每个坏值都回退，绝不返回 0 / NaN / 负数', () => {
  for (const bad of ['', '   ', 'abc', 'mb', '12tb', '-1', '0', 'NaN', 'Infinity', '1e9', null, undefined, {}, []]) {
    const got = parseLimit(bad, 7);
    assert.strictEqual(got, 7, `parseLimit(${JSON.stringify(bad)}) 应回退到 7，实际 ${got}`);
  }
});

test('resolveBodyLimitBytes 是通用形态：env 名可指定，坏值回退', () => {
  const saved = process.env.KHY_TEST_LIMIT_X;
  try {
    delete process.env.KHY_TEST_LIMIT_X;
    assert.strictEqual(resolveBodyLimitBytes('KHY_TEST_LIMIT_X', 4096), 4096);
    process.env.KHY_TEST_LIMIT_X = '2mb';
    assert.strictEqual(resolveBodyLimitBytes('KHY_TEST_LIMIT_X', 4096), 2 * 1024 * 1024);
    process.env.KHY_TEST_LIMIT_X = 'nonsense';
    assert.strictEqual(resolveBodyLimitBytes('KHY_TEST_LIMIT_X', 4096), 4096);
  } finally {
    if (saved !== undefined) process.env.KHY_TEST_LIMIT_X = saved;
    else delete process.env.KHY_TEST_LIMIT_X;
  }
});

test('resolveBodyLimitBytes 对非正 fallback 也给出正数（闸不许消失）', () => {
  assert.ok(resolveBodyLimitBytes('KHY_TEST_LIMIT_X', 0) > 0);
  assert.ok(resolveBodyLimitBytes('KHY_TEST_LIMIT_X', -5) > 0);
});

test('返回值恒为正整数', () => {
  const saved = process.env.KHY_AI_BODY_LIMIT_BYTES;
  try {
    for (const v of [undefined, '16mb', '1kb', 'junk', '0']) {
      if (v === undefined) delete process.env.KHY_AI_BODY_LIMIT_BYTES;
      else process.env.KHY_AI_BODY_LIMIT_BYTES = v;
      const got = resolveAiBodyLimitBytes();
      assert.ok(Number.isInteger(got) && got > 0, `KHY_AI_BODY_LIMIT_BYTES=${v} → ${got}`);
    }
  } finally {
    if (saved !== undefined) process.env.KHY_AI_BODY_LIMIT_BYTES = saved;
    else delete process.env.KHY_AI_BODY_LIMIT_BYTES;
  }
});
