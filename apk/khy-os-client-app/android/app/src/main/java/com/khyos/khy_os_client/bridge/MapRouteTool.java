package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

/** Bridge tool: route planning via gateway with link fallback. */
public final class MapRouteTool {
    private MapRouteTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String origin = args.optString("origin", "");
            String destination = args.optString("destination", "");
            if (origin.isEmpty() || destination.isEmpty()) {
                return error("invalid_arguments", "缺少 origin 或 destination", "传入起点与终点");
            }
            JSONObject params = new JSONObject();
            params.put("origin", origin);
            params.put("destination", destination);
            JSONObject netArgs = new JSONObject();
            netArgs.put("service", "map");
            netArgs.put("action", "route");
            netArgs.put("params", params);
            JSONObject r = NetCallTool.run(netArgs);
            result.put("ok", r.optBoolean("ok", false));
            result.put("result", r);
            // fallback: provide a maps link
            String link = "https://www.google.com/maps/dir/?api=1&origin=" + origin + "&destination=" + destination;
            result.put("fallback_link", link);
            if (!r.optBoolean("ok", false)) {
                result.put("code", r.optString("code", "service_unavailable"));
                result.put("note", "未配置地图服务，已提供导航链接");
            }
        } catch (Exception e) {
            try { result.put("ok", false); result.put("code", "service_unavailable"); result.put("error", e.getMessage()); } catch (JSONException ignored) {}
        }
        return result;
    }

    private static JSONObject error(String code, String message, String fix) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("ok", false);
        o.put("code", code);
        o.put("error", message);
        o.put("fix", fix);
        return o;
    }
}