package com.khyos.khy_os_client;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import com.khyos.khy_os_client.bridge.LinkEngineHolder;

import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * F-06 notification listener service.
 *
 * <p>Only enqueues into the persisted pending store ({@link MirrorPendingStore})
 * and, when the shared background Flutter engine is RUNNING with its request
 * channel available, asks it (on the main thread) to flush via
 * {@code mirrorPending}. It NEVER starts a foreground service: Android 12+
 * forbids background FGS starts from a listener service, and the app already
 * starts the background engine from {@link KhyApplication#onCreate()} when the
 * process is cold-started by the system. Notification content is never logged.
 */
public class KhyNotificationListener extends NotificationListenerService {
    private static final String TAG = "KhyNotificationListener";
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static volatile KhyNotificationListener instance;
    private static volatile boolean connected = false;

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        connected = false;
        super.onDestroy();
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        instance = this;
        connected = true;
        NotificationMirrorNative.onListenerState(this, true);
        dispatchWakeIfRunning(this);
    }

    @Override
    public void onListenerDisconnected() {
        super.onListenerDisconnected();
        connected = false;
        NotificationMirrorNative.onListenerState(this, false);
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        handlePosted(this, sbn);
    }

    @Override
    public void onNotificationRemoved(StatusBarNotification sbn) {
        // Removed notifications are acked via the PC control path, not here.
    }

    public static boolean isConnected() {
        return connected;
    }

    /** Process-level handle for cancel control (returns false when unbound). */
    public static boolean isBound() {
        return instance != null && connected;
    }

    public static boolean isAccessGranted(Context context) {
        if (context == null) return false;
        try {
            Context app = context.getApplicationContext();
            ComponentName cn = new ComponentName(app, KhyNotificationListener.class);
            NotificationManager nm = (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 27 && nm != null
                    && nm.isNotificationListenerAccessGranted(cn)) {
                return true;
            }
            String enabled = Settings.Secure.getString(app.getContentResolver(),
                    "enabled_notification_listeners");
            if (enabled == null || enabled.isEmpty()) return false;
            String flat = cn.flattenToString();
            String shortName = cn.flattenToShortString();
            for (String part : enabled.split(":")) {
                if (part == null) continue;
                if (part.equals(flat) || part.equals(shortName) || part.contains(cn.getClassName())) {
                    return true;
                }
            }
            return false;
        } catch (Throwable t) {
            return false;
        }
    }

    public static Map<String, Object> openSettings(Context context) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            Context app = context.getApplicationContext();
            Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            app.startActivity(intent);
            out.put("requested", true);
        } catch (Throwable t) {
            out.put("requested", false);
            out.put("message", "打开系统「通知使用权」设置失败：" + t.getMessage()
                    + "；请手动进入系统设置 → 应用 → 特殊应用权限 → 通知使用权");
        }
        return out;
    }

    /** Package-private static so instrumentation / tests can exercise the flow. */
    static void handlePosted(Context context, StatusBarNotification sbn) {
        if (context == null || sbn == null) return;
        Context app = context.getApplicationContext();
        try {
            MirrorConfig cfg = MirrorPrefs.load(app);
            String pkg = sbn.getPackageName();
            if (pkg == null) return;
            Notification notification = sbn.getNotification();
            Bundle extras = notification != null ? notification.extras : null;
            String title = textExtra(extras, Notification.EXTRA_TITLE);
            String text = firstNonEmpty(
                    textExtra(extras, Notification.EXTRA_BIG_TEXT),
                    textExtra(extras, Notification.EXTRA_TEXT),
                    textExtra(extras, Notification.EXTRA_SUB_TEXT),
                    textExtra(extras, Notification.EXTRA_SUMMARY_TEXT));
            String label = appLabel(app, pkg);

            KhyNotificationFilter.Verdict verdict = KhyNotificationFilter.decide(
                    cfg, app.getPackageName(), pkg, label, title, text);
            if (verdict == KhyNotificationFilter.Verdict.SENSITIVE_BLOCKED) {
                MirrorPrefs.bumpBlocked(app);
                NotificationMirrorNative.replayLatest(app);
                return;
            }
            if (verdict != KhyNotificationFilter.Verdict.ALLOW) return;

            String key = sbn.getKey();
            JSONObject item = KhyNotificationFilter.buildItem(
                    key, pkg, label, title, text, sbn.getPostTime(), 0L);
            File store = MirrorPendingStore.fileFor(app);
            JSONObject stored = MirrorPendingStore.enqueue(store, item);
            if (stored == null) {
                Log.w(TAG, "通知入队失败：pending store 写入不可用");
                return;
            }
            NotificationMirrorNative.emitPendingSummary(app);
            dispatchWakeIfRunning(app);
        } catch (Throwable t) {
            Log.w(TAG, "通知处理失败: " + t.getClass().getSimpleName());
        }
    }

    private static void dispatchWakeIfRunning(final Context context) {
        final boolean running = LinkEngineHolder.isRunning();
        final boolean channel = LinkEngineHolder.isBackgroundChannelAvailable();
        NotificationDispatchPolicy.Action action = NotificationDispatchPolicy.decide(running, channel);
        if (action != NotificationDispatchPolicy.Action.WAKE_BACKGROUND) {
            // Queue-only path: this listener never starts a foreground service.
            return;
        }
        final Map<String, Object> summary = NotificationMirrorNative.pendingSummary(context);
        MAIN.post(new Runnable() {
            @Override
            public void run() {
                if (!NotificationDispatchPolicy.shouldWake(
                        LinkEngineHolder.isRunning(), LinkEngineHolder.isBackgroundChannelAvailable())) {
                    return;
                }
                LinkEngineHolder.invokeBackground("mirrorPending", summary);
            }
        });
    }

    /**
     * Cancel system notifications for control frames from the PC.
     * Android has no "mark read" API for other apps; cancelNotification is the
     * only honest action, and we report exactly what was requested.
     */
    public static Map<String, Object> cancelKeys(Context context, List<String> keys, boolean all) {
        Map<String, Object> out = new LinkedHashMap<>();
        KhyNotificationListener service = instance;
        if (service == null || !connected) {
            out.put("ok", false);
            out.put("code", "listener_disconnected");
            out.put("canceled", 0);
            out.put("method", "cancelNotification");
            out.put("message", "取消系统通知失败：通知监听未连接（listener_disconnected）；"
                    + "请在系统「通知使用权」确认 khy-os 已开启后重试");
            return out;
        }
        List<String> canceled = new ArrayList<>();
        List<String> failed = new ArrayList<>();
        try {
            if (all) {
                service.cancelAllNotifications();
                canceled.add("*");
            }
            if (keys != null) {
                for (String key : keys) {
                    if (key == null) continue;
                    String trimmed = key.trim();
                    if (trimmed.isEmpty()) continue;
                    try {
                        service.cancelNotification(trimmed);
                        canceled.add(trimmed);
                    } catch (Throwable t) {
                        failed.add(trimmed);
                    }
                }
            }
            out.put("ok", true);
            out.put("method", "cancelNotification");
            out.put("canceled", canceled.size());
            out.put("canceled_keys", canceled);
            out.put("failed", failed.size());
            out.put("failed_keys", failed);
            if (canceled.isEmpty()) out.put("skipped", true);
            out.put("message", canceled.isEmpty()
                    ? "未取消系统通知：请求中没有可清除的通知键"
                    : "已请求系统清除 " + canceled.size() + " 条通知（cancelNotification）");
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "cancel_failed");
            out.put("canceled", 0);
            out.put("method", "cancelNotification");
            out.put("message", "取消系统通知失败：" + t.getMessage());
        }
        return out;
    }

    private static String textExtra(Bundle extras, String key) {
        if (extras == null || key == null) return "";
        try {
            Object value = extras.get(key);
            if (value == null) return "";
            return String.valueOf(value);
        } catch (Throwable t) {
            return "";
        }
    }

    private static String firstNonEmpty(String... values) {
        if (values == null) return "";
        for (String value : values) {
            if (value != null && !value.trim().isEmpty()) return value;
        }
        return "";
    }

    private static String appLabel(Context app, String pkg) {
        try {
            android.content.pm.ApplicationInfo info = app.getPackageManager().getApplicationInfo(pkg, 0);
            CharSequence label = app.getPackageManager().getApplicationLabel(info);
            return label == null ? "" : String.valueOf(label);
        } catch (Throwable t) {
            return "";
        }
    }

    /** Test hook: mark listener bound/connected without a real system binding. */
    static void setConnectedForTest(KhyNotificationListener service, boolean value) {
        instance = service;
        connected = value;
    }

    public static List<String> activeNotificationKeys() {
        KhyNotificationListener service = instance;
        if (service == null) return Collections.emptyList();
        try {
            StatusBarNotification[] active = service.getActiveNotifications();
            List<String> keys = new ArrayList<>();
            if (active != null) {
                for (StatusBarNotification sbn : active) {
                    if (sbn != null && sbn.getKey() != null) keys.add(sbn.getKey());
                }
            }
            return keys;
        } catch (Throwable t) {
            return Collections.emptyList();
        }
    }
}
