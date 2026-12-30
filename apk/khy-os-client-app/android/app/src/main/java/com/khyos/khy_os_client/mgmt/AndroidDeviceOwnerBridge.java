package com.khyos.khy_os_client.mgmt;

import android.content.ComponentName;
import android.content.Context;
import android.os.Bundle;

import java.util.Set;

/**
 * Device Owner bridge backed by Android's DevicePolicyManager.
 *
 * This class only talks to the framework. It is deliberately not responsible
 * for closing the gap when the app is not Device Owner: that is a capability
 * refusal rendered by ShellControlEngine, so the caller sees the real state
 * and the activation guidance instead of a fake settings-based substitute.
 */
public final class AndroidDeviceOwnerBridge implements DeviceOwnerBridge {

    private final Context context;

    public AndroidDeviceOwnerBridge(Context context) {
        this.context = context;
    }

    @Override
    public String packageName() {
        return context == null ? "" : context.getPackageName();
    }

    @Override
    public String componentString() {
        return context == null ? "" : KhyDeviceAdminReceiver.componentString(context);
    }

    @Override
    public boolean isDeviceOwner() {
        if (context == null) {
            return false;
        }
        try {
            android.app.admin.DevicePolicyManager dpm =
                    (android.app.admin.DevicePolicyManager)
                            context.getSystemService(Context.DEVICE_POLICY_SERVICE);
            return dpm != null && dpm.isDeviceOwnerApp(context.getPackageName());
        } catch (Throwable ignored) {
            return false;
        }
    }

    @Override
    public boolean isAdminActive() {
        if (context == null) {
            return false;
        }
        try {
            android.app.admin.DevicePolicyManager dpm =
                    (android.app.admin.DevicePolicyManager)
                            context.getSystemService(Context.DEVICE_POLICY_SERVICE);
            return dpm != null && dpm.isAdminActive(KhyDeviceAdminReceiver.component(context));
        } catch (Throwable ignored) {
            return false;
        }
    }

    @Override
    public org.json.JSONObject applyRestriction(String key, boolean enabled) {
        org.json.JSONObject out = new org.json.JSONObject();
        put(out, "key", key);
        put(out, "enabled", enabled);
        put(out, "ok", false);
        put(out, "verified", false);
        put(out, "error_code", "");
        put(out, "message", "");
        if (context == null) {
            put(out, "error_code", "bridge_context_unavailable");
            put(out, "message", "桥没有 Android 上下文，无法调用 DevicePolicyManager。");
            return out;
        }
        android.app.admin.DevicePolicyManager dpm = dpm();
        if (dpm == null) {
            put(out, "error_code", "device_owner_unavailable");
            put(out, "message", "系统 DevicePolicyManager 不可用。");
            return out;
        }
        if (!dpm.isDeviceOwnerApp(context.getPackageName())) {
            put(out, "error_code", "device_owner_required");
            put(out, "message", "本应用不是 Device Owner，不能设置用户限制；"
                    + "请先执行 android_shell_control action=activate_device_owner。");
            return out;
        }
        ComponentName admin = KhyDeviceAdminReceiver.component(context);
        boolean primaryOk = false;
        boolean specialOk = false;
        String primaryErr = "";
        String specialErr = "";
        try {
            if (enabled) {
                dpm.addUserRestriction(admin, key);
            } else {
                dpm.clearUserRestriction(admin, key);
            }
            primaryOk = true;
        } catch (Throwable t) {
            primaryErr = describe(t);
        }
        boolean special = UserRestrictionPolicy.NO_CAMERA.equals(key)
                || UserRestrictionPolicy.NO_SCREENSHOT.equals(key);
        if (special) {
            try {
                if (UserRestrictionPolicy.NO_CAMERA.equals(key)) {
                    dpm.setCameraDisabled(admin, enabled);
                } else {
                    dpm.setScreenCaptureDisabled(admin, enabled);
                }
                specialOk = true;
            } catch (Throwable t) {
                specialErr = describe(t);
            }
        }
        if (!primaryOk && !specialOk) {
            boolean security = (primaryErr + " " + specialErr).toLowerCase()
                    .contains("securityexception");
            put(out, "error_code", security
                    ? "device_owner_permission_denied" : "dpm_call_failed");
            put(out, "message", "DevicePolicyManager 调用失败：" + primaryErr
                    + (specialErr.isEmpty() ? "" : "；" + specialErr));
            return out;
        }
        boolean verified;
        if (UserRestrictionPolicy.NO_CAMERA.equals(key)) {
            verified = safeCameraDisabled(dpm, admin) == enabled;
        } else if (UserRestrictionPolicy.NO_SCREENSHOT.equals(key)) {
            verified = safeScreenCaptureDisabled(dpm, admin) == enabled;
        } else {
            verified = restrictionInBundle(dpm, admin, key) == enabled;
        }
        put(out, "ok", true);
        put(out, "verified", verified);
        put(out, "message", enabled
                ? "已启用用户限制：" + key
                : "已解除用户限制：" + key);
        if (!primaryOk || (special && !specialOk)) {
            put(out, "warning", "部分调用被系统拒绝，已按可用路径生效："
                    + (primaryErr.isEmpty() ? "" : primaryErr + "; ")
                    + (specialErr.isEmpty() ? "" : specialErr));
        }
        return out;
    }

    @Override
    public org.json.JSONObject restrictionStates() {
        org.json.JSONObject out = new org.json.JSONObject();
        put(out, "ok", false);
        put(out, "error_code", "");
        put(out, "message", "");
        if (context == null) {
            put(out, "error_code", "bridge_context_unavailable");
            put(out, "message", "桥没有 Android 上下文。");
            return out;
        }
        android.app.admin.DevicePolicyManager dpm = dpm();
        if (dpm == null || !dpm.isDeviceOwnerApp(context.getPackageName())) {
            put(out, "error_code", "device_owner_required");
            put(out, "message", "本应用不是 Device Owner，无法读取用户限制；"
                    + "请先执行 android_shell_control action=activate_device_owner。");
            return out;
        }
        ComponentName admin = KhyDeviceAdminReceiver.component(context);
        Bundle bundle = null;
        try {
            bundle = dpm.getUserRestrictions(admin);
        } catch (Throwable ignored) {
        }
        org.json.JSONObject states = new org.json.JSONObject();
        put(states, "camera", safeCameraDisabled(dpm, admin)
                || bundleBool(bundle, UserRestrictionPolicy.NO_CAMERA));
        put(states, "screenshot", safeScreenCaptureDisabled(dpm, admin)
                || bundleBool(bundle, UserRestrictionPolicy.NO_SCREENSHOT));
        put(states, "usb_file_transfer", bundleBool(bundle, UserRestrictionPolicy.NO_USB_FILE_TRANSFER));
        put(states, "bluetooth", bundleBool(bundle, UserRestrictionPolicy.NO_BLUETOOTH));
        put(states, "nfc", bundleBool(bundle, UserRestrictionPolicy.NO_NFC));
        put(states, "sms", bundleBool(bundle, UserRestrictionPolicy.NO_SMS));
        put(states, "outgoing_calls", bundleBool(bundle, UserRestrictionPolicy.NO_OUTGOING_CALLS));
        put(out, "ok", true);
        put(out, "restrictions", states);
        if (bundle != null) {
            org.json.JSONArray rawKeys = new org.json.JSONArray();
            Set<String> keys = bundle.keySet();
            for (String k : keys) {
                rawKeys.put(k);
            }
            put(out, "raw_keys", rawKeys);
        }
        put(out, "message", "已读取用户限制状态。");
        return out;
    }

    private android.app.admin.DevicePolicyManager dpm() {
        try {
            return (android.app.admin.DevicePolicyManager)
                    context.getSystemService(Context.DEVICE_POLICY_SERVICE);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static boolean restrictionInBundle(android.app.admin.DevicePolicyManager dpm,
                                                ComponentName admin, String key) {
        try {
            Bundle b = dpm.getUserRestrictions(admin);
            return b != null && b.getBoolean(key, false);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean bundleBool(Bundle bundle, String key) {
        return bundle != null && bundle.getBoolean(key, false);
    }

    private static boolean safeCameraDisabled(android.app.admin.DevicePolicyManager dpm,
                                              ComponentName admin) {
        try {
            return dpm.getCameraDisabled(admin);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean safeScreenCaptureDisabled(android.app.admin.DevicePolicyManager dpm,
                                                     ComponentName admin) {
        try {
            return dpm.getScreenCaptureDisabled(admin);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static String describe(Throwable t) {
        String msg = t.getMessage();
        return t.getClass().getSimpleName() + (msg == null || msg.isEmpty() ? "" : ": " + msg);
    }

    private static void put(org.json.JSONObject o, String key, Object value) {
        try {
            o.put(key, value);
        } catch (org.json.JSONException e) {
            throw new IllegalStateException(e);
        }
    }
}
