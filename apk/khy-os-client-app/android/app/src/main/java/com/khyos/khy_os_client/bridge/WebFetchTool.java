package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Bridge tool: fetch a URL and return extracted text. Self-contained, no third-party libs. */
public final class WebFetchTool {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int DEFAULT_MAX_BYTES = 1 * 1024 * 1024;

    private WebFetchTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String url = args.optString("url", null);
            if (url == null || url.trim().isEmpty()) {
                return error("invalid_arguments", "缺少 url 参数", "传入要抓取的完整 URL");
            }
            url = url.trim();
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                return error("invalid_arguments", "url 必须以 http:// 或 https:// 开头", "传入完整 URL");
            }

            int maxBytes = args.optInt("max_bytes", DEFAULT_MAX_BYTES);
            if (maxBytes <= 0 || maxBytes > 8 * 1024 * 1024) maxBytes = DEFAULT_MAX_BYTES;

            String mode = args.optString("mode", "text");
            if (!mode.equals("text") && !mode.equals("html")) mode = "text";

            HttpURLConnection conn = null;
            try {
                URL u = new URL(url);
                conn = (HttpURLConnection) u.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setRequestProperty("User-Agent", "khy-os-bridge/1.0");
                conn.setInstanceFollowRedirects(true);

                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    return error("web_fetch_failed", "HTTP " + status + "：" + url,
                            "确认 URL 可访问；4xx 检查地址，5xx 稍后重试");
                }

                InputStream in = conn.getInputStream();
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int total = 0;
                int n;
                while ((n = in.read(chunk)) != -1) {
                    if (total + n > maxBytes) {
                        int rem = maxBytes - total;
                        if (rem > 0) buf.write(chunk, 0, rem);
                        total = maxBytes;
                        break;
                    }
                    buf.write(chunk, 0, n);
                    total += n;
                }
                in.close();

                String raw = new String(buf.toByteArray(), StandardCharsets.UTF_8);
                String body = mode.equals("html") ? raw : stripTags(raw);

                result.put("ok", true);
                result.put("url", url);
                result.put("status", status);
                result.put("bytes", total);
                result.put("truncated", total >= maxBytes);
                result.put("mode", mode);
                result.put("content", body);
            } finally {
                if (conn != null) conn.disconnect();
            }
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("code", "web_fetch_failed");
                result.put("error", e.getMessage());
            } catch (Exception ignored) {}
        }
        return result;
    }

    private static String stripTags(String html) {
        StringBuilder out = new StringBuilder();
        boolean inTag = false;
        boolean inScript = false;
        boolean inStyle = false;
        int i = 0;
        while (i < html.length()) {
            char c = html.charAt(i);
            if (c == '<') {
                String lower = html.substring(i).toLowerCase();
                if (lower.startsWith("<script")) { inScript = true; }
                if (lower.startsWith("</script")) { inScript = false; }
                if (lower.startsWith("<style")) { inStyle = true; }
                if (lower.startsWith("</style")) { inStyle = false; }
                inTag = true;
            } else if (c == '>') {
                inTag = false;
            } else if (!inTag && !inScript && !inStyle) {
                out.append(c);
            }
            i++;
        }
        return out.toString().replaceAll("\\s+", " ").trim();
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