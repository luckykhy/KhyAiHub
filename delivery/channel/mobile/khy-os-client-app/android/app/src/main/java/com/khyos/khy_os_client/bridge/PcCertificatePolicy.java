package com.khyos.khy_os_client.bridge;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;

/** PC 证书的纯判定：规范串、serial、指纹、重叠与滚动频控。 */
public final class PcCertificatePolicy {
    public static final int CERT_VERSION_V2 = 2;
    public static final long RENEW_LIMIT = 5L;
    public static final long RENEW_WINDOW_MS = 24L * 60L * 60L * 1000L;
    public static final long OVERLAP_MS = 10L * 60L * 1000L;

    private PcCertificatePolicy() {}

    public static String canonicalV2(String deviceId, String pcKey, String serial,
                                     long notBefore, long notAfter) {
        return CERT_VERSION_V2 + "|" + deviceId + "|" + pcKey + "|" + serial
                + "|" + notBefore + "|" + notAfter;
    }

    /** v1 没有 serial；用旧签名派生稳定 legacy serial，PC 与设备必须同算法。 */
    public static String legacySerial(String sig) {
        return sha256Hex("legacy-v1|" + (sig == null ? "" : sig));
    }

    public static String newSerial(SecureRandom random) {
        byte[] raw = new byte[16];
        random.nextBytes(raw);
        StringBuilder sb = new StringBuilder(raw.length * 2);
        for (byte b : raw) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    public static boolean validSerial(String serial) {
        if (serial == null || serial.length() < 32 || serial.length() > 64) return false;
        for (int i = 0; i < serial.length(); i++) {
            char c = serial.charAt(i);
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
        return true;
    }

    public static String fingerprintDer(byte[] der) throws Exception {
        return sha256Hex(MessageDigest.getInstance("SHA-256").digest(der));
    }

    public static String fingerprintText(String text) throws Exception {
        return sha256Hex(MessageDigest.getInstance("SHA-256")
                .digest((text == null ? "" : text).getBytes(StandardCharsets.UTF_8)));
    }

    public static long overlapUntil(long oldNotAfter, long renewedAt) {
        return Math.min(oldNotAfter, renewedAt + OVERLAP_MS);
    }

    public static String sha256Hex(byte[] raw) {
        StringBuilder sb = new StringBuilder(raw.length * 2);
        for (byte b : raw) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    public static String sha256Hex(String text) {
        try { return fingerprintText(text); }
        catch (Throwable t) { return ""; }
    }
}
