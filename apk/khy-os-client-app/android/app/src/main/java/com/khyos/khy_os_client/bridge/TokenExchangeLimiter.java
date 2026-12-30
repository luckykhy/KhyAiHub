package com.khyos.khy_os_client.bridge;

import java.util.ArrayDeque;

/** Process-local rolling-window limiter for token-to-certificate exchanges. */
public final class TokenExchangeLimiter {
    public static final long LIMIT = 5L;
    public static final long WINDOW_MS = 60_000L;
    private static final TokenExchangeLimiter INSTANCE = new TokenExchangeLimiter();

    private final Object lock = new Object();
    private final ArrayDeque<Long> attempts = new ArrayDeque<Long>();

    TokenExchangeLimiter() {}

    public static TokenExchangeLimiter getInstance() {
        return INSTANCE;
    }

    public static final class Decision {
        public final boolean allowed;
        public final long retryAfterMs;
        public final long retryAt;

        Decision(boolean allowed, long retryAfterMs, long retryAt) {
            this.allowed = allowed;
            this.retryAfterMs = retryAfterMs;
            this.retryAt = retryAt;
        }
    }

    public Decision tryAcquire(long now) {
        synchronized (lock) {
            long cutoff = now - WINDOW_MS;
            while (!attempts.isEmpty() && attempts.peekFirst() <= cutoff) attempts.removeFirst();
            if (attempts.size() >= LIMIT) {
                long retryAt = attempts.peekFirst() + WINDOW_MS;
                return new Decision(false, Math.max(1L, retryAt - now), retryAt);
            }
            attempts.addLast(now);
            return new Decision(true, 0L, 0L);
        }
    }
}
