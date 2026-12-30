package com.khyos.khy_os_client.mgmt;

import android.content.Context;

import com.khyos.khy_os_client.bridge.Tools;

import org.json.JSONObject;

import java.io.File;
import java.util.UUID;

/**
 * Android-side facade for the android_shell_control tool.
 *
 * It only assembles the real dependencies (sidecar executor, DPM bridge,
 * private journal, file reader) and hands the call to ShellControlEngine. All
 * decisions live in the engine so the bridge tool surface and the unit tests
 * exercise the same logic.
 */
public final class AndroidShellControl {

    private AndroidShellControl() {}

    public static JSONObject dispatch(JSONObject args) {
        String action = args == null ? "" : args.optString("action", "");
        Context ctx = Tools.ctxRef();
        if (ctx == null) {
            JSONObject r = new JSONObject();
            put(r, "action", action);
            put(r, "ok", false);
            put(r, "stdout", "");
            put(r, "stderr", "");
            put(r, "error_code", "bridge_context_unavailable");
            put(r, "error", "桥没有 Android 上下文，无法执行 Android 管控动作。");
            put(r, "message", "桥没有 Android 上下文，无法执行 Android 管控动作。");
            put(r, "degraded_from", "");
            JSONObject snap = new JSONObject();
            put(snap, "mode", "unavailable");
            put(snap, "shell_available", false);
            put(snap, "device_owner", false);
            put(r, "capabilities_snapshot", snap);
            return r;
        }
        ShellExecutor shell = new SidecarShellExecutor(ctx);
        DeviceOwnerBridge owner = new AndroidDeviceOwnerBridge(ctx);
        SettingsJournal journal = new SettingsJournal(
                new SettingsJournal.FileStore(
                        new File(ctx.getFilesDir(), "android_shell_control/journal.json")));
        LocalFileReader files = new LocalFileReader.FileReader();
        ShellControlEngine engine = new ShellControlEngine(
                shell, owner, journal, files, UUID.randomUUID().toString());
        return engine.run(action, args == null ? new JSONObject() : args);
    }

    private static void put(JSONObject o, String key, Object value) {
        try {
            o.put(key, value);
        } catch (org.json.JSONException e) {
            throw new IllegalStateException(e);
        }
    }
}
