package com.khyos.khy_os_client.bridge;

import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Toast;

import com.khyos.khy_os_client.MainActivity;
import com.khyos.khy_os_client.NotificationMirrorNative;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

public class PetOverlayService extends Service {
    private static final String TAG = "PetOverlay";
    private static final String CHANNEL_ID = "khy_pet";
    private static final int NOTIFICATION_ID = 0x4b485045;
    private static final String PREF_NAME = "khyos_pet_pref";
    private static final String KEY_ENABLED = "pet_enabled";
    private static final String KEY_X = "pet_x";
    private static final String KEY_Y = "pet_y";
    private static final long POLL_MS = 1000L;

    private static volatile boolean running;
    private static volatile PetPolicy.Decision currentDecision = new PetPolicy.Decision(
            PetPolicy.Mood.IDLE, PetPolicy.Mood.IDLE.asset, "Khy 桌宠待命中");

    private final Handler handler = new Handler(Looper.getMainLooper());
    private WindowManager wm;
    private PetOverlayView petView;
    private WindowManager.LayoutParams params;
    private Thread poller;
    private volatile boolean polling;
    private SharedPreferences prefs;
    private long transientUntil;
    private boolean previousPcConnected;
    private boolean previousBridgeRunning;
    private int previousNotificationPending;
    private String previousTerminalEventId;

    public static boolean isRunning() {
        return running;
    }

    public static boolean isEnabled(Context context) {
        return prefs(context).getBoolean(KEY_ENABLED, false);
    }

    public static Map<String, Object> state(Context context) {
        Map<String, Object> out = new LinkedHashMap<>();
        PetPolicy.Decision decision = currentDecision;
        out.put("ok", true);
        out.put("enabled", isEnabled(context));
        out.put("running", running);
        out.put("overlay_granted", canDrawOverlays(context));
        out.put("mood", decision.mood.name().toLowerCase(java.util.Locale.US));
        out.put("bubble", decision.bubble);
        return out;
    }

    public static Map<String, Object> setEnabled(Context context, boolean enabled) {
        Context app = context.getApplicationContext();
        Map<String, Object> out = new LinkedHashMap<>();
        if (!enabled) {
            prefs(app).edit().putBoolean(KEY_ENABLED, false).apply();
            currentDecision = new PetPolicy.Decision(
                    PetPolicy.Mood.IDLE, PetPolicy.Mood.IDLE.asset, "");
            try {
                app.stopService(new Intent(app, PetOverlayService.class));
            } catch (Throwable ignored) {
            }
            out.put("ok", true);
            out.put("enabled", false);
            out.put("message", "系统桌宠已关闭");
            return out;
        }
        if (!canDrawOverlays(app)) {
            out.put("ok", false);
            out.put("enabled", false);
            out.put("code", "overlay_permission_required");
            out.put("message", "系统桌宠未开启：请先授权「显示在其他应用上层」");
            return out;
        }
        prefs(app).edit().putBoolean(KEY_ENABLED, true).apply();
        try {
            app.startForegroundService(new Intent(app, PetOverlayService.class));
            out.put("ok", true);
            out.put("enabled", true);
            out.put("message", "系统桌宠已开启");
        } catch (Throwable t) {
            prefs(app).edit().putBoolean(KEY_ENABLED, false).apply();
            out.put("ok", false);
            out.put("enabled", false);
            out.put("code", "pet_start_failed");
            out.put("message", "系统桌宠启动失败：" + t.getMessage());
        }
        return out;
    }

    public static void restoreIfEnabled(Context context) {
        if (!isEnabled(context) || !canDrawOverlays(context)) return;
        try {
            context.startForegroundService(new Intent(context, PetOverlayService.class));
        } catch (Throwable ignored) {
        }
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
    }

    private static boolean canDrawOverlays(Context context) {
        return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(context);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        if (!isEnabled(this) || !canDrawOverlays(this)) {
            stopSelf();
            return;
        }
        prefs = prefs(this);
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        createChannel();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, buildNotification(),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, buildNotification());
        }
        running = true;
        attachPet();
        polling = true;
        poller = new Thread(this::pollLoop, "khy-pet-poller");
        poller.setDaemon(true);
        poller.start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!isEnabled(this) || !canDrawOverlays(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (petView == null) attachPet();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        polling = false;
        if (poller != null) poller.interrupt();
        handler.post(this::detachPet);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannel() {
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "系统桌宠", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("显示 KhyAiHub 系统桌宠及其状态");
        channel.setShowBadge(false);
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent content = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("KhyAiHub 桌宠运行中")
                .setContentText("点按打开 KhyAiHub；长按桌宠可隐藏")
                .setSmallIcon(android.R.drawable.btn_star)
                .setContentIntent(content)
                .setOngoing(true)
                .build();
    }

    private void attachPet() {
        if (petView != null || !canDrawOverlays(this)) return;
        try {
            petView = new PetOverlayView(this, new PetOverlayView.Host() {
                @Override public void movePet(int dx, int dy) {
                    moveBy(dx, dy);
                }

                @Override public void openApp() {
                    openApp();
                }

                @Override public void hidePet() {
                    setEnabled(PetOverlayService.this, false);
                }

                @Override public void showMenu() {
                    showMenu();
                }
            });
            params = new WindowManager.LayoutParams(
                    dp(150),
                    dp(184),
                    overlayType(),
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                            | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                    PixelFormat.TRANSLUCENT);
            params.gravity = Gravity.TOP | Gravity.START;
            DisplayMetrics metrics = new DisplayMetrics();
            wm.getDefaultDisplay().getMetrics(metrics);
            params.x = clamp(prefs.getInt(KEY_X, metrics.widthPixels - dp(162)), 0,
                    Math.max(0, metrics.widthPixels - params.width));
            params.y = clamp(prefs.getInt(KEY_Y, dp(180)), 0,
                    Math.max(0, metrics.heightPixels - params.height));
            wm.addView(petView, params);
            petView.setDecision(currentDecision);
        } catch (Throwable t) {
            petView = null;
            prefs.edit().putBoolean(KEY_ENABLED, false).apply();
            Toast.makeText(this, "系统桌宠无法显示：" + t.getMessage(), Toast.LENGTH_LONG).show();
            stopSelf();
        }
    }

    private void detachPet() {
        if (petView != null) {
            try {
                wm.removeView(petView);
            } catch (Throwable ignored) {
            }
            petView = null;
        }
    }

    private int overlayType() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
    }

    private void moveBy(int dx, int dy) {
        if (params == null || petView == null) return;
        DisplayMetrics metrics = new DisplayMetrics();
        wm.getDefaultDisplay().getMetrics(metrics);
        params.x = clamp(params.x + dx, 0, Math.max(0, metrics.widthPixels - params.width));
        params.y = clamp(params.y + dy, 0, Math.max(0, metrics.heightPixels - params.height));
        try {
            wm.updateViewLayout(petView, params);
            prefs.edit().putInt(KEY_X, params.x).putInt(KEY_Y, params.y).apply();
        } catch (Throwable ignored) {
        }
    }

    private void openApp() {
        try {
            startActivity(new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP));
        } catch (Throwable t) {
            Toast.makeText(this, "无法打开 KhyAiHub：" + t.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private void showMenu() {
        try {
            String[] items = {"打开 KhyAiHub", "查看当前状态", "隐藏系统桌宠"};
            new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                    .setTitle("KhyAiHub 桌宠")
                    .setItems(items, (dialog, which) -> {
                        if (which == 0) {
                            openApp();
                        } else if (which == 1) {
                            Toast.makeText(this, currentDecision.bubble, Toast.LENGTH_LONG).show();
                        } else {
                            setEnabled(this, false);
                        }
                    })
                    .setNegativeButton("取消", null)
                    .show()
                    .getWindow()
                    .setType(overlayType());
        } catch (Throwable t) {
            Toast.makeText(this, "桌宠菜单无法显示：" + t.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private void pollLoop() {
        while (polling) {
            try {
                Thread.sleep(POLL_MS);
            } catch (InterruptedException done) {
                return;
            }
            if (!polling) return;
            if (!canDrawOverlays(this)) {
                handler.post(this::stopSelf);
                return;
            }
            PetPolicy.Snapshot snapshot = readSnapshot();
            handler.post(() -> applySnapshot(snapshot));
        }
    }

    private PetPolicy.Snapshot readSnapshot() {
        PetPolicy.Snapshot out = new PetPolicy.Snapshot();
        try {
            File file = new File(new File(getDataDir(), "app_flutter"),
                    TaskStatusOverlayService.STATE_DIR + "/" + TaskStatusOverlayService.STATE_FILE);
            if (file.exists()) {
                JSONObject task = new JSONObject(readText(file));
                out.taskPhase = task.optString("phase", "idle");
                out.lastAction = task.optString("lastAction", "");
                out.thinkingHint = task.optString("thinkingHint", "");
                out.result = task.optString("lastResultExcerpt", "");
                out.error = task.optString("errorMessage", "");
                out.stepIndex = task.optInt("stepIndex", 0);
                out.totalSteps = task.optInt("totalSteps", 0);
                JSONObject approval = task.optJSONObject("pendingApproval");
                if (approval != null) {
                    out.pendingTool = approval.optString("tool", "");
                    out.pendingTarget = approval.optString("target", "");
                }
            }
        } catch (Throwable ignored) {
        }
        out.pcConnected = BridgeLinkState.alive();
        out.bridgeRunning = BridgeService.isRunning();
        try {
            Map<String, Object> mirror = NotificationMirrorNative.snapshot(this);
            Object pending = mirror.get("pending_count");
            if (pending instanceof Number) out.notificationPending = ((Number) pending).intValue();
            Object enabled = mirror.get("enabled");
            out.notificationsEnabled = Boolean.TRUE.equals(enabled);
        } catch (Throwable ignored) {
        }
        return out;
    }

    private void applySnapshot(PetPolicy.Snapshot snapshot) {
        if (snapshot == null || petView == null) return;
        long now = System.currentTimeMillis();
        PetPolicy.Decision decision = PetPolicy.decide(snapshot);
        String terminalEventId = snapshot.taskPhase + ":" + snapshot.result + ":" + snapshot.error;
        boolean terminal = "done".equals(snapshot.taskPhase)
                || "error".equals(snapshot.taskPhase)
                || "cancelled".equals(snapshot.taskPhase);

        if (snapshot.pcConnected && !previousPcConnected) {
            decision = new PetPolicy.Decision(PetPolicy.Mood.CONNECTED,
                    PetPolicy.Mood.CONNECTED.asset, "电脑已连接：auth:ok");
            transientUntil = now + 3500L;
        } else if (previousBridgeRunning && !snapshot.bridgeRunning) {
            decision = new PetPolicy.Decision(PetPolicy.Mood.IDLE,
                    PetPolicy.Mood.IDLE.asset, "桥服务已停止：可在 KhyAiHub 设置中重新启动");
            transientUntil = now + 4500L;
        } else if (snapshot.notificationPending > previousNotificationPending) {
            decision = new PetPolicy.Decision(PetPolicy.Mood.NOTICE,
                    PetPolicy.Mood.NOTICE.asset,
                    "收到通知：" + snapshot.notificationPending + " 条待处理");
            transientUntil = now + 4000L;
        } else if (terminal && !terminalEventId.equals(previousTerminalEventId)) {
            transientUntil = now + 5000L;
        } else if (now > transientUntil && !PetPolicy.isWorking(snapshot.taskPhase)
                && !PetPolicy.hasApproval(snapshot)) {
            decision = new PetPolicy.Decision(PetPolicy.Mood.IDLE,
                    PetPolicy.Mood.IDLE.asset, "");
        }

        previousPcConnected = snapshot.pcConnected;
        previousBridgeRunning = snapshot.bridgeRunning;
        previousNotificationPending = snapshot.notificationPending;
        previousTerminalEventId = terminalEventId;
        currentDecision = decision;
        petView.setDecision(decision);
    }

    private String readText(File file) throws Exception {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
                if (out.size() > 256 * 1024) break;
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }
}
