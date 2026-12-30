package com.khyos.khy_os_client;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;

import io.flutter.plugin.common.BinaryMessenger;
import io.flutter.plugin.common.MethodChannel;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * F-08 reverse control native side: operator session gate, prominent control
 * indicator notification with one-tap stop, and accessibility input dispatch.
 *
 * Security boundary: input only runs while an operator session started via
 * `start()` is active; `enabled` preference (default true) is the phone-side
 * kill switch; the ongoing notification is the visible "computer is
 * controlling this phone" signal and its action calls stopFromIndicator().
 */
public final class RemoteControlNative {
    public static final String CHANNEL = "com.khyos.khy_os_client/remote_control";
    private static final String PREFS = "khy_remote_control";
    private static final String KEY_ENABLED = "enabled";
    private static final String CHANNEL_ID = "khy_remote_control";
    private static final int NOTIF_ID = 0x5C5D;
    public static final String ACTION_STOP = "com.khyos.khy_os_client.action.REMOTE_CONTROL_STOP";

    private static final Object LOCK = new Object();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final AtomicInteger SEQ = new AtomicInteger(0);
    private static volatile MethodChannel backgroundChannel;
    private static volatile String activeSession = "";
    private static volatile boolean active = false;
    private static volatile View indicatorView;

    private RemoteControlNative() {}

    public static void attachBackground(BinaryMessenger messenger) {
        backgroundChannel = new MethodChannel(messenger, CHANNEL);
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static boolean isEnabled(Context ctx) {
        return prefs(ctx).getBoolean(KEY_ENABLED, true);
    }

    public static Map<String, Object> setEnabled(Context ctx, boolean enabled) {
        prefs(ctx).edit().putBoolean(KEY_ENABLED, enabled).apply();
        if (!enabled && active) stopInternal(ctx, activeSession, "disabled", true);
        Map<String, Object> out = new HashMap<>();
        out.put("ok", true);
        out.put("enabled", enabled);
        return out;
    }

    public static Map<String, Object> state(Context ctx) {
        Map<String, Object> out = new HashMap<>();
        out.put("ok", true);
        out.put("enabled", isEnabled(ctx));
        out.put("active", active);
        out.put("session_id", activeSession == null ? "" : activeSession);
        out.put("accessibility_ready", com.khyos.khy_os_client.KhyAccessibilityService.Companion.isReady());
        return out;
    }

    public static Map<String, Object> start(Context ctx, Map<String, Object> args) {
        String sessionId = str(args.get("session_id"));
        if (sessionId.isEmpty()) {
            return err("VALIDATION_ERROR", "remoteControlStart 缺少 session_id");
        }
        if (!isEnabled(ctx)) {
            return err("CONTROL_DISABLED", "手机端已关闭「允许电脑控制」：请在手机 App 权限中心重新开启后重试");
        }
        if (!com.khyos.khy_os_client.KhyAccessibilityService.Companion.isReady()) {
            return err("CONTROL_FORBIDDEN", "手机端无障碍服务未就绪：请在手机 App 权限中心开启无障碍后再试");
        }
        synchronized (LOCK) {
            active = true;
            activeSession = sessionId;
        }
        showIndicator(ctx, sessionId);
        showOverlay(ctx);
        Map<String, Object> out = new HashMap<>();
        out.put("ok", true);
        out.put("session_id", sessionId);
        out.put("role", "operator");
        return out;
    }

    public static Map<String, Object> stop(Context ctx, Map<String, Object> args, boolean notifyDart) {
        String sessionId = str(args.get("session_id"));
        String reason = str(args.get("reason"));
        if (reason.isEmpty()) reason = "stopped";
        stopInternal(ctx, sessionId, reason, notifyDart);
        Map<String, Object> out = new HashMap<>();
        out.put("ok", true);
        out.put("stopped", true);
        return out;
    }

    private static void stopInternal(Context ctx, String sessionId, String reason, boolean notifyDart) {
        String ended;
        synchronized (LOCK) {
            ended = activeSession == null ? "" : activeSession;
            active = false;
            activeSession = "";
        }
        cancelIndicator(ctx);
        hideOverlay(ctx);
        if (notifyDart) {
            Map<String, Object> event = new HashMap<>();
            event.put("kind", "stopped");
            event.put("session_id", sessionId.isEmpty() ? ended : sessionId);
            event.put("reason", reason);
            emit(event);
        }
    }

    /** Called by the notification action broadcast receiver: phone-side one-tap stop. */
    public static void stopFromIndicator(Context ctx) {
        stopInternal(ctx, activeSession, "phone_stop", true);
    }

    public static Map<String, Object> input(Context ctx, Map<String, Object> args) {
        if (!isEnabled(ctx)) {
            return err("CONTROL_DISABLED", "手机端已关闭「允许电脑控制」：请在手机 App 权限中心重新开启后重试");
        }
        com.khyos.khy_os_client.KhyAccessibilityService svc =
                com.khyos.khy_os_client.KhyAccessibilityService.Companion.getInstance();
        if (svc == null || !active) {
            return err("CONTROL_FORBIDDEN", "当前没有已授权的控制会话：请先在电脑端申请控制权限");
        }
        String kind = str(args.get("kind")).toLowerCase();
        String sessionId = str(args.get("session_id"));
        if (activeSession != null && !activeSession.isEmpty() && !sessionId.isEmpty() && !activeSession.equals(sessionId)) {
            return err("CONTROL_FORBIDDEN", "控制会话不匹配：请重新申请控制权限");
        }
        DisplayMetrics dm = svc.getResources().getDisplayMetrics();
        int dw = Math.max(1, dm.widthPixels);
        int dh = Math.max(1, dm.heightPixels);
        try {
            switch (kind) {
                case "tap":
                case "click": {
                    boolean ok = svc.tap(px(args.get("x"), dw), py(args.get("y"), dh));
                    return result(ok, "点击未生效：请检查无障碍服务是否仍连接");
                }
                case "longpress": {
                    int x = px(args.get("x"), dw);
                    int y = py(args.get("y"), dh);
                    int d = clampInt(args.get("duration_ms"), 100, 5000, 600);
                    boolean ok = svc.swipe(x, y, x, y, d);
                    return result(ok, "长按未生效：请检查无障碍服务是否仍连接");
                }
                case "swipe": {
                    boolean ok = svc.swipe(px(args.get("x"), dw), py(args.get("y"), dh),
                            px(args.get("x2"), dw), py(args.get("y2"), dh),
                            clampInt(args.get("duration_ms"), 50, 5000, 300));
                    return result(ok, "滑动未生效：请检查无障碍服务是否仍连接");
                }
                case "move": {
                    int x = px(args.get("x"), dw);
                    int y = py(args.get("y"), dh);
                    boolean ok = svc.swipe(x, y, x, y, 50);
                    return result(ok, "移动触点未生效：请检查无障碍服务是否仍连接");
                }
                case "scroll": {
                    double dy = dbl(args.get("delta_y"));
                    int x = px(args.get("x"), dw);
                    int y = py(args.get("y"), dh);
                    int cap = Math.max(8, Math.min(dh / 2, (int) (dh * 0.22)));
                    int span = Math.max(8, Math.min(cap, (int) (Math.abs(dy) * cap / 3.0 + 8)));
                    // wheel down (positive delta) scrolls content down -> swipe finger up
                    int y2 = dy > 0 ? y - span : y + span;
                    y2 = Math.max(0, Math.min(dh - 1, y2));
                    boolean ok = svc.swipe(x, y, x, y2, 220);
                    return result(ok, "滚动未生效：请检查无障碍服务是否仍连接");
                }
                case "key": {
                    String key = str(args.get("key")).toLowerCase();
                    return keyAction(ctx, svc, key);
                }
                case "text": {
                    String text = str(args.get("text"));
                    if (text.isEmpty()) return err("CONTROL_BAD_INPUT", "输入文本不能为空");
                    boolean ok = svc.typeText(text);
                    if (!ok) return err("CONTROL_BAD_INPUT", "焦点不在输入框：请先点击手机上的输入框，再发送文本");
                    return okMap();
                }
                case "back":
                    return result(svc.performGlobal(2), "返回键未生效：请检查无障碍服务是否仍连接");
                case "home":
                    return result(svc.performGlobal(3), "主页键未生效：请检查无障碍服务是否仍连接");
                case "recents":
                    return result(svc.performGlobal(4), "最近任务键未生效：请检查无障碍服务是否仍连接");
                default:
                    return err("CONTROL_BAD_INPUT", "不支持的控制指令：" + kind);
            }
        } catch (Throwable t) {
            return err("CONTROL_BAD_INPUT", "手机端执行控制指令失败：" + t.getMessage());
        }
    }

    private static Map<String, Object> keyAction(Context ctx, com.khyos.khy_os_client.KhyAccessibilityService svc, String key) {
        switch (key) {
            case "back": return result(svc.performGlobal(2), "返回键未生效：请检查无障碍服务是否仍连接");
            case "home": return result(svc.performGlobal(3), "主页键未生效：请检查无障碍服务是否仍连接");
            case "recents": return result(svc.performGlobal(4), "最近任务键未生效：请检查无障碍服务是否仍连接");
            case "volume_up":
            case "volume_down": {
                AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
                if (am == null) return err("CONTROL_BAD_INPUT", "无法访问音量控制：请在手机上手动调整");
                int dir = "volume_up".equals(key) ? AudioManager.ADJUST_RAISE : AudioManager.ADJUST_LOWER;
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, dir, AudioManager.FLAG_SHOW_UI);
                return okMap();
            }
            default:
                return err("CONTROL_BAD_INPUT", "手机端暂不支持按键「" + key + "」：可用 back/home/recents/volume_up/volume_down 或文字输入");
        }
    }

    private static void showIndicator(Context ctx, String sessionId) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "电脑控制手机", NotificationManager.IMPORTANCE_HIGH);
                ch.setDescription("khy-os 反向控制状态：正在被电脑操作");
                nm.createNotificationChannel(ch);
            }
            Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
            PendingIntent pi = open == null ? null
                    : PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Intent stopIntent = new Intent(ctx, RemoteControlStopReceiver.class).setAction(ACTION_STOP);
            PendingIntent stopPi = PendingIntent.getBroadcast(ctx, 1, stopIntent,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(ctx, CHANNEL_ID)
                    : new Notification.Builder(ctx);
            builder.setContentTitle("电脑正在控制此手机")
                    .setContentText("点击可返回 App，或按「停止控制」立即断开")
                    .setSmallIcon(android.R.drawable.ic_menu_manage)
                    .setOngoing(true)
                    .setPriority(Notification.PRIORITY_HIGH)
                    .addAction(new Notification.Action.Builder(
                            android.R.drawable.ic_menu_close_clear_cancel, "停止控制", stopPi).build());
            if (pi != null) builder.setContentIntent(pi);
            nm.notify(NOTIF_ID, builder.build());
        } catch (Throwable ignored) {
        }
    }

    private static void cancelIndicator(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIF_ID);
        } catch (Throwable ignored) {
        }
    }

    /**
     * F-08 醒目悬浮标识：拿到 SYSTEM_ALERT_WINDOW 时在屏幕顶部显示红色横幅
     * 「电脑正在控制此手机 · 点此停止」，点击立即断开会话；没授权的设备仍
     * 有常驻高优先级通知兜底（showIndicator）。任何窗口异常都不影响控制本身。
     */
    private static void showOverlay(Context ctx) {
        MAIN.post(() -> {
            try {
                if (!Settings.canDrawOverlays(ctx)) return;
                hideOverlayNow(ctx);
                WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
                if (wm == null) return;
                TextView tv = new TextView(ctx);
                tv.setText("电脑正在控制此手机 · 点此停止");
                tv.setTextColor(Color.WHITE);
                tv.setTextSize(14f);
                tv.setPadding(28, 16, 28, 16);
                tv.setBackgroundColor(Color.argb(225, 176, 32, 32));
                tv.setOnClickListener(v -> stopFromIndicator(ctx));
                WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                        WindowManager.LayoutParams.WRAP_CONTENT,
                        WindowManager.LayoutParams.WRAP_CONTENT,
                        Build.VERSION.SDK_INT >= 26
                                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                                : WindowManager.LayoutParams.TYPE_PHONE,
                        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                        PixelFormat.TRANSLUCENT);
                lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
                lp.y = 96;
                wm.addView(tv, lp);
                indicatorView = tv;
            } catch (Throwable ignored) {
                // 悬浮窗不可用（无权限/厂商拦截）时由常驻通知承担可见标识。
            }
        });
    }

    private static void hideOverlay(Context ctx) {
        MAIN.post(() -> hideOverlayNow(ctx));
    }

    private static void hideOverlayNow(Context ctx) {
        View v = indicatorView;
        indicatorView = null;
        if (v == null) return;
        try {
            WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
            if (wm != null) wm.removeView(v);
        } catch (Throwable ignored) {
        }
    }

    private static void emit(Map<String, Object> event) {
        MethodChannel ch = backgroundChannel;
        if (ch == null) return;
        MAIN.post(() -> {
            try {
                ch.invokeMethod("remoteControlEvent", event);
            } catch (Throwable ignored) {
            }
        });
    }

    private static Map<String, Object> okMap() {
        Map<String, Object> out = new HashMap<>();
        out.put("ok", true);
        return out;
    }

    private static Map<String, Object> result(boolean ok, String message) {
        if (ok) return okMap();
        return err("CONTROL_BAD_INPUT", message);
    }

    private static Map<String, Object> err(String code, String message) {
        Map<String, Object> out = new HashMap<>();
        out.put("ok", false);
        out.put("code", code);
        out.put("message", message);
        return out;
    }

    private static String str(Object v) {
        return v == null ? "" : String.valueOf(v).trim();
    }

    private static double dbl(Object v) {
        if (v instanceof Number) return ((Number) v).doubleValue();
        try { return Double.parseDouble(str(v)); } catch (Throwable t) { return 0.0; }
    }

    private static int clampInt(Object v, int min, int max, int fallback) {
        int n = fallback;
        if (v instanceof Number) n = ((Number) v).intValue();
        else {
            try { n = Integer.parseInt(str(v)); } catch (Throwable ignored) {}
        }
        return Math.max(min, Math.min(max, n));
    }

    private static int px(Object unit, int pixels) {
        double u = dbl(unit);
        if (u < 0) u = 0;
        if (u > 1) u = 1;
        return (int) Math.round(u * (pixels - 1));
    }

    private static int py(Object unit, int pixels) {
        return px(unit, pixels);
    }
}
