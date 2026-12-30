// Session state machine for one AI run (desktop host).
//
// Semantics borrowed from Claude Desktop's host supervisor: a run is
// `idle → running → (requires_action ⇒ running)* → idle`, and the run-end
// ceiling only counts time spent `running` without activity. Waiting for a
// human is not "no activity" — `requires_action` disarms the ceiling, so a
// user who leaves an approval card open for an hour must not have the turn
// killed under them.
//
// Pure by construction: clock, scheduler and callbacks are injected, so the
// test can drive it with a fake timer. Keep the type surface free of enums /
// namespaces / constructor parameter properties — Node runs these .ts files
// directly with type stripping.

export type SessionState = 'idle' | 'running' | 'requires_action'

export type SessionStateTransition = {
  from: SessionState
  to: SessionState
  event: 'begin' | 'activity' | 'action_required' | 'action_resolved' | 'result' | 'turn_end'
  at: number
}

export type SessionStateMachineOptions = {
  /** Kill the run after this much `running` time without activity. */
  ceilingMs: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
  onTransition?: (transition: SessionStateTransition) => void
  onCeiling?: (reason: 'run_end_ceiling') => void
}

export type SessionStateMachine = {
  state: () => SessionState
  begin: () => boolean
  activity: () => boolean
  actionRequired: () => boolean
  actionResolved: () => boolean
  result: () => boolean
  turnEnd: () => boolean
  dispose: () => void
}

export function createSessionStateMachine(options: SessionStateMachineOptions): SessionStateMachine {
  const ceilingMs = Number(options.ceilingMs)
  const now = options.now || (() => Date.now())
  const setTimer = options.setTimer || ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer || ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle))

  let current: SessionState = 'idle'
  let timer: ReturnType<typeof setTimeout> | null = null
  let ceilingFired = false
  let disposed = false

  function disarm(): void {
    if (timer !== null) {
      try {
        clearTimer(timer)
      } catch {
        /* a dead timer must never break the state machine */
      }
      timer = null
    }
  }

  function fire(): void {
    timer = null
    if (disposed || current !== 'running' || ceilingFired) return
    ceilingFired = true
    try {
      options.onCeiling?.('run_end_ceiling')
    } catch {
      /* the cancel path owns its own error handling */
    }
  }

  function arm(): void {
    disarm()
    if (disposed || current !== 'running' || ceilingFired) return
    if (!Number.isFinite(ceilingMs) || ceilingMs <= 0) return
    timer = setTimer(fire, ceilingMs)
  }

  function move(to: SessionState, event: SessionStateTransition['event']): boolean {
    if (disposed) return false
    const from = current
    if (from === to) return false
    current = to
    try {
      options.onTransition?.({ from, to, event, at: now() })
    } catch {
      /* observers are advisory: never let one break the transition */
    }
    if (to === 'running') {
      ceilingFired = false
      arm()
    } else {
      disarm()
    }
    return true
  }

  return {
    state: () => current,
    begin: () => move('running', 'begin'),
    activity: () => {
      if (disposed || current !== 'running') return false
      // Once the ceiling has fired the run is already being cancelled; late
      // bytes must not re-arm it into a second ceiling.
      if (ceilingFired) return false
      // Activity restarts the ceiling window; it never changes state.
      arm()
      return true
    },
    actionRequired: () => (current === 'running' ? move('requires_action', 'action_required') : false),
    actionResolved: () => (current === 'requires_action' ? move('running', 'action_resolved') : false),
    // `result` and `turn_end` both converge to idle; whichever lands second is
    // a no-op, which is what makes the host's finally-block idempotent.
    result: () => (current === 'idle' ? false : move('idle', 'result')),
    turnEnd: () => (current === 'idle' ? false : move('idle', 'turn_end')),
    dispose: () => {
      disposed = true
      disarm()
    },
  }
}
