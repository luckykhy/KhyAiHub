package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.Locale;

public class PcRemoteWebViewPolicyTest {
    private static final String ORIGIN = "https://192.168.1.9:9417";

    @Test
    public void pageUrlRequiresExactOriginAndRPath() {
        assertTrue(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://192.168.1.9:9417/r#p=ABCD1234", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://192.168.1.10:9417/r#p=ABCD1234", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://192.168.1.9:9418/r#p=ABCD1234", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "http://192.168.1.9:9417/r#p=ABCD1234", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "http://192.168.1.9:9413/r#p=ABCD1234", "http://192.168.1.9:9413"));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://khy.example.com:9417/r", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://192.168.1.9:9417/admin", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://192.168.1.9:9417/r?token=leak", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://user@192.168.1.9:9417/r", ORIGIN));
    }

    @Test
    public void navigationIsLimitedToTheSamePageOrigin() {
        assertTrue(PcRemoteWebViewPolicy.isAllowedNavigation(
                "https://192.168.1.9:9417/r", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedNavigation(
                "https://192.168.1.9:9417/other", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedNavigation(
                "https://192.168.1.10:9417/r", ORIGIN));
    }

    @Test
    public void requestsAllowOnlySameOriginControlPaths() {
        assertTrue(PcRemoteWebViewPolicy.isAllowedRequest(
                "https://192.168.1.9:9417/r", ORIGIN));
        assertTrue(PcRemoteWebViewPolicy.isAllowedRequest(
                "https://192.168.1.9:9417/r/health", ORIGIN));
        assertTrue(PcRemoteWebViewPolicy.isAllowedRequest(
                "https://192.168.1.9:9417/r/ws", ORIGIN));
        assertTrue(PcRemoteWebViewPolicy.isAllowedRequest(
                "wss://192.168.1.9:9417/r/ws", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedRequest(
                "wss://192.168.1.10:9417/r/ws", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedRequest(
                "https://192.168.1.9:9417/other", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedRequest(
                "ws://192.168.1.9:9417/r/ws", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedRequest(
                "http://192.168.1.9:9417/r", ORIGIN));
        assertFalse(PcRemoteWebViewPolicy.isAllowedRequest(
                "http://192.168.1.9:9417/r", "http://192.168.1.9:9417"));
    }

    @Test
    public void crossOriginBridgeCallsCannotReadOrStoreTokens() {
        String token = "valid-token-123";
        String samePage = "https://192.168.1.9:9417/r#p=ABCD1234";
        String otherHost = "https://192.168.1.10:9417/r#p=ABCD1234";
        String otherPort = "https://192.168.1.9:9418/r#p=ABCD1234";

        assertEquals(token, PcRemoteWebViewPolicy.tokenForBridgeCall(samePage, ORIGIN, token));
        assertEquals("", PcRemoteWebViewPolicy.tokenForBridgeCall(otherHost, ORIGIN, token));
        assertEquals("", PcRemoteWebViewPolicy.tokenForBridgeCall(otherPort, ORIGIN, token));
        assertEquals("", PcRemoteWebViewPolicy.tokenForBridgeCall(
                "https://192.168.1.9:9417/admin", ORIGIN, token));

        assertTrue(PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                samePage, ORIGIN, token, "operator"));
        assertTrue(PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                samePage, ORIGIN, token, "viewer"));
        assertFalse(PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                otherHost, ORIGIN, token, "operator"));
        assertFalse(PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                otherPort, ORIGIN, token, "operator"));
        assertFalse(PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                samePage, ORIGIN, "", "operator"));
        assertFalse(PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                samePage, ORIGIN, token, "admin"));
        assertFalse(PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                samePage, ORIGIN, "bad token", "operator"));
    }

    @Test
    public void originNormalizationMatchesBrowserSemantics() {
        assertEquals("https://192.168.1.9:9417",
                PcRemoteWebViewPolicy.normalizeOrigin("https://192.168.1.9:9417/r#p=ABCD"));
        assertEquals("",
                PcRemoteWebViewPolicy.normalizeOrigin("HTTP://192.168.1.9:80/r"));
        assertEquals("",
                PcRemoteWebViewPolicy.normalizeOrigin("http://192.168.1.9:9413/r#p=ABCD"));
        assertEquals("https://192.168.1.9",
                PcRemoteWebViewPolicy.normalizeOrigin("https://192.168.1.9:443/r"));
        assertEquals("", PcRemoteWebViewPolicy.normalizeOrigin("file:///tmp/r"));
        assertEquals("", PcRemoteWebViewPolicy.normalizeOrigin("https://user@192.168.1.9:9417/r"));
        assertTrue(PcRemoteWebViewPolicy.isAllowedPageUrl(
                "https://192.168.1.9/r", "https://192.168.1.9:443"));
    }

    @Test
    public void sslPinIsFailClosedAndMatchesSha256Der() throws Exception {
        byte[] der = "pc-remote-test-der".getBytes(StandardCharsets.UTF_8);
        String fp = PcRemoteWebViewPolicy.fingerprintDer(der);
        assertEquals(64, fp.length());
        assertTrue(fp.matches("^[0-9a-f]{64}$"));

        assertTrue(PcRemoteWebViewPolicy.sslPinMatches(der, fp));
        String colonUpper = fp.toUpperCase(Locale.US)
                .replaceAll("(.{2})(?=.)", "$1:");
        assertTrue(PcRemoteWebViewPolicy.sslPinMatches(der, colonUpper));
        assertFalse(PcRemoteWebViewPolicy.sslPinMatches(der, "00" + "0".repeat(62)));
        assertFalse(PcRemoteWebViewPolicy.sslPinMatches(der, ""));
        assertFalse(PcRemoteWebViewPolicy.sslPinMatches(der, "not-a-pin"));
        assertFalse(PcRemoteWebViewPolicy.sslPinMatches(null, fp));
        assertFalse(PcRemoteWebViewPolicy.sslPinMatches(new byte[0], fp));
        assertFalse(PcRemoteWebViewPolicy.sslPinMatches(der, fp + "00"));
    }

    @Test
    public void expiredStatesRequireRescan() {
        assertTrue(PcRemoteWebViewPolicy.isExpiredState("expired", ""));
        assertTrue(PcRemoteWebViewPolicy.isExpiredState("", "SESSION_EXPIRED"));
        assertTrue(PcRemoteWebViewPolicy.isExpiredState("active", "SESSION_NOT_FOUND"));
        assertTrue(PcRemoteWebViewPolicy.isExpiredState("active", "NOT_FOUND"));
        assertTrue(PcRemoteWebViewPolicy.isExpiredState("active", "UNAUTHORIZED"));
        assertFalse(PcRemoteWebViewPolicy.isExpiredState("active", ""));
        assertFalse(PcRemoteWebViewPolicy.isExpiredState("active", "FORBIDDEN"));
    }

    @Test
    public void statePayloadAndRoleValidation() {
        assertTrue(PcRemoteWebViewPolicy.isValidStatePayload("{\"state\":\"active\"}"));
        assertFalse(PcRemoteWebViewPolicy.isValidStatePayload(null));
        assertFalse(PcRemoteWebViewPolicy.isValidStatePayload(""));
        assertFalse(PcRemoteWebViewPolicy.isValidStatePayload("x".repeat(4097)));
        assertTrue(PcRemoteWebViewPolicy.isValidRole("operator"));
        assertTrue(PcRemoteWebViewPolicy.isValidRole("viewer"));
        assertFalse(PcRemoteWebViewPolicy.isValidRole("operator "));
        assertFalse(PcRemoteWebViewPolicy.isValidRole(null));
    }
}
