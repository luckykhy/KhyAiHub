import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { AiRequestLifecycle } = await import(
  pathToFileURL(path.resolve(here, '../src/main/aiRequestLifecycle.ts')).href
)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('one request per window is registered synchronously; windows are independent', () => {
  const lifecycle = new AiRequestLifecycle()
  const windowA = { id: 'a' }
  const windowB = { id: 'b' }
  const first = lifecycle.begin({ id: 'a1', window: windowA, timeoutMs: 1000, abort() {} })
  const second = lifecycle.begin({ id: 'a2', window: windowA, timeoutMs: 1000, abort() {} })
  const other = lifecycle.begin({ id: 'b1', window: windowB, timeoutMs: 1000, abort() {} })
  assert.equal(first.ok, true)
  assert.deepEqual(second, { ok: false, code: 'request_busy' })
  assert.equal(other.ok, true)
  assert.equal(lifecycle.settle('a1', { ok: true }), true)
  assert.equal(lifecycle.settle('b1', { ok: true }), true)
})

test('activeIdForWindow returns only the window-owned in-flight request', async () => {
  const lifecycle = new AiRequestLifecycle()
  const window = { id: 'a' }
  assert.equal(lifecycle.activeIdForWindow(window), null)
  const started = lifecycle.begin({ id: 'a1', window, timeoutMs: 1000, abort() {} })
  assert.equal(lifecycle.activeIdForWindow(window), 'a1')
  assert.equal(lifecycle.settle('a1', { ok: true }), true)
  await started.promise
  assert.equal(lifecycle.activeIdForWindow(window), null)
})

test('normal completion clears the timeout timer', async () => {
  const lifecycle = new AiRequestLifecycle()
  const window = { id: 'a' }
  let aborts = 0
  const started = lifecycle.begin({
    id: 'a1', window, timeoutMs: 10, abort: () => { aborts += 1 },
  })
  assert.equal(lifecycle.settle('a1', { ok: true, text: 'done' }), true)
  assert.deepEqual(await started.promise, { ok: true, text: 'done' })
  await sleep(30)
  assert.equal(aborts, 0)
})

test('timeout sends abort before settling with code timeout', async () => {
  const lifecycle = new AiRequestLifecycle()
  const window = { id: 'a' }
  const order = []
  const started = lifecycle.begin({
    id: 'a1',
    window,
    timeoutMs: 5,
    abort: () => { order.push('abort') },
    timeoutResult: { ok: false, code: 'timeout', error: 'timed out' },
  })
  started.promise.then(() => { order.push('settle') })
  const result = await started.promise
  assert.deepEqual(result, { ok: false, code: 'timeout', error: 'timed out' })
  assert.deepEqual(order, ['abort', 'settle'])
  assert.equal(lifecycle.has('a1'), false)
})

test('manual abort settles once and is idempotent', async () => {
  const lifecycle = new AiRequestLifecycle()
  const window = { id: 'a' }
  const aborted = []
  let resolutions = 0
  const started = lifecycle.begin({
    id: 'a1', window, timeoutMs: 1000, abort: (id) => { aborted.push(id) },
  })
  started.promise.then(() => { resolutions += 1 })
  assert.equal(lifecycle.abortWindow(window, (id) => { aborted.push(id) }, { ok: false, code: 'cancelled' }), 1)
  assert.equal(lifecycle.abortWindow(window, (id) => { aborted.push(id) }, { ok: false, code: 'cancelled' }), 0)
  assert.equal(lifecycle.settle('a1', { ok: true }), false)
  assert.deepEqual(await started.promise, { ok: false, code: 'cancelled' })
  await Promise.resolve()
  assert.equal(resolutions, 1)
  assert.deepEqual(aborted, ['a1'])
})

test('late result cannot clear a newer window lock', async () => {
  const lifecycle = new AiRequestLifecycle()
  const window = { id: 'a' }
  const first = lifecycle.begin({ id: 'a1', window, timeoutMs: 1000, abort() {} })
  assert.equal(lifecycle.settle('a1', { ok: true }), true)
  await first.promise
  const second = lifecycle.begin({ id: 'a2', window, timeoutMs: 1000, abort() {} })
  assert.equal(second.ok, true)
  assert.equal(lifecycle.settle('a1', { ok: false, code: 'late' }), false)
  assert.deepEqual(lifecycle.begin({ id: 'a3', window, timeoutMs: 1000, abort() {} }), {
    ok: false, code: 'request_busy',
  })
  assert.equal(lifecycle.settle('a2', { ok: true }), true)
  await second.promise
  assert.equal(lifecycle.begin({ id: 'a3', window, timeoutMs: 1000, abort() {} }).ok, true)
  lifecycle.settle('a3', { ok: true })
})

test('window close aborts and settles only its owned request', async () => {
  const lifecycle = new AiRequestLifecycle()
  const windowA = { id: 'a' }
  const windowB = { id: 'b' }
  const aborted = []
  const first = lifecycle.begin({ id: 'a1', window: windowA, timeoutMs: 1000, abort() {} })
  const second = lifecycle.begin({ id: 'b1', window: windowB, timeoutMs: 1000, abort() {} })
  assert.equal(lifecycle.abortWindow(windowA, (id) => { aborted.push(id) }, { ok: false, code: 'cancelled' }), 1)
  assert.deepEqual(aborted, ['a1'])
  assert.deepEqual(await first.promise, { ok: false, code: 'cancelled' })
  assert.equal(lifecycle.has('b1'), true)
  assert.equal(lifecycle.settle('b1', { ok: true }), true)
  await second.promise
})

test('host exit settles every pending request', async () => {
  const lifecycle = new AiRequestLifecycle()
  const first = lifecycle.begin({ id: 'a1', window: { id: 'a' }, timeoutMs: 1000, abort() {} })
  const second = lifecycle.begin({ id: 'b1', window: { id: 'b' }, timeoutMs: 1000, abort() {} })
  assert.equal(lifecycle.failAll({ ok: false, code: 'host_exit' }), 2)
  assert.deepEqual(await first.promise, { ok: false, code: 'host_exit' })
  assert.deepEqual(await second.promise, { ok: false, code: 'host_exit' })
  assert.equal(lifecycle.failAll({ ok: false, code: 'host_exit' }), 0)
})

test('hold stops the idle clock; resume re-arms a full window', async () => {
  const lifecycle = new AiRequestLifecycle()
  const window = { id: 'a' }
  const aborted = []
  const started = lifecycle.begin({
    id: 'a1', window, timeoutMs: 40, abort: (id) => { aborted.push(id) },
  })
  assert.equal(lifecycle.hold('a1'), true)
  await sleep(90)
  assert.equal(aborted.length, 0, 'a held request must not time out while waiting for a human')
  assert.equal(lifecycle.renew('a1'), false, 'held requests ignore activity events')
  assert.equal(lifecycle.resume('a1'), true)
  await sleep(20)
  assert.equal(aborted.length, 0, 'resume starts a fresh full window')
  await sleep(60)
  assert.equal(aborted.length, 1)
  assert.equal((await started.promise).code, 'timeout')
  assert.equal(lifecycle.has('a1'), false)
})

test('renew keeps an active request alive past the original deadline', async () => {
  const lifecycle = new AiRequestLifecycle()
  const aborted = []
  const started = lifecycle.begin({
    id: 'a1', window: { id: 'a' }, timeoutMs: 50, abort: (id) => { aborted.push(id) },
  })
  for (let i = 0; i < 4; i += 1) {
    await sleep(30)
    assert.equal(lifecycle.renew('a1'), true)
  }
  assert.equal(aborted.length, 0, '120ms of activity must not trip a 50ms idle window')
  await sleep(70)
  assert.equal(aborted.length, 1, 'stopping activity lets the idle window expire')
  await started.promise
})

test('absolute cap fires once even while held', async () => {
  const lifecycle = new AiRequestLifecycle()
  const aborted = []
  const started = lifecycle.begin({
    id: 'a1',
    window: { id: 'a' },
    timeoutMs: 1000,
    absoluteMs: 60,
    abort: (id) => { aborted.push(id) },
    timeoutResult: { ok: false, code: 'timeout', error: 'absolute' },
  })
  lifecycle.hold('a1')
  await sleep(120)
  assert.deepEqual(aborted, ['a1'])
  assert.deepEqual(await started.promise, { ok: false, code: 'timeout', error: 'absolute' })
})
