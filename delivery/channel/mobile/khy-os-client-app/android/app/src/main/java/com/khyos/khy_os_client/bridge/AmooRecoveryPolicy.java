package com.khyos.khy_os_client.bridge;

import java.util.Random;

/**
 * Deterministic scheduling policy for the single Amoo keepalive worker.
 * No Android, clock, network or logging dependencies: timestamps are injected.
 */
public final class AmooRecoveryPolicy {
    public enum State { DISABLED, STARTING, LISTENER_ONLY, BACKOFF, HEALTHY, DEGRADED }

    public interface Clock { long nowMs(); }
    public interface Jitter { double unit(); }

    private static final long[] BACKOFF_SECONDS = {1, 2, 4, 8, 15, 30, 60, 120, 300};
    private final Clock clock;
    private final Jitter jitter;
    private boolean enabled = true;
    private State state = State.STARTING;
    private boolean listenerHealthy;
    private boolean backendHealthy;
    private boolean inFlight;
    private long generation;
    private long flightGeneration = -1;
    private long nextRetryAtMs;
    private int consecutiveFailures;
    private int backoffIndex;
    private String errorCode = "";

    public AmooRecoveryPolicy() {
        this(new Clock() { @Override public long nowMs() { return System.currentTimeMillis(); } },
                new Random()::nextDouble);
    }

    public AmooRecoveryPolicy(Clock clock, Jitter jitter) {
        if (clock == null || jitter == null) throw new IllegalArgumentException("clock_and_jitter_required");
        this.clock = clock;
        this.jitter = jitter;
    }

    public synchronized boolean isEnabled() { return enabled; }

    public synchronized void setEnabled(boolean value) {
        if (enabled == value) return;
        enabled = value;
        consecutiveFailures = 0;
        backoffIndex = 0;
        errorCode = "";
        if (!value) {
            // An already-running probe may finish, but its result is invalidated.
            generation++;
            nextRetryAtMs = 0;
            state = State.DISABLED;
        } else {
            generation++;
            nextRetryAtMs = 0;
            state = State.STARTING;
        }
    }

    /** Network changes invalidate an in-flight result without permitting overlap. */
    public synchronized long invalidateNetwork() {
        generation++;
        nextRetryAtMs = 0;
        listenerHealthy = false;
        backendHealthy = false;
        if (enabled) state = inFlight ? State.STARTING : State.BACKOFF;
        if (inFlight) errorCode = "network_changed";
        return generation;
    }

    public synchronized long networkGeneration() { return generation; }

    /** True only when this worker may start a probe/recovery now. */
    public synchronized boolean tryStart(long nowMs) {
        if (!enabled || inFlight || nowMs < nextRetryAtMs) return false;
        inFlight = true;
        flightGeneration = generation;
        state = State.STARTING;
        errorCode = "";
        return true;
    }

    public synchronized boolean isCurrentFlight(long flight) {
        return inFlight && flight == generation && flight == flightGeneration;
    }

    /** Completes a flight; stale completions cannot publish health or failures. */
    public synchronized boolean finish(long flight, long nowMs, boolean listenerOk,
                                       boolean backendOk, String safeErrorCode) {
        if (!inFlight || flight != flightGeneration) return false;
        inFlight = false;
        flightGeneration = -1;
        if (!enabled || flight != generation) {
            state = enabled ? State.STARTING : State.DISABLED;
            nextRetryAtMs = enabled ? 0 : 0;
            return false;
        }
        listenerHealthy = listenerOk;
        backendHealthy = backendOk;
        if (listenerOk && backendOk) {
            state = State.HEALTHY;
            consecutiveFailures = 0;
            backoffIndex = 0;
            nextRetryAtMs = nowMs + 30_000L;
            errorCode = "";
        } else {
            consecutiveFailures++;
            state = listenerOk ? State.LISTENER_ONLY : State.BACKOFF;
            long base = BACKOFF_SECONDS[Math.min(backoffIndex, BACKOFF_SECONDS.length - 1)] * 1000L;
            backoffIndex = Math.min(backoffIndex + 1, BACKOFF_SECONDS.length - 1);
            nextRetryAtMs = nowMs + Math.round(base * (0.5 + 0.5 * unitJitter()));
            errorCode = safeErrorCode == null ? "probe_failed" : safeErrorCode;
        }
        return true;
    }

    /** Listener accepted requests but backend failed: never restart the listener. */
    public synchronized void listenerStarted(long nowMs) {
        if (!enabled) return;
        listenerHealthy = true;
        if (!inFlight && !backendHealthy && state != State.HEALTHY) state = State.LISTENER_ONLY;
        if (inFlight && !backendHealthy) nextRetryAtMs = nowMs;
    }

    private double unitJitter() {
        double value = jitter.unit();
        if (Double.isNaN(value)) return 0;
        return Math.max(0, Math.min(1, value));
    }

    public synchronized State state() { return state; }
    public synchronized boolean listenerHealthy() { return listenerHealthy; }
    public synchronized boolean backendHealthy() { return backendHealthy; }
    public synchronized boolean inFlight() { return inFlight; }
    public synchronized long nextRetryAtMs() { return nextRetryAtMs; }
    public synchronized int consecutiveFailures() { return consecutiveFailures; }
    public synchronized String errorCode() { return errorCode; }

    public static long[] backoffSeconds() { return BACKOFF_SECONDS.clone(); }
}
