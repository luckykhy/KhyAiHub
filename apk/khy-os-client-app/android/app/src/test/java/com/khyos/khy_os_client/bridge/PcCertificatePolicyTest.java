package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

public class PcCertificatePolicyTest {
    @Test
    public void v2CanonicalIncludesSerialAndValidity() {
        assertEquals("2|dev|key|serial|100|200",
                PcCertificatePolicy.canonicalV2("dev", "key", "serial", 100L, 200L));
    }

    @Test
    public void legacySerialIsStableAndSignatureBound() {
        String a = PcCertificatePolicy.legacySerial("sig-a");
        assertEquals(a, PcCertificatePolicy.legacySerial("sig-a"));
        assertNotEquals(a, PcCertificatePolicy.legacySerial("sig-b"));
        assertTrue(a.matches("^[0-9a-f]{64}$"));
    }

    @Test
    public void newSerialIsRandomAndWellFormed() {
        SecureRandom random = new SecureRandom();
        String a = PcCertificatePolicy.newSerial(random);
        String b = PcCertificatePolicy.newSerial(random);
        assertNotEquals(a, b);
        assertTrue(PcCertificatePolicy.validSerial(a));
        assertTrue(PcCertificatePolicy.validSerial(b));
        assertFalse(PcCertificatePolicy.validSerial("xyz"));
        assertFalse(PcCertificatePolicy.validSerial("A".repeat(32)));
    }

    @Test
    public void overlapNeverExtendsPastOldExpiry() {
        assertEquals(1_000L + PcCertificatePolicy.OVERLAP_MS,
                PcCertificatePolicy.overlapUntil(9_999_999L, 1_000L));
        assertEquals(5_000L, PcCertificatePolicy.overlapUntil(5_000L, 1_000L));
    }

    @Test
    public void fingerprintDerMatchesSha256() throws Exception {
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                PcCertificatePolicy.fingerprintDer("abc".getBytes(StandardCharsets.UTF_8)));
    }
}
