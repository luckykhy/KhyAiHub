package com.khyos.khy_os_client;

import android.content.Context;

import com.khyos.khy_os_client.bridge.LinkEvents;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Native state bridge for F-06 notification mirroring: snapshot, persisted
 * config, pending queue operations, cancel control and last-reported runtime
 * state. Used by both the background device channel and the UI `link_bg`
 * channel; every map is plain Java collections so Flutter's MethodCodec can
 * encode it directly.
 */
public final class NotificationMirrorNative {
    public static final String EVENT_STATE = "mirrorState";
    public static final String EVENT_PENDING = "mirrorPending";
    public static final String EVENT_CONTROL_RESULT = "notificationControlResult";

    private static final Object LOCK = new Object();
    private static long reportedSeq = 0L;
    private static long reportedBlockedCount = 0L;
    private static boolean reportedAuthorized = false;
    private static boolean reportedListenerConnected = false;
    private static boolean reportedBlockSensitive = true;
    private static int reportedWhitelistCount = 0;
    private static String lastStatus = "";
    private static String lastCode = "";
    private static String lastMessage = "";
    private static long updatedAt = 0L;

    private NotificationMirrorNative() {}

    public static Map<String, Object> snapshot(Context context) {
        Context app = context.getApplicationContext();
        MirrorConfig cfg = MirrorPrefs.load(app);
        boolean authorized = KhyNotificationListener.isAccessGranted(app);
        boolean listenerConnected = KhyNotificationListener.isConnected();
        FileState store = readStore(app);

        Map<String, Object> out = new LinkedHashMap<>();
        synchronized (LOCK) {
            out.put("ok", true);
            out.put("enabled", cfg.enabled);
            out.put("authorized", authorized);
            out.put("listener_connected", listenerConnected);
            List<String> whitelist = cfg.whitelistList();
            out.put("whitelist", whitelist);
            out.put("whitelist_count", whitelist.size());
            out.put("block_sensitive", cfg.blockSensitive);
            out.put("blocked_count", MirrorPrefs.blockedCount(app));
            out.put("pending_count", store.count);
            out.put("seq", Math.max(store.seq, reportedSeq));
            out.put("store_seq", store.seq);
            out.put("last_status", lastStatus);
            out.put("last_code", lastCode);
            out.put("last_message", lastMessage);
            out.put("updated_at", updatedAt > 0 ? updatedAt : System.currentTimeMillis());
        }
        return out;
    }

    public static Map<String, Object> setConfig(Context context, Map<?, ?> args) {
        Context app = context.getApplicationContext();
        MirrorConfig current = MirrorPrefs.load(app);
        Map<?, ?> safe = args == null ? new LinkedHashMap<String, Object>() : args;
        if (safe.containsKey("enabled")) {
            Object value = safe.get("enabled");
            if (value instanceof Boolean) current = current.withEnabled((Boolean) value);
            else if (value != null) {
                String text = String.valueOf(value).trim().toLowerCase(Locale.US);
                if ("true".equals(text) || "1".equals(text)) current = current.withEnabled(true);
                if ("false".equals(text) || "0".equals(text)) current = current.withEnabled(false);
            }
        }
        Object rawWhitelist = safe.containsKey("whitelist")
                ? safe.get("whitelist")
                : (safe.containsKey("whitelist_packages") ? safe.get("whitelist_packages") : null);
        if (rawWhitelist != null) {
            List<String> list = new ArrayList<>();
            if (rawWhitelist instanceof Iterable) {
                for (Object item : (Iterable<?>) rawWhitelist) {
                    if (item != null) list.add(String.valueOf(item));
                }
            } else {
                String raw = String.valueOf(rawWhitelist);
                for (String part : raw.split(",")) {
                    if (!part.trim().isEmpty()) list.add(part.trim());
                }
            }
            current = current.withWhitelist(MirrorConfig.normalizeWhitelist(list));
        }
        Object blockSensitive = safe.containsKey("blockSensitive")
                ? safe.get("blockSensitive")
                : safe.get("block_sensitive");
        if (blockSensitive instanceof Boolean) {
            current = current.withBlockSensitive((Boolean) blockSensitive);
        } else if (blockSensitive != null) {
            String text = String.valueOf(blockSensitive).trim().toLowerCase(Locale.US);
            if ("true".equals(text) || "1".equals(text)) current = current.withBlockSensitive(true);
            if ("false".equals(text) || "0".equals(text)) current = current.withBlockSensitive(false);
        }
        MirrorPrefs.save(app, current);
        return snapshot(app);
    }

    public static Map<String, Object> pending(Context context) {
        Context app = context.getApplicationContext();
        JSONObject state = MirrorPendingStore.load(MirrorPendingStore.fileFor(app));
        JSONArray items = state.optJSONArray("items");
        if (items == null) items = new JSONArray();
        List<Map<String, Object>> outItems = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject row = items.optJSONObject(i);
            if (row == null) continue;
            outItems.add(jsonToMap(row));
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("items", outItems);
        out.put("pending_count", outItems.size());
        out.put("seq", state.optLong("seq", 0L));
        out.put("blocked_count", MirrorPrefs.blockedCount(app));
        out.put("authorized", KhyNotificationListener.isAccessGranted(app));
        out.put("listener_connected", KhyNotificationListener.isConnected());
        return out;
    }

    public static Map<String, Object> ack(Context context, Map<?, ?> args) {
        Context app = context.getApplicationContext();
        Map<?, ?> safe = args == null ? new LinkedHashMap<String, Object>() : args;
        List<String> ids = new ArrayList<>();
        Object rawIds = safe.containsKey("ids") ? safe.get("ids") : safe.get("keys");
        if (rawIds instanceof Iterable) {
            for (Object item : (Iterable<?>) rawIds) {
                if (item != null) ids.add(String.valueOf(item));
            }
        } else if (safe.containsKey("id") && safe.get("id") != null) {
            ids.add(String.valueOf(safe.get("id")));
        }
        long seq = longArg(safe, "seq", longArg(safe, "ack_seq", 0L));
        boolean clearAll = boolArg(safe, "clearAll", boolArg(safe, "clear_all", false));
        int removed = MirrorPendingStore.ack(MirrorPendingStore.fileFor(app), ids, seq, clearAll);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("removed", removed);
        out.put("pending_count", MirrorPendingStore.count(MirrorPendingStore.fileFor(app)));
        out.put("seq", MirrorPendingStore.lastSeq(MirrorPendingStore.fileFor(app)));
        return out;
    }

    public static Map<String, Object> cancel(Context context, Map<?, ?> args) {
        Context app = context.getApplicationContext();
        Map<?, ?> safe = args == null ? new LinkedHashMap<String, Object>() : args;
        List<String> keys = new ArrayList<>();
        Object rawKeys = safe.containsKey("keys") ? safe.get("keys") : safe.get("ids");
        if (rawKeys instanceof Iterable) {
            for (Object item : (Iterable<?>) rawKeys) {
                if (item != null) keys.add(String.valueOf(item));
            }
        } else if (safe.containsKey("id") && safe.get("id") != null) {
            keys.add(String.valueOf(safe.get("id")));
        }
        boolean all = boolArg(safe, "all", false);
        Map<String, Object> out = new LinkedHashMap<>(KhyNotificationListener.cancelKeys(app, keys, all));
        if (Boolean.TRUE.equals(out.get("ok"))) {
            MirrorPendingStore.ack(MirrorPendingStore.fileFor(app), keys, 0L, all);
        }
        out.put("pending_count", MirrorPendingStore.count(MirrorPendingStore.fileFor(app)));
        return out;
    }

    public static Map<String, Object> report(Map<?, ?> args) {
        Map<?, ?> safe = args == null ? new LinkedHashMap<String, Object>() : args;
        synchronized (LOCK) {
            if (safe.containsKey("seq")) reportedSeq = Math.max(reportedSeq, longArg(safe, "seq", reportedSeq));
            if (safe.containsKey("blocked_count")) {
                reportedBlockedCount = longArg(safe, "blocked_count", reportedBlockedCount);
            }
            if (safe.containsKey("authorized")) {
                reportedAuthorized = boolArg(safe, "authorized", reportedAuthorized);
            }
            if (safe.containsKey("listener_connected")) {
                reportedListenerConnected = boolArg(safe, "listener_connected", reportedListenerConnected);
            }
            if (safe.containsKey("block_sensitive")) {
                reportedBlockSensitive = boolArg(safe, "block_sensitive", reportedBlockSensitive);
            }
            if (safe.containsKey("whitelist_count")) {
                reportedWhitelistCount = intArg(safe, "whitelist_count", reportedWhitelistCount);
            }
            if (safe.containsKey("last_status")) lastStatus = stringArg(safe, "last_status", lastStatus);
            if (safe.containsKey("last_code")) lastCode = stringArg(safe, "last_code", lastCode);
            if (safe.containsKey("last_message")) lastMessage = stringArg(safe, "last_message", lastMessage);
            if (safe.containsKey("notice")) lastMessage = stringArg(safe, "notice", lastMessage);
            updatedAt = longArg(safe, "updated_at", System.currentTimeMillis());
        }
        return singletonOk();
    }

    public static void onListenerState(Context context, boolean connected) {
        Context app = context.getApplicationContext();
        synchronized (LOCK) {
            reportedListenerConnected = connected;
            updatedAt = System.currentTimeMillis();
        }
        LinkEvents.emit(stateEvent(app));
    }

    public static Map<String, Object> stateEvent(Context context) {
        Map<String, Object> event = new LinkedHashMap<>(snapshot(context));
        event.remove("ok");
        event.put("type", EVENT_STATE);
        event.put("ts", System.currentTimeMillis());
        return event;
    }

    public static void replayLatest(Context context) {
        try {
            LinkEvents.emit(stateEvent(context));
        } catch (Throwable ignored) {
        }
    }

    public static void emitPendingSummary(Context context) {
        Map<String, Object> out = pendingSummary(context);
        try {
            LinkEvents.emit(out);
        } catch (Throwable ignored) {
        }
    }

    public static Map<String, Object> pendingSummary(Context context) {
        Context app = context.getApplicationContext();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("type", EVENT_PENDING);
        out.put("pending_count", MirrorPendingStore.count(MirrorPendingStore.fileFor(app)));
        out.put("seq", MirrorPendingStore.lastSeq(MirrorPendingStore.fileFor(app)));
        out.put("ts", System.currentTimeMillis());
        return out;
    }

    private static final class FileState {
        final long seq;
        final int count;

        FileState(long seq, int count) {
            this.seq = seq;
            this.count = count;
        }
    }

    private static FileState readStore(Context app) {
        java.io.File file = MirrorPendingStore.fileFor(app);
        JSONObject state = MirrorPendingStore.load(file);
        JSONArray items = state.optJSONArray("items");
        return new FileState(state.optLong("seq", 0L), items == null ? 0 : items.length());
    }

    private static Map<String, Object> singletonOk() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        return out;
    }

    private static Map<String, Object> jsonToMap(JSONObject object) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (object == null) return out;
        java.util.Iterator<String> keys = object.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            out.put(key, jsonValue(object.opt(key)));
        }
        return out;
    }

    private static Object jsonValue(Object value) {
        if (value == null || value == JSONObject.NULL) return null;
        if (value instanceof JSONObject) return jsonToMap((JSONObject) value);
        if (value instanceof JSONArray) {
            JSONArray array = (JSONArray) value;
            List<Object> list = new ArrayList<>();
            for (int i = 0; i < array.length(); i++) list.add(jsonValue(array.opt(i)));
            return list;
        }
        return value;
    }

    private static long longArg(Map<?, ?> args, String key, long fallback) {
        Object value = args.get(key);
        if (value instanceof Number) return ((Number) value).longValue();
        if (value instanceof String) {
            try {
                return Long.parseLong(((String) value).trim());
            } catch (Throwable ignored) {
            }
        }
        return fallback;
    }

    private static int intArg(Map<?, ?> args, String key, int fallback) {
        Object value = args.get(key);
        if (value instanceof Number) return ((Number) value).intValue();
        if (value instanceof String) {
            try {
                return Integer.parseInt(((String) value).trim());
            } catch (Throwable ignored) {
            }
        }
        return fallback;
    }

    private static boolean boolArg(Map<?, ?> args, String key, boolean fallback) {
        Object value = args.get(key);
        if (value instanceof Boolean) return (Boolean) value;
        if (value instanceof String) {
            String text = ((String) value).trim().toLowerCase(Locale.US);
            if ("true".equals(text) || "1".equals(text)) return true;
            if ("false".equals(text) || "0".equals(text)) return false;
        }
        return fallback;
    }

    private static String stringArg(Map<?, ?> args, String key, String fallback) {
        Object value = args.get(key);
        return value == null ? fallback : String.valueOf(value);
    }

    /** Test hook: clear last-reported runtime fields. */
    public static void resetForTest() {
        synchronized (LOCK) {
            reportedSeq = 0L;
            reportedBlockedCount = 0L;
            reportedAuthorized = false;
            reportedListenerConnected = false;
            reportedBlockSensitive = true;
            reportedWhitelistCount = 0;
            lastStatus = "";
            lastCode = "";
            lastMessage = "";
            updatedAt = 0L;
        }
    }
}
