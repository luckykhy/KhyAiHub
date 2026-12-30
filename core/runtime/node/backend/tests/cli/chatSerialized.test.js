'use strict';

/**
 * chatSerialized.test.js — 进程级单槽状态下的并发隔离回归。
 *
 * 2026-12-15 实测：两个会话并发问「只回复 A」/「只回复 B」，两个都回了 "B"。
 * 根因是 _chatState.messages / liveSessionId 为进程级单槽。本测试锁定：
 *   1. chat 调用串行执行（同一时刻最多一个在跑）；
 *   2. 执行前按 sessionId 重定作用域，且当前作用域已一致时不重复 reload；
 *   3. KHY_CHAT_SERIALIZE=0 时回退旧并发行为；
 *   4. 前一个请求失败不会卡死后续请求。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createChatSerialized } = require('../../../../../../terminal/src/cli/chatSerialized');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSession(initial = '') {
  let live = initial;
  const scoped = [];
  return {
    scoped,
    getLiveSessionId: () => live,
    scopeSession: (id) => {
      scoped.push(id);
      live = id;
      return { ok: true };
    },
  };
}

test('并发 chat 被串行化：同一时刻最多一个在跑', async () => {
  let active = 0;
  let maxActive = 0;
  const impl = async (msg) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(30);
    active -= 1;
    return { reply: msg };
  };
  const session = makeSession('');
  const chat = createChatSerialized(impl, { getSession: () => session });

  const [a, b] = await Promise.all([chat('A', { sessionId: 's-a' }), chat('B', { sessionId: 's-b' })]);
  assert.equal(maxActive, 1, '两个请求不得同时在跑');
  assert.equal(a.reply, 'A');
  assert.equal(b.reply, 'B');
  assert.deepEqual(session.scoped, ['s-a', 's-b'], '每个请求执行前都按自己的 sessionId 重定作用域');
});

test('当前作用域已一致时不重复 reload（工具循环后续轮不被磁盘重载）', async () => {
  const session = makeSession('s-a');
  const chat = createChatSerialized(async () => ({ reply: 'ok' }), { getSession: () => session });
  await chat('turn1', { sessionId: 's-a' });
  await chat('turn2', { sessionId: 's-a' });
  assert.deepEqual(session.scoped, [], '同一 session 的后续轮不触发 scopeSession(reload)');
});

test('KHY_CHAT_SERIALIZE=0 → 回退旧并发行为', async () => {
  let active = 0;
  let maxActive = 0;
  const impl = async (msg) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(20);
    active -= 1;
    return { reply: msg };
  };
  const chat = createChatSerialized(impl, {
    getSession: () => makeSession(''),
    env: { KHY_CHAT_SERIALIZE: '0' },
  });
  await Promise.all([chat('A', { sessionId: 'a' }), chat('B', { sessionId: 'b' })]);
  assert.equal(maxActive, 2, '门关时恢复并发');
});

test('前一个请求失败不会卡死后续请求', async () => {
  let call = 0;
  const chat = createChatSerialized(async () => {
    call += 1;
    if (call === 1) throw new Error('boom');
    return { reply: 'second' };
  }, { getSession: () => makeSession('') });

  await assert.rejects(() => chat('A', { sessionId: 'a' }), /boom/);
  const second = await chat('B', { sessionId: 'b' });
  assert.equal(second.reply, 'second');
});
