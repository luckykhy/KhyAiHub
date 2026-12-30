package com.khyos.khy_os_client;

import android.content.Context;
import android.content.SharedPreferences;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Persisted mirror preferences (default off, empty whitelist, sensitive blocked). */
public final class MirrorPrefs {
    static final String PREFS = "khy_notification_mirror";
    static final String KEY_ENABLED = "enabled";
    static final String KEY_WHITELIST = "whitelist";
    static final String KEY_BLOCK_SENSITIVE = "block_sensitive";
    static final String KEY_BLOCKED_COUNT = "blocked_count";

    private MirrorPrefs() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static MirrorConfig load(Context ctx) {
        try {
            SharedPreferences p = prefs(ctx);
            boolean enabled = p.getBoolean(KEY_ENABLED, MirrorConfig.DEFAULT_ENABLED);
            boolean blockSensitive = p.getBoolean(KEY_BLOCK_SENSITIVE, MirrorConfig.DEFAULT_BLOCK_SENSITIVE);
            Set<String> raw = p.getStringSet(KEY_WHITELIST, null);
            List<String> list = raw == null ? new ArrayList<String>() : new ArrayList<>(raw);
            return new MirrorConfig(enabled, MirrorConfig.normalizeWhitelist(list), blockSensitive);
        } catch (Throwable t) {
            return MirrorConfig.defaults();
        }
    }

    public static void save(Context ctx, MirrorConfig config) {
        MirrorConfig safe = config == null ? MirrorConfig.defaults() : config;
        try {
            prefs(ctx).edit()
                    .putBoolean(KEY_ENABLED, safe.enabled)
                    .putStringSet(KEY_WHITELIST, new HashSet<>(safe.whitelist))
                    .putBoolean(KEY_BLOCK_SENSITIVE, safe.blockSensitive)
                    .apply();
        } catch (Throwable ignored) {
            // Persistence failure must not crash notification handling.
        }
    }

    public static void setEnabled(Context ctx, boolean enabled) {
        save(ctx, load(ctx).withEnabled(enabled));
    }

    public static long blockedCount(Context ctx) {
        try {
            return Math.max(0L, prefs(ctx).getLong(KEY_BLOCKED_COUNT, 0L));
        } catch (Throwable t) {
            return 0L;
        }
    }

    public static long bumpBlocked(Context ctx) {
        long next = blockedCount(ctx) + 1L;
        try {
            prefs(ctx).edit().putLong(KEY_BLOCKED_COUNT, next).apply();
        } catch (Throwable ignored) {
        }
        return next;
    }

    public static List<String> whitelist(Context ctx) {
        return new ArrayList<>(load(ctx).whitelist);
    }

    public static void resetForTest(Context ctx) {
        try {
            prefs(ctx).edit().clear().apply();
        } catch (Throwable ignored) {
        }
    }
}
