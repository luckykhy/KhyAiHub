import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { AiSessionRegistry } = await import(
  pathToFileURL(path.resolve(here, '../src/host/aiSessionRegistry.ts')).href
)

test('same persisted session is mutually exclusive', () => {
  const registry = new AiSessionRegistry()
  const first = registry.acquire('session-a', 'request-1')
  assert.ok(first)
  assert.equal(registry.acquire(' session-a ', 'request-2'), null)
  assert.equal(registry.release(first), true)
  assert.ok(registry.acquire('session-a', 'request-3'))
})

test('different sessions are independent', () => {
  const registry = new AiSessionRegistry()
  assert.ok(registry.acquire('session-a', 'request-1'))
  assert.ok(registry.acquire('session-b', 'request-2'))
})

test('new sessions use request-unique synthetic keys', () => {
  const registry = new AiSessionRegistry()
  const first = registry.acquire('', 'request-1')
  const second = registry.acquire(undefined, 'request-2')
  assert.ok(first)
  assert.ok(second)
  assert.notEqual(first.key, second.key)
  assert.match(first.key, /^request:/)
  assert.equal(registry.acquire(null, 'request-1'), null)
})

test('release is owner-checked and idempotent', () => {
  const registry = new AiSessionRegistry()
  const first = registry.acquire('session-a', 'request-1')
  const rejected = { key: first.key, owner: Symbol('not-the-owner') }
  assert.equal(registry.release(rejected), false)
  assert.equal(registry.acquire('session-a', 'request-2'), null)
  assert.equal(registry.release(first), true)
  assert.equal(registry.release(first), false)
  assert.ok(registry.acquire('session-a', 'request-3'))
})

test('failure paths release only the lease acquired by that request', () => {
  const registry = new AiSessionRegistry()
  const owner = registry.acquire('session-a', 'request-1')
  assert.ok(owner)
  try {
    throw new Error('restore failed')
  } catch {
    // Mirrors host finally: the rejected/failed request cannot release a lease
    // it does not own, and the real owner remains busy until its own finally.
    assert.equal(registry.release({ key: owner.key, owner: Symbol('other') }), false)
  } finally {
    assert.equal(registry.release(owner), true)
  }
  assert.ok(registry.acquire('session-a', 'request-2'))
})
