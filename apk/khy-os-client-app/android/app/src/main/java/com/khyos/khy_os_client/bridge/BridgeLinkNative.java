package com.khyos.khy_os_client.bridge;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import androidx.core.app.NotificationCompat;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Native half of the outbound-link configuration and restricted enrollment
 * signing, shared by {@link com.khyos.khy_os_client.MainActivity} (UI engine)
 * and the background engine's {@code DeviceChannelRegistrar}.
 *
 * <p>Target precedence: App-private SharedPreferences first, then the legacy
 * PC-written {@code link_target.txt}. The SharedPreferences key is written on
 * every UI pairing action (including clearing it to an empty string) so a
 * stale file cannot keep an old endpoint alive after the user re-pairs.
 */
public final class BridgeLinkNative {
    private static final String PREFS = "khy_bridge_link";
    private static final String KEY_ENDPOINT = "bridge_link_endpoint";
    private static final String KEY_TICKET = "bridge_link_ticket";
    private static final String KEY_CERT_FP = "bridge_link_cert_fp";
    private static final String KEY_SOURCE = "bridge_link_source";
    private static final String KEY_RELAY_URL = "bridge_link_relay_url";
    private static final String KEY_RELAY_ROOM = "bridge_link_relay_room";
    private static final String KEY_RELAY_PEER = "bridge_link_relay_peer";
    private static final String KEY_RELAY_CERT_FP = "bridge_link_relay_cert_fp";

    private static final String LEGACY_TARGET_FILE = "link_target.txt";
    private static final int MAX_TICKET_CHARS = 4096;
    private static final String REMOTE_EVENT_CHANNEL_ID = "khy_bridge_remote_event";

    /**
     * Enrollment tickets are one-time high-entropy tokens: 32–64 URL-safe
     * characters (hex SHA-style tickets and the PC's 32-char base64url
     * `randomBytes(24)` both fit). Arbitrary text, whitespace and short
     * guesses must never be signed.
     */
    private static final Pattern ENROLL_TICKET = Pattern.compile("^[A-Za-z0-9_-]{32,64}$");
    private static final Pattern RELAY_ROOM = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$");
    private static final Pattern RELAY_DEVICE_ID = Pattern.compile("^[A-Fa-f0-9]{16}$");
    private static final Pattern SHA256_HEX = Pattern.compile("^[A-Fa-f0-9]{64}$");

    /** Server accepts enrollment timestamps within ±5 minutes (replay window). */
    static final long ENROLL_TS_WINDOW_MS = 5L * 60L * 1000L;

    private static final Set<String> VALID_SOURCES = new HashSet<>(Arrays.asList(
            "discovery", "qr", "manual", "legacy"));

    private BridgeLinkNative() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static boolean validEndpoint(String endpoint) {
        return endpoint != null && (endpoint.startsWith("ws://") || endpoint.startsWith("wss://"));
    }

    private static String readLegacyEndpoint() {
        FileInputStream in = null;
        try {
            File f = new File(BridgeService.BRIDGE_DIR, LEGACY_TARGET_FILE);
            if (!f.isFile()) return "";
            in = new FileInputStream(f);
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int n;
            while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
            String text = new String(buf.toByteArray(), StandardCharsets.UTF_8).trim();
            String first = text.isEmpty() ? "" : text.split("\\r?\\n", 2)[0].trim();
            return validEndpoint(first) ? first : "";
        } catch (Throwable t) {
            return "";
        } finally {
            if (in != null) {
                try { in.close(); } catch (Throwable ignored) {}
            }
        }
    }

    /** Current stored ticket (empty when none). Used by status.json's pending flag. */
    public static String storedTicket(Context ctx) {
        try {
            SharedPreferences p = prefs(ctx);
            if (!p.contains(KEY_ENDPOINT)) return "";
            return p.getString(KEY_TICKET, "");
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * Configuration for BridgeLink: endpoint + ticket + fresh device signature.
     * Always returns the full map (never throws) so Dart's config poll sees a
     * stable shape.
     */
    public static Map<String, Object> config(Context ctx) {
        Map<String, Object> out = new LinkedHashMap<>();
        String endpoint = "";
        String ticket = "";
        String certFp = "";
        String source = "";
        String relayUrl = "";
        String relayRoom = "";
        String relayPeer = "";
        String relayCertFp = "";
        try {
            SharedPreferences p = prefs(ctx);
            if (p.contains(KEY_ENDPOINT)) {
                endpoint = p.getString(KEY_ENDPOINT, "");
                ticket = p.getString(KEY_TICKET, "");
                certFp = p.getString(KEY_CERT_FP, "");
                source = p.getString(KEY_SOURCE, "");
                if (source.isEmpty() && (!endpoint.isEmpty() || !p.getString(KEY_RELAY_URL, "").isEmpty())) {
                    source = "manual";
                }
            } else {
                endpoint = readLegacyEndpoint();
                if (!endpoint.isEmpty()) source = "legacy";
            }
            relayUrl = p.getString(KEY_RELAY_URL, "");
            relayRoom = p.getString(KEY_RELAY_ROOM, "");
            relayPeer = p.getString(KEY_RELAY_PEER, "");
            relayCertFp = p.getString(KEY_RELAY_CERT_FP, "");
        } catch (Throwable t) {
            endpoint = "";
            source = "";
        }
        if (!validEndpoint(endpoint)) endpoint = "";
        if (!validEndpoint(relayUrl) || relayRoom.isEmpty()
                || !RELAY_ROOM.matcher(relayRoom).matches()
                || !RELAY_DEVICE_ID.matcher(relayPeer).matches()) {
            relayUrl = "";
            relayRoom = "";
            relayPeer = "";
            relayCertFp = "";
        }
        if (relayCertFp.isEmpty()) {
            // no relay-specific pin: the Dart side falls back to the built-in pin
        } else if (!SHA256_HEX.matcher(relayCertFp).matches()) {
            relayCertFp = "";
        }
        if (endpoint.isEmpty() && relayUrl.isEmpty()) {
            ticket = "";
            certFp = "";
            source = "";
        }

        String devId = "";
        String publicKey = "";
        String sig = "";
        long ts = System.currentTimeMillis();
        try {
            DeviceIdentity.ensureKeyPair(ctx);
            devId = DeviceIdentity.deviceId();
            publicKey = DeviceIdentity.publicKeyB64(ctx);
            if (!devId.isEmpty()) sig = DeviceIdentity.signB64(ctx, devId + "|" + ts);
        } catch (Throwable ignored) {
            // identity_unavailable is reported through empty devId/publicKey/sig.
        }

        out.put("endpoint", endpoint);
        out.put("ticket", ticket);
        out.put("certFingerprint", certFp);
        out.put("source", source);
        out.put("relayUrl", relayUrl);
        out.put("relayRoom", relayRoom);
        out.put("relayPeerDeviceId", relayPeer);
        out.put("relayCertFingerprint", relayCertFp);
        // token 字段保留但恒为空：身份单轨，旧对端按「空 = 无凭据」处理。
        out.put("token", "");
        out.put("deviceId", devId);
        out.put("publicKey", publicKey);
        out.put("ts", ts);
        out.put("sig", sig);
        out.put("deviceName", Build.MODEL == null ? "" : Build.MODEL);
        out.put("platform", "android");
        out.put("heartbeatMs", 15000);
        // Doze 下 pong 会迟到：窗口给到 3 拍，超了才算断。
        out.put("pongWindowMs", 45000);
        return out;
    }

    /**
     * Save a pairing target (endpoint + optional one-time ticket + optional
     * certificate fingerprint). An empty/absent ticket clears the stored
     * ticket: enrollment success/failure both call this with an empty ticket.
     */
    public static Map<String, Object> setTarget(Context ctx, String endpoint, String ticket,
                                                String certFingerprint) {
        return setTarget(ctx, endpoint, ticket, certFingerprint, "");
    }

    /**
     * Same as {@link #setTarget(Context, String, String, String)} with a
     * provenance label (`discovery` / `qr` / `manual` / `legacy`) shown by the
     * settings screen. An empty source preserves the stored label so ticket
     * clearing (`_clearTicket`) does not erase where the target came from.
     */
    public static Map<String, Object> setTarget(Context ctx, String endpoint, String ticket,
                                                String certFingerprint, String source) {
        return setTarget(ctx, endpoint, ticket, certFingerprint, source, null, null, null, null);
    }

    /**
     * Extended target with optional F-09 relay fallback fields. Passing a
     * non-null relayUrl replaces the stored relay tuple (empty clears it);
     * null preserves it so ticket-clearing callers do not erase relay config.
     */
    public static Map<String, Object> setTarget(Context ctx, String endpoint, String ticket,
                                                String certFingerprint, String source,
                                                String relayUrl, String relayRoom,
                                                String relayPeerDeviceId, String relayCertFingerprint) {
        Map<String, Object> out = new LinkedHashMap<>();
        String ep = endpoint == null ? "" : endpoint.trim();
        String ru = relayUrl == null ? null : relayUrl.trim();
        boolean replaceRelay = ru != null;
        boolean hasRelay = replaceRelay && !ru.isEmpty();
        if (!validEndpoint(ep) && !hasRelay) {
            out.put("ok", false);
            out.put("code", "invalid_endpoint");
            out.put("message", "出向链路地址只接受 ws:// 或 wss://（需要完整主机与端口）");
            return out;
        }
        if (!validEndpoint(ep)) ep = "";
        if (hasRelay && !validEndpoint(ru)) {
            out.put("ok", false);
            out.put("code", "invalid_relay_endpoint");
            out.put("message", "中转地址只接受 ws:// 或 wss://（需要完整主机与端口）");
            return out;
        }
        String rr = relayRoom == null ? "" : relayRoom.trim();
        String rp = relayPeerDeviceId == null ? "" : relayPeerDeviceId.trim().toLowerCase(Locale.US);
        String rfp = relayCertFingerprint == null
                ? "" : relayCertFingerprint.replace(":", "").trim().toLowerCase(Locale.US);
        if (hasRelay) {
            if (!RELAY_ROOM.matcher(rr).matches()) {
                out.put("ok", false);
                out.put("code", "invalid_relay_room");
                out.put("message", "中转房间标识格式无效：需要 1-64 位字母数字及 . _ : -");
                return out;
            }
            if (!RELAY_DEVICE_ID.matcher(rp).matches()) {
                out.put("ok", false);
                out.put("code", "invalid_relay_peer");
                out.put("message", "中转对端设备标识无效：需要 16 位十六进制口令");
                return out;
            }
            if (!rfp.isEmpty() && !SHA256_HEX.matcher(rfp).matches()) {
                out.put("ok", false);
                out.put("code", "invalid_relay_cert_fp");
                out.put("message", "中转证书指纹格式无效：需要 64 位十六进制 SHA-256");
                return out;
            }
        }
        String tk = ticket == null ? "" : ticket.trim();
        if (tk.length() > MAX_TICKET_CHARS) {
            out.put("ok", false);
            out.put("code", "ticket_too_large");
            out.put("message", "配对票据超过上限（" + MAX_TICKET_CHARS + " 字符）");
            return out;
        }
        String src = source == null ? "" : source.trim().toLowerCase(Locale.US);
        if (!src.isEmpty() && !VALID_SOURCES.contains(src)) {
            out.put("ok", false);
            out.put("code", "invalid_source");
            out.put("message", "链路目标来源只能是 discovery / qr / manual / legacy");
            return out;
        }
        String fp = certFingerprint == null ? "" : certFingerprint.trim();
        try {
            SharedPreferences p = prefs(ctx);
            SharedPreferences.Editor editor = p.edit();
            editor.putString(KEY_ENDPOINT, ep)
                    .putString(KEY_TICKET, tk)
                    .putString(KEY_CERT_FP, fp);
            if (replaceRelay) {
                editor.putString(KEY_RELAY_URL, hasRelay ? ru : "")
                        .putString(KEY_RELAY_ROOM, hasRelay ? rr : "")
                        .putString(KEY_RELAY_PEER, hasRelay ? rp : "")
                        .putString(KEY_RELAY_CERT_FP, hasRelay ? rfp : "");
            }
            if (!src.isEmpty()) {
                editor.putString(KEY_SOURCE, src);
            } else if (!p.contains(KEY_SOURCE)) {
                editor.putString(KEY_SOURCE, "manual");
            }
            editor.apply();
            out.put("ok", true);
            out.put("endpoint", ep);
            out.put("relayUrl", hasRelay ? ru : (replaceRelay ? "" : p.getString(KEY_RELAY_URL, "")));
            out.put("ticketPending", !tk.isEmpty());
            out.put("source", !src.isEmpty() ? src : p.getString(KEY_SOURCE, "manual"));
            return out;
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "store_failed");
            out.put("message", "写入本机出向链路目标失败：" + t.getMessage());
            return out;
        }
    }

    /** Provenance label of the currently active target (empty when none). */
    public static String source(Context ctx) {
        try {
            SharedPreferences p = prefs(ctx);
            if (p.contains(KEY_ENDPOINT)) {
                String stored = p.getString(KEY_ENDPOINT, "");
                String relayStored = p.getString(KEY_RELAY_URL, "");
                if (!validEndpoint(stored) && !validEndpoint(relayStored)) return "";
                String src = p.getString(KEY_SOURCE, "");
                return src.isEmpty() ? "manual" : src;
            }
            return readLegacyEndpoint().isEmpty() ? "" : "legacy";
        } catch (Throwable t) {
            return "";
        }
    }

    /** Clear the stored target. Keeps the SharedPreferences key present with "" so a legacy file cannot revive it. */
    public static Map<String, Object> clearTarget(Context ctx) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            prefs(ctx).edit()
                    .putString(KEY_ENDPOINT, "")
                    .remove(KEY_TICKET)
                    .remove(KEY_CERT_FP)
                    .remove(KEY_SOURCE)
                    .remove(KEY_RELAY_URL)
                    .remove(KEY_RELAY_ROOM)
                    .remove(KEY_RELAY_PEER)
                    .remove(KEY_RELAY_CERT_FP)
                    .apply();
            out.put("ok", true);
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "store_failed");
            out.put("message", "清除出向链路目标失败：" + t.getMessage());
        }
        return out;
    }

    /**
     * Restricted enrollment signature: the only text this bridge will sign
     * for a caller-supplied input is the enroll payload for a pairing ticket.
     * Returns the envelope field set plus the signature; never throws.
     */
    public static Map<String, Object> signEnroll(Context ctx, String ticket) {
        return signEnroll(ctx, ticket, null);
    }

    /**
     * Overload used when the caller offers a timestamp (Dart normally omits it
     * and the native side reads the clock). The timestamp must stay within
     * ±5 minutes of now or the signature is refused without touching the key.
     */
    public static Map<String, Object> signEnroll(Context ctx, String ticket, Long requestedTs) {
        Map<String, Object> out = new LinkedHashMap<>();
        String tk = ticket == null ? "" : ticket.trim();
        if (tk.isEmpty()) {
            out.put("ok", false);
            out.put("code", "ticket_required");
            out.put("message", "缺少配对票据，无法生成登记签名：请重新扫描 `khy mobile app` 的配对二维码");
            return out;
        }
        if (!isValidEnrollTicket(tk)) {
            out.put("ok", false);
            out.put("code", "invalid_ticket");
            out.put("message", "配对票据格式无效：需要 32-64 位十六进制或 URL 安全字符，请重新生成配对二维码后扫描");
            return out;
        }
        long now = System.currentTimeMillis();
        long ts = resolveEnrollTs(requestedTs, now);
        if (ts <= 0) {
            out.put("ok", false);
            out.put("code", "ts_out_of_window");
            out.put("message", "登记时间戳超出允许的 ±5 分钟窗口：请同步手机与电脑时间后重新生成二维码");
            return out;
        }
        try {
            DeviceIdentity.ensureKeyPair(ctx);
            String deviceId = DeviceIdentity.deviceId();
            String publicKey = DeviceIdentity.publicKeyB64(ctx);
            if (deviceId.isEmpty() || publicKey.isEmpty()) {
                out.put("ok", false);
                out.put("code", "identity_unavailable");
                out.put("message", "设备身份材料不可用：请重新打开 App 后重试");
                return out;
            }
            String ticketHash = DeviceIdentity.sha256Hex(tk);
            String payload = DeviceIdentity.enrollSigningPayload(deviceId, ts, ticketHash);
            String sig = DeviceIdentity.signB64(ctx, payload);
            if (sig.isEmpty()) {
                out.put("ok", false);
                out.put("code", "sign_failed");
                out.put("message", "设备签名失败：请确认系统密钥库状态后重试");
                return out;
            }
            out.put("ok", true);
            out.put("deviceId", deviceId);
            out.put("publicKey", publicKey);
            out.put("ts", ts);
            out.put("sig", sig);
            out.put("payload", payload);
            out.put("platform", "android");
            out.put("deviceName", Build.MODEL == null ? "" : Build.MODEL);
            return out;
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "sign_failed");
            out.put("message", "设备签名失败：" + t.getMessage());
            return out;
        }
    }

    /**
     * Relay auth signature: signs `deviceId|ts` with the same device key used
     * for device-link auth. The timestamp window matches the relay server's
     * anti-replay check (±5 minutes); no ticket or arbitrary text is accepted.
     */
    public static Map<String, Object> signRelayAuth(Context ctx, Long requestedTs) {
        Map<String, Object> out = new LinkedHashMap<>();
        long now = System.currentTimeMillis();
        long ts = resolveEnrollTs(requestedTs, now);
        if (ts <= 0) {
            out.put("ok", false);
            out.put("code", "ts_out_of_window");
            out.put("message", "中转鉴权时间戳超出允许的 ±5 分钟窗口：请同步手机与电脑时间后重试");
            return out;
        }
        try {
            DeviceIdentity.ensureKeyPair(ctx);
            String deviceId = DeviceIdentity.deviceId();
            String publicKey = DeviceIdentity.publicKeyB64(ctx);
            if (deviceId.isEmpty() || publicKey.isEmpty()) {
                out.put("ok", false);
                out.put("code", "identity_unavailable");
                out.put("message", "设备身份材料不可用：请重新打开 App 后重试");
                return out;
            }
            String payload = deviceId + "|" + ts;
            String sig = DeviceIdentity.signB64(ctx, payload);
            if (sig.isEmpty()) {
                out.put("ok", false);
                out.put("code", "sign_failed");
                out.put("message", "设备签名失败：请确认系统密钥库状态后重试");
                return out;
            }
            out.put("ok", true);
            out.put("deviceId", deviceId);
            out.put("publicKey", publicKey);
            out.put("ts", ts);
            out.put("sig", sig);
            out.put("payload", payload);
            out.put("platform", "android");
            out.put("deviceName", Build.MODEL == null ? "" : Build.MODEL);
            return out;
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "sign_failed");
            out.put("message", "设备签名失败：" + t.getMessage());
            return out;
        }
    }

    /** Pure shape check for one-time enrollment tickets. */
    public static boolean isValidEnrollTicket(String ticket) {
        if (ticket == null) return false;
        String tk = ticket.trim();
        return ENROLL_TICKET.matcher(tk).matches();
    }

    /**
     * Pure timestamp resolver: absent -> now; present -> itself only when it
     * sits inside the ±5 minute replay window; otherwise -1 (reject).
     */
    public static long resolveEnrollTs(Long requestedTs, long nowMs) {
        if (requestedTs == null) return nowMs;
        long ts = requestedTs.longValue();
        if (ts <= 0) return -1L;
        if (Math.abs(nowMs - ts) > ENROLL_TS_WINDOW_MS) return -1L;
        return ts;
    }

    /**
     * Turn a `remote:event` payload into a local system notification. This
     * runs in the background engine too, so it must not need an Activity.
     */
    public static Map<String, Object> postRemoteEvent(Context ctx, String payloadJson) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            JSONObject payload = new JSONObject(payloadJson == null ? "{}" : payloadJson);
            String title = payload.optString("title", "");
            if (title.isEmpty()) title = payload.optString("event", "电脑任务事件");
            String body = payload.optString("body", "");
            if (body.isEmpty()) body = payload.optString("message", "");
            if (body.isEmpty()) body = payload.optString("summary", "收到电脑端事件");
            if (title.length() > 120) title = title.substring(0, 120);
            if (body.length() > 2000) body = body.substring(0, 2000);

            Context app = ctx.getApplicationContext();
            NotificationManager nm =
                    (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) {
                out.put("ok", false);
                out.put("code", "notification_unavailable");
                return out;
            }
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel channel = new NotificationChannel(
                        REMOTE_EVENT_CHANNEL_ID, "电脑任务事件", NotificationManager.IMPORTANCE_DEFAULT);
                nm.createNotificationChannel(channel);
            }
            Intent launch = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
            if (launch == null) launch = new Intent();
            launch.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int flags = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE : PendingIntent.FLAG_UPDATE_CURRENT;
            PendingIntent pi = PendingIntent.getActivity(app, 0, launch, flags);
            NotificationCompat.Builder builder = new NotificationCompat.Builder(app, REMOTE_EVENT_CHANNEL_ID)
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                    .setAutoCancel(true)
                    .setContentIntent(pi);
            int id = (int) (System.currentTimeMillis() & 0x7fffffff);
            nm.notify(id, builder.build());
            out.put("ok", true);
            out.put("id", id);
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "notify_failed");
            out.put("message", String.valueOf(t.getMessage()));
        }
        return out;
    }
}
