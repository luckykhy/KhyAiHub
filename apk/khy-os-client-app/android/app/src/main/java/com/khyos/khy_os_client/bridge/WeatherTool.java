package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

/** Bridge tool: get weather via gateway. */
public final class WeatherTool {
    private WeatherTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String city = args.optString("city", "");
            JSONObject params = new JSONObject();
            if (!city.isEmpty()) params.put("city", city);
            JSONObject netArgs = new JSONObject();
            netArgs.put("service", "weather");
            netArgs.put("action", "get");
            netArgs.put("params", params);
            JSONObject r = NetCallTool.run(netArgs);
            result.put("ok", r.optBoolean("ok", false));
            result.put("result", r);
            if (!r.optBoolean("ok", false)) {
                result.put("code", r.optString("code", "service_unavailable"));
            }
        } catch (Exception e) {
            try { result.put("ok", false); result.put("code", "service_unavailable"); result.put("error", e.getMessage()); } catch (JSONException ignored) {}
        }
        return result;
    }
}