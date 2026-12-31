import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const mirror = await import(pathToFileURL(path.resolve(here, '../src/main/deviceDesktopMirror.ts')).href)
const { createPersistentPowerShellInputInjector } = await import(
  pathToFileURL(path.resolve(here, '../src/main/desktopInputInjector.ts')).href
)

class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.killed = false
  }

  kill() {
    this.killed = true
    this.emit('exit', null, null)
    return true
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('persistent bootstrap loads native input once and exposes relative move/cursor JSONL', () => {
  const script = mirror.buildPersistentInputBootstrapScript()
  assert.match(script, /Add-Type -TypeDefinition/)
  assert.match(script, /GetCursorPos/)
  assert.match(script, /MoveBy/)
  assert.match(script, /"event":"ready"/)
  assert.match(script, /ConvertFrom-Json/)
  assert.match(script, /ConvertTo-Json/)
  assert.equal((script.match(/Add-Type -TypeDefinition/g) || []).length, 1)
})

test('persistent injector coalesces queued moves and returns cursor ack', async () => {
  const child = new FakeChild()
  const lines = []
  child.stdin.write = (line) => {
    lines.push(line)
    return false
  }
  const injector = createPersistentPowerShellInputInjector({
    bootstrapScript: 'bootstrap',
    platform: 'win32',
    spawnImpl: () => child,
    startupTimeoutMs: 500,
    requestTimeoutMs: 500,
  })
  const warmup = injector.warmup()
  child.stdout.write('{"event":"ready"}\n')
  await warmup

  const first = injector.inject({ kind: 'move', mode: 'relative', dx: 1, dy: 2 })
  const coalesced = injector.inject({ kind: 'move', mode: 'relative', dx: 5, dy: 6 })
  const second = injector.inject({ kind: 'move', mode: 'relative', dx: 9, dy: 10 })
  await tick()
  child.stdin.emit('drain')
  await tick()
  child.stdin.emit('drain')
  await tick()
  assert.equal(lines.length, 2)
  const firstRequest = JSON.parse(lines[0])
  const secondRequest = JSON.parse(lines[1])
  child.stdout.write(`${JSON.stringify({ id: firstRequest.id, ok: true, cursor: { x: 42, y: 84 } })}\n`)
  const firstResult = await first
  const coalescedResult = await coalesced
  child.stdout.write(`${JSON.stringify({ id: secondRequest.id, ok: true, cursor: { x: 43, y: 85 } })}\n`)
  const secondResult = await second

  assert.equal(firstResult.ok, true)
  assert.equal(coalescedResult.ok, true)
  assert.equal(coalescedResult.code, 'coalesced')
  assert.equal(secondResult.ok, true)
  assert.deepEqual(secondResult.cursor, { x: 43, y: 85 })
  assert.equal(firstRequest.dx, 1)
  assert.equal(secondRequest.dx, 9)
  assert.equal(secondRequest.dy, 10)
  await injector.dispose()
  assert.equal(child.killed, true)
})

test('persistent injector never coalesces a discrete click behind a move', async () => {
  const child = new FakeChild()
  const lines = []
  child.stdin.write = (line) => {
    lines.push(line)
    return true
  }
  const injector = createPersistentPowerShellInputInjector({
    bootstrapScript: 'bootstrap',
    platform: 'win32',
    spawnImpl: () => child,
    startupTimeoutMs: 500,
    requestTimeoutMs: 500,
  })
  const warmup = injector.warmup()
  child.stdout.write('{"event":"ready"}\n')
  await warmup

  const move = injector.inject({ kind: 'move', mode: 'relative', dx: 3, dy: 4 })
  const click = injector.inject({ kind: 'click', mode: 'relative', button: 'left' })
  await tick()
  assert.equal(lines.length, 2)
  for (const line of lines) {
    const request = JSON.parse(line)
    child.stdout.write(`${JSON.stringify({ id: request.id, ok: true })}\n`)
  }
  assert.equal((await move).ok, true)
  assert.equal((await click).ok, true)
  assert.equal(JSON.parse(lines[0]).kind, 'move')
  assert.equal(JSON.parse(lines[1]).kind, 'click')
  await injector.dispose()
})
