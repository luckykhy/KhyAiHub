package com.khyos.khy_os_client.bridge;

import java.io.File;
import java.util.*;

public final class FsSearch {

    public static final String[] SKIP_DIRS = {
        "/proc", "/sys", "/dev", "/sdcard/Android/data", "/sdcard/Android/obb"
    };

    public static final int HARD_CAP = 2000;
    public static final int DEFAULT_MAX = 200;

    public static class SearchSpec {
        public String[] roots = new String[] { "/sdcard" };
        public String nameGlob = null;
        public String type = null;
        public long minSize = -1;
        public long maxSize = -1;
        public int mtimeDays = -1;
        public int maxResults = DEFAULT_MAX;
        public int scope = 0;
        public String appPackage = null;
    }

    public static class SearchEntry {
        public String path;
        public String name;
        public boolean isDir;
        public long size;
        public long mtime;

        public SearchEntry(String path, String name, boolean isDir, long size, long mtime) {
            this.path = path;
            this.name = name;
            this.isDir = isDir;
            this.size = size;
            this.mtime = mtime;
        }

        public org.json.JSONObject toJson() throws org.json.JSONException {
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("path", path);
            o.put("name", name);
            o.put("type", isDir ? "dir" : "file");
            o.put("size", size);
            o.put("mtime", mtime);
            return o;
        }
    }

    public static class SearchResult {
        public List<SearchEntry> entries = new ArrayList<>();
        public boolean truncated = false;
        public int scanned = 0;
        public List<String> roots = new ArrayList<>();
        public int rootsScanned = 0;
    }

    public static SearchResult search(SearchSpec spec) {
        SearchResult result = new SearchResult();
        if (spec.roots != null) {
            for (String r : spec.roots) result.roots.add(r);
        }
        long now = System.currentTimeMillis();
        long mtimeCutoff = spec.mtimeDays > 0 ? now - (long) spec.mtimeDays * 86400000L : -1;

        int cap = Math.min(spec.maxResults > 0 ? spec.maxResults : DEFAULT_MAX, HARD_CAP);
        if (cap <= 0) cap = DEFAULT_MAX;

        for (String root : spec.roots) {
            if (root == null || root.isEmpty()) continue;
            File rootFile = new File(root);
            if (!rootFile.exists() || !rootFile.isDirectory()) continue;
            result.rootsScanned++;
            walk(rootFile, spec, result, cap, mtimeCutoff, now);
            if (result.truncated) break;
        }
        return result;
    }

    private static void walk(File dir, SearchSpec spec, SearchResult result, int cap, long mtimeCutoff, long now) {
        if (result.entries.size() >= cap) {
            result.truncated = true;
            return;
        }
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File f : children) {
            if (result.entries.size() >= cap) {
                result.truncated = true;
                return;
            }
            result.scanned++;
            String path = f.getAbsolutePath();
            if (isSkipDir(path)) continue;
            if (spec.type != null) {
                if (spec.type.equals("file") && f.isDirectory()) continue;
                if (spec.type.equals("dir") && !f.isDirectory()) continue;
            }
            if (spec.nameGlob != null && !matchGlob(f.getName(), spec.nameGlob)) continue;
            if (spec.minSize >= 0 && f.length() < spec.minSize) continue;
            if (spec.maxSize >= 0 && f.length() > spec.maxSize) continue;
            if (mtimeCutoff >= 0 && f.lastModified() < mtimeCutoff) continue;

            result.entries.add(new SearchEntry(path, f.getName(), f.isDirectory(), f.length(), f.lastModified()));

            if (f.isDirectory() && !isSkipDir(path)) {
                walk(f, spec, result, cap, mtimeCutoff, now);
            }
        }
    }

    private static boolean isSkipDir(String path) {
        if (path == null) return false;
        String norm = path.replace('\\', '/');
        for (String skip : SKIP_DIRS) {
            if (norm.equals(skip) || norm.startsWith(skip + "/")) return true;
        }
        return false;
    }

    public static boolean matchGlob(String text, String glob) {
        if (text == null) text = "";
        if (glob == null) return true;
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < glob.length(); i++) {
            char c = glob.charAt(i);
            if (c == '*') sb.append(".*");
            else if (c == '?') sb.append(".");
            else if ("\\.^$+{}[]|()".indexOf(c) >= 0) sb.append("\\").append(c);
            else sb.append(c);
        }
        return text.matches(sb.toString());
    }
}