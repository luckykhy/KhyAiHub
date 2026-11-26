import { ref } from 'vue';
import request from '@/api/request';
import { unwrap } from '@/api/unwrap';

/**
 * Daemon health monitor — keeps the khychat daemon alive as long as the SPA is
 * open, and asks for a restart when it is not.
 *
 * Mechanism:
 *   - Every KEEPALIVE_INTERVAL_MS, POST /api/daemon/keepalive. That route calls
 *     `lifecycle.ensureStarted()`, so it is BOTH a heartbeat and a revive: when
 *     the daemon is down, the host that answers this request spawns it.
 *   - Every HEALTH_CHECK_INTERVAL_MS, GET /api/daemon/status — a read-only probe
 *     that does not spawn anything.
 *   - On failure, POST /api/daemon/ensure with exponential backoff, up to
 *     MAX_RESTART_ATTEMPTS.
 *   - Exposes reactive `connectionStatus` for UI indicators.
 *
 * States: 'checking' → 'connected' | 'reconnecting' | 'disconnected' | 'failed'
 * 'failed' is terminal for this round: the restart budget is spent, so nothing is
 * being retried in the background any more and the UI must offer a manual retry
 * instead of describing an action that no longer runs.
 *
 * ── Why this file was rewritten (2026-11-26) ───────────────────────────────
 * Five defects, each of which made the monitor either silent or dishonest:
 *
 *  1. **It never unwrapped the envelope.** It read `res.data.state`, but the
 *     route answers `{ success, data:{ state } }` — so `daemonState` was always
 *     null and a *successful* restart was reported as "已断开". The repo's SSOT
 *     for this is `@/api/unwrap` (see api/unwrap.wiring.test.js); this composable
 *     was not in its CONSUMERS list, which is why nothing caught it.
 *  2. **HTTP 200 + `success:false` counted as success.** `routes/daemon.js`
 *     answers 200 with `success:false` when the daemon could not be started, so
 *     the page showed a green chip over a dead daemon.
 *  3. **'checking' could never become 'connected'.** The success branch only
 *     upgraded from 'disconnected', so a cold start with a healthy daemon left
 *     the chip stuck on 「检测中」 forever.
 *  4. **The health check did not exist.** Both timers called `_doKeepalive`;
 *     `GET /api/daemon/status` was never requested.
 *  5. **Restarts had no backoff** and every request toasted on failure (the
 *     interceptor's dedup did not cover a 30s poll), so a dead daemon produced a
 *     toast every 30 seconds.
 *
 * It is also a module-level singleton now: the heartbeat must live as long as the
 * SPA, not as long as the chat view. It used to be mounted only in AIChat.vue,
 * so navigating away stopped all heartbeats and the daemon idled out from under
 * an open page.
 */

const KEEPALIVE_INTERVAL_MS = 30_000;
const HEALTH_CHECK_INTERVAL_MS = 60_000;
const MAX_RESTART_ATTEMPTS = 3;
// 5s → 10s → 20s. Enough to ride out a spawn-in-progress without burning the
// whole budget in one tick, and short enough that the user is not left staring.
const RESTART_BACKOFF_BASE_MS = 5_000;
const RESTART_BACKOFF_CAP_MS = 60_000;

// ── Pure decision helpers (exported so the bugs above stay fixed) ───────────

/**
 * Did the probe succeed, and what state did the daemon report?
 *
 * Two things have to be right here: unwrap the `{success,data}` envelope, and
 * treat `success:false` as a failure **even on HTTP 200** — routes/daemon.js
 * answers 200 for "could not start".
 */
export function interpretProbe(res) {
  const status = Number(res?.status);
  const body = res?.data;
  const httpOk = Number.isFinite(status) ? status >= 200 && status < 300 : true;
  const declaredOk = !(body && typeof body === 'object' && body.success === false);
  const payload = unwrap(res);
  const state = payload && typeof payload === 'object' && typeof payload.state === 'string'
    ? payload.state
    : null;
  return { ok: httpOk && declaredOk, state };
}

/**
 * Exponential backoff for restart attempt N (1-based): 5s → 10s → 20s.
 * Enough to ride out a spawn-in-progress without burning the whole budget in one
 * tick, and short enough that the user is not left staring.
 */
export function restartBackoffMs(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt)) || 1);
  return Math.min(RESTART_BACKOFF_CAP_MS, RESTART_BACKOFF_BASE_MS * 2 ** (n - 1));
}

// ── Singleton state ────────────────────────────────────────────────────────

const connectionStatus = ref('checking');
const daemonState = ref(null);
const lastCheckedAt = ref(0);
const reconnectAttempts = ref(0);
// True once the restart budget is spent — the UI needs it to swap the tooltip
// from "正在尝试自动重启" to "已停止自动重试，请点此重试".
const retriesExhausted = ref(false);

let _keepaliveTimer = null;
let _healthTimer = null;
let _restartTimer = null;
let _started = false;

function _clearTimers() {
  if (_keepaliveTimer) clearInterval(_keepaliveTimer);
  if (_healthTimer) clearInterval(_healthTimer);
  if (_restartTimer) clearTimeout(_restartTimer);
  _keepaliveTimer = null;
  _healthTimer = null;
  _restartTimer = null;
}

function _markOk(state) {
  daemonState.value = state;
  lastCheckedAt.value = Date.now();
  // Unconditional. The old implementation guarded this with
  // `if (connectionStatus.value === 'disconnected')`, so on a cold start with a
  // healthy daemon the initial 'checking' could never upgrade — the chip stayed on
  // 「检测中」 and the tooltip on 「正在检测守护进程状态，请稍候」 forever.
  connectionStatus.value = 'connected';
  reconnectAttempts.value = 0;
  retriesExhausted.value = false;
}

async function _probeKeepalive() {
  try {
    // silent: a 30s poll must not toast — the interceptor dedups per message but
    // a repeating failure still produced one toast every 30 seconds.
    const res = await request.post('/api/daemon/keepalive', {}, { silent: true });
    const { ok, state } = interpretProbe(res);
    if (ok) {
      _markOk(state);
      return true;
    }
    connectionStatus.value = 'disconnected';
    return false;
  } catch {
    connectionStatus.value = 'disconnected';
    return false;
  }
}

async function _probeHealth() {
  try {
    const res = await request.get('/api/daemon/status', { silent: true });
    const { ok, state } = interpretProbe(res);
    if (ok) {
      _markOk(state);
      return true;
    }
  } catch {
    /* fall through to the shared failure path */
  }
  connectionStatus.value = 'disconnected';
  return false;
}

/**
 * Ask the host to (re)start the daemon. Backoff between attempts; the budget is
 * per round and is re-armed by retryNow() or by any later success.
 */
async function _tryRestart() {
  if (reconnectAttempts.value >= MAX_RESTART_ATTEMPTS) {
    // Budget spent: stop retrying in the background and pin the terminal state.
    // Staying on 'disconnected' would keep the copy claiming 「正在尝试自动重启」
    // while not a single further attempt is ever made.
    connectionStatus.value = 'failed';
    retriesExhausted.value = true;
    return;
  }
  reconnectAttempts.value += 1;
  connectionStatus.value = 'reconnecting';
  try {
    const res = await request.post('/api/daemon/ensure', {}, { silent: true });
    const { ok, state } = interpretProbe(res);
    if (ok) {
      _markOk(state);
      return;
    }
  } catch {
    /* stay on the failure path below */
  }
  // Still inside the budget: schedule the next attempt with backoff; at the cap,
  // fall through to the terminal state above.
  if (reconnectAttempts.value >= MAX_RESTART_ATTEMPTS) {
    connectionStatus.value = 'failed';
    retriesExhausted.value = true;
    return;
  }
  _restartTimer = setTimeout(() => {
    _restartTimer = null;
    void _tryRestart();
  }, restartBackoffMs(reconnectAttempts.value));
}

/** Shared failure path for both probes: schedule a backed-off restart. */
function _scheduleRestart() {
  if (_restartTimer) return; // a retry is already scheduled, do not stack another
  void _tryRestart();
}

/** Manual retry from the failed chip: re-arm the budget and probe once. */
export async function retryNow() {
  reconnectAttempts.value = 0;
  retriesExhausted.value = false;
  connectionStatus.value = 'checking';
  const ok = await _probeKeepalive();
  if (!ok) _scheduleRestart();
}

/** Start the heartbeat. Idempotent — safe to call from the root component. */
export function startDaemonHeartbeat() {
  if (_started) return;
  _started = true;
  void _probeKeepalive().then((ok) => {
    if (!ok) _scheduleRestart();
  });
  _keepaliveTimer = setInterval(() => {
    void _probeKeepalive().then((ok) => {
      if (!ok) _scheduleRestart();
    });
  }, KEEPALIVE_INTERVAL_MS);
  _healthTimer = setInterval(() => {
    void _probeHealth().then((ok) => {
      if (!ok) _scheduleRestart();
    });
  }, HEALTH_CHECK_INTERVAL_MS);
}

/** Stop the heartbeat (SPA teardown / tests). */
export function stopDaemonHeartbeat() {
  _started = false;
  _clearTimers();
}

/** Test seam: reset the singleton to its cold-start state. */
export function _resetDaemonHealthForTest() {
  stopDaemonHeartbeat();
  connectionStatus.value = 'checking';
  daemonState.value = null;
  lastCheckedAt.value = 0;
  reconnectAttempts.value = 0;
  retriesExhausted.value = false;
}

/**
 * Reactive view of the singleton. Kept as a composable so existing call sites
 * (`const { connectionStatus } = useDaemonHealth()`) keep working; the state is
 * shared, not per-component.
 */
export function useDaemonHealth() {
  return {
    connectionStatus,
    daemonState,
    lastCheckedAt,
    reconnectAttempts,
    retriesExhausted,
    retryNow,
  };
}

export default useDaemonHealth;
