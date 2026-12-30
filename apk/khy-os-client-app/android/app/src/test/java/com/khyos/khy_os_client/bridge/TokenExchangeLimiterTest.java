package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class TokenExchangeLimiterTest {
    @Test
    public void allowsFiveThenReturnsRetryDeadline() {
        TokenExchangeLimiter limiter = new TokenExchangeLimiter();
        long now = 1_000_000L;
        for (int i = 0; i < TokenExchangeLimiter.LIMIT; i++) {
            assertTrue(limiter.tryAcquire(now + i).allowed);
        }
        TokenExchangeLimiter.Decision denied = limiter.tryAcquire(now + 10);
        assertFalse(denied.allowed);
        assertTrue(denied.retryAfterMs > 0);
        assertEquals(now + TokenExchangeLimiter.WINDOW_MS, denied.retryAt);
    }

    @Test
    public void windowSlidesAndOldAttemptsExpire() {
        TokenExchangeLimiter limiter = new TokenExchangeLimiter();
        long now = 2_000_000L;
        for (int i = 0; i < TokenExchangeLimiter.LIMIT; i++) assertTrue(limiter.tryAcquire(now).allowed);
        assertFalse(limiter.tryAcquire(now + 1000).allowed);
        assertTrue(limiter.tryAcquire(now + TokenExchangeLimiter.WINDOW_MS + 1).allowed);
    }
}
