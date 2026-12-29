package com.khyos.khy_os_client.bridge;

import com.khyos.khy_os_client.ScreenActionExecutor;

import org.json.JSONObject;

/**
 * Thin Java facade for the bridge. The phone HTTP layer exposes exactly three
 * operations for screen-as-API: observe(), act(actionJson), cancel().
 */
public final class ScreenApiBridge {
    private ScreenApiBridge() {}

    public static JSONObject observe(JSONObject args) {
        return ScreenActionExecutor.observe(args == null ? new JSONObject() : args);
    }

    public static JSONObject act(JSONObject args) {
        return ScreenActionExecutor.act(args == null ? new JSONObject() : args);
    }

    public static JSONObject cancel(JSONObject args) {
        return ScreenActionExecutor.cancel(args == null ? new JSONObject() : args);
    }

    /**
     * Page-layout projection: observe + structured regions (label/role/bounds/
     * nodeRefs). No OCR and no screenshot bytes are required by consumers; the
     * snapshot still carries screenshot availability for callers that opt in.
     */
    public static JSONObject layout(JSONObject args) {
        JSONObject snapshot = observe(args == null ? new JSONObject() : args);
        try {
            if (!snapshot.has("regions")) {
                snapshot.put("regions", new org.json.JSONArray());
                snapshot.put("regionsAvailable", false);
            }
            snapshot.put("layout", true);
        } catch (Throwable ignored) {
            // Older executor builds: keep the observe result intact.
        }
        return snapshot;
    }

    /**
     * Single-word dispatcher for the existing /call envelope:
     * {"op":"observe"|"act"|"cancel"|"layout", "actionJson":"..."}.
     */
    public static JSONObject dispatch(JSONObject args) {
        JSONObject input = args == null ? new JSONObject() : args;
        String op = input.optString("op", "observe").trim().toLowerCase();
        if ("observe".equals(op)) {
            return observe(input);
        }
        if ("act".equals(op)) {
            return act(input);
        }
        if ("cancel".equals(op)) {
            return cancel(input);
        }
        if ("layout".equals(op)) {
            return layout(input);
        }
        try {
            return new JSONObject()
                    .put("ok", false)
                    .put("code", "invalid_operation")
                    .put("error", "screen_api 只支持 observe / act / cancel / layout");
        } catch (Throwable t) {
            return new JSONObject();
        }
    }
}
