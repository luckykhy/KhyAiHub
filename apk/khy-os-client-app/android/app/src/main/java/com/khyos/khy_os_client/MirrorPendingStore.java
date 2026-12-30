package com.khyos.khy_os_client;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Persisted pending-notification queue mirrored to the PC (F-06).
 *
 * <p>File format: {@code {"seq": n, "items": [...]}}; the queue holds at most
 * {@link KhyNotificationFilter#MAX_PENDING} items. Writes are atomic
 * (temp file + fsync + rename) so a process death mid-write never leaves a
 * truncated queue. The listener enqueues here even when the background engine
 * is not running; the background engine reads and acks through this store.
 */
public final class MirrorPendingStore {
    public static final String FILE_NAME = "notification_mirror_pending.json";
    private static final Object LOCK = new Object();

    private MirrorPendingStore() {}

    public static File fileFor(Context context) {
        return new File(context.getApplicationContext().getFilesDir(), FILE_NAME);
    }

    /** Append or replace (same id/key) one item; returns the stored item with its seq. */
    public static JSONObject enqueue(File file, JSONObject raw) {
        if (file == null || raw == null) return null;
        synchronized (LOCK) {
            try {
                JSONObject state = load(file);
                long seq = state.optLong("seq", 0L);
                JSONArray existing = state.optJSONArray("items");
                if (existing == null) existing = new JSONArray();

                JSONObject item = new JSONObject(raw.toString());
                String id = item.optString("id", "").trim();
                String key = item.optString("key", "").trim();
                if (id.isEmpty()) {
                    id = key.isEmpty() ? "notif-" + System.currentTimeMillis() : key;
                    item.put("id", id);
                }
                if (key.isEmpty()) item.put("key", id);

                List<JSONObject> kept = new ArrayList<>();
                for (int i = 0; i < existing.length(); i++) {
                    JSONObject row = existing.optJSONObject(i);
                    if (row == null) continue;
                    if (sameItem(row, id, key)) continue;
                    kept.add(row);
                }
                seq += 1L;
                item.put("seq", seq);
                kept.add(item);

                JSONArray capped = new JSONArray();
                int start = Math.max(0, kept.size() - KhyNotificationFilter.MAX_PENDING);
                for (int i = start; i < kept.size(); i++) capped.put(kept.get(i));

                JSONObject next = new JSONObject();
                next.put("seq", seq);
                next.put("items", capped);
                writeAtomic(file, next.toString());
                return item;
            } catch (Throwable t) {
                return null;
            }
        }
    }

    private static boolean sameItem(JSONObject row, String id, String key) {
        String rowId = row.optString("id", "").trim();
        String rowKey = row.optString("key", "").trim();
        if (!id.isEmpty() && (id.equals(rowId) || id.equals(rowKey))) return true;
        return !key.isEmpty() && (key.equals(rowId) || key.equals(rowKey));
    }

    public static JSONArray list(File file) {
        synchronized (LOCK) {
            JSONArray items = load(file).optJSONArray("items");
            if (items == null) return new JSONArray();
            try {
                return new JSONArray(items.toString());
            } catch (Throwable t) {
                return new JSONArray();
            }
        }
    }

    public static int count(File file) {
        synchronized (LOCK) {
            return listUnlocked(file).length();
        }
    }

    public static long lastSeq(File file) {
        synchronized (LOCK) {
            return load(file).optLong("seq", 0L);
        }
    }

    public static JSONObject snapshot(File file) {
        synchronized (LOCK) {
            JSONObject state = load(file);
            JSONArray items = state.optJSONArray("items");
            if (items == null) items = new JSONArray();
            JSONObject out = new JSONObject();
            try {
                out.put("seq", state.optLong("seq", 0L));
                out.put("items", new JSONArray(items.toString()));
                out.put("pending_count", items.length());
            } catch (Throwable ignored) {
            }
            return out;
        }
    }

    /**
     * Remove acked items. {@code ids} matches id/key; {@code seq > 0} removes
     * items whose seq is <= that batch seq; {@code clearAll} drops everything.
     */
    public static int ack(File file, List<String> ids, long seq, boolean clearAll) {
        if (file == null) return 0;
        synchronized (LOCK) {
            try {
                JSONObject state = load(file);
                JSONArray items = state.optJSONArray("items");
                if (items == null) items = new JSONArray();
                Set<String> idSet = new LinkedHashSet<>();
                if (ids != null) {
                    for (String id : ids) {
                        if (id != null && !id.trim().isEmpty()) idSet.add(id.trim());
                    }
                }
                JSONArray kept = new JSONArray();
                int removed = 0;
                for (int i = 0; i < items.length(); i++) {
                    JSONObject row = items.optJSONObject(i);
                    if (row == null) continue;
                    String rowId = row.optString("id", "").trim();
                    String rowKey = row.optString("key", "").trim();
                    boolean match = clearAll
                            || (!idSet.isEmpty() && (idSet.contains(rowId) || idSet.contains(rowKey)))
                            || (idSet.isEmpty() && seq > 0 && row.optLong("seq", 0L) <= seq);
                    if (match) {
                        removed += 1;
                    } else {
                        kept.put(row);
                    }
                }
                if (removed > 0) {
                    JSONObject next = new JSONObject();
                    next.put("seq", state.optLong("seq", 0L));
                    next.put("items", kept);
                    writeAtomic(file, next.toString());
                }
                return removed;
            } catch (Throwable t) {
                return 0;
            }
        }
    }

    public static void clear(File file) {
        ack(file, null, 0L, true);
    }

    public static JSONObject load(File file) {
        JSONObject empty = new JSONObject();
        try {
            empty.put("seq", 0L);
            empty.put("items", new JSONArray());
        } catch (Throwable ignored) {
        }
        if (file == null || !file.isFile()) return empty;
        synchronized (LOCK) {
            try {
                String text = readFile(file);
                if (text.trim().isEmpty()) return empty;
                String trimmed = text.trim();
                JSONArray items;
                long seq = 0L;
                if (trimmed.startsWith("[")) {
                    items = new JSONArray(trimmed);
                } else {
                    JSONObject parsed = new JSONObject(trimmed);
                    seq = parsed.optLong("seq", 0L);
                    items = parsed.optJSONArray("items");
                    if (items == null) items = new JSONArray();
                }
                JSONArray valid = new JSONArray();
                long maxSeq = seq;
                for (int i = 0; i < items.length(); i++) {
                    JSONObject row = items.optJSONObject(i);
                    if (row == null) continue;
                    if (row.optString("id", "").trim().isEmpty()) {
                        String key = row.optString("key", "").trim();
                        if (!key.isEmpty()) row.put("id", key);
                    }
                    maxSeq = Math.max(maxSeq, row.optLong("seq", 0L));
                    valid.put(row);
                }
                JSONObject out = new JSONObject();
                out.put("seq", maxSeq);
                out.put("items", valid);
                return out;
            } catch (Throwable t) {
                return empty;
            }
        }
    }

    private static JSONArray listUnlocked(File file) {
        JSONArray items = load(file).optJSONArray("items");
        return items == null ? new JSONArray() : items;
    }

    private static String readFile(File file) throws Exception {
        java.io.FileInputStream in = new java.io.FileInputStream(file);
        try {
            java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int n;
            while ((n = in.read(chunk)) > 0) {
                buf.write(chunk, 0, n);
                if (buf.size() > 4 * 1024 * 1024) break;
            }
            return new String(buf.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            try {
                in.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static void writeAtomic(File file, String content) throws Exception {
        File parent = file.getParentFile();
        if (parent != null && !parent.exists()) parent.mkdirs();
        File tmp = new File(file.getAbsolutePath() + ".tmp");
        FileOutputStream fo = new FileOutputStream(tmp);
        try {
            fo.write(content.getBytes(StandardCharsets.UTF_8));
            fo.flush();
            try {
                fo.getFD().sync();
            } catch (Throwable ignored) {
            }
        } finally {
            try {
                fo.close();
            } catch (Throwable ignored) {
            }
        }
        if (!tmp.renameTo(file)) {
            // Windows/JVM cannot rename over an existing file; fall back to replace.
            if (file.exists() && !file.delete()) {
                tmp.delete();
                throw new java.io.IOException("cannot replace pending store");
            }
            if (!tmp.renameTo(file)) {
                tmp.delete();
                throw new java.io.IOException("cannot rename pending store");
            }
        }
    }
}
