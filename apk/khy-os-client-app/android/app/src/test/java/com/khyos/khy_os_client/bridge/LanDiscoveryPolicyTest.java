package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

import java.net.InetAddress;

/**
 * Pure JVM checks for the F-02 LAN discovery filters and the restricted
 * enrollment signer inputs. No Context / socket is touched.
 */
public class LanDiscoveryPolicyTest {
    @Test
    public void rejectsTokenAndTicketKeysAtAnyDepth() throws Exception {
        assertFalse(LanDiscovery.containsSensitiveKey(new JSONObject("{\"protocol\":1}")));
        assertTrue(LanDiscovery.containsSensitiveKey(new JSONObject("{\"token\":\"x\"}")));
        assertTrue(LanDiscovery.containsSensitiveKey(new JSONObject("{\"deviceLink\":{\"token\":\"x\"}}")));
        assertTrue(LanDiscovery.containsSensitiveKey(new JSONObject("{\"enrollTicket\":\"abc\"}")));
        assertTrue(LanDiscovery.containsSensitiveKey(new JSONObject("{\"nested\":[{\"access_token\":\"x\"}]}")));
    }

    @Test
    public void onlyPrivateLanAddressesAndHostsPass() throws Exception {
        assertTrue(LanDiscovery.isPrivateAddress(InetAddress.getByName("192.168.1.9")));
        assertTrue(LanDiscovery.isPrivateAddress(InetAddress.getByName("10.0.0.5")));
        assertTrue(LanDiscovery.isPrivateAddress(InetAddress.getByName("172.16.0.1")));
        assertTrue(LanDiscovery.isPrivateAddress(InetAddress.getByName("172.31.255.254")));
        assertFalse(LanDiscovery.isPrivateAddress(InetAddress.getByName("172.32.0.1")));
        assertFalse(LanDiscovery.isPrivateAddress(InetAddress.getByName("8.8.8.8")));
        assertFalse(LanDiscovery.isPrivateAddress(InetAddress.getByName("127.0.0.1")));

        assertTrue(LanDiscovery.isPrivateHost("192.168.1.9"));
        assertTrue(LanDiscovery.isPrivateHost("pc.local"));
        assertTrue(LanDiscovery.isPrivateHost("my-pc"));
        assertFalse(LanDiscovery.isPrivateHost("8.8.8.8"));
        assertFalse(LanDiscovery.isPrivateHost("pc.example.com"));
        assertFalse(LanDiscovery.isPrivateHost("127.0.0.1"));
        assertFalse(LanDiscovery.isPrivateHost("localhost"));
    }

    @Test
    public void enrollTicketShapeMatchesRestrictedSigner() {
        String hex32 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        String hex48 = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
        String hex64 = hex32 + hex32;
        assertTrue(BridgeLinkNative.isValidEnrollTicket(hex32));
        assertTrue(BridgeLinkNative.isValidEnrollTicket(hex48));
        assertTrue(BridgeLinkNative.isValidEnrollTicket(hex64));
        assertTrue(BridgeLinkNative.isValidEnrollTicket("AbCdEfGhIjKlMnOpQrStUvWxYz012345"));
        assertFalse(BridgeLinkNative.isValidEnrollTicket("ticket-abc"));
        assertFalse(BridgeLinkNative.isValidEnrollTicket(hex32.substring(0, 31)));
        assertFalse(BridgeLinkNative.isValidEnrollTicket(hex64 + "a"));
        assertFalse(BridgeLinkNative.isValidEnrollTicket(hex32.substring(0, 31) + " "));
        assertFalse(BridgeLinkNative.isValidEnrollTicket(hex32.substring(0, 31) + "/"));
        assertFalse(BridgeLinkNative.isValidEnrollTicket(null));
    }

    @Test
    public void enrollTimestampWindowIsFiveMinutes() {
        long now = 1766500000000L;
        long window = BridgeLinkNative.ENROLL_TS_WINDOW_MS;
        assertEquals(5L * 60L * 1000L, window);
        assertEquals(now, BridgeLinkNative.resolveEnrollTs(null, now));
        assertEquals(now - window, BridgeLinkNative.resolveEnrollTs(now - window, now));
        assertEquals(now + window, BridgeLinkNative.resolveEnrollTs(now + window, now));
        assertEquals(-1L, BridgeLinkNative.resolveEnrollTs(now - window - 1, now));
        assertEquals(-1L, BridgeLinkNative.resolveEnrollTs(now + window + 1, now));
        assertEquals(-1L, BridgeLinkNative.resolveEnrollTs(0L, now));
    }
}
