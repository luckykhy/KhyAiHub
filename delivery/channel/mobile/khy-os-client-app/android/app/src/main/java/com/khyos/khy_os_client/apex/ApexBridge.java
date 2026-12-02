package com.khyos.khy_os_client.apex;

import android.content.Context;

import org.json.JSONObject;

/** Small host-facing facade over the ported Apex implementation. */
public final class ApexBridge {
    private ApexBridge() {}

    public static void init(Context context) {
        ApexHost.init(context);
    }

    public static boolean isAvailable() {
        return ApexHost.isAvailable();
    }

    public static ApexHiddenApiGate.Status status() {
        return ApexHiddenApiGate.status();
    }

    public static JSONObject tick(String op, String text) {
        return ApexHost.tick(op, text);
    }

    public static JSONObject result() {
        return ApexHost.result();
    }
}
