package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.system.Os;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Map;

/** Persists Amoo write-tool output for the PC keepalive to pull into the workspace. */
public final class AmooArtifactStore {
    public static final String DIR = "/sdcard/bridge-amoobridge/amoo-artifacts";
    public static final String MANIFEST = "manifest.json";
    public static final String WORKSPACE_FILE = "workspace.txt";
    private static final int MAX_FILE_BYTES = 16 * 1024 * 1024;
    private static final String CLOUD_PREFIX = "/root/.openclaw/workspace-main/";

    private AmooArtifactStore() {}

    public static synchronized JSONArray publish(Context context, JSONArray toolCalls,
                                                  String runId, boolean nativeAgent) {
        JSONArray published = new JSONArray();
        if (toolCalls == null || toolCalls.length() == 0) return published;
        try {
            File dir = new File(DIR);
            if (!dir.exists() && !dir.mkdirs()) return published;
            Map<String, JSONObject> files = readManifest(dir);
            for (int i = 0; i < toolCalls.length(); i++) {
                JSONObject call = toolCalls.optJSONObject(i);
                if (call == null || !"write".equals(call.optString("name", ""))) continue;
                if (nativeAgent && !hasSuccessfulResult(call)) continue;
                JSONObject args = arguments(call);
                if (args == null) continue;
                String path = safeRelativePath(firstString(args, "path", "file_path", "filePath"));
                String content = args.optString("content", "");
                if (path.isEmpty() || content.getBytes(StandardCharsets.UTF_8).length > MAX_FILE_BYTES) continue;
                try {
                    File target = new File(dir, path);
                    String canonicalDir = dir.getCanonicalPath() + File.separator;
                    if (!target.getCanonicalPath().startsWith(canonicalDir)) continue;
                    File parent = target.getParentFile();
                    if (parent != null && !parent.exists() && !parent.mkdirs()) continue;
                    byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
                    writeAtomic(target, bytes);
                    String sha = sha256(bytes);
                    JSONObject entry = new JSONObject()
                            .put("path", path)
                            .put("name", target.getName())
                            .put("size", bytes.length)
                            .put("sha256", sha)
                            .put("run_id", runId == null ? "" : runId)
                            .put("source", nativeAgent ? "native_result" : "write_arguments")
                            .put("absolute_path", target.getAbsolutePath())
                            .put("updated_at", System.currentTimeMillis());
                    files.put(path, entry);
                    published.put(new JSONObject()
                            .put("path", path)
                            .put("size", bytes.length)
                            .put("sha256", sha)
                            .put("run_id", runId == null ? "" : runId)
                            .put("source", nativeAgent ? "native_result" : "write_arguments")
                            .put("absolute_path", target.getAbsolutePath()));
                } catch (Throwable error) {
                    Log.w("AmooArtifactStore", "artifact_publish_failed:" + error.getClass().getSimpleName());
                }
            }
            if (published.length() > 0) writeManifest(dir, files);
        } catch (Throwable error) {
            Log.w("AmooArtifactStore", "artifact_store_failed:" + error.getClass().getSimpleName());
        }
        return published;
    }

    /**
     * Amoo history carries a write call's arguments either as a JSON object or
     * as an encoded JSON string; a string form used to be dropped silently,
     * which is why a successful write could publish zero artifacts.
     */
    static JSONObject arguments(JSONObject call) {
        if (call == null) return null;
        JSONObject args = call.optJSONObject("arguments");
        if (args != null) return args;
        String encoded = call.optString("arguments", "");
        if (encoded.isEmpty()) return null;
        try {
            return new JSONObject(encoded);
        } catch (org.json.JSONException ignored) {
            return null;
        }
    }

    private static String firstString(JSONObject args, String... keys) {
        for (String key : keys) {
            Object value = args.opt(key);
            if (value instanceof String) return (String) value;
        }
        return "";
    }

    static boolean hasSuccessfulResult(JSONObject call) {
        JSONObject result = call.optJSONObject("result");
        if (result != null) {
            if (!result.optBoolean("success", true) || !result.optBoolean("ok", true)) return false;
            if (!result.optString("errorMessage", "").isEmpty()
                    || !result.optString("error", "").isEmpty()) return false;
            return true;
        }
        String status = call.optString("status", "").toLowerCase(java.util.Locale.US);
        return "succeeded".equals(status) || "success".equals(status)
                || "completed".equals(status) || "done".equals(status);
    }

    public static String workspacePath() {
        try {
            File file = new File(DIR, WORKSPACE_FILE);
            if (!file.exists()) return DIR;
            String value = new String(readAll(file), StandardCharsets.UTF_8).trim();
            return value.isEmpty() ? DIR : value;
        } catch (Throwable ignored) {
            return DIR;
        }
    }

    public static String safeRelativePath(String input) {
        String path = String.valueOf(input == null ? "" : input).trim().replace('\\', '/');
        if (path.startsWith(CLOUD_PREFIX)) path = path.substring(CLOUD_PREFIX.length());
        if (path.isEmpty() || path.startsWith("/") || path.matches("^[A-Za-z]:.*")
                || path.indexOf('\0') >= 0 || path.length() > 240 || MANIFEST.equals(path)) {
            return "";
        }
        String[] parts = path.split("/", -1);
        StringBuilder out = new StringBuilder();
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) return "";
            if (out.length() > 0) out.append('/');
            out.append(part);
        }
        return out.toString();
    }

    private static Map<String, JSONObject> readManifest(File dir) {
        Map<String, JSONObject> files = new LinkedHashMap<String, JSONObject>();
        try {
            File file = new File(dir, MANIFEST);
            if (!file.exists()) return files;
            byte[] bytes = readAll(file);
            if (bytes.length > 2 * 1024 * 1024) return files;
            JSONObject manifest = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
            JSONArray rows = manifest.optJSONArray("files");
            if (rows == null) return files;
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row == null) continue;
                String path = safeRelativePath(row.optString("path", ""));
                if (!path.isEmpty()) files.put(path, row);
            }
        } catch (Throwable ignored) {
            // A missing or malformed manifest must not block new artifacts.
        }
        return files;
    }

    private static void writeManifest(File dir, Map<String, JSONObject> files) throws Exception {
        JSONArray rows = new JSONArray();
        for (JSONObject row : files.values()) rows.put(row);
        byte[] bytes = new JSONObject()
                .put("version", 1)
                .put("updated_at", System.currentTimeMillis())
                .put("files", rows)
                .toString(2)
                .getBytes(StandardCharsets.UTF_8);
        writeAtomic(new File(dir, MANIFEST), bytes);
    }

    private static void writeAtomic(File target, byte[] bytes) throws Exception {
        File tmp = new File(target.getParentFile(), target.getName() + ".tmp-" + System.nanoTime());
        FileOutputStream out = new FileOutputStream(tmp);
        try {
            out.write(bytes);
            out.flush();
            out.getFD().sync();
        } finally {
            out.close();
        }
        try {
            Os.rename(tmp.getAbsolutePath(), target.getAbsolutePath());
        } catch (Throwable error) {
            if (!tmp.renameTo(target)) throw error;
        }
    }

    private static byte[] readAll(File file) throws Exception {
        FileInputStream in = new FileInputStream(file);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = in.read(buffer)) >= 0) out.write(buffer, 0, count);
            return out.toByteArray();
        } finally {
            in.close();
        }
    }

    private static String sha256(byte[] bytes) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder out = new StringBuilder(digest.length * 2);
        for (byte value : digest) out.append(String.format(java.util.Locale.US, "%02x", value & 0xff));
        return out.toString();
    }
}
