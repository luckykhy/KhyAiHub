package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 已配对 PC 的私有登记表。只在 App 私有目录落盘；请求路径只读内存。
 *
 * <p>登记表持有公钥指纹、serial、证书与续签账本。证书本身不是秘密，但频控与
 * 重叠状态是安全状态，因此损坏时 fail closed，不能悄悄退化成“无限续签”。
 */
public final class PcCertificateRegistry {
    private static final String TAG = "PcCertificateRegistry";
    private static final String FILE_NAME = "amoo_pc_cert_registry.json";
    private static final PcCertificateRegistry INSTANCE = new PcCertificateRegistry();

    private final Object lock = new Object();
    private Context context;
    private File file;
    private JSONObject root;
    private boolean available;

    private PcCertificateRegistry() {}

    public static PcCertificateRegistry getInstance() {
        return INSTANCE;
    }

    public interface Issuer {
        JSONObject issue(String pcKey, long notBefore, long notAfter) throws Exception;
    }

    public static final class Result {
        public int httpCode;
        public JSONObject body;

        Result(int httpCode, JSONObject body) {
            this.httpCode = httpCode;
            this.body = body;
        }
    }

    /** 每个进程只加载一次；失败保持 unavailable，直到进程重启。 */
    public void init(Context ctx) {
        synchronized (lock) {
            if (context != null) return;
            context = ctx == null ? null : ctx.getApplicationContext();
            if (context == null) return;
            file = new File(context.getFilesDir(), FILE_NAME);
            try {
                String deviceId = DeviceIdentity.deviceId();
                if (deviceId.isEmpty()) {
                    DeviceIdentity.ensureKeyPair(context);
                    deviceId = DeviceIdentity.deviceId();
                }
                if (file.isFile()) {
                    JSONObject loaded = new JSONObject(readText(file));
                    if (loaded.optInt("v", 0) != 1
                            || !deviceId.equals(loaded.optString("device_id", ""))) {
                        throw new IllegalStateException("registry identity mismatch");
                    }
                    root = loaded;
                } else {
                    root = new JSONObject().put("v", 1).put("device_id", deviceId)
                            .put("pcs", new JSONObject());
                }
                available = true;
            } catch (Throwable t) {
                available = false;
                root = null;
                Log.w(TAG, "registry unavailable: " + t.getClass().getSimpleName());
            }
        }
    }

    public boolean available() {
        synchronized (lock) {
            return available;
        }
    }

    public boolean isKnownPc(String fingerprint) {
        synchronized (lock) {
            return available && root != null && root.optJSONObject("pcs").has(fingerprint);
        }
    }

    /** 普通 API 的 serial/重叠判定；v1 未登记客户端仅在迁移前放行。 */
    public boolean isSerialAccepted(String fingerprint, String serial, long now,
                                    boolean legacyV1) {
        synchronized (lock) {
            if (!available || root == null) return false;
            JSONObject pcs = root.optJSONObject("pcs");
            JSONObject entry = pcs == null ? null : pcs.optJSONObject(fingerprint);
            if (entry == null) return legacyV1;
            String current = entry.optString("current_serial", "");
            if (serial.equals(current)) {
                JSONObject cert = entry.optJSONObject("current_cert");
                long notAfter = cert == null ? 0 : certNotAfter(cert);
                return notAfter > now;
            }
            String previous = entry.optString("previous_serial", "");
            if (!previous.isEmpty() && serial.equals(previous)) {
                return now < entry.optLong("overlap_until", 0L);
            }
            return false;
        }
    }

    /** 初始配对登记；不消耗续签额度。 */
    public Result registerInitial(String fingerprint, JSONObject cert, long now) {
        synchronized (lock) {
            if (!available) return unavailable();
            try {
                JSONObject next = copy(root);
                JSONObject pcs = next.getJSONObject("pcs");
                JSONObject old = pcs.optJSONObject(fingerprint);
                JSONArray history = old == null ? new JSONArray() : old.optJSONArray("renew_history");
                if (history == null) history = new JSONArray();
                long count = old == null ? 0 : old.optLong("renew_count", 0L);
                JSONObject entry = new JSONObject()
                        .put("current_serial", cert.optString("cert_serial"))
                        .put("current_cert", copy(cert))
                        .put("previous_serial", "")
                        .put("overlap_until", 0L)
                        .put("renew_history", pruneHistory(history, now))
                        .put("renew_count", count)
                        .put("last_renew_at", old == null ? 0L : old.optLong("last_renew_at", 0L))
                        .put("last_renew_error", "");
                pcs.put(fingerprint, entry);
                if (!persist(next)) return persistFailed();
                root = next;
                return new Result(200, new JSONObject().put("ok", true));
            } catch (Throwable t) {
                return failure(500, "renewal_registry_write_failed");
            }
        }
    }

    /**
     * 一次续签的完整临界区：频控、签发、重叠迁移、计数与落盘不可拆开。
     */
    public Result renew(String fingerprint, String presentedSerial, JSONObject presentedCert,
                        boolean allowMigrateV1, String pcKey, long now,
                        long debugNotAfterInMs, Issuer issuer) {
        synchronized (lock) {
            if (!available) return unavailable();
            try {
                JSONObject next = copy(root);
                JSONObject pcs = next.getJSONObject("pcs");
                JSONObject entry = pcs.optJSONObject(fingerprint);
                if (entry == null) {
                    if (!allowMigrateV1 || presentedCert == null) {
                        return new Result(404, error("renewal_pc_unregistered",
                                "这个 pc_key 还没有设备登记；先完成一次配对"));
                    }
                    entry = new JSONObject()
                            .put("current_serial", presentedSerial)
                            .put("current_cert", copy(presentedCert))
                            .put("previous_serial", "")
                            .put("overlap_until", 0L)
                            .put("renew_history", new JSONArray())
                            .put("renew_count", 0L)
                            .put("last_renew_at", 0L)
                            .put("last_renew_error", "");
                    pcs.put(fingerprint, entry);
                }

                String previousSerial = entry.optString("previous_serial", "");
                long overlapUntil = entry.optLong("overlap_until", 0L);
                if (!previousSerial.isEmpty() && presentedSerial.equals(previousSerial)
                        && now < overlapUntil) {
                    JSONObject replacement = entry.optJSONObject("current_cert");
                    if (replacement != null) {
                        JSONObject body = copy(replacement);
                        body.put("replayed", true);
                        return new Result(200, body);
                    }
                }

                String currentSerial = entry.optString("current_serial", "");
                if (!presentedSerial.equals(currentSerial)) {
                    return new Result(409, error("renewal_serial_mismatch",
                            "cert_serial 不是当前登记证书；旧 serial 仅在重叠期内可幂等重试"));
                }
                JSONObject currentCert = entry.optJSONObject("current_cert");
                if (currentCert == null) {
                    return new Result(409, error("renewal_serial_mismatch",
                            "当前 serial 没有对应证书登记"));
                }

                JSONArray history = entry.optJSONArray("renew_history");
                if (history == null) history = new JSONArray();
                history = pruneHistory(history, now);
                if (history.length() >= PcCertificatePolicy.RENEW_LIMIT) {
                    long retryAt = history.optLong(0) + PcCertificatePolicy.RENEW_WINDOW_MS;
                    long retryAfter = Math.max(1L, retryAt - now);
                    return new Result(429, error("renewal_rate_limited",
                            "同一 pc_key 滚动 24 小时最多续签 5 次")
                            .put("retry_after_ms", retryAfter)
                            .put("retry_at", retryAt));
                }

                long notBefore;
                long notAfter;
                if (debugNotAfterInMs > 0) {
                    // 验收夹具：签出一张总 TTL 仍为 24h、但只剩 not_after_in_ms 的合法证书。
                    // 不能只保留旧 not_before，否则总 TTL 会缩成“已过时间+10min”，30% 阈值失效。
                    notBefore = now + debugNotAfterInMs - DeviceIdentity.PC_CERT_TTL_MS;
                    notAfter = now + debugNotAfterInMs;
                } else {
                    notBefore = now;
                    notAfter = now + DeviceIdentity.PC_CERT_TTL_MS;
                }
                if (notAfter <= notBefore) {
                    return new Result(400, error("invalid_arguments",
                            "证书有效期必须大于 not_before"));
                }

                JSONObject issued = issuer.issue(pcKey, notBefore, notAfter);
                if (issued == null || !issued.optBoolean("ok", false)) {
                    String code = issued == null ? "sign_failed"
                            : issued.optString("code", "sign_failed");
                    return failure(502, code);
                }
                String newSerial = issued.optString("cert_serial", "");
                if (!PcCertificatePolicy.validSerial(newSerial)
                        || newSerial.equals(currentSerial)) {
                    return failure(500, "renewal_issue_invalid");
                }

                long oldNotAfter = certNotAfter(currentCert);
                entry.put("previous_serial", currentSerial)
                        .put("previous_cert", currentCert)
                        .put("overlap_until", PcCertificatePolicy.overlapUntil(oldNotAfter, now))
                        .put("current_serial", newSerial)
                        .put("current_cert", issued)
                        .put("renew_history", history)
                        .put("renew_count", entry.optLong("renew_count", 0L) + 1L)
                        .put("last_renew_at", now)
                        .put("last_renew_error", "");
                history.put(now);
                next.put("last_renew_at", now)
                        .put("last_renew_pc", fingerprint)
                        .put("renew_count", next.optLong("renew_count", 0L) + 1L)
                        .put("last_renew_error", "")
                        .put("overlap_until", entry.optLong("overlap_until", 0L));
                if (!persist(next)) return persistFailed();
                root = next;
                return new Result(200, copy(issued));
            } catch (Throwable t) {
                return failure(500, "renewal_registry_write_failed");
            }
        }
    }

    public void recordFailure(String fingerprint, String code, long now) {
        synchronized (lock) {
            if (!available || root == null) return;
            try {
                JSONObject next = copy(root);
                next.put("last_renew_error", code == null ? "unknown" : code);
                if (fingerprint != null && !fingerprint.isEmpty()) {
                    JSONObject pcs = next.optJSONObject("pcs");
                    JSONObject entry = pcs == null ? null : pcs.optJSONObject(fingerprint);
                    if (entry != null) entry.put("last_renew_error", code);
                }
                persist(next);
                root = next;
            } catch (Throwable ignored) {}
        }
    }

    public JSONObject status() {
        synchronized (lock) {
            JSONObject out = new JSONObject();
            try {
                out.put("registry_available", available)
                        .put("renew_limit", PcCertificatePolicy.RENEW_LIMIT)
                        .put("renew_window_ms", PcCertificatePolicy.RENEW_WINDOW_MS);
                if (available && root != null) {
                    out.put("last_renew_at", root.optLong("last_renew_at", 0L))
                            .put("last_renew_pc", root.optString("last_renew_pc", ""))
                            .put("renew_count", root.optLong("renew_count", 0L))
                            .put("last_renew_error", root.optString("last_renew_error", ""))
                            .put("overlap_until", root.optLong("overlap_until", 0L));
                }
            } catch (Throwable ignored) {}
            return out;
        }
    }

    private static JSONArray pruneHistory(JSONArray history, long now) throws Exception {
        JSONArray out = new JSONArray();
        long cutoff = now - PcCertificatePolicy.RENEW_WINDOW_MS;
        for (int i = 0; i < history.length(); i++) {
            long at = history.optLong(i, 0L);
            if (at > cutoff) out.put(at);
        }
        return out;
    }

    private static long certNotAfter(JSONObject cert) {
        return cert.optLong("not_after", cert.optLong("expires_at", 0L));
    }

    private boolean persist(JSONObject value) throws Exception {
        if (context == null || file == null) return false;
        File tmp = new File(file.getAbsolutePath() + ".tmp");
        FileOutputStream out = null;
        try {
            out = new FileOutputStream(tmp);
            out.write(value.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();
            out.getFD().sync();
            out.close();
            out = null;
            //noinspection ResultOfMethodCallIgnored
            tmp.setReadable(false, false);
            //noinspection ResultOfMethodCallIgnored
            tmp.setReadable(true, true);
            //noinspection ResultOfMethodCallIgnored
            tmp.setWritable(false, false);
            //noinspection ResultOfMethodCallIgnored
            tmp.setWritable(true, true);
            // 同文件系统原子替换；失败时保留旧登记表，绝不 delete 旧文件后再 rename。
            try {
                android.system.Os.rename(tmp.getAbsolutePath(), file.getAbsolutePath());
                return true;
            } catch (Throwable ignored) {
                // 老实现/异常 ROM 回退到 File.renameTo；仍不删除旧文件。
            }
            return tmp.renameTo(file);
        } finally {
            if (out != null) { try { out.close(); } catch (Throwable ignored) {} }
            if (tmp.exists()) { try { tmp.delete(); } catch (Throwable ignored) {} }
        }
    }

    private static String readText(File f) throws Exception {
        byte[] raw = new byte[(int) f.length()];
        try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
            int off = 0;
            while (off < raw.length) {
                int n = in.read(raw, off, raw.length - off);
                if (n <= 0) break;
                off += n;
            }
        }
        return new String(raw, StandardCharsets.UTF_8);
    }

    private static JSONObject copy(JSONObject value) throws Exception {
        return value == null ? null : new JSONObject(value.toString());
    }

    private static JSONObject error(String code, String message) {
        try { return new JSONObject().put("ok", false).put("code", code).put("error", message); }
        catch (Throwable ignored) { return new JSONObject(); }
    }

    private static Result unavailable() {
        return new Result(503, error("renewal_registry_unavailable",
                "PC 证书登记表不可用；为保护频控与重叠状态，续签已关闭"));
    }

    private static Result persistFailed() {
        return new Result(503, error("renewal_registry_write_failed",
                "PC 证书登记表写入失败；旧证书与旧登记保持不变"));
    }

    private static Result failure(int code, String errorCode) {
        return new Result(code, error(errorCode, "证书续签失败：" + errorCode));
    }
}
