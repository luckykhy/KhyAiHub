package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Base64;

/** Bridge tool: understand an image via the configured vision gateway. */
public final class ImageUnderstandTool {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 180_000;
    private static volatile String baseUrl = "";
    private static volatile String accessToken = "";

    private ImageUnderstandTool() {}

    interface Transport {
        Response post(String url, String token, String body) throws java.io.IOException;
    }

    static final class Response {
        final int status;
        final String body;
        Response(int status, String body) {
            this.status = status;
            this.body = body == null ? "" : body;
        }
    }

    public static synchronized JSONObject configure(String rawBaseUrl, String rawToken) {
        try {
            String nextBase = rawBaseUrl == null ? "" : rawBaseUrl.trim();
            String nextToken = rawToken == null ? "" : rawToken.trim();
            if (!nextBase.isEmpty()) {
                URL parsed = new URL(nextBase);
                if (!"http".equalsIgnoreCase(parsed.getProtocol()) && !"https".equalsIgnoreCase(parsed.getProtocol())) {
                    return error("model_not_ready", "视觉网关地址必须是 http/https", "重新填写后端地址");
                }
                while (nextBase.endsWith("/")) nextBase = nextBase.substring(0, nextBase.length() - 1);
            }
            baseUrl = nextBase;
            accessToken = nextToken;
            return new JSONObject().put("ok", true).put("configured", !baseUrl.isEmpty());
        } catch (JSONException e) {
            return fallbackError("model_not_ready", "视觉网关配置序列化失败");
        } catch (Exception e) {
            return fallbackError("model_not_ready", "视觉网关配置失败：" + e.getMessage());
        }
    }

    public static JSONObject handle(JSONObject args) {
        try {
            return run(args, ImageUnderstandTool::httpPost);
        } catch (JSONException e) {
            return fallbackError("image_unreadable", "图像理解回执序列化失败");
        }
    }

    static JSONObject handle(JSONObject args, Transport transport) {
        try {
            return run(args, transport);
        } catch (JSONException e) {
            return fallbackError("image_unreadable", "图像理解回执序列化失败");
        }
    }

    private static JSONObject run(JSONObject args, Transport transport) throws JSONException {
        String question = args.optString("question", null);
        if (question == null || question.trim().isEmpty()) {
            return error("invalid_arguments", "缺少 question 参数", "传入要问的问题");
        }
        question = question.trim();

        int maxTokens = args.optInt("max_tokens", 512);
        if (maxTokens <= 0) maxTokens = 512;

        String path = args.optString("path", null);
        boolean shotNow = args.optBoolean("shot_now", false);

        String imagePath = path;
        if ((imagePath == null || imagePath.trim().isEmpty()) && shotNow) {
            // best-effort: look for last screenshot in common location
            imagePath = "/sdcard/Pictures/Screenshots";
            File d = new File(imagePath);
            if (!d.isDirectory() || d.listFiles() == null || d.listFiles().length == 0) {
                return error("image_unreadable", "未找到可读取的截图", "先用 shot 截图，或传入 path");
            }
            File[] files = d.listFiles();
            File latest = null;
            for (File f : files) {
                if (f.isFile() && (latest == null || f.lastModified() > latest.lastModified())) latest = f;
            }
            if (latest == null) {
                return error("image_unreadable", "未找到可读取的截图", "先用 shot 截图，或传入 path");
            }
            imagePath = latest.getAbsolutePath();
        }

        if (imagePath == null || imagePath.trim().isEmpty()) {
            return error("invalid_arguments", "缺少 path 或 shot_now", "传入图片路径或 shot_now=true");
        }
        File imgFile = new File(imagePath);
        if (!imgFile.isFile()) {
            return error("image_unreadable", "图片文件不存在：" + imagePath, "检查路径是否正确");
        }
        // read + base64
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        try (FileInputStream in = new FileInputStream(imgFile)) {
            byte[] chunk = new byte[8192];
            int n;
            while ((n = in.read(chunk)) != -1) buf.write(chunk, 0, n);
        } catch (java.io.IOException e) {
            return error("image_unreadable", "图片读取失败：" + e.getMessage(), "检查文件权限");
        }
        String b64 = Base64.getEncoder().encodeToString(buf.toByteArray());

        String endpoint = baseUrl;
        String token = accessToken;
        if (endpoint.isEmpty() || token.isEmpty()) {
            StringBuilder missing = new StringBuilder();
            if (endpoint.isEmpty()) missing.append("khyos_connection.apiBaseUrl");
            if (token.isEmpty()) {
                if (missing.length() > 0) missing.append("、");
                missing.append("khyos_connection.accessToken");
            }
            return error("model_not_ready", "视觉模型未就绪：" + missing,
                    "先连接并登录 Khy OS 后端；若已连接，请确认视觉端点已配置");
        }

        String body = "{\"image\":\"" + b64 + "\",\"question\":\"" + escape(question) + "\",\"max_tokens\":" + maxTokens + "}";
        Response response;
        try {
            response = transport.post(endpoint + "/api/vision/understand", token, body);
        } catch (java.io.IOException e) {
            return error("model_not_ready", "视觉网关请求失败：" + e.getMessage(),
                    "确认电脑端 Khy OS 已启动、手机与电脑同网");
        }

        if (response.status >= 500) {
            return error("model_not_ready", "视觉网关返回 HTTP " + response.status, "检查视觉端点配置或稍后重试");
        }
        if (response.status == 401 || response.status == 403) {
            return error("model_not_ready", "视觉网关认证失败 HTTP " + response.status, "重新连接并登录");
        }
        if (response.status < 200 || response.status >= 300) {
            return error("image_unreadable", "视觉网关拒绝请求 HTTP " + response.status + "：" + brief(response.body),
                    "核对图片与问题后重试");
        }

        // parse answer
        String answer = "";
        String model = "";
        try {
            JSONObject r = new JSONObject(response.body);
            answer = r.optString("answer", r.optString("text", ""));
            model = r.optString("model", "");
        } catch (JSONException ignored) {
            answer = response.body;
        }
        if (answer.trim().isEmpty()) {
            return error("model_not_ready", "视觉模型未返回有效答案", "确认模型已下载并就绪");
        }

        JSONObject result = new JSONObject();
        result.put("ok", true);
        result.put("answer", answer);
        result.put("model", model);
        result.put("path", imagePath);
        return result;
    }

    private static String escape(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n");
    }

    private static String brief(String s) {
        if (s == null) return "";
        return s.length() > 200 ? s.substring(0, 200) + "..." : s;
    }

    private static JSONObject error(String code, String message, String fix) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("ok", false);
        o.put("code", code);
        o.put("error", message);
        o.put("fix", fix);
        return o;
    }

    private static JSONObject fallbackError(String code, String message) {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", false);
            o.put("code", code);
            o.put("error", message);
            return o;
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    private static Response httpPost(String url, String token, String body) throws java.io.IOException {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(url);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setDoOutput(true);
            conn.getOutputStream().write(body.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            int status = conn.getResponseCode();
            java.io.InputStream in = (status >= 200 && status < 300) ? conn.getInputStream() : conn.getErrorStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            if (in != null) {
                byte[] chunk = new byte[8192];
                int n;
                while ((n = in.read(chunk)) != -1) buf.write(chunk, 0, n);
                in.close();
            }
            return new Response(status, buf.toString("UTF-8"));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}