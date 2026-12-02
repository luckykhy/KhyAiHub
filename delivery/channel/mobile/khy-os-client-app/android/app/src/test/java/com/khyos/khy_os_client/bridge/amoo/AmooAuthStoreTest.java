package com.khyos.khy_os_client.bridge.amoo;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class AmooAuthStoreTest {
    @Test
    public void bearerPrefixIsAcceptedWithoutChangingRawToken() {
        assertEquals("abc123", AmooAuthStore.stripBearer("Bearer abc123"));
        assertEquals("abc123", AmooAuthStore.stripBearer("bearer abc123"));
        assertEquals("abc123", AmooAuthStore.stripBearer(" abc123 "));
        assertEquals("", AmooAuthStore.stripBearer(null));
    }

    @Test
    public void tokenComparisonIsExactAndNullSafe() {
        assertTrue(AmooAuthStore.constantTimeEquals("abc123", "abc123"));
        assertFalse(AmooAuthStore.constantTimeEquals("abc123", "abc124"));
        assertFalse(AmooAuthStore.constantTimeEquals("abc123", null));
        assertFalse(AmooAuthStore.constantTimeEquals(null, "abc123"));
    }

    @Test
    public void fingerprintIsStableBoundedAndNotTheToken() {
        String token = "sk-amoo-local-test-only";
        String fingerprint = AmooAuthStore.fingerprint(token);
        assertEquals(32, fingerprint.length());
        assertTrue(fingerprint.matches("^[0-9a-f]{32}$"));
        assertEquals(fingerprint, AmooAuthStore.fingerprint(token));
        assertFalse(fingerprint.contains(token));
        assertNull(AmooAuthStore.fingerprint(null));
        assertEquals("", AmooAuthStore.fingerprint(""));
    }
}
