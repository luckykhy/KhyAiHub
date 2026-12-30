'use strict';

// Co-located unit test for amooCapabilityRouter.js — ordered providers, fallback,
// timeout, per-provider circuit breaker, and the "never fall back" error classes
// from guide §13.2 / §13.10.

const test = require('node:test').test;
const assert = require('node:assert/strict');

const {
  CapabilityRouter,
  NonRetryableError,
  UserCancelledError,
  TimeoutError,
  NoProviderError,
  AllProvidersFailedError,
} = require('./amooCapabilityRouter');

function provider(name, priority, invoke, supports = () => true) {
  return { name, priority, supports, invoke };
}

test('providers are sorted by priority and the first success wins', async () => {
  const calls = [];
  const router = new CapabilityRouter([
    provider('local', 20, async () => {
      calls.push('local');
      return 'local-value';
    }),
    provider('amoo', 10, async () => {
      calls.push('amoo');
      return 'amoo-value';
    }),
  ]);
  const out = await router.invoke('doc.docx', {});
  assert.equal(out.value, 'amoo-value');
  assert.equal(out.via, 'amoo');
  assert.equal(out.degraded, false);
  assert.deepEqual(out.tried, ['amoo']);
  assert.deepEqual(calls, ['amoo']);
  assert.deepEqual(router.availableFor('doc.docx'), ['amoo', 'local']);
});

test('a retryable failure degrades to the next provider and reports it', async () => {
  const router = new CapabilityRouter([
    provider('amoo', 10, async () => {
      throw new Error('upstream 502');
    }),
    provider('local', 20, async () => 'local-ok'),
  ]);
  const out = await router.invoke('device.media.screenshot', {});
  assert.equal(out.value, 'local-ok');
  assert.equal(out.via, 'local');
  assert.equal(out.degraded, true);
  assert.deepEqual(out.tried, ['amoo', 'local']);
});

test('non-retryable and user-cancelled errors never fall back', async () => {
  let localCalled = false;
  const router = new CapabilityRouter([
    provider('amoo', 10, async () => {
      throw new NonRetryableError('params invalid');
    }),
    provider('local', 20, async () => {
      localCalled = true;
      return 'should-not-run';
    }),
  ]);
  await assert.rejects(
    () => router.invoke('device.comm.sms.send', {}),
    (err) => err instanceof NonRetryableError,
  );
  assert.equal(localCalled, false);

  const router2 = new CapabilityRouter([
    provider('amoo', 10, async () => {
      throw new UserCancelledError();
    }),
    provider('local', 20, async () => 'should-not-run'),
  ]);
  await assert.rejects(
    () => router2.invoke('device.comm.sms.send', {}),
    (err) => err instanceof UserCancelledError,
  );
});

test('a provider timeout counts as retryable and moves on', async () => {
  const router = new CapabilityRouter(
    [
      provider('slow', 10, () => new Promise(() => {})),
      provider('fast', 20, async () => 'fast-ok'),
    ],
    { timeoutMs: 25 },
  );
  const out = await router.invoke('geo.weather.current', {});
  assert.equal(out.via, 'fast');
  assert.equal(out.degraded, true);
  assert.equal(out.value, 'fast-ok');
});

test('consecutive failures open the breaker for the cooldown window', async () => {
  let now = 1_000_000;
  let amooHealthy = false;
  const amooCalls = [];
  const amoo = provider('amoo', 10, async () => {
    amooCalls.push(now);
    if (!amooHealthy) throw new Error('down');
    return 'amoo-back';
  });
  const router = new CapabilityRouter(
    [amoo, provider('local', 20, async () => 'local-ok')],
    { failThreshold: 3, cooldownMs: 60_000, now: () => now },
  );

  for (let i = 0; i < 3; i += 1) {
    const out = await router.invoke('doc.docx', {});
    assert.equal(out.via, 'local');
    assert.equal(out.degraded, true);
    assert.deepEqual(out.tried, ['amoo', 'local']);
  }
  assert.equal(amooCalls.length, 3);
  assert.equal(router.isOpen('amoo'), true);
  assert.equal(router.breakerSnapshot().amoo.open, true);

  // within cooldown: amoo is skipped entirely, no failure recorded for it
  const skipped = await router.invoke('doc.docx', {});
  assert.equal(skipped.via, 'local');
  assert.equal(skipped.degraded, false);
  assert.deepEqual(skipped.tried, ['local']);
  assert.equal(amooCalls.length, 3);

  // after cooldown: amoo is tried again; success closes the breaker
  now += 60_001;
  amooHealthy = true;
  const recovered = await router.invoke('doc.docx', {});
  assert.equal(recovered.via, 'amoo');
  assert.equal(recovered.degraded, false);
  assert.equal(router.isOpen('amoo'), false);
  assert.equal(amooCalls.length, 4);
});

test('no provider / all providers failed surface typed errors', async () => {
  const router = new CapabilityRouter([
    provider('amoo', 10, async () => 'x', (cap) => cap === 'doc.docx'),
  ]);
  await assert.rejects(
    () => router.invoke('svc.never.registered', {}),
    (err) => err instanceof NoProviderError && err.capability === 'svc.never.registered',
  );
  assert.deepEqual(router.availableFor('svc.never.registered'), []);

  const failing = new CapabilityRouter([
    provider('a', 10, async () => {
      throw new Error('boom-a');
    }),
    provider('b', 20, async () => {
      throw new Error('boom-b');
    }),
  ]);
  await assert.rejects(
    () => failing.invoke('doc.pdf', {}),
    (err) => err instanceof AllProvidersFailedError
      && err.capability === 'doc.pdf'
      && err.details.length === 2
      && err.details[0].includes('boom-a')
      && err.details[1].includes('boom-b'),
  );
});

test('providers whose supports() throws or rejects are skipped safely', async () => {
  const router = new CapabilityRouter([
    provider('broken', 10, async () => 'never', () => {
      throw new Error('supports exploded');
    }),
    provider('ok', 20, async () => 'ok-value'),
  ]);
  const out = await router.invoke('doc.xlsx', {});
  assert.equal(out.via, 'ok');
  assert.deepEqual(out.tried, ['ok']);

  const onlyBroken = new CapabilityRouter([
    provider('broken', 10, async () => 'never', () => {
      throw new Error('supports exploded');
    }),
  ]);
  await assert.rejects(() => onlyBroken.invoke('doc.xlsx', {}), (err) => err instanceof NoProviderError);
});

test('TimeoutError is part of the public error vocabulary', () => {
  assert.equal(new TimeoutError().name, 'TimeoutError');
});
