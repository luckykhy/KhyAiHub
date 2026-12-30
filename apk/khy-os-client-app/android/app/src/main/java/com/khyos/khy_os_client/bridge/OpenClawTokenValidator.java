package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Validates an Amoo/OpenClaw API token against the fixed local OpenAI-compatible
 * models endpoint. The token is process memory only: never persisted or logged.
 */
public final class OpenClawTokenValidator {
    private static final int DEFAULT_PORT = 8899;
    public static final String MODELS_URL = modelsUrl();
    private static final int CONNECT_TIMEOUT_MS = 3000;
    private static final int READ_TIMEOUT_MS = 3000;
    private static final int MAX_RESPONSE_BYTES = 64 * 1024;

    private static String modelsUrl() {
        String configured = System.getenv("KHY_OPENCLAW_LOCAL_BASE_URL");
        if (configured != null && !configured.trim().isEmpty()) {
            return configured.replaceAll("/+$", "") + "/v1/models";
        }
        return "http://127.0.0.1:" + DEFAULT_PORT + "/v1/models";
    }

    public enum Code { VALID, INVALID, UNAVAILABLE }

    public static final class Result {
        public final Code code;
        public final int httpStatus;

        Result(Code code, int httpStatus) {
            this.code = code;
            this.httpStatus = httpStatus;
        }
    }

    private OpenClawTokenValidator() {}

    public static Result validate(String token) {
        if (token == null || token.trim().isEmpty() || token.length() > 4096) {
            return new Result(Code.INVALID, 0);
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL(MODELS_URL);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Authorization", "Bearer " + token.trim());
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status == 200) {
                String body = readLimited(conn.getInputStream());
                return classifyResponse(status, body);
            }
            return new Result(status == 401 || status == 403 ? Code.INVALID : Code.UNAVAILABLE, status);
        } catch (Throwable t) {
            return new Result(Code.UNAVAILABLE, 0);
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
        }
    }

    /** Pure response policy, separated so JVM tests do not need a socket. */
    static Result classifyResponse(int status, String body) {
        if (status == 401 || status == 403) return new Result(Code.INVALID, status);
        if (status != 200) return new Result(Code.UNAVAILABLE, status);
        try {
            JSONObject json = new JSONObject(body == null ? "" : body);
            JSONArray data = json.optJSONArray("data");
            if (data == null) return new Result(Code.UNAVAILABLE, status);
            return new Result(Code.VALID, status);
        } catch (Throwable t) {
            return new Result(Code.UNAVAILABLE, status);
        }
    }

    private static String readLimited(InputStream in) throws Exception {
        if (in == null) return "";
        try (InputStream input = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = input.read(buf)) > 0) {
                total += n;
                if (total > MAX_RESPONSE_BYTES) throw new SecurityException("response too large");
                out.write(buf, 0, n);
            }
            return out.toString("UTF-8");
        }
    }
}
