// khy-canary: Khy-20261202-UNIFIEDCOORD
package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/**
 * Preference and service entry points for the unified overlay.
 *
 * <p>This coordinator owns no views or windows. TaskStatusOverlayService remains
 * the only owner of overlay rendering and attachment state.
 */
public final class UnifiedOverlayCoordinator {
    private static final String PREF_NAME = "khyos_overlay_pref";
    private static final String KEY_ENABLED = "overlay_enabled";
    private static final String KEY_DISMISSED = "unified_dismissed";
    private static final String EXTRA_TAB = "unified_tab";
    private static final String EXTRA_DISMISS = "unified_dismiss";

    private UnifiedOverlayCoordinator() {}

    /** Idempotent: TaskStatusOverlayService.start ignores an already-live service. */
    public static void ensureStarted(Context context) {
        try {
            TaskStatusOverlayService.start(context);
        } catch (Throwable ignored) {}
    }

    /** Explicit user show: enable bridge content, clear dismissal and select BRIDGE. */
    public static void showForUser(Context context) {
        try {
            write(context, KEY_ENABLED, true);
            write(context, KEY_DISMISSED, false);
            startService(context, EXTRA_TAB, UnifiedOverlayPolicy.Tab.BRIDGE.name());
        } catch (Throwable ignored) {}
    }

    /** Hide only bridge content; the user's dismissal state is left untouched. */
    public static void hideBridgeContent(Context context) {
        try {
            write(context, KEY_ENABLED, false);
        } catch (Throwable ignored) {}
    }

    /** Explicit task entry clears dismissal and selects TASK. */
    public static void showTaskContent(Context context) {
        try {
            write(context, KEY_DISMISSED, false);
            startService(context, EXTRA_TAB, UnifiedOverlayPolicy.Tab.TASK.name());
        } catch (Throwable ignored) {}
    }

    /** Sticky user dismissal, independent of the bridge-content preference. */
    public static void dismiss(Context context) {
        try {
            write(context, KEY_DISMISSED, true);
            startService(context, EXTRA_DISMISS, true);
        } catch (Throwable ignored) {}
    }

    public static boolean isDismissed(Context context) {
        return read(context, KEY_DISMISSED, false);
    }

    public static boolean isBridgeEnabled(Context context) {
        return read(context, KEY_ENABLED, true);
    }

    public static boolean isBridgeSurfaceRunning(Context context) {
        try {
            return isBridgeEnabled(context) && !isDismissed(context)
                    && TaskStatusOverlayService.isAttached();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean read(Context context, String key, boolean fallback) {
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREF_NAME,
                    Context.MODE_PRIVATE);
            return prefs.getBoolean(key, fallback);
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    private static void write(Context context, String key, boolean value) {
        SharedPreferences prefs = context.getSharedPreferences(PREF_NAME,
                Context.MODE_PRIVATE);
        prefs.edit().putBoolean(key, value).apply();
    }

    private static void startService(Context context, String extraKey, String extraValue) {
        Intent intent = new Intent(context, TaskStatusOverlayService.class);
        intent.putExtra(extraKey, extraValue);
        context.startService(intent);
    }

    private static void startService(Context context, String extraKey, boolean extraValue) {
        Intent intent = new Intent(context, TaskStatusOverlayService.class);
        intent.putExtra(extraKey, extraValue);
        context.startService(intent);
    }
}
