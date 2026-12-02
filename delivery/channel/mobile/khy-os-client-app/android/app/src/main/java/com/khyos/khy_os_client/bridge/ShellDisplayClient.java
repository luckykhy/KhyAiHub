// khy-canary: Khy-20261201-VIRTUALDISPLAY
package com.khyos.khy_os_client.bridge;

import com.khyos.khy_os_client.shell.ShellSidecarProtocol;

import org.json.JSONObject;

/** Typed display RPCs over the same authenticated sidecar transport as EXEC. */
public final class ShellDisplayClient {
    private static final long TIMEOUT_MS = 2_500L;

    private ShellDisplayClient() {}

    public static JSONObject create(String packageName, long ttlMs) {
        return call(ShellSidecarProtocol.ACTION_CREATE,
                with(payload(), "packageName", packageName, "ttlMs", ttlMs));
    }

    public static JSONObject launch(String token, String component) {
        return call(ShellSidecarProtocol.ACTION_LAUNCH,
                with(payload(), "token", token, "component", component));
    }

    public static JSONObject heartbeat(String token, long ttlMs) {
        return call(ShellSidecarProtocol.ACTION_HEARTBEAT,
                with(payload(), "token", token, "ttlMs", ttlMs));
    }

    public static JSONObject release(String token) {
        return call(ShellSidecarProtocol.ACTION_RELEASE, with(payload(), "token", token));
    }

    public static JSONObject status() {
        return call(ShellSidecarProtocol.ACTION_STATUS, payload());
    }

    private static JSONObject call(String action, JSONObject request) {
        String record = ShellSidecarClient.roundTrip(
                ShellSidecarProtocol.displayRecord(action, request.toString()), TIMEOUT_MS, true);
        if (record == null) return failure("sidecar_unavailable",
                "虚拟显示代理不可用：" + ShellSidecarClient.why());
        try {
            String[] fields = record.split("\t", -1);
            if (fields.length != 2 || !"DISPLAY_RESULT".equals(fields[0])) {
                return failure("display_protocol", "虚拟显示代理协议异常");
            }
            String json = ShellSidecarProtocol.unb64(fields[1]);
            JSONObject result = new JSONObject(json);
            if (!result.has("ok") || !result.has("code")) {
                return failure("display_protocol", "虚拟显示代理回执不完整");
            }
            return result;
        } catch (Throwable bad) {
            return failure("display_protocol", "虚拟显示代理回执无效");
        }
    }

    private static JSONObject payload() {
        return new JSONObject();
    }

    private static JSONObject with(JSONObject object, String firstKey, Object firstValue,
            String secondKey, Object secondValue) {
        try {
            object.put(firstKey, firstValue).put(secondKey, secondValue);
        } catch (Throwable ignored) {
            // Keys are constants and values are scalar; fail closed if a ROM's
            // JSON implementation refuses the payload.
        }
        return object;
    }

    private static JSONObject with(JSONObject object, String key, Object value) {
        try {
            object.put(key, value);
        } catch (Throwable ignored) {
            // See the two-field overload.
        }
        return object;
    }

    private static JSONObject failure(String code, String message) {
        JSONObject result = payload();
        try { result.put("ok", false).put("code", code).put("message", message); }
        catch (Throwable ignored) {}
        return result;
    }
}
