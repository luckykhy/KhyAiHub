package com.khyos.khy_os_client.bridge.amoo;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.VpnService;

import com.khyos.khy_os_client.bridge.NetVpnService;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** Explicit, process-local state machine for the Amoo MITM feature. */
public final class AmooMitmController {
    public static final String TARGET_PACKAGE = "com.stepos.ailauncher";
    public static final String[] SCOPE_PACKAGES = {
            "com.stepos.ailauncher",
            "com.stepos.dataservice",
            "com.stepos.agentcache",
            "com.stepos.account",
            "com.stepos.pushservice",
            "com.stepos.stepclaw",
    };
    public static final String ACTION_START = "com.khyos.khy_os_client.amoo_mitm.START";
    public static final String ACTION_STOP = "com.khyos.khy_os_client.amoo_mitm.STOP";
    public static final String EXTRA_BACKEND = "backend";
    public static final String EXTRA_CONSENT = "consent";

    private static final String PREFS = "khy_amoo_mitm";
    private static final String BACKEND = "backend";
    private static volatile State state = State.OFF;
    private static volatile String activeBackend = AmooTlsMitmServer.BACKEND_DEVICE;
    private static volatile String lastError = "";

    private AmooMitmController() {
    }

    public static Intent prepare(Context context) {
        return VpnService.prepare(context);
    }

    public static synchronized JSONObject start(Context context, String backend,
                                                boolean explicitConsent) {
        JSONObject result = new JSONObject();
        if (!explicitConsent) {
            state = State.CONSENT_REQUIRED;
            return put(result, false, "consent_required", "需要用户明确同意后才能启动");
        }
        String normalized = AmooTlsMitmServer.BACKEND_PC_RELAY.equals(backend)
                ? AmooTlsMitmServer.BACKEND_PC_RELAY : AmooTlsMitmServer.BACKEND_DEVICE;
        if (NetVpnService.active()) {
            state = State.ERROR;
            return put(result, false, "net_capture_active", "请先停止通用抓包 VPN，再启动 Amoo MITM");
        }
        if (VpnService.prepare(context) != null) {
            state = State.CONSENT_REQUIRED;
            return put(result, false, "vpn_consent_required", "尚未授予 VPN 授权");
        }
        try {
            activeBackend = normalized;
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString(BACKEND, normalized).apply();
            state = State.STARTING;
            lastError = "";
            Intent intent = new Intent(context, AmooMitmVpnService.class)
                    .setAction(ACTION_START)
                    .putExtra(EXTRA_BACKEND, normalized)
                    .putExtra(EXTRA_CONSENT, true);
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
            return put(result, true, "starting", "正在启动 Amoo MITM");
        } catch (Throwable e) {
            state = State.ERROR;
            lastError = String.valueOf(e.getMessage());
            return put(result, false, "start_failed", lastError);
        }
    }

    public static synchronized JSONObject stop(Context context) {
        JSONObject result = new JSONObject();
        try {
            state = State.STOPPING;
            context.stopService(new Intent(context, AmooMitmVpnService.class));
            state = State.OFF;
            lastError = "";
            return put(result, true, "stopped", "已停止 Amoo MITM");
        } catch (Throwable e) {
            state = State.ERROR;
            lastError = String.valueOf(e.getMessage());
            return put(result, false, "stop_failed", lastError);
        }
    }

    public static synchronized JSONObject status(Context context) {
        JSONObject result = new JSONObject();
        try {
            result.put("ok", true);
            result.put("state", state.wire);
            result.put("running", state == State.RUNNING);
            result.put("backend", activeBackend);
            result.put("target_package", TARGET_PACKAGE);
            result.put("scope_packages", new org.json.JSONArray(java.util.Arrays.asList(SCOPE_PACKAGES)));
            result.put("default_off", true);
            result.put("auto_start", false);
            result.put("pc_relay_port", 8443);
            result.put("last_error", lastError);
            AmooCaStore ca = AmooCaStore.get(context);
            result.put("ca_ready", ca.exists());
            if (ca.exists()) result.put("ca_fingerprint", ca.fingerprint());
            try {
                AmooAuthStore auth = AmooAuthStore.get(context);
                result.put("local_auth_fingerprint", auth.localTokenFingerprint());
                String relay = auth.relayToken();
                result.put("relay_auth_ready", relay != null && !relay.isEmpty());
            } catch (Throwable e) {
                result.put("relay_auth_ready", false);
            }
            if (state == State.RUNNING || state == State.STARTING) {
                result.put("metrics", AmooMitmVpnService.metricsSnapshot());
            }
        } catch (Throwable e) {
            try {
                result.put("ok", false);
                result.put("error", String.valueOf(e.getMessage()));
            } catch (Throwable ignored) {
            }
        }
        return result;
    }

    public static synchronized JSONObject exportCa(Context context) {
        JSONObject result = new JSONObject();
        try {
            AmooCaStore ca = AmooCaStore.get(context);
            ca.ensure();
            File dir = new File("/sdcard/Download");
            if (!dir.exists() && !dir.mkdirs()) {
                return put(result, false, "mkdir_failed", "建不了 /sdcard/Download");
            }
            String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
                    .format(new Date());
            File file = new File(dir, "khy-amoo-mitm-ca-" + stamp + ".crt");
            FileOutputStream out = null;
            try {
                out = new FileOutputStream(file, false);
                out.write(ca.caCertPem().getBytes("UTF-8"));
                out.flush();
            } finally {
                if (out != null) out.close();
            }
            result.put("ok", true);
            result.put("path", file.getAbsolutePath());
            result.put("fingerprint", ca.fingerprint());
            result.put("hint", "只导出公钥证书。请在系统设置中手动安装为用户 CA；"
                    + "本功能不会自动安装证书。");
            return result;
        } catch (Throwable e) {
            return put(result, false, "export_failed", String.valueOf(e.getMessage()));
        }
    }

    /** Explicit tap-only reveal. Never included in status or logs. */
    public static synchronized JSONObject revealRelayToken(Context context) {
        JSONObject result = new JSONObject();
        try {
            String token = AmooAuthStore.get(context).rotateRelayToken();
            if (token == null || token.isEmpty()) {
                return put(result, false, "relay_token_missing", "PC 配对码不存在");
            }
            result.put("ok", true);
            result.put("relay_token", token);
            result.put("hint", "已作废上一个配对码。请在你自己的 PC 上设置 KHY_AMOO_MITM_TOKEN；"
                    + "不要把配对码发到聊天、截图或日志里。");
            return result;
        } catch (Throwable e) {
            return put(result, false, "reveal_failed", String.valueOf(e.getMessage()));
        }
    }

    static synchronized void onServiceRunning() {
        state = State.RUNNING;
        lastError = "";
    }

    static synchronized void onServiceFailed(String error) {
        state = State.ERROR;
        lastError = error == null ? "unknown" : error;
    }

    static synchronized void onServiceStopped() {
        if (state != State.ERROR) state = State.OFF;
    }

    static synchronized void onVpnRevoked() {
        state = State.OFF;
        lastError = "vpn_revoked";
    }

    static String activeBackend() {
        return activeBackend;
    }

    private static JSONObject put(JSONObject result, boolean ok, String code, String message) {
        try {
            result.put("ok", ok);
            result.put("code", code);
            result.put("message", message);
        } catch (Throwable ignored) {
        }
        return result;
    }

    private enum State {
        OFF("off"),
        CONSENT_REQUIRED("consent_required"),
        STARTING("starting"),
        RUNNING("running"),
        STOPPING("stopping"),
        ERROR("error");

        final String wire;

        State(String wire) {
            this.wire = wire;
        }
    }
}
