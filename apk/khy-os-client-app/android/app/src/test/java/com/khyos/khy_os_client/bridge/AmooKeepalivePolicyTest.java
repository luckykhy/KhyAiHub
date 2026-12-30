package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.*;

import org.junit.Test;

import java.util.concurrent.atomic.AtomicLong;

public class AmooKeepalivePolicyTest {
    private static class Fixture {
        final AtomicLong now = new AtomicLong(1000);
        final double[] random = {0};
        final AmooRecoveryPolicy policy = new AmooRecoveryPolicy(
                new AmooRecoveryPolicy.Clock() { @Override public long nowMs() { return now.get(); } },
                new AmooRecoveryPolicy.Jitter() { @Override public double unit() { return random[0]; } });
    }

    @Test public void healthyProbeSchedulesThirtySecondInterval() {
        Fixture f = new Fixture();
        assertTrue(f.policy.tryStart(1000));
        assertTrue(f.policy.finish(0, 1000, true, true, ""));
        assertEquals(AmooRecoveryPolicy.State.HEALTHY, f.policy.state());
        assertEquals(31_000, f.policy.nextRetryAtMs());
        assertFalse(f.policy.tryStart(30_999));
        assertTrue(f.policy.tryStart(31_000));
    }

    @Test public void backoffAndJitterAreDeterministicAndCapped() {
        long[] expected = {1, 2, 4, 8, 15, 30, 60, 120, 300};
        assertArrayEquals(expected, AmooRecoveryPolicy.backoffSeconds());
        for (int i = 0; i < expected.length; i++) {
            Fixture low = new Fixture();
            Fixture high = new Fixture();
            high.random[0] = 1;
            for (int n = 0; n <= i; n++) {
                low.now.set(low.policy.nextRetryAtMs());
                high.now.set(high.policy.nextRetryAtMs());
                assertTrue(low.policy.tryStart(low.now.get()));
                low.policy.finish(low.policy.networkGeneration(), low.now.get(), false, false, "listener_start_failed");
                assertTrue(high.policy.tryStart(high.now.get()));
                high.policy.finish(high.policy.networkGeneration(), high.now.get(), false, false, "listener_start_failed");
            }
            assertEquals(expected[i] * 500, low.policy.nextRetryAtMs() - low.now.get());
            assertEquals(expected[i] * 1000, high.policy.nextRetryAtMs() - high.now.get());
            assertEquals(AmooRecoveryPolicy.State.BACKOFF, low.policy.state());
            assertEquals(i + 1, low.policy.consecutiveFailures());
        }
    }

    @Test public void onlyOneFlightMayRun() {
        Fixture f = new Fixture();
        assertTrue(f.policy.tryStart(1000));
        assertFalse(f.policy.tryStart(1001));
        f.policy.invalidateNetwork();
        assertFalse(f.policy.tryStart(1002));
        assertFalse(f.policy.finish(0, 1003, true, true, ""));
        assertTrue(f.policy.tryStart(1003));
        assertEquals(1, f.policy.networkGeneration());
        assertTrue(f.policy.finish(1, 1004, true, true, ""));
        assertEquals(AmooRecoveryPolicy.State.HEALTHY, f.policy.state());
    }

    @Test public void networkGenerationInvalidatesStaleHealth() {
        Fixture f = new Fixture();
        assertTrue(f.policy.tryStart(1000));
        long old = f.policy.networkGeneration();
        f.policy.invalidateNetwork();
        assertFalse(f.policy.finish(old, 1001, true, true, ""));
        assertFalse(f.policy.listenerHealthy());
        assertFalse(f.policy.backendHealthy());
        assertTrue(f.policy.tryStart(1002));
        assertTrue(f.policy.finish(f.policy.networkGeneration(), 1003, true, true, ""));
        assertEquals(0, f.policy.consecutiveFailures());
    }

    @Test public void listenerAndBackendHealthStaySeparate() {
        Fixture f = new Fixture();
        assertTrue(f.policy.tryStart(1000));
        f.policy.listenerStarted(1100);
        f.policy.finish(0, 1200, true, false, "backend_probe_failed");
        assertTrue(f.policy.listenerHealthy());
        assertFalse(f.policy.backendHealthy());
        assertEquals(AmooRecoveryPolicy.State.LISTENER_ONLY, f.policy.state());
        assertTrue(f.policy.tryStart(f.policy.nextRetryAtMs()));
        f.policy.finish(f.policy.networkGeneration(), f.policy.nextRetryAtMs(), true, true, "");
        assertEquals(AmooRecoveryPolicy.State.HEALTHY, f.policy.state());
        assertTrue(f.policy.tryStart(f.policy.nextRetryAtMs()));
        f.policy.finish(f.policy.networkGeneration(), f.policy.nextRetryAtMs(), false, true, "listener_probe_failed");
        assertEquals(AmooRecoveryPolicy.State.BACKOFF, f.policy.state());
        assertFalse(f.policy.listenerHealthy());
        assertTrue(f.policy.backendHealthy());
    }

    @Test public void disabledStateRejectsWorkAndStaleCompletion() {
        Fixture f = new Fixture();
        assertTrue(f.policy.tryStart(1000));
        f.policy.setEnabled(false);
        assertEquals(AmooRecoveryPolicy.State.DISABLED, f.policy.state());
        assertFalse(f.policy.tryStart(1001));
        assertFalse(f.policy.finish(0, 1002, true, true, ""));
        assertFalse(f.policy.listenerHealthy());
        f.policy.setEnabled(true);
        assertTrue(f.policy.tryStart(1003));
    }

    @Test public void startFailureDoesNotClaimListenerHealth() {
        Fixture f = new Fixture();
        assertTrue(f.policy.tryStart(1000));
        assertTrue(f.policy.finish(0, 1001, false, false, "listener_start_failed"));
        assertEquals("listener_start_failed", f.policy.errorCode());
        assertEquals(AmooRecoveryPolicy.State.BACKOFF, f.policy.state());
        assertEquals(1501, f.policy.nextRetryAtMs());
    }
}
