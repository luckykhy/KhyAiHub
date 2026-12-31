package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;

/** Bridge tool: manage a local artifact manifest (sha256, size, source, time). */
public final class ArtifactStoreTool {
    private static final String DEFAULT_DIR = "/sdcard/bridge-amoobridge/amoo-artifacts";
    private static final String MANIFEST = "manifest.json";

    private ArtifactStoreTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String op = args.optString("op", "list");
            String dir = args.optString("dir", DEFAULT_DIR);
            File base = new File(dir);
            if (!base.exists()) base.mkdirs();
            File manifestFile = new File(base, MANIFEST);

            if (op.equals("list")) {
                JSONArray arr = new JSONArray();
                File[] files = base.listFiles();
                if (files != null) {
                    for (File f : files) {
                        if (f.isFile() && !f.getName().equals(MANIFEST)) {
                            JSONObject o = new JSONObject();
                            o.put("name", f.getName());
                            o.put("path", f.getAbsolutePath());
                            o.put("bytes", f.length());
                            o.put("sha256", sha256(f));
                            o.put("mtime", f.lastModified());
                            arr.put(o);
                        }
                    }
                }
                result.put("ok", true);
                result.put("dir", base.getAbsolutePath());
                result.put("artifacts", arr);
                result.put("count", arr.length());
            } else if (op.equals("get")) {
                String id = args.optString("id", null);
                if (id == null || id.isEmpty()) {
                    return error("invalid_arguments", "缺少 id", "传入文件名或路径");
                }
                File target = new File(id);
                if (!target.isAbsolute()) target = new File(base, id);
                if (!target.isFile()) {
                    return error("artifact_not_found", "产物不存在：" + id, "用 list 查看现有产物");
                }
                result.put("ok", true);
                result.put("path", target.getAbsolutePath());
                result.put("bytes", target.length());
                result.put("sha256", sha256(target));
            } else if (op.equals("delete")) {
                String id = args.optString("id", null);
                if (id == null || id.isEmpty()) {
                    return error("invalid_arguments", "缺少 id", "传入文件名或路径");
                }
                File target = new File(id);
                if (!target.isAbsolute()) target = new File(base, id);
                if (!target.isFile()) {
                    return error("artifact_not_found", "产物不存在：" + id, "用 list 查看现有产物");
                }
                boolean deleted = target.delete();
                result.put("ok", deleted);
                if (!deleted) {
                    result.put("code", "delete_failed");
                    result.put("error", "删除失败：" + target.getAbsolutePath());
                }
            } else if (op.equals("verify")) {
                String id = args.optString("id", null);
                if (id == null || id.isEmpty()) {
                    return error("invalid_arguments", "缺少 id", "传入文件名或路径");
                }
                File target = new File(id);
                if (!target.isAbsolute()) target = new File(base, id);
                if (!target.isFile()) {
                    return error("artifact_not_found", "产物不存在：" + id, "用 list 查看现有产物");
                }
                String actual = sha256(target);
                String expected = args.optString("sha256", null);
                result.put("ok", true);
                result.put("path", target.getAbsolutePath());
                result.put("sha256", actual);
                result.put("bytes", target.length());
                if (expected != null && !expected.isEmpty()) {
                    boolean match = expected.equalsIgnoreCase(actual);
                    result.put("verified", match);
                    if (!match) {
                        result.put("code", "checksum_mismatch");
                        result.put("error", "校验失败：期望 " + expected + "，实际 " + actual);
                        result.put("ok", false);
                    }
                } else {
                    result.put("verified", true);
                }
            } else {
                return error("invalid_arguments", "未知 op：" + op, "op 取 list/get/delete/verify");
            }
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("code", "artifact_failed");
                result.put("error", e.getMessage());
            } catch (Exception ignored) {}
        }
        return result;
    }

    private static String sha256(File f) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            try (FileInputStream in = new FileInputStream(f)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) md.update(buf, 0, n);
            }
            byte[] d = md.digest();
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format("%02x", b & 0xff));
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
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