// useDaemonHealth — the two decision helpers that carried real bugs.
//
// The composable itself needs a Vue context (module-level refs + timers), so this
// file pins only the pure parts. The three bugs these cases exist for:
//   · it read `res.data.state` without unwrapping, so daemonState was always null
//     and a *successful* restart was reported as 「已断开」;
//   · HTTP 200 + `success:false` counted as success, so a dead daemon showed green;
//   · restarts had no backoff at all.
import { describe, it, expect } from 'vitest';
import { interpretProbe, restartBackoffMs } from './useDaemonHealth.js';

const ok = (data, status = 200) => ({ status, data });

describe('interpretProbe', () => {
  it('unwraps the {success,data} envelope to reach `state`', () => {
    // routes/daemon.js answers { success, data:{ state, runtime, lastCheckedAt } }.
    // The old code read res.data.state and got undefined every single time.
    const { ok: good, state } = interpretProbe(ok({ success: true, data: { state: 'running' } }));
    expect(good).toBe(true);
    expect(state).toBe('running');
  });

  it('treats HTTP 200 + success:false as a FAILURE', () => {
    // routes/daemon.js answers 200 with success:false when the daemon could not
    // be started. Counting that as success is what showed a green chip over a
    // dead daemon.
    const { ok: good, state } = interpretProbe(ok({ success: false, data: { state: 'failed' } }));
    expect(good).toBe(false);
    expect(state).toBe('failed');
  });

  it('treats a non-2xx status as a failure', () => {
    expect(interpretProbe(ok({ success: true, data: { state: 'running' } }, 503)).ok).toBe(false);
  });

  it('reports state null when the payload carries none, without throwing', () => {
    const { ok: good, state } = interpretProbe(ok({ some: 'thing' }));
    expect(good).toBe(true);
    expect(state).toBe(null);
  });

  it('survives an empty / absent body', () => {
    expect(interpretProbe({ status: 200, data: undefined }).ok).toBe(true);
    expect(interpretProbe({}).ok).toBe(true);
  });
});

describe('restartBackoffMs', () => {
  it('backs off exponentially from the first attempt', () => {
    expect(restartBackoffMs(1)).toBe(5000);
    expect(restartBackoffMs(2)).toBe(10000);
    expect(restartBackoffMs(3)).toBe(20000);
  });

  it('caps the delay so a long outage does not park the retry forever', () => {
    expect(restartBackoffMs(50)).toBe(60000);
  });

  it('clamps nonsense input to the base delay', () => {
    expect(restartBackoffMs(0)).toBe(5000);
    expect(restartBackoffMs(-3)).toBe(5000);
    expect(restartBackoffMs(NaN)).toBe(5000);
    expect(restartBackoffMs(undefined)).toBe(5000);
  });
});
