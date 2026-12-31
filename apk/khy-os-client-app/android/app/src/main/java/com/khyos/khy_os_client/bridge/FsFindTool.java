package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

public final class FsFindTool {

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            FsSearch.SearchSpec spec = new FsSearch.SearchSpec();

            String name = args.optString("name", null);
            if (name != null && !name.isEmpty()) spec.nameGlob = name;

            String type = args.optString("type", null);
            if (type != null && !type.isEmpty()) spec.type = type;

            if (args.has("min_size")) spec.minSize = args.optLong("min_size", -1);
            if (args.has("max_size")) spec.maxSize = args.optLong("max_size", -1);
            if (args.has("mtime_days")) spec.mtimeDays = args.optInt("mtime_days", -1);
            if (args.has("max_results")) spec.maxResults = args.optInt("max_results", FsSearch.DEFAULT_MAX);

            String scopeStr = args.optString("scope", "storage");
            int scope = 0;
            if (scopeStr.equals("app")) scope = 1;
            else if (scopeStr.equals("all")) scope = 2;
            spec.scope = scope;

            String appPackage = args.optString("app", null);
            if (appPackage != null && !appPackage.isEmpty()) spec.appPackage = appPackage;

            if (scope == 1 && appPackage != null && !appPackage.isEmpty()) {
                String appPath = resolveAppPath(appPackage);
                if (appPath != null) spec.roots = new String[] { appPath };
            }

            FsSearch.SearchResult sr = FsSearch.search(spec);

            JSONArray entries = new JSONArray();
            for (FsSearch.SearchEntry e : sr.entries) {
                entries.put(e.toJson());
            }
            result.put("entries", entries);
            result.put("count", sr.entries.size());
            result.put("truncated", sr.truncated);
            result.put("scanned", sr.scanned);
            result.put("roots_scanned", sr.rootsScanned);
            result.put("ok", true);
        } catch (Exception e) {
            try { result.put("ok", false); result.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return result;
    }

    private static String resolveAppPath(String packageName) {
        try {
            Process p = Runtime.getRuntime().exec(new String[] { "sh", "-c",
                "pm path " + packageName + " 2>/dev/null | head -1" });
            java.io.BufferedReader r = new java.io.BufferedReader(
                new java.io.InputStreamReader(p.getInputStream()));
            String line = r.readLine();
            r.close();
            p.waitFor();
            if (line != null && line.startsWith("package:")) {
                String apkPath = line.substring("package:".length()).trim();
                int idx = apkPath.lastIndexOf('/');
                if (idx > 0) return apkPath.substring(0, idx);
            }
        } catch (Exception ignored) {}
        return null;
    }
}