package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

/** Bridge tool: forward service calls to the Khy OS gateway. */
public final class NetCallTool {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static volatile String baseUrl = "";
    private static volatile String accessToken = "";

    private NetCallTool() {}

    public static synchronized JSONObject configure(String rawBaseUrl, String rawToken) {
        try {
            String nextBase = rawBaseUrl == null ? "" : rawBaseUrl.trim();
            String nextToken = rawToken == null ? "" : rawToken.trim();
            if (!nextBase.isEmpty()) {
                while (nextBase.endsWith("/")) nextBase = nextBase.substring(0, nextBase.length() - 1);
            }
            baseUrl = nextBase;
            accessToken = nextToken;
            return new JSONObject().put("ok", true).put("configured", !baseUrl.isEmpty());
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String service = args.optString("service", null);
            String action = args.optString("action", null);
            if (service == null || service.isEmpty() || action == null || action.isEmpty()) {
                return error("invalid_arguments", "缺少 service 或 action", "传入 service 与 action");
            }
            JSONObject params = args.optJSONObject("params");
            if (params == null) params = new JSONObject();

            String endpoint = baseUrl;
            String token = accessToken;
            if (endpoint.isEmpty() || token.isEmpty()) {
                return error("service_unavailable", "网关未配置：" + service,
                        "先连接并登录 Khy OS 后端");
            }

            String body = "{\"service\":\"" + service + "\",\"action\":\"" + action + "\",\"params\":" + params.toString() + "}";
            HttpURLConnection conn = null;
            try {
                URL u = new URL(endpoint + "/api/net/call");
                conn = (HttpURLConnection) u.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setDoOutput(true);
                conn.getOutputStream().write(body.getBytes("UTF-8"));
                int status = conn.getResponseCode();
                BufferedReader r = new BufferedReader(new InputStreamReader(
                        status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream()));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
                r.close();
                if (status < 200 || status >= 300) {
                    return error("service_unavailable", "网关返回 HTTP " + status, "确认服务已配置");
                }
                JSONObject resp = new JSONObject(sb.toString());
                result.put("ok", resp.optBoolean("ok", true));
                result.put("service", service);
                result.put("action", action);
                result.put("result", resp);
            } finally {
                if (conn != null) conn.disconnect();
            }
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("code", "service_unavailable");
                result.put("error", e.getMessage());
            } catch (JSONException ignored) {}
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