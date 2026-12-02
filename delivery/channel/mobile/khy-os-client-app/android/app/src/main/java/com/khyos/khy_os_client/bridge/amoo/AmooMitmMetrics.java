package com.khyos.khy_os_client.bridge.amoo;

import org.json.JSONObject;

import java.util.concurrent.atomic.AtomicLong;

/** Counters only: never stores URLs, headers, bodies, tokens or certificate keys. */
public final class AmooMitmMetrics {
    private final AtomicLong connections = new AtomicLong();
    private final AtomicLong requests = new AtomicLong();
    private final AtomicLong failures = new AtomicLong();
    private final AtomicLong bytesIn = new AtomicLong();
    private final AtomicLong bytesOut = new AtomicLong();
    private final AtomicLong lastStatus = new AtomicLong();
    private final AtomicLong lastDurationMs = new AtomicLong();

    public void connectionOpened() {
        connections.incrementAndGet();
    }

    public void requestFinished(long in, long out, int status, long durationMs) {
        requests.incrementAndGet();
        bytesIn.addAndGet(Math.max(0, in));
        bytesOut.addAndGet(Math.max(0, out));
        lastStatus.set(status);
        lastDurationMs.set(Math.max(0, durationMs));
        if (status < 200 || status >= 400) failures.incrementAndGet();
    }

    public void requestFailed(long durationMs) {
        failures.incrementAndGet();
        lastStatus.set(0);
        lastDurationMs.set(Math.max(0, durationMs));
    }

    public JSONObject snapshot() {
        JSONObject out = new JSONObject();
        try {
            out.put("connections", connections.get());
            out.put("requests", requests.get());
            out.put("failures", failures.get());
            out.put("bytes_in", bytesIn.get());
            out.put("bytes_out", bytesOut.get());
            out.put("last_status", lastStatus.get());
            out.put("last_duration_ms", lastDurationMs.get());
        } catch (Exception ignored) {
        }
        return out;
    }
}
