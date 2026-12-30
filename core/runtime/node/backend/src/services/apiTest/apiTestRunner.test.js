'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runApiTest,
  TEST_TYPES,
  DEFAULT_TIMEOUT_MS,
  TEXT_PROMPT,
  STREAM_PROMPT,
} = require('./apiTestRunner');

const gatewayWith = (generate) => ({ generate });

test('runApiTest: 网关未就绪返回 unavailable，不抛错', async () => {
  const r = await runApiTest({ provider: 'p', model: 'm' });
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'unavailable');
  assert.match(r.error, /网关/);
});

test('runApiTest: 缺 provider 或 model 返回 invalid', async () => {
  const gw = gatewayWith(async () => ({ success: true, content: 'OK' }));
  const missingProvider = await runApiTest({ model: 'm', gateway: gw });
  const missingModel = await runApiTest({ provider: 'p', gateway: gw });
  assert.equal(missingProvider.verdict, 'invalid');
  assert.equal(missingModel.verdict, 'invalid');
  assert.equal(missingProvider.ok, false);
});

test('runApiTest: text 成功只认非空文本，空内容判 empty', async () => {
  const ok = await runApiTest({
    provider: 'p',
    model: 'm',
    testType: 'text',
    gateway: gatewayWith(async () => ({ success: true, content: 'OK' })),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.verdict, 'ok');
  assert.equal(ok.detail, 'OK');

  const empty = await runApiTest({
    provider: 'p',
    model: 'm',
    testType: 'text',
    gateway: gatewayWith(async () => ({ success: true, content: '   ' })),
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.verdict, 'empty');
});

test('runApiTest: stream 只有完整响应、无分片时不得冒充成功', async () => {
  const r = await runApiTest({
    provider: 'p',
    model: 'm',
    testType: 'stream',
    gateway: gatewayWith(async () => ({ success: true, content: '1\n2\n3' })),
  });
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'not-streaming');
});

test('runApiTest: stream 观察到文本分片才通过', async () => {
  const r = await runApiTest({
    provider: 'p',
    model: 'm',
    testType: 'stream',
    gateway: gatewayWith(async (_prompt, opts) => {
      opts.onChunk({ type: 'text', text: '1' });
      return { success: true, content: '1' };
    }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'streaming');
});

test('runApiTest: tool 类型缺 verifyToolCalling 返回 unsupported', async () => {
  const r = await runApiTest({
    provider: 'p',
    model: 'm',
    testType: 'tool',
    gateway: gatewayWith(async () => ({ success: true, content: 'OK' })),
  });
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'unsupported');
});

test('apiTestRunner 常量与导出稳定', () => {
  assert.deepEqual(TEST_TYPES, ['text', 'stream', 'tool']);
  assert.equal(Object.isFrozen(TEST_TYPES), true);
  assert.ok(DEFAULT_TIMEOUT_MS > 0);
  assert.ok(TEXT_PROMPT.length > 0);
  assert.ok(STREAM_PROMPT.length > 0);
});
