package com.khyos.khy_os_client.mgmt;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Test double for DevicePolicyManager-backed restrictions. */
public final class FakeDeviceOwnerBridge implements DeviceOwnerBridge {

    public String pkg = "com.khyos.khy_os_client";
    public String component =
            "com.khyos.khy_os_client/com.khyos.khy_os_client.mgmt.KhyDeviceAdminReceiver";
    public boolean owner = false;
    public boolean adminActive = true;
    public final List<String> applied = new ArrayList<>();
    public JSONObject applyResponse;
    public JSONObject statesResponse;

    @Override
    public String packageName() {
        return pkg;
    }

    @Override
    public String componentString() {
        return component;
    }

    @Override
    public boolean isDeviceOwner() {
        return owner;
    }

    @Override
    public boolean isAdminActive() {
        return adminActive;
    }

    @Override
    public JSONObject applyRestriction(String key, boolean enabled) {
        applied.add((enabled ? "enable:" : "disable:") + key);
        if (applyResponse != null) {
            return copy(applyResponse);
        }
        JSONObject out = new JSONObject();
        put(out, "ok", true);
        put(out, "key", key);
        put(out, "enabled", enabled);
        put(out, "verified", true);
        put(out, "message", (enabled ? "已启用用户限制：" : "已解除用户限制：") + key);
        return out;
    }

    @Override
    public JSONObject restrictionStates() {
        if (statesResponse != null) {
            return copy(statesResponse);
        }
        JSONObject out = new JSONObject();
        put(out, "ok", true);
        JSONObject states = new JSONObject();
        put(states, "camera", false);
        put(states, "screenshot", false);
        put(states, "usb_file_transfer", false);
        put(states, "bluetooth", false);
        put(states, "nfc", false);
        put(states, "sms", false);
        put(states, "outgoing_calls", false);
        put(out, "restrictions", states);
        put(out, "raw_keys", new JSONArray());
        put(out, "message", "已读取用户限制状态。");
        return out;
    }

    private static JSONObject copy(JSONObject src) {
        try {
            return new JSONObject(src.toString());
        } catch (org.json.JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private static void put(JSONObject o, String k, Object v) {
        try {
            o.put(k, v);
        } catch (org.json.JSONException e) {
            throw new IllegalStateException(e);
        }
    }
}
