package com.khyos.khy_os_client.mgmt;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * Original-value journal for settings and appops mutations.
 *
 * The task is "record the original value before every change, support one-key
 * restore". Keeping the previous value only in memory would silently lose the
 * restore path after a process restart, so the default store persists a small
 * JSON document under the app's private files dir. Identical targets collapse
 * to the first-seen original: setting brightness twice must still restore to
 * the value from before the first change, not the value from the second.
 */
public final class SettingsJournal {

    public interface Store {
        JSONObject load();
        void save(JSONObject data);
    }

    private final Store store;
    private JSONObject data;

    public SettingsJournal(Store store) {
        this.store = store;
        this.data = normalize(store.load());
    }

    /**
     * Records a setting's original value. Returns true when this target was
     * not already journaled (caller uses that to roll back the record if the
     * put itself fails), false when the first-seen original was preserved.
     */
    public synchronized boolean recordSetting(String namespace, String key, String previousRaw) {
        JSONArray list = settingsArray();
        for (int i = 0; i < list.length(); i++) {
            JSONObject e = list.optJSONObject(i);
            if (e != null && namespace.equals(e.optString("namespace"))
                    && key.equals(e.optString("key"))) {
                return false;
            }
        }
        JSONObject entry = new JSONObject();
        put(entry, "namespace", namespace);
        put(entry, "key", key);
        put(entry, "previous", previousRaw == null ? "null" : previousRaw);
        put(entry, "recorded_at", System.currentTimeMillis());
        list.put(entry);
        save();
        return true;
    }

    public synchronized void removeSetting(String namespace, String key) {
        JSONArray list = settingsArray();
        boolean changed = false;
        for (int i = list.length() - 1; i >= 0; i--) {
            JSONObject e = list.optJSONObject(i);
            if (e != null && namespace.equals(e.optString("namespace"))
                    && key.equals(e.optString("key"))) {
                list.remove(i);
                changed = true;
            }
        }
        if (changed) {
            save();
        }
    }

    public synchronized boolean recordAppop(String pkg, String op, String previousMode,
                                            String previousRaw) {
        JSONArray list = appopsArray();
        for (int i = 0; i < list.length(); i++) {
            JSONObject e = list.optJSONObject(i);
            if (e != null && pkg.equals(e.optString("package"))
                    && op.equals(e.optString("op"))) {
                return false;
            }
        }
        JSONObject entry = new JSONObject();
        put(entry, "package", pkg);
        put(entry, "op", op);
        put(entry, "previous_mode", previousMode == null ? "" : previousMode);
        put(entry, "previous_raw", previousRaw == null ? "" : previousRaw);
        put(entry, "recorded_at", System.currentTimeMillis());
        list.put(entry);
        save();
        return true;
    }

    public synchronized void removeAppop(String pkg, String op) {
        JSONArray list = appopsArray();
        boolean changed = false;
        for (int i = list.length() - 1; i >= 0; i--) {
            JSONObject e = list.optJSONObject(i);
            if (e != null && pkg.equals(e.optString("package"))
                    && op.equals(e.optString("op"))) {
                list.remove(i);
                changed = true;
            }
        }
        if (changed) {
            save();
        }
    }

    public synchronized JSONArray settingsSnapshot() {
        return copyArray(settingsArray());
    }

    public synchronized JSONArray appopsSnapshot() {
        return copyArray(appopsArray());
    }

    public synchronized JSONObject snapshot() {
        JSONObject out = new JSONObject();
        put(out, "version", 1);
        put(out, "settings", copyArray(settingsArray()));
        put(out, "appops", copyArray(appopsArray()));
        return out;
    }

    private JSONArray settingsArray() {
        JSONArray arr = data.optJSONArray("settings");
        if (arr == null) {
            arr = new JSONArray();
            put(data, "settings", arr);
        }
        return arr;
    }

    private JSONArray appopsArray() {
        JSONArray arr = data.optJSONArray("appops");
        if (arr == null) {
            arr = new JSONArray();
            put(data, "appops", arr);
        }
        return arr;
    }

    private void save() {
        JSONObject out = new JSONObject();
        put(out, "version", 1);
        put(out, "settings", copyArray(settingsArray()));
        put(out, "appops", copyArray(appopsArray()));
        store.save(out);
    }

    private static JSONObject normalize(JSONObject loaded) {
        JSONObject out = loaded == null ? new JSONObject() : loaded;
        if (out.optJSONArray("settings") == null) {
            put(out, "settings", new JSONArray());
        }
        if (out.optJSONArray("appops") == null) {
            put(out, "appops", new JSONArray());
        }
        return out;
    }

    private static JSONArray copyArray(JSONArray arr) {
        try {
            return new JSONArray(arr.toString());
        } catch (Throwable ignored) {
            return new JSONArray();
        }
    }

    private static void put(JSONObject o, String key, Object value) {
        try {
            o.put(key, value);
        } catch (org.json.JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * File-backed store under app-private storage. Writes go to a sibling temp
     * file first so a crash during save cannot truncate the last good journal.
     */
    public static final class FileStore implements Store {
        private final File file;

        public FileStore(File file) {
            this.file = file;
        }

        @Override
        public JSONObject load() {
            if (file == null || !file.isFile()) {
                return new JSONObject();
            }
            FileInputStream in = null;
            try {
                in = new FileInputStream(file);
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) {
                    bos.write(buf, 0, n);
                }
                return new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
            } catch (Throwable bad) {
                // A corrupt journal must not take the tool down; an empty
                // journal is honest, and the next mutation records a fresh
                // original instead of crashing the call.
                return new JSONObject();
            } finally {
                if (in != null) {
                    try { in.close(); } catch (IOException ignored) {}
                }
            }
        }

        @Override
        public void save(JSONObject data) {
            if (file == null) {
                throw new IllegalStateException("journal store has no file");
            }
            File parent = file.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                throw new IllegalStateException("无法创建 journal 目录：" + parent.getAbsolutePath());
            }
            byte[] bytes = data.toString().getBytes(StandardCharsets.UTF_8);
            File tmp = new File(parent, file.getName() + ".tmp");
            FileOutputStream out = null;
            try {
                out = new FileOutputStream(tmp);
                out.write(bytes);
                out.flush();
                out.close();
                out = null;
                if (file.exists() && !file.delete()) {
                    throw new IOException("cannot replace " + file.getAbsolutePath());
                }
                if (!tmp.renameTo(file)) {
                    throw new IOException("rename failed for " + file.getAbsolutePath());
                }
            } catch (IOException bad) {
                try { if (tmp.exists()) tmp.delete(); } catch (Throwable ignored) {}
                throw new IllegalStateException("写入 journal 失败：" + bad.getMessage(), bad);
            } finally {
                if (out != null) {
                    try { out.close(); } catch (IOException ignored) {}
                }
            }
        }
    }
}
