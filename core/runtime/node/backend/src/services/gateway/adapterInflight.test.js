'use strict';

/**
 * adapterInflight.test.js — 并发计数叶子的三条硬契约:
 * ① 增减成对;② release 幂等(同一 token 调两次只减一次,计数不会变负);
 * ③ 零 IO / 未知 key 恒 0 / reset 可清。
 *
 * 这个计数是软排序的 load 维度。它一旦泄漏,「正忙」的通道会被永久后置 ——
 * 所以幂等 release 是必须用测试钉住的行为,而不是实现细节。
 */

const test = require('node:test');
const assert = require('node:assert');
const inflight = require('./adapterInflight');

test('begin 计数 +1,release 恢复', () => {
  inflight.reset();
  const rel = inflight.begin('api');
  assert.strictEqual(inflight.get('api'), 1);
  assert.strictEqual(inflight.get('API'), 1, 'key 大小写不敏感');
  rel();
  assert.strictEqual(inflight.get('api'), 0);
});

test('多个并发各自 release 才归零', () => {
  inflight.reset();
  const r1 = inflight.begin('claude');
  const r2 = inflight.begin('claude');
  assert.strictEqual(inflight.get('claude'), 2);
  r1();
  assert.strictEqual(inflight.get('claude'), 1);
  r2();
  assert.strictEqual(inflight.get('claude'), 0);
});

test('release 幂等:重复调用不会把计数减成负数', () => {
  inflight.reset();
  const rel = inflight.begin('codex');
  inflight.begin('codex');
  rel();
  rel();
  rel();
  assert.strictEqual(inflight.get('codex'), 1, '第二个 token 仍在途');
});

test('未知 key → 0;reset 清空', () => {
  inflight.reset();
  assert.strictEqual(inflight.get('never-used'), 0);
  inflight.begin('x');
  inflight.reset();
  assert.strictEqual(inflight.get('x'), 0);
});
