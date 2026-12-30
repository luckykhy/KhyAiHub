'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const channel = require('./routeModeChannel');

test('set/peek/clear 基本语义：peek 非破坏读（删除只属 clear），归一在 set 侧完成', () => {
  channel.set('req-1', { routeMode: ' Extreme ' });
  assert.equal(channel.peek('req-1'), 'extreme');
  assert.equal(channel.peek('req-1'), 'extreme', 'peek 读后不删——同一 requestId 的多趟 generate 都能读到');
  channel.clear('req-1');
  assert.equal(channel.peek('req-1'), undefined, '删除只属 clear');
});

test('set 无 routeMode / requestId falsy 一律 no-op；peek/clear 对未知键幂等', () => {
  channel.set('req-2', { preferredAdapter: 'kiro' });
  assert.equal(channel.peek('req-2'), undefined);
  channel.set('', { routeMode: 'extreme' });
  channel.set(null, { routeMode: 'extreme' });
  assert.equal(channel.peek(''), undefined);
  assert.equal(channel.peek(null), undefined);
  assert.equal(channel.peek('never-set'), undefined);
  assert.doesNotThrow(() => channel.clear('never-set'));
});

test('溢出护栏：超过上限丢最旧，绝不抛', () => {
  const probe = 'cap-probe';
  channel.set(probe, { routeMode: 'extreme' });
  for (let i = 0; i < 600; i++) {
    channel.set(`bulk-${i}`, { routeMode: 'perf' });
  }
  // probe（最早入场）被挤掉；bulk 末段仍在。
  assert.equal(channel.peek(probe), undefined);
  assert.equal(channel.peek('bulk-599'), 'perf');
});

test('对怪异入参绝不抛（src 非对象 / 抛错 getter）', () => {
  assert.doesNotThrow(() => channel.set('req-3', null));
  assert.doesNotThrow(() => channel.set('req-3', 'not-an-object'));
  const weird = new Proxy({}, { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => channel.set('req-3', weird));
  assert.doesNotThrow(() => channel.peek(weird));
});

test('run：fn 执行前已 set，settled 后必 clear（peek 非破坏，唯一删除者是 run 的 clear）', async () => {
  const out = await channel.run('req-run-1', { routeMode: ' Extreme ' }, async () => 'ok-value');
  assert.equal(out, 'ok-value', '对调用方等价于直接 await fn()');
  assert.equal(channel.peek('req-run-1'), undefined, 'settled 后键已清（peek 非破坏，唯一删除者是 run 的 clear）');

  let seenDuringFn;
  await channel.run('req-run-2', { routeMode: 'perf' }, async () => {
    seenDuringFn = channel.peek('req-run-2');
  });
  assert.equal(seenDuringFn, 'perf', 'fn 执行期间键在通道内');
  assert.equal(channel.peek('req-run-2'), undefined);
});

test('run：fn 同步抛错 → 拒绝并仍清键；falsy requestId 时 fn 照常执行', async () => {
  await assert.rejects(
    () => channel.run('req-run-3', { routeMode: 'perf' }, () => { throw new Error('sync boom'); }),
    /sync boom/
  );
  assert.equal(channel.peek('req-run-3'), undefined, 'fn 同步抛错也清键');
  assert.equal(await channel.run('', { routeMode: 'perf' }, async () => 'kept'), 'kept');
});
