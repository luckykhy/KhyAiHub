import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { createSessionStateMachine } = await import(
  pathToFileURL(path.resolve(here, '../src/host/sessionStateMachine.ts')).href
)

// Fake clock: advance() fires due timers in chronological order, and callbacks
// may schedule new ones (activity re-arms), so we loop until nothing is due.
function makeScheduler() {
  let now = 0
  let seq = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq
      timers.set(id, { fn, at: now + ms })
      return id
    },
    clearTimer(id) {
      timers.delete(id)
    },
    advance(ms) {
      const end = now + ms
      for (;;) {
        let next = null
        for (const [id, entry] of timers) {
          if (entry.at <= end && (!next || entry.at < next.entry.at)) next = { id, entry }
        }
        if (!next) break
        timers.delete(next.id)
        now = next.entry.at
        next.entry.fn()
      }
      now = end
    },
    pending: () => timers.size,
  }
}

function makeMachine(ceilingMs = 100) {
  const clock = makeScheduler()
  const transitions = []
  const ceilings = []
  const machine = createSessionStateMachine({
    ceilingMs,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onTransition: (t) => transitions.push(`${t.from}->${t.to}:${t.event}`),
    onCeiling: (reason) => ceilings.push(reason),
  })
  return { clock, transitions, ceilings, machine }
}

test('begin starts running and activity keeps the ceiling away', () => {
  const { clock, transitions, ceilings, machine } = makeMachine(100)
  assert.equal(machine.state(), 'idle')
  assert.equal(machine.begin(), true)
  assert.equal(machine.state(), 'running')
  assert.deepEqual(transitions, ['idle->running:begin'])

  clock.advance(90)
  assert.equal(ceilings.length, 0)
  assert.equal(machine.activity(), true)
  clock.advance(90) // 180ms total, but only 90ms since the last activity
  assert.equal(ceilings.length, 0)
  clock.advance(10)
  assert.deepEqual(ceilings, ['run_end_ceiling'])
})

test('requires_action disarms the ceiling; resolving re-arms a fresh window', () => {
  const { clock, ceilings, machine } = makeMachine(100)
  machine.begin()
  clock.advance(50)
  assert.equal(machine.actionRequired(), true)
  assert.equal(machine.state(), 'requires_action')

  clock.advance(100 * 10)
  assert.equal(ceilings.length, 0, 'waiting for a human is not idle activity')
  assert.equal(machine.activity(), false, 'activity while waiting must not arm the ceiling')

  assert.equal(machine.actionResolved(), true)
  assert.equal(machine.state(), 'running')
  clock.advance(99)
  assert.equal(ceilings.length, 0)
  clock.advance(1)
  assert.deepEqual(ceilings, ['run_end_ceiling'])
})

test('turn_end and result converge to idle and are idempotent', () => {
  const { transitions, machine } = makeMachine(100)
  machine.begin()
  assert.equal(machine.turnEnd(), true)
  assert.equal(machine.state(), 'idle')
  assert.equal(machine.turnEnd(), false)
  assert.equal(machine.result(), false)
  assert.deepEqual(transitions, ['idle->running:begin', 'running->idle:turn_end'])
})

test('invalid transitions are refused without changing state', () => {
  const { machine } = makeMachine(100)
  assert.equal(machine.actionRequired(), false)
  assert.equal(machine.actionResolved(), false)
  assert.equal(machine.activity(), false)
  assert.equal(machine.turnEnd(), false)
  assert.equal(machine.state(), 'idle')
})

test('ceiling fires at most once; late activity cannot re-arm it', () => {
  const { clock, ceilings, machine } = makeMachine(100)
  machine.begin()
  clock.advance(100)
  assert.equal(ceilings.length, 1)
  assert.equal(machine.activity(), false)
  clock.advance(1000)
  assert.equal(ceilings.length, 1)
})

test('dispose stops the ceiling and further transitions', () => {
  const { clock, ceilings, machine } = makeMachine(100)
  machine.begin()
  machine.dispose()
  clock.advance(1000)
  assert.equal(ceilings.length, 0)
  assert.equal(machine.activity(), false)
  assert.equal(machine.turnEnd(), false)
})
