package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.After;
import org.junit.Test;

/** F-01 fingerprint / status fields on BridgeLinkState. */
public class BridgeLinkStateFingerprintTest {
    @After
    public void tearDown() {
        BridgeLinkState.reset();
    }

    @Test
    public void updateReportsLinkAuthAndFingerprintMatch() {
        BridgeLinkState.update(true, System.currentTimeMillis(), 2L, "wss://192.168.1.9:8792", "ok", "");
        BridgeLinkState.updateFingerprint("6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a",
                "6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a", Boolean.TRUE);

        assertTrue(BridgeLinkState.alive());
        assertEquals("wss", BridgeLinkState.link());
        assertEquals("ok", BridgeLinkState.authState());
        assertEquals(Boolean.TRUE, BridgeLinkState.pinMatch());
        assertEquals("wss://192.168.1.9:8792", BridgeLinkState.endpoint());
        assertEquals(2L, BridgeLinkState.reconnectCount());
        assertEquals(
                "6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a",
                BridgeLinkState.certPinSha256());
    }

    @Test
    public void unknownPinMatchIsNullNotTrue() {
        BridgeLinkState.update(true, System.currentTimeMillis(), 0L, "wss://h:8792", "ok", "");
        assertNull(BridgeLinkState.pinMatch());
        assertFalse(BridgeLinkState.certFp().contains("6653"));
    }

    @Test
    public void resetClearsFingerprintFields() {
        BridgeLinkState.updateFingerprint("pin", "fp", Boolean.FALSE);
        BridgeLinkState.reset();
        assertEquals("", BridgeLinkState.certPinSha256());
        assertEquals("", BridgeLinkState.certFp());
        assertNull(BridgeLinkState.pinMatch());
        assertFalse(BridgeLinkState.alive());
    }
}
