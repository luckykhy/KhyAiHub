package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** Bridge tool: generate images through the configured Khy OS image gateway. */
public final class ImageGenTool {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 180_000;
    private static final int MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
    private static volatile String baseUrl = "";
    private static volatile String accessToken = "";

    private ImageGenTool() {}

    interface Transport {
        Response post(String url, String token, String body) throws IOException;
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
                    return error("image_endpoint_unavailable", "图片网关地址必须是 http/https", "在 Khy OS 连接设置中重新填写后端地址");
                }
                while (nextBase.endsWith("/")) nextBase = nextBase.substring(0, nextBase.length() - 1);
            }
            baseUrl = nextBase;
            accessToken = nextToken;
            return new JSONObject().put("ok", true).put("configured", !baseUrl.isEmpty());
        } catch (JSONException e) {
            return fallbackError("image_endpoint_unavailable", "图片网关配置序列化失败");
        } catch (Exception e) {
            return error("image_endpoint_unavailable", "图片网关地址无效：" + e.getMessage(), "在 Khy OS 连接设置中重新填写后端地址");
        }
    }

    public static JSONObject handle(JSONObject args) {
        try {
            return run(args, ImageGenTool::httpPost);
        } catch (JSONException e) {
            return fallbackError("image_gen_failed", "图片生成回执序列化失败");
        }
    }

    static JSONObject handle(JSONObject args, Transport transport) {
        try {
            return run(args, transport);
        } catch (JSONException e) {
            return fallbackError("image_gen_failed", "图片生成回执序列化失败");
        }
    }

    private static JSONObject run(JSONObject args, Transport transport) throws JSONException {
        ImageGenSpec.Result parsed = ImageGenSpec.parse(args);
        if (!parsed.isOk()) return error(parsed.errorCode, parsed.message, parsed.fix);

        String endpoint = baseUrl;
        String token = accessToken;
        if (endpoint.isEmpty() || token.isEmpty()) {
            StringBuilder missing = new StringBuilder();
            if (endpoint.isEmpty()) missing.append("khyos_connection.apiBaseUrl");
            if (token.isEmpty()) {
                if (missing.length() > 0) missing.append("、");
                missing.append("khyos_connection.accessToken");
            }
            return error("image_endpoint_unavailable", "图片网关未配置：" + missing,
                    "先连接并登录 Khy OS 后端；若已连接，请确认 /api/image/backends 显示 anyConfigured=true");
        }

        ImageGenSpec.Params params = parsed.params;
        Response response;
        try {
            response = transport.post(endpoint + "/api/image/generate", token, params.toJson().toString());
        } catch (IOException e) {
            return error("image_endpoint_unavailable", "图片网关请求失败：" + e.getMessage(),
                    "确认电脑端 Khy OS 已启动、手机与电脑同网，并检查 /api/image/backends");
        }

        if (response.status >= 500) {
            return error("image_endpoint_unavailable", "图片网关返回 HTTP " + response.status + "：" + brief(response.body),
                    "检查电脑端图片后端配置（/api/image/backends），或稍后重试");
        }
        if (response.status == 401 || response.status == 403) {
            return error("image_endpoint_unavailable", "图片网关认证失败 HTTP " + response.status,
                    "重新连接 Khy OS 后端并登录后重试");
        }
        if (response.status < 200 || response.status >= 300) {
            return error("image_gen_failed", "图片网关拒绝请求 HTTP " + response.status + "：" + brief(response.body),
                    "核对 prompt/size/n 后重试；参数无误请检查网关日志");
        }

        final JSONObject payload;
        try {
            payload = new JSONObject(response.body);
        } catch (JSONException e) {
            return error("image_gen_failed", "图片网关返回的不是合法 JSON", "检查电脑端 /api/image/generate 实现后重试");
        }
        if (!payload.optBoolean("success", false)) {
            String code = payload.optString("code", "");
            if ("NO_BACKEND".equalsIgnoreCase(code) || payload.has("error") && response.body.contains("NO_BACKEND")) {
                return error("image_endpoint_unavailable", "图片网关未配置图片后端：" + payload.optString("error", ""),
                        "在电脑端配置 KHY_IMAGE_GEN_* 或本地 SD WebUI 后重试");
            }
            return error("image_gen_failed", "图片网关生成失败：" + payload.optString("error", brief(response.body)),
                    "检查提示词或电脑端图片后端状态后重试");
        }

        JSONArray images = payload.optJSONArray("images");
        if (images == null || images.length() == 0) {
            return error("image_gen_failed", "图片网关没有返回图像", "检查电脑端图片后端返回格式后重试");
        }

        JSONArray artifacts = new JSONArray();
        try {
            for (int i = 0; i < images.length(); i++) {
                JSONObject image = images.optJSONObject(i);
                if (image == null) return error("image_gen_failed", "图片网关返回了空图像条目", "检查电脑端图片后端返回格式后重试");
                String base64 = image.optString("base64", "");
                String mime = image.optString("mime", "");
                if (base64.isEmpty()) {
                    String dataUrl = image.optString("dataUrl", image.optString("data_url", ""));
                    int comma = dataUrl.indexOf(',');
                    if (dataUrl.startsWith("data:") && comma > 5) {
                        if (mime.isEmpty()) mime = dataUrl.substring(5, dataUrl.indexOf(';'));
                        base64 = dataUrl.substring(comma + 1);
                    }
                }
                if (base64.isEmpty()) return error("image_gen_failed", "图片网关未返回 base64 图像", "检查电脑端图片后端返回格式后重试");
                byte[] bytes = decodeBase64(base64);
                if (mime.isEmpty()) mime = sniffMime(bytes);
                JSONObject saved = saveImages(params, bytes, mime, i);
                artifacts.put(saved);
            }
        } catch (SecurityException e) {
            return error("permission_denied", "图片保存被系统拒绝：" + e.getMessage(), "授予 App 所有文件访问权限，或把 save_dir 改到 /sdcard/Download");
        } catch (IOException e) {
            return error("permission_denied", "图片无法写入 " + params.saveDir + "：" + e.getMessage(), "确认目录可写，或把 save_dir 改到 /sdcard/Download");
        } catch (IllegalArgumentException e) {
            return error("image_gen_failed", "图片网关返回的 base64 无效", "检查电脑端图片后端返回格式后重试");
        }

        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("artifacts", artifacts);
        out.put("backend", payload.optString("backend", ""));
        out.put("model", payload.optString("model", ""));
        out.put("size", payload.optString("size", params.size));
        return out;
    }

    private static JSONObject saveImages(ImageGenSpec.Params params, byte[] bytes, String mime, int index) throws IOException, JSONException {
        String date = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
        File dir = new File(params.saveDir, date);
        if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("无法创建目录 " + dir.getAbsolutePath());
        }
        String canonical = dir.getCanonicalPath() + File.separator;
        String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.ROOT).format(new Date());
        File target = new File(dir, "image-gen-" + stamp + "-" + System.nanoTime() + "-" + index + extensionForMime(mime));
        if (!target.getCanonicalPath().startsWith(canonical)) throw new IOException("保存路径越界");
        writeAtomic(target, bytes);
        byte[] readBack = readAll(target);
        if (readBack.length != bytes.length || MessageDigest.isEqual(bytes, readBack) == false) {
            throw new IOException("落盘校验失败");
        }
        return new JSONObject()
                .put("path", target.getAbsolutePath())
                .put("bytes", bytes.length)
                .put("sha256", sha256(bytes))
                .put("mime", mime);
    }

    private static Response httpPost(String url, String token, String body) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
        connection.setReadTimeout(READ_TIMEOUT_MS);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        connection.setRequestProperty("Authorization", "Bearer " + token);
        try {
            try (OutputStream out = connection.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            return new Response(status, stream == null ? "" : new String(readAll(stream), StandardCharsets.UTF_8));
        } finally {
            connection.disconnect();
        }
    }

    private static byte[] decodeBase64(String value) {
        String clean = value.replaceAll("\\s", "");
        return decodeBase64Native(clean);
    }

    private static byte[] decodeBase64Native(String input) {
        final String alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int[] buffer = new int[4];
        int count = 0;
        for (int i = 0; i < input.length(); i++) {
            char c = input.charAt(i);
            if (c == '=') break;
            int value = alphabet.indexOf(c);
            if (value < 0) throw new IllegalArgumentException("invalid base64 character");
            buffer[count++] = value;
            if (count == 4) {
                out.write((buffer[0] << 2) | (buffer[1] >> 4));
                out.write(((buffer[1] & 0x0f) << 4) | (buffer[2] >> 2));
                out.write(((buffer[2] & 0x03) << 6) | buffer[3]);
                count = 0;
            }
        }
        if (count == 1) throw new IllegalArgumentException("invalid base64 length");
        if (count == 2) out.write((buffer[0] << 2) | (buffer[1] >> 4));
        if (count == 3) {
            out.write((buffer[0] << 2) | (buffer[1] >> 4));
            out.write(((buffer[1] & 0x0f) << 4) | (buffer[2] >> 2));
        }
        return out.toByteArray();
    }

    private static String sniffMime(byte[] bytes) {
        if (bytes.length >= 8 && (bytes[0] & 0xff) == 0x89 && bytes[1] == 'P' && bytes[2] == 'N' && bytes[3] == 'G') return "image/png";
        if (bytes.length >= 3 && (bytes[0] & 0xff) == 0xff && (bytes[1] & 0xff) == 0xd8) return "image/jpeg";
        if (bytes.length >= 6 && bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F') return "image/gif";
        if (bytes.length >= 12 && bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F' && bytes[8] == 'W') return "image/webp";
        return "application/octet-stream";
    }

    private static String extensionForMime(String mime) {
        if ("image/jpeg".equalsIgnoreCase(mime)) return ".jpg";
        if ("image/webp".equalsIgnoreCase(mime)) return ".webp";
        if ("image/gif".equalsIgnoreCase(mime)) return ".gif";
        return ".png";
    }

    private static void writeAtomic(File target, byte[] bytes) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("无法创建目录 " + parent);
        File temp = new File(target.getAbsolutePath() + ".tmp-" + System.nanoTime());
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(bytes);
            out.flush();
        } finally {
            if (!temp.renameTo(target)) {
                if (!temp.delete()) throw new IOException("无法发布文件 " + target);
                throw new IOException("无法重命名临时文件 " + temp);
            }
        }
    }

    private static byte[] readAll(File file) throws IOException {
        try (InputStream in = new java.io.FileInputStream(file)) {
            return readAll(in);
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        int total = 0;
        while ((read = in.read(buffer)) >= 0) {
            total += read;
            if (total > MAX_RESPONSE_BYTES) throw new IOException("response too large");
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    private static String sha256(byte[] bytes) throws IOException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder out = new StringBuilder(digest.length * 2);
            for (byte value : digest) out.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            return out.toString();
        } catch (Exception e) {
            throw new IOException("SHA-256 unavailable", e);
        }
    }

    private static String brief(String value) {
        if (value == null) return "";
        String oneLine = value.replaceAll("\\s+", " ").trim();
        return oneLine.length() > 240 ? oneLine.substring(0, 240) : oneLine;
    }

    private static JSONObject error(String code, String message, String fix) {
        try {
            return new JSONObject().put("ok", false).put("code", code).put("message", message).put("fix", fix);
        } catch (JSONException e) {
            return fallbackError(code, message);
        }
    }

    private static JSONObject fallbackError(String code, String message) {
        try {
            return new JSONObject().put("ok", false).put("code", code).put("message", message).put("fix", "检查参数与图片网关配置后重试");
        } catch (JSONException ignored) {
            return new JSONObject();
        }
    }
}
