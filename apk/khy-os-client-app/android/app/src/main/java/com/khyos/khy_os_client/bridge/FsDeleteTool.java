package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;

public final class FsDeleteTool {

    private static final String TRASH_DIR = "/sdcard/.khyos-trash";

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            boolean dryRun = args.optBoolean("dry_run", true);
            boolean confirm = args.optBoolean("confirm", false);
            boolean dangerous = args.optBoolean("dangerous", false);
            boolean trash = args.optBoolean("trash", true);

            JSONArray paths = args.optJSONArray("paths");
            if (paths == null || paths.length() == 0) {
                result.put("ok", false);
                result.put("error", "paths array required");
                return result;
            }

            JSONArray deleted = new JSONArray();
            JSONArray skipped = new JSONArray();
            JSONArray errors = new JSONArray();
            int total = paths.length();

            for (int i = 0; i < total; i++) {
                String p = paths.optString(i, null);
                if (p == null || p.isEmpty()) continue;
                File f = new File(p);
                if (!f.exists()) {
                    skipped.put(p + " (not found)");
                    continue;
                }

                if (isDangerousPath(p) && !dangerous) {
                    skipped.put(p + " (dangerous path, set dangerous=true)");
                    continue;
                }

                if (dryRun) {
                    deleted.put(p + " (dry_run)");
                    continue;
                }

                if (!confirm) {
                    skipped.put(p + " (confirm required)");
                    continue;
                }

                try {
                    if (trash) {
                        moveToTrash(f);
                    } else {
                        deleteRecursive(f);
                    }
                    deleted.put(p);
                } catch (Exception e) {
                    errors.put(p + ": " + e.getMessage());
                }
            }

            result.put("ok", true);
            result.put("total", total);
            result.put("deleted", deleted);
            result.put("skipped", skipped);
            result.put("errors", errors);
            result.put("dry_run", dryRun);
            result.put("trash", trash);
        } catch (Exception e) {
            try { result.put("ok", false); result.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return result;
    }

    private static boolean isDangerousPath(String path) {
        String norm = path.replace('\\', '/');
        if (norm.equals("/") || norm.equals("/sdcard") || norm.equals("/storage/emulated/0")) return true;
        if (norm.startsWith("/system") || norm.startsWith("/data") || norm.startsWith("/proc") || norm.startsWith("/sys")) return true;
        return false;
    }

    private static void moveToTrash(File f) throws Exception {
        File trashDir = new File(TRASH_DIR);
        if (!trashDir.exists()) trashDir.mkdirs();
        String destName = System.currentTimeMillis() + "_" + f.getName();
        File dest = new File(trashDir, destName);
        if (!f.renameTo(dest)) {
            throw new Exception("rename failed");
        }
    }

    private static void deleteRecursive(File f) {
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteRecursive(c);
            }
        }
        f.delete();
    }
}