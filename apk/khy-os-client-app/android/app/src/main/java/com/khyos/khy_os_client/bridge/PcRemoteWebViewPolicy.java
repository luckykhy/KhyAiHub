package com.khyos.khy_os_client.bridge;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Pure policy for the F-03 remote-control WebView.
 *
 * <p>Mirrors the Dart `pc_remote_policy.dart` rules on the native side: the
 * WebView only loads/navigates/requests the exact creation origin's `/r` paths
 * over HTTPS/WSS, the JS token bridge is callable only from that exact origin,
 * and self-signed TLS certificates are accepted only when sha256(DER) equals
 * the pinned value. Cleartext HTTP origins are rejected outright because the
 * Android network security config blocks cleartext LAN traffic. Fail-closed
 * everywhere: unknown origin, missing pin or empty DER returns false/empty
 * rather than trusting.
 */
public final class PcRemoteWebViewPolicy {
    private static final String PAGE_PATH = "/r";
    private static final Set<String> ALLOWED_REQUEST_PATHS = new HashSet<>(
            Arrays.asList("/r", "/r/ws", "/r/health"));

    private PcRemoteWebViewPolicy() {}

    private static URI parse(String raw) {
        if (raw == null) return null;
        String text = raw.trim();
        if (text.isEmpty()) return null;
        try {
            return new URI(text);
        } catch (Throwable t) {
            return null;
        }
    }

    private static String lower(String value) {
        return value == null ? "" : value.toLowerCase(Locale.US);
    }

    private static int defaultPort(String scheme) {
        if ("http".equals(scheme) || "ws".equals(scheme)) return 80;
        if ("https".equals(scheme) || "wss".equals(scheme)) return 443;
        return -1;
    }

    private static String canonicalOrigin(String scheme, String host, int port) {
        if (("http".equals(scheme) && port == 80) || ("https".equals(scheme) && port == 443)) {
            return scheme + "://" + host;
        }
        return scheme + "://" + host + ":" + port;
    }

    /** Canonical https origin for a page URL/creation origin; empty if invalid. */
    public static String normalizeOrigin(String rawUrl) {
        URI uri = parse(rawUrl);
        if (uri == null) return "";
        String scheme = lower(uri.getScheme());
        // Cleartext LAN HTTP is blocked by network_security_config; only pin-verified
        // HTTPS origins may create or navigate the remote-control WebView.
        if (!"https".equals(scheme)) return "";
        if (uri.getUserInfo() != null) return "";
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return "";
        host = host.toLowerCase(Locale.US);
        int port = uri.getPort();
        if (port == -1) port = defaultPort(scheme);
        if (port <= 0 || port > 65535) return "";
        return canonicalOrigin(scheme, host, port);
    }

    /** Canonical https origin for https/wss request URLs; empty for anything else. */
    public static String normalizeRequestOrigin(String rawUrl) {
        URI uri = parse(rawUrl);
        if (uri == null) return "";
        String scheme = lower(uri.getScheme());
        if (!"https".equals(scheme) && !"wss".equals(scheme)) return "";
        if (uri.getUserInfo() != null) return "";
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return "";
        host = host.toLowerCase(Locale.US);
        int port = uri.getPort();
        if (port == -1) port = defaultPort(scheme);
        if (port <= 0 || port > 65535) return "";
        return canonicalOrigin("https", host, port);
    }

    public static String pagePath(String rawUrl) {
        URI uri = parse(rawUrl);
        if (uri == null) return "";
        String path = uri.getPath();
        return path == null ? "" : path;
    }

    /** Main-frame navigation: same exact origin, path `/r`, no query string. */
    public static boolean isAllowedPageUrl(String url, String expectedOrigin) {
        URI uri = parse(url);
        if (uri == null) return false;
        String expected = normalizeOrigin(expectedOrigin);
        if (expected.isEmpty()) return false;
        if (!expected.equals(normalizeOrigin(url))) return false;
        String path = uri.getPath();
        if (!PAGE_PATH.equals(path == null ? "" : path)) return false;
        String query = uri.getQuery();
        return query == null || query.isEmpty();
    }

    public static boolean isAllowedNavigation(String url, String expectedOrigin) {
        return isAllowedPageUrl(url, expectedOrigin);
    }

    /**
     * Subresource / WebSocket request: exact same origin (ws(s) mapped to
     * http(s) origin) and only the page's control paths.
     */
    public static boolean isAllowedRequest(String url, String expectedOrigin) {
        URI uri = parse(url);
        if (uri == null) return false;
        String expected = normalizeOrigin(expectedOrigin);
        if (expected.isEmpty()) return false;
        if (!expected.equals(normalizeRequestOrigin(url))) return false;
        String query = uri.getQuery();
        if (query != null && !query.isEmpty()) return false;
        String path = uri.getPath();
        String scheme = lower(uri.getScheme());
        if ("ws".equals(scheme) || "wss".equals(scheme)) {
            return "/r/ws".equals(path == null ? "" : path);
        }
        return path != null && ALLOWED_REQUEST_PATHS.contains(path);
    }

    /** A JS bridge call may run only while the page is still the allowed `/r` page. */
    public static boolean isAllowedBridgeCall(String currentUrl, String expectedOrigin) {
        return isAllowedPageUrl(currentUrl, expectedOrigin);
    }

    /** Cross-origin pages always get an empty token, even if one is remembered. */
    public static String tokenForBridgeCall(String currentUrl, String expectedOrigin,
                                             String storedToken) {
        if (!isAllowedBridgeCall(currentUrl, expectedOrigin)) return "";
        if (!isValidToken(storedToken)) return "";
        return storedToken;
    }

    public static boolean canStoreTokenFromBridge(String currentUrl, String expectedOrigin,
                                                   String token, String role) {
        return isAllowedBridgeCall(currentUrl, expectedOrigin)
                && isValidToken(token)
                && isValidRole(role);
    }

    public static boolean isValidToken(String token) {
        if (token == null) return false;
        int length = token.length();
        if (length < 1 || length > 4096) return false;
        for (int i = 0; i < length; i++) {
            char c = token.charAt(i);
            if (c < 0x21 || c > 0x7e) return false;
        }
        return true;
    }

    public static boolean isValidRole(String role) {
        return "operator".equals(role) || "viewer".equals(role);
    }

    public static boolean isValidStatePayload(String payload) {
        if (payload == null) return false;
        int length = payload.length();
        return length > 0 && length <= 4096;
    }

    public static boolean isExpiredState(String state, String code) {
        String s = lower(state == null ? "" : state.trim());
        String sUpper = state == null ? "" : state.trim().toUpperCase(Locale.US);
        String c = code == null ? "" : code.trim().toUpperCase(Locale.US);
        if ("expired".equals(s) || "unauthorized".equals(s)) return true;
        if ("SESSION_EXPIRED".equals(sUpper)
                || "SESSION_NOT_FOUND".equals(sUpper)
                || "NOT_FOUND".equals(sUpper)
                || "UNAUTHORIZED".equals(sUpper)
                || "KICKED".equals(sUpper)) {
            return true;
        }
        return "SESSION_EXPIRED".equals(c)
                || "SESSION_NOT_FOUND".equals(c)
                || "NOT_FOUND".equals(c)
                || "UNAUTHORIZED".equals(c)
                || "KICKED".equals(c);
    }

    /** Normalized lowercase 64-hex pin; empty when malformed (fail-closed). */
    public static String normalizePin(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c == ':' || Character.isWhitespace(c)) continue;
            char l = Character.toLowerCase(c);
            if ((l >= '0' && l <= '9') || (l >= 'a' && l <= 'f')) {
                sb.append(l);
            } else {
                return "";
            }
        }
        String normalized = sb.toString();
        return normalized.length() == 64 ? normalized : "";
    }

    public static String fingerprintDer(byte[] der) {
        if (der == null || der.length == 0) return "";
        try {
            return sha256Hex(MessageDigest.getInstance("SHA-256").digest(der));
        } catch (Throwable t) {
            return "";
        }
    }

    /** Accept a TLS certificate only when sha256(DER) equals [pin]. */
    public static boolean sslPinMatches(byte[] der, String pin) {
        if (der == null || der.length == 0) return false;
        String expected = normalizePin(pin);
        if (expected.isEmpty()) return false;
        String actual = fingerprintDer(der);
        if (actual.isEmpty()) return false;
        return MessageDigest.isEqual(
                actual.getBytes(StandardCharsets.US_ASCII),
                expected.getBytes(StandardCharsets.US_ASCII));
    }

    private static String sha256Hex(byte[] raw) {
        StringBuilder sb = new StringBuilder(raw.length * 2);
        for (byte b : raw) {
            sb.append(String.format("%02x", b & 0xff));
        }
        return sb.toString();
    }
}
