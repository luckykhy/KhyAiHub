package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.Locale;
import java.util.Map;

/** Bridge entry point for the read-only APK analyzer. */
public final class ApkAnalyzeTool {
    private static final int DEFAULT_MAX_MD = 200000;
    private static final int MIN_MAX_MD = 2000;
    private static final int MAX_MAX_MD = 2000000;

    private ApkAnalyzeTool() {
    }

    public static JSONObject handle(JSONObject args) {
        try {
            return run(args);
        } catch (JSONException e) {
            return unexpectedJsonError(e);
        }
    }

    private static JSONObject run(JSONObject args) throws JSONException {
        if (args == null) return error("invalid_arguments", "缺少参数对象", "传 {\"path\":\"/sdcard/Download/app.apk\"} 后重试");
        Object pathValue = args.opt("path");
        if (!(pathValue instanceof String) || ((String) pathValue).trim().isEmpty()) {
            return error("invalid_arguments", "path 必填且必须是字符串", "把 APK 的绝对路径放进 path，例如 /sdcard/Download/app.apk");
        }
        String format = "md";
        if (args.has("format")) {
            Object formatValue = args.opt("format");
            if (!(formatValue instanceof String)) {
                return error("invalid_arguments", "format 必须是字符串", "format 只能取 md、json 或 both");
            }
            format = ((String) formatValue).trim().toLowerCase(Locale.ROOT);
            if (!format.equals("md") && !format.equals("json") && !format.equals("both")) {
                return error("invalid_arguments", "format 不支持：" + format, "format 只能取 md、json 或 both");
            }
        }
        long maxMd = DEFAULT_MAX_MD;
        if (args.has("max_md")) {
            Object maxValue = args.opt("max_md");
            if (!(maxValue instanceof Number)) {
                return error("invalid_arguments", "max_md 必须是数字", "max_md 取 2000 到 2000000 之间的整数");
            }
            maxMd = ((Number) maxValue).longValue();
        }
        maxMd = Math.max(MIN_MAX_MD, Math.min(MAX_MAX_MD, maxMd));

        File apk = new File(((String) pathValue).trim());
        if (!apk.exists()) {
            return error("not_found", "APK 不存在：" + apk.getAbsolutePath(), "确认路径存在，并把 APK 放到 /sdcard/Download 后重试");
        }
        if (!apk.isFile()) {
            return error("invalid_arguments", "path 指向目录而不是 APK 文件", "path 必须指向一个 .apk 普通文件");
        }
        if (!apk.canRead()) {
            return error("permission_denied", "APK 不可读：" + apk.getAbsolutePath(), "授予 App 所有文件访问权限，或改传 /sdcard/Download 下可读 APK");
        }

        try {
            ApkAnalyzer.Report report = ApkAnalyzer.analyze(apk);
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("path", apk.getAbsolutePath());
            out.put("format", format);
            out.put("max_md", maxMd);
            if (format.equals("md") || format.equals("both")) {
                String markdown = truncateMarkdown(report.markdown, (int) maxMd);
                out.put("markdown", markdown);
                out.put("markdown_truncated", markdown.length() < report.markdown.length());
            }
            if (format.equals("json") || format.equals("both")) {
                out.put("report", new JSONObject(ApkAnalyzer.toJson(report.data)));
            }
            if (format.equals("md")) out.put("summary", summary(report.data));
            return out;
        } catch (ApkAnalyzer.AnalyzeException e) {
            return error("apk_unreadable", e.getMessage(), "确认文件是完整 APK/ZIP；损坏包请重新复制后重试");
        } catch (SecurityException e) {
            return error("permission_denied", "系统拒绝读取 APK：" + e.getMessage(), "授予 App 所有文件访问权限，或改传 /sdcard/Download 下可读 APK");
        } catch (IOException e) {
            return error("apk_unreadable", "读取 APK 失败：" + e.getMessage(), "确认文件是完整 APK/ZIP，且存储没有读写错误");
        } catch (RuntimeException e) {
            return error("apk_unreadable", "APK 解析失败：" + e.getMessage(), "确认文件是完整 APK/ZIP；若仍失败请换一个 APK 验证");
        }
    }

    private static JSONObject summary(Map<String, Object> report) throws JSONException {
        Map<String, Object> manifest = asMap(report.get("manifest"));
        Map<String, Object> apk = asMap(report.get("apk"));
        Map<String, Object> signing = asMap(report.get("signing"));
        JSONObject summary = new JSONObject();
        summary.put("package", string(manifest.get("package")));
        summary.put("version_code", string(manifest.get("version_code")));
        summary.put("version_name", string(manifest.get("version_name")));
        summary.put("permission_count", number(manifest.get("permission_count")));
        summary.put("apk_sha256", string(apk.get("sha256")));
        JSONObject schemes = new JSONObject();
        schemes.put("v2", asMap(signing.get("v2")).get("present"));
        schemes.put("v3", asMap(signing.get("v3")).get("present"));
        schemes.put("v3_1", asMap(signing.get("v3_1")).get("present"));
        summary.put("signing", schemes);
        return summary;
    }

    private static String truncateMarkdown(String markdown, int maxMd) {
        if (markdown == null || markdown.length() <= maxMd) return markdown == null ? "" : markdown;
        String marker = "\n\n[truncated at " + maxMd + " chars; increase max_md]";
        if (marker.length() >= maxMd) return marker.substring(0, maxMd);
        return markdown.substring(0, maxMd - marker.length()) + marker;
    }

    private static JSONObject error(String code, String message, String fix) throws JSONException {
        JSONObject out = new JSONObject();
        out.put("ok", false);
        out.put("code", code);
        out.put("message", message);
        out.put("fix", fix);
        return out;
    }

    private static JSONObject unexpectedJsonError(JSONException error) {
        try {
            return error("apk_unreadable", "APK 分析结果序列化失败：" + error.getMessage(),
                    "确认 APK 完整后重试；若仍失败请换一个 APK 验证");
        } catch (JSONException ignored) {
            JSONObject fallback = new JSONObject();
            try {
                fallback.put("ok", false);
                fallback.put("code", "apk_unreadable");
                fallback.put("message", "APK 分析结果序列化失败");
                fallback.put("fix", "确认 APK 完整后重试");
            } catch (JSONException ignoredAgain) {
                // Keep the bridge call from escaping as an anonymous JSONException.
            }
            return fallback;
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object value) {
        return value instanceof Map ? (Map<String, Object>) value : java.util.Collections.emptyMap();
    }

    private static String string(Object value) {
        return value == null ? "" : String.valueOf(value);
    }

    private static long number(Object value) {
        return value instanceof Number ? ((Number) value).longValue() : 0L;
    }
}
