package com.khyos.khy_os_client.bridge;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextUtils;
import android.text.InputType;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;
import com.khyos.khy_os_client.KhyAccessibilityService;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.UUID;

/**
 * 桥与任务共用的统一悬浮窗：一个 WindowManager 根窗口，任务/桥两个页签。
 *
 * 任务数据来源是文件，不是通道：Dart 侧把任务状态写进
 * {@code <docs>/floating/task_state.json}，本服务每 1s 轮询一次。
 * 反向输入写 {@code <docs>/floating/inbox.jsonl}。折叠只隐藏面板子树，
 * 不销毁输入、详情或截图；关闭只 detach 统一窗，桥和任务继续运行。
 */
public class TaskStatusOverlayService extends Service {
    private static final String TAG = "TaskStatusOverlay";

    static final String STATE_DIR = "floating";
    static final String STATE_FILE = "task_state.json";
    static final String INBOX_FILE = "inbox.jsonl";

    private static final long POLL_MS = 1000L;
    private static final int TERMINAL_NOTIFICATION_ID = 0x4b485954;
    private static final String TERMINAL_NOTIFICATION_CHANNEL = "task_terminal";

    private static volatile boolean running = false;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Thread poller;
    private volatile boolean polling = false;

    private WindowManager wm;
    private FrameLayout overlayRoot;
    private static volatile boolean overlayAttached;
    private boolean expanded;
    private int overlayWidthPx;
    private int overlayHeightPx;
    private boolean resizeDragging;

    // Capsule and panel are retained children of overlayRoot.
    private View capsule;
    private View bridgeIndicator;
    private TextView capsuleSummary;
    private TextView capsuleTimer;
    private ProgressBar capsuleSpinner;
    private Button capsuleReturnButton;

    private View panel;
    private ScrollView bodyScroll;
    private LinearLayout tabBar;
    private Button taskTabButton;
    private Button bridgeTabButton;
    private LinearLayout taskBody;
    private View bridgeBody;
    private BridgeOverlayContent bridgeContent;
    private UnifiedOverlayPolicy.Tab selectedTab = UnifiedOverlayPolicy.Tab.TASK;
    private boolean tabRequested;
    private boolean bridgeEnabled;
    private boolean taskEligible;
    private boolean lastTaskIdle = true;
    private String lastTaskId = "";
    private String lastRunId = "";
    private String lastTerminalEventId = "";
    private String lastApprovalId = "";
    private UnifiedOverlayPolicy.TaskSnapshot previousTaskSnapshot;
    private TextView panelPhase;
    private TextView panelTitle;
    private TextView panelTimer;
    private ProgressBar headerSpinner;
    private TextView statusText;
    private LinearLayout approvalRow;
    private Button detailsButton;
    private Button returnTargetButton;
    private LinearLayout detailsBody;
    private TextView detailsMeta;
    private TextView stepsText;
    private ImageView shotView;
    private OverlayComposer localComposer;
    private OverlayPermissionSection permissionSection;
    private Button returnButton;
    private Button copyButton;
    private Button shareButton;
    private LinearLayout terminalActions;
    private LinearLayout capsuleApprovalRow;
    private Button capsuleApprove;
    private Button capsuleDeny;
    private View resizeHandle;
    private String draftText = "";
    private boolean detailsExpanded;

    private final OverlayReceiptTracker receiptTracker = new OverlayReceiptTracker();
    private String pendingSubmissionEventId = "";
    private long pendingSubmissionAtMs;
    private boolean approvalWritePending;
    private String lastAttachmentResultId = "";
    private boolean awaitingAttachmentResult;
    private boolean externalActionActive;
    private final BroadcastReceiver attachmentReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            handler.post(() -> {
                String operation = intent == null ? null : intent.getStringExtra(
                        OverlaySystemActionActivity.EXTRA_OPERATION);
                if (OverlaySystemActionActivity.ACTION_OPEN_DOCUMENT.equals(operation)) {
                    externalActionActive = false;
                    readAttachmentResult();
                    if (!expanded) setExpanded(true, "attachmentResult");
                    return;
                }
                if (awaitingAttachmentResult && operation != null
                        && !OverlaySystemActionActivity.ACTION_OPEN_DOCUMENT.equals(operation)) {
                    awaitingAttachmentResult = false;
                    externalActionActive = false;
                    if (localComposer != null) {
                        localComposer.setReceipt("附件选择器未能打开，草稿已保留");
                    }
                }
                if (OverlaySystemActionActivity.ACTION_REQUEST_NOTIFICATIONS.equals(operation)) {
                    externalActionActive = false;
                    if (!expanded) setExpanded(true, "permissionResult");
                }
                readAttachmentResult();
            });
        }
    };

    private volatile String currentTaskId = "";
    private volatile String currentRunId = "";
    private volatile String currentTerminalEventId = "";
    private volatile String currentOrigin = "local";
    private volatile String currentConversationId = "";
    private volatile String currentMessageId = "";
    private volatile String currentPhase = "idle";
    private String lastCapsuleText = "";
    private String lastCapsuleTimer = "";
    private String lastStepsText = "";
    private String lastPanelTitle = "";
    private String lastStatusAnnouncement = "";
    private String lastResultPreview = "";

    private volatile Bitmap shotBitmap;
    private volatile String shotBitmapPath = "";
    private String lastShotShownPath = "";

    private volatile String notifiedTerminalEventId = "";
    private volatile String notificationTaskId = "";
    private volatile String approvalIdPending;
    private String lastHapticTerminalEventId = "";
    private String lastHapticApprovalId = "";

    public static boolean isRunning() { return running; }
    public static boolean isAttached() { return running && overlayAttached; }

    public static void start(Context c) {
        if (running) return;
        try { c.startService(new Intent(c, TaskStatusOverlayService.class)); }
        catch (Throwable ignored) {}
    }

    public static void stop(Context c) {
        try { c.stopService(new Intent(c, TaskStatusOverlayService.class)); }
        catch (Throwable ignored) {}
    }

    @Override
    public void onCreate() {
        super.onCreate();
        Log.i(TAG, "service created; state=" + stateFile()
                + " overlayPermission=" + canDrawOverlays());
        running = true;
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        try {
            registerReceiver(attachmentReceiver, new IntentFilter(
                    "com.khyos.khy_os_client.OVERLAY_ATTACHMENTS"), Context.RECEIVER_NOT_EXPORTED);
        } catch (Throwable ignored) {}
        handler.post(() -> readAttachmentResult());
        polling = true;
        poller = new Thread(new Runnable() {
            public void run() { pollLoop(); }
        }, "task-status-poller");
        poller.setDaemon(true);
        poller.start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            if (intent.getBooleanExtra("unified_dismiss", false)) {
                detachOverlay();
            }
            String tab = intent.getStringExtra("unified_tab");
            if ("BRIDGE".equals(tab)) {
                selectedTab = UnifiedOverlayPolicy.Tab.BRIDGE;
                tabRequested = true;
            } else if ("TASK".equals(tab)) {
                selectedTab = UnifiedOverlayPolicy.Tab.TASK;
                tabRequested = true;
            }
            if (overlayRoot != null) applySelectedTab();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        polling = false;
        try { unregisterReceiver(attachmentReceiver); } catch (Throwable ignored) {}
        if (poller != null) poller.interrupt();
        handler.post(new Runnable() {
            public void run() { disposeOverlay(); }
        });
        Bitmap b = shotBitmap;
        shotBitmap = null;
        shotBitmapPath = "";
        if (b != null) b.recycle();
        super.onDestroy();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        handler.post(new Runnable() {
            public void run() { clampOverlay(); }
        });
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private boolean canDrawOverlays() {
        return android.provider.Settings.canDrawOverlays(this);
    }

    private File stateFile() {
        return new File(new File(getDataDir(), "app_flutter"), STATE_DIR + "/" + STATE_FILE);
    }

    private File inboxFile() {
        return new File(new File(getDataDir(), "app_flutter"), STATE_DIR + "/" + INBOX_FILE);
    }

    private File receiptsFile() {
        return new File(new File(getDataDir(), "app_flutter"), STATE_DIR + "/receipts.jsonl");
    }

    private File attachmentResultFile() {
        return new File(new File(getDataDir(), "app_flutter"),
                STATE_DIR + "/attachment_result.json");
    }

    private void readAttachmentResult() {
        if (localComposer == null || !awaitingAttachmentResult) return;
        try {
            File f = attachmentResultFile();
            if (!f.exists()) return;
            JSONObject result = new JSONObject(readText(f));
            String operation = result.optString("operation",
                    OverlaySystemActionActivity.ACTION_OPEN_DOCUMENT);
            if (!OverlaySystemActionActivity.ACTION_OPEN_DOCUMENT.equals(operation)) return;
            String id = result.optString("submissionId", "");
            if (id.length() == 0 || id.equals(lastAttachmentResultId)) return;
            JSONArray added = result.optJSONArray("attachments");
            if (added != null) localComposer.addAttachments(added);
            JSONArray errors = result.optJSONArray("errors");
            if (errors != null && errors.length() > 0) {
                JSONObject first = errors.optJSONObject(0);
                localComposer.setReceipt(first == null
                        ? "部分附件导入失败" : first.optString("message", "部分附件导入失败"));
            } else if (added != null) {
                localComposer.setReceipt(added.length() == 0
                        ? "已取消选择附件" : "已添加 " + added.length() + " 个附件");
            }
            lastAttachmentResultId = id;
            awaitingAttachmentResult = false;
        } catch (Throwable ignored) {}
    }

    private void openAttachmentPicker() {
        try {
            awaitingAttachmentResult = true;
            lastAttachmentResultId = "";
            externalActionActive = true;
            Intent i = new Intent(this, OverlaySystemActionActivity.class);
            i.setAction(OverlaySystemActionActivity.ACTION_OPEN_DOCUMENT);
            i.putExtra(OverlaySystemActionActivity.EXTRA_SUBMISSION_ID,
                    "pick-" + UUID.randomUUID());
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            setExpanded(false, "attachmentPicker");
            detachOverlay();
        } catch (Throwable t) {
            awaitingAttachmentResult = false;
            externalActionActive = false;
            Toast.makeText(this, "无法打开附件选择器：" + t.getMessage(),
                    Toast.LENGTH_SHORT).show();
        }
    }

    private void openSystemPermission(String permission) {
        try {
            setExpanded(false, "systemPermission");
            Intent i = new Intent(this, OverlaySystemActionActivity.class);
            if ("notifications".equals(permission)) {
                externalActionActive = true;
                i.setAction(OverlaySystemActionActivity.ACTION_REQUEST_NOTIFICATIONS);
            } else if ("overlay".equals(permission)) {
                i.setAction(OverlaySystemActionActivity.ACTION_OPEN_OVERLAY_SETTINGS);
            } else {
                i.setAction(OverlaySystemActionActivity.ACTION_OPEN_ACCESSIBILITY_SETTINGS);
            }
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            if ("notifications".equals(permission)) detachOverlay();
        } catch (Throwable t) {
            externalActionActive = false;
            Toast.makeText(this, "无法打开系统授权：" + t.getMessage(),
                    Toast.LENGTH_SHORT).show();
        }
    }

    // ── Polling (worker thread) ─────────────────────────────────────────────

    private void pollLoop() {
        while (polling) {
            try {
                Thread.sleep(POLL_MS);
            } catch (InterruptedException dead) {
                return;
            }
            if (!polling) return;
            final JSONObject snap = readSnapshot();
            decodeShot(snap == null ? "" : snap.optString("lastScreenshotPath", ""));
            handler.post(new Runnable() {
                public void run() { applySnapshot(snap); }
            });
        }
    }

    private void decodeShot(String path) {
        if (path == null || path.length() == 0) {
            if (shotBitmapPath.length() != 0) {
                shotBitmapPath = "";
                shotBitmap = null;
            }
            return;
        }
        if (path.equals(shotBitmapPath)) return;
        Bitmap b = null;
        try {
            b = BitmapFactory.decodeFile(path);
        } catch (Throwable ignored) {
        }
        shotBitmapPath = path;
        shotBitmap = b;
    }

    private JSONObject readSnapshot() {
        try {
            File f = stateFile();
            if (!f.exists()) return null;
            String text = readText(f);
            if (text.trim().length() == 0) return null;
            return new JSONObject(text);
        } catch (Throwable t) {
            return null;
        }
    }

    private String readText(File f) throws Exception {
        java.io.FileInputStream in = new java.io.FileInputStream(f);
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        byte[] b = new byte[8192];
        int n;
        try {
            while ((n = in.read(b)) > 0) {
                bo.write(b, 0, n);
                if (bo.size() > 256 * 1024) break;
            }
        } finally {
            in.close();
        }
        return new String(bo.toByteArray(), "UTF-8");
    }

    // ── Main-thread rendering ───────────────────────────────────────────────

    private void applySnapshot(JSONObject snap) {
        boolean idle = false;
        String phase = "idle", summary = "", source = "local";
        String taskId = "", runId = "", origin = "local", conversationId = "";
        String messageId = "", terminalEventId = "";
        long startedAt = 0, updatedAt = 0, terminalAtMs = 0;
        int stepIndex = 0, totalSteps = 0;
        String currentStep = "", steps = "", lastResult = "", errorMessage = "", hint = "";
        String shotPath = "";
        String approvalTool = null, approvalId = null, approvalTarget = null;
        if (snap != null) {
            phase = snap.optString("phase", "idle");
            source = snap.optString("source", "local");
            taskId = snap.optString("taskId", "");
            runId = snap.optString("runId", "");
            origin = snap.optString("origin", "local");
            conversationId = snap.optString("conversationId", "");
            messageId = snap.optString("messageId", "");
            terminalEventId = snap.optString("terminalEventId", "");
            summary = snap.optString("lastAction", "");
            startedAt = snap.optLong("startedAtMs", 0L);
            updatedAt = snap.optLong("updatedAtMs", 0L);
            terminalAtMs = snap.optLong("terminalAtMs", 0L);
            stepIndex = snap.optInt("stepIndex", 0);
            totalSteps = snap.optInt("totalSteps", 0);
            hint = snap.optString("thinkingHint", "");
            lastResult = snap.optString("lastResultExcerpt", "");
            errorMessage = snap.optString("errorMessage", "");
            shotPath = snap.optString("lastScreenshotPath", "");
            idle = "idle".equals(phase);
            JSONArray stepRecords = snap.optJSONArray("steps");
            currentStep = latestStep(stepRecords);
            steps = renderSteps(stepRecords);
            JSONObject pa = snap.optJSONObject("pendingApproval");
            if (pa != null && !idle) {
                approvalTool = pa.optString("tool", "");
                approvalId = pa.optString("id", "");
                approvalTarget = pa.optString("target", "");
            }
        }

        bridgeEnabled = UnifiedOverlayCoordinator.isBridgeEnabled(this);
        boolean dismissed = UnifiedOverlayCoordinator.isDismissed(this);
        boolean permission = canDrawOverlays();
        UnifiedOverlayPolicy.TaskSnapshot policySnapshot = snap == null ? null
                : new UnifiedOverlayPolicy.TaskSnapshot(
                        phase, snap.optBoolean("floating", false), updatedAt,
                        taskId, runId, approvalId, terminalEventId);
        UnifiedOverlayPolicy.VisibilityResult visibility = UnifiedOverlayPolicy.evaluate(
                new UnifiedOverlayPolicy.VisibilityInput(
                        System.currentTimeMillis(), policySnapshot,
                        bridgeEnabled, dismissed, permission));
        taskEligible = visibility.taskVisible();
        if (!taskEligible) {
            approvalTool = null;
            approvalId = null;
            approvalTarget = null;
        }

        if (visibility.rootVisible()) {
            if (previousTaskSnapshot == null && !tabRequested) {
                selectedTab = visibility.defaultTab();
            }
            if (UnifiedOverlayPolicy.forcesTaskTab(previousTaskSnapshot, policySnapshot)) {
                selectedTab = UnifiedOverlayPolicy.Tab.TASK;
                tabRequested = false;
            }
            if (idle && !lastTaskIdle && bridgeEnabled && !tabRequested) {
                selectedTab = UnifiedOverlayPolicy.Tab.BRIDGE;
            }
            if (!taskEligible && selectedTab == UnifiedOverlayPolicy.Tab.TASK
                    && bridgeEnabled && !tabRequested) {
                selectedTab = UnifiedOverlayPolicy.Tab.BRIDGE;
            }
            if (!bridgeEnabled && selectedTab == UnifiedOverlayPolicy.Tab.BRIDGE) {
                selectedTab = UnifiedOverlayPolicy.Tab.TASK;
            }
            if (tabRequested && taskEligible) tabRequested = false;
        }
        previousTaskSnapshot = policySnapshot;
        lastTaskIdle = idle;
        lastTaskId = taskId;
        lastRunId = runId;
        lastTerminalEventId = terminalEventId;
        lastApprovalId = approvalId == null ? "" : approvalId;

        String previousApprovalId = lastApprovalId;
        approvalIdPending = approvalId;
        currentTaskId = taskId;
        currentRunId = runId;
        currentOrigin = origin;
        currentConversationId = conversationId;
        currentMessageId = messageId;
        currentTerminalEventId = terminalEventId;
        currentPhase = phase;

        // Notifications are deliberately independent of overlay suppression/visibility.
        if (snap != null) updateTerminalNotification(taskId, phase, terminalEventId,
                terminalAtMs, summary, lastResult, errorMessage);

        Log.i(TAG, "snapshot phase=" + phase + " taskEligible=" + taskEligible
                + " bridge=" + bridgeEnabled + " dismissed=" + dismissed
                + " permission=" + permission + " tab=" + selectedTab
                + " updatedAt=" + updatedAt);

        if (!visibility.rootVisible()) {
            detachOverlay();
            return;
        }

        if (externalActionActive) {
            detachOverlay();
            return;
        }

        String timer = headerTimer(phase, startedAt, idle);
        OverlayTaskPresentation.Result presentation = OverlayTaskPresentation.project(
                phase, summary, currentStep, lastResult, errorMessage, hint,
                source, timer, shotPath.length() > 0, approvalTool, approvalTarget);
        if (!ensureOverlay()) return;
        refreshCapsule(phase, presentation, idle);
        refreshPanel(phase, presentation, stepIndex, totalSteps,
                timer, steps, shotPath);
        if (bridgeContent != null) bridgeContent.refresh();
        if (permissionSection != null) permissionSection.refresh();
        applySelectedTab();
        readAttachmentResult();
        pollSubmissionReceipt();
        hapticOnce(terminalEventId, approvalId);
        if (approvalId != null && approvalId.length() > 0
                && !approvalId.equals(previousApprovalId) && !expanded) {
            setExpanded(true, "approval");
        }
    }

    /** 终态只提醒、不拉 Activity；用户点通知才走同一个显式返回入口。 */
    private void updateTerminalNotification(String taskId, String phase, String terminalEventId,
                                            long terminalAtMs, String summary,
                                            String lastResult, String errorMessage) {
        try {
            if (!notificationTaskId.equals(taskId)) {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.cancel(TERMINAL_NOTIFICATION_ID);
                notificationTaskId = taskId;
                notifiedTerminalEventId = "";
            }
            if (!OverlayUi.isTerminal(phase)) {
                notifiedTerminalEventId = "";
                return;
            }
            String eventKey = terminalEventId.length() > 0
                    ? terminalEventId
                    : taskId + "|" + terminalAtMs + "|" + phase;
            if (eventKey.equals(notifiedTerminalEventId)) return;
            notifiedTerminalEventId = eventKey;

            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null || !nm.areNotificationsEnabled()) return;
            if (Build.VERSION.SDK_INT >= 23
                    && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel channel = new NotificationChannel(TERMINAL_NOTIFICATION_CHANNEL,
                        "任务结果", NotificationManager.IMPORTANCE_DEFAULT);
                channel.setDescription("任务完成、出错、取消或状态未知时提醒");
                nm.createNotificationChannel(channel);
            }
            String title;
            String body;
            if ("done".equals(phase)) {
                title = "任务已完成";
                body = firstNonEmpty(lastResult, summary, "点按返回执行页查看结果");
            } else if ("error".equals(phase)) {
                title = "任务出错";
                body = firstNonEmpty(errorMessage, summary, "点按查看原因");
            } else if ("cancelled".equals(phase)) {
                title = "任务已取消";
                body = firstNonEmpty(lastResult, summary, "点按查看取消结果");
            } else {
                title = "任务状态未知";
                body = firstNonEmpty(errorMessage, lastResult, summary, "点按查看当前状态");
            }
            PendingIntent tap = PendingIntent.getActivity(this, TERMINAL_NOTIFICATION_ID,
                    mainActivityIntent(), PendingIntent.FLAG_UPDATE_CURRENT
                            | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(this, TERMINAL_NOTIFICATION_CHANNEL)
                    : new Notification.Builder(this);
            builder.setSmallIcon(android.R.drawable.stat_notify_sync)
                    .setContentTitle(title)
                    .setContentText(abbrev(body, 140))
                    .setStyle(new Notification.BigTextStyle().bigText(abbrev(body, 500)))
                    .setContentIntent(tap)
                    .setAutoCancel(true)
                    .setOnlyAlertOnce(true)
                    .setCategory(Notification.CATEGORY_STATUS);
            nm.notify(TERMINAL_NOTIFICATION_ID, builder.build());
        } catch (Throwable t) {
            Log.w(TAG, "terminal notification failed: " + t);
        }
    }

    private void hapticOnce(String terminalEventId, String approvalId) {
        if (terminalEventId != null && terminalEventId.length() > 0
                && terminalEventId.equals(currentTerminalEventId)
                && !terminalEventId.equals(lastHapticTerminalEventId)) {
            lastHapticTerminalEventId = terminalEventId;
            vibrate(35);
        }
        if (approvalId != null && approvalId.length() > 0
                && !approvalId.equals(lastHapticApprovalId)) {
            lastHapticApprovalId = approvalId;
            vibrate(25);
        }
    }

    private void vibrate(long ms) {
        try {
            android.os.Vibrator v;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                android.os.VibratorManager vm =
                        (android.os.VibratorManager) getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                v = vm == null ? null : vm.getDefaultVibrator();
            } else {
                v = (android.os.Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (v != null && v.hasVibrator()) {
                if (Build.VERSION.SDK_INT >= 26) {
                    v.vibrate(android.os.VibrationEffect.createOneShot(ms,
                            android.os.VibrationEffect.DEFAULT_AMPLITUDE));
                } else {
                    v.vibrate(ms);
                }
            }
        } catch (Throwable ignored) {}
    }

    private static String firstNonEmpty(String... values) {
        for (String value : values) {
            if (value != null && value.length() > 0) return value;
        }
        return "";
    }

    private Intent mainActivityIntent() {
        Intent i = new Intent();
        i.setClassName(getPackageName(), "com.khyos.khy_os_client.MainActivity");
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        i.putExtra("khy_task_id", currentTaskId);
        i.putExtra("khy_run_id", currentRunId);
        i.putExtra("khy_terminal_event_id", currentTerminalEventId);
        return i;
    }

    private void refreshCapsule(String phase, OverlayTaskPresentation.Result presentation,
                                boolean idle) {
        if (capsuleApprovalRow != null) {
            boolean showApproval = presentation.approvalVisible && !expanded;
            capsuleApprovalRow.setVisibility(showApproval ? View.VISIBLE : View.GONE);
            if (showApproval) {
                String what = OverlayTaskPresentation.abbrev(
                        presentation.approvalTool
                                + (presentation.approvalTarget.length() == 0 ? ""
                                   : "（" + OverlayTaskPresentation.abbrev(
                                           presentation.approvalTarget, 16) + "）"), 24);
                capsuleApprove.setText("批准 " + what);
                capsuleDeny.setText("拒绝");
                capsuleApprove.setEnabled(!approvalWritePending);
                capsuleDeny.setEnabled(!approvalWritePending);
            }
            clampOverlay();
        }
        if (!taskEligible) {
            capsuleSummary.setText("桥");
            capsuleSummary.setTextColor(OverlayUi.PRIMARY);
            capsuleTimer.setText("点按展开");
            capsuleTimer.setTextColor(OverlayUi.TEXT_SECONDARY);
            capsuleSpinner.setVisibility(View.GONE);
            capsuleReturnButton.setVisibility(View.GONE);
            if (bridgeIndicator != null) bridgeIndicator.setVisibility(View.VISIBLE);
            capsule.setContentDescription("桥状态悬浮窗，点按展开");
            return;
        }
        String status = presentation.capsuleTitle;
        String secondary = presentation.capsuleSubtitle;
        if (!status.equals(lastCapsuleText)) {
            lastCapsuleText = status;
            capsuleSummary.setText(status);
        }
        if (!secondary.equals(lastCapsuleTimer)) {
            lastCapsuleTimer = secondary;
            capsuleTimer.setText(secondary);
        }
        capsule.setContentDescription(status + "，" + secondary + "，点按展开详情");
        int color = OverlayUi.phaseColor(phase);
        capsuleSummary.setTextColor(color);
        capsuleTimer.setTextColor(OverlayUi.isTerminal(phase)
                ? color : OverlayUi.TEXT_SECONDARY);
        capsuleSpinner.setVisibility(
                OverlayUi.isRunning(phase) && !"awaiting_approval".equals(phase)
                        ? View.VISIBLE : View.GONE);
        if (capsuleReturnButton != null) {
            capsuleReturnButton.setVisibility(
                    OverlayUi.isTerminal(phase) && !idle ? View.VISIBLE : View.GONE);
        }
        if (bridgeIndicator != null) {
            bridgeIndicator.setVisibility(bridgeEnabled ? View.VISIBLE : View.GONE);
        }
        String action = expanded ? "点按收起任务状态" : "点按展开任务状态";
        capsule.setContentDescription(status + "，" + secondary + "，" + action);
    }

    private String renderSteps(JSONArray steps) {
        if (steps == null || steps.length() == 0) return "";
        StringBuilder sb = new StringBuilder();
        int n = Math.min(steps.length(), 8);
        for (int i = 0; i < n; i++) {
            JSONObject s = steps.optJSONObject(i);
            if (s == null) continue;
            String text = s.optString("text", "");
            if (text.length() == 0) continue;
            if (sb.length() > 0) sb.append('\n');
            sb.append(i == 0 ? "▶ " : "· ").append(abbrev(text, 70));
        }
        return sb.toString();
    }

    private String latestStep(JSONArray steps) {
        if (steps == null) return "";
        for (int i = 0; i < steps.length(); i++) {
            JSONObject s = steps.optJSONObject(i);
            if (s == null) continue;
            String text = s.optString("text", "");
            if (text.length() > 0) return abbrev(text, 90);
        }
        return "";
    }

    // ── One root, two retained child surfaces ────────────────────────────────

    private boolean ensureOverlay() {
        if (!canDrawOverlays()) return false;
        if (wm == null) wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        if (overlayRoot == null) {
            try {
                bridgeContent = new BridgeOverlayContent(new BridgeOverlayContent.Host() {
                    public Context context() { return TaskStatusOverlayService.this; }
                    public void stopBridge() { BridgeService.stop(TaskStatusOverlayService.this); }
                    public void dismissUnifiedOverlay() { closeFloatingViews(); }
                    public void openAccessibilityRecovery() { openSystemPermission("accessibility"); }
                    public void toast(String message) {
                        Toast.makeText(TaskStatusOverlayService.this, message, Toast.LENGTH_SHORT).show();
                    }
                });
                overlayRoot = new FrameLayout(this);
                buildCapsule();
                buildPanel();
                FrameLayout.LayoutParams clp = new FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.WRAP_CONTENT,
                        dp(OverlayUi.OVERLAY_COLLAPSED_HEIGHT_DP), Gravity.TOP | Gravity.START);
                capsule.setLayoutParams(clp);
                overlayRoot.addView(capsule, clp);
                FrameLayout.LayoutParams plp = new FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT);
                overlayRoot.addView(panel, plp);
                overlayRoot.addView(resizeHandle, new FrameLayout.LayoutParams(
                        dp(OverlayUi.RESIZE_HANDLE_DP), dp(OverlayUi.RESIZE_HANDLE_DP),
                        Gravity.BOTTOM | Gravity.END));
                panel.setVisibility(View.GONE);
                resizeHandle.setVisibility(View.GONE);
                trackOverlaySize();
                overlayWidthPx = Math.min(dp(OverlayUi.OVERLAY_WIDTH_DP),
                        Math.max(1, usableBounds().width() - dp(16)));
                overlayHeightPx = dp(OverlayUi.OVERLAY_COLLAPSED_HEIGHT_DP);
                overlayRoot.setContentDescription("khy-os 统一任务与桥悬浮窗");
            } catch (Throwable t) {
                Log.w(TAG, "overlay build failed: " + t);
                disposeOverlay();
                return false;
            }
        }
        if (!overlayAttached) {
            try {
                wm.addView(overlayRoot, overlayParams(overlayWidthPx, overlayHeightPx,
                        dp(16), dp(120), false));
                overlayAttached = true;
                if (expanded) {
                    panel.setVisibility(View.VISIBLE);
                    resizeHandle.setVisibility(View.VISIBLE);
                }
                applySelectedTab();
            } catch (Throwable t) {
                Log.w(TAG, "overlay attach failed: " + t);
                overlayAttached = false;
                return false;
            }
        }
        return true;
    }

    private void buildCapsule() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setMinimumHeight(dp(OverlayUi.OVERLAY_COLLAPSED_HEIGHT_DP));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(OverlayUi.SURFACE);
        bg.setCornerRadius(dp(24));
        bg.setStroke(dp(1), OverlayUi.STROKE);
        root.setBackground(bg);
        root.setPadding(dp(12), dp(8), dp(12), dp(8));
        root.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setMinimumHeight(dp(OverlayUi.OVERLAY_COLLAPSED_HEIGHT_DP));
        root.addView(top);

        bridgeIndicator = bridgeContent.createIndicator();
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                dp(44), dp(44));
        blp.rightMargin = dp(8);
        bridgeIndicator.setLayoutParams(blp);
        top.addView(bridgeIndicator);

        capsuleSpinner = new ProgressBar(this);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(dp(14), dp(14));
        slp.rightMargin = dp(8);
        capsuleSpinner.setLayoutParams(slp);
        top.addView(capsuleSpinner);

        capsuleSummary = new TextView(this);
        capsuleSummary.setText("新任务");
        capsuleSummary.setTextColor(OverlayUi.TEXT);
        capsuleSummary.setTextSize(13);
        capsuleSummary.setTypeface(Typeface.DEFAULT_BOLD);
        capsuleSummary.setSingleLine(true);
        capsuleSummary.setMaxWidth(dp(150));
        capsuleSummary.setEllipsize(TextUtils.TruncateAt.END);
        top.addView(capsuleSummary);

        capsuleTimer = new TextView(this);
        capsuleTimer.setText("点按开始");
        capsuleTimer.setTextColor(OverlayUi.TEXT_SECONDARY);
        capsuleTimer.setTextSize(11);
        capsuleTimer.setSingleLine(true);
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        tlp.leftMargin = dp(8);
        capsuleTimer.setLayoutParams(tlp);
        top.addView(capsuleTimer);

        capsuleReturnButton = actionButton("返回 Khy", new View.OnClickListener() {
            public void onClick(View v) { explicitReturn(); }
        }, ButtonTone.PRIMARY);
        capsuleReturnButton.setContentDescription("返回 khy-os 查看任务结果");
        capsuleReturnButton.setVisibility(View.GONE);
        LinearLayout.LayoutParams crlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        crlp.leftMargin = dp(8);
        capsuleReturnButton.setLayoutParams(crlp);
        top.addView(capsuleReturnButton);

        capsuleApprovalRow = new LinearLayout(this);
        capsuleApprovalRow.setOrientation(LinearLayout.HORIZONTAL);
        capsuleApprovalRow.setGravity(Gravity.CENTER_VERTICAL);
        capsuleApprovalRow.setPadding(0, dp(6), 0, 0);
        capsuleApprove = actionButton("批准", v -> appendApproval(true), ButtonTone.PRIMARY);
        capsuleApprove.setContentDescription("批准当前工具调用");
        capsuleDeny = actionButton("拒绝", v -> appendApproval(false), ButtonTone.DANGER);
        capsuleDeny.setContentDescription("拒绝当前工具调用");
        capsuleApprovalRow.addView(capsuleApprove);
        capsuleApprovalRow.addView(capsuleDeny);
        capsuleApprovalRow.setVisibility(View.GONE);
        root.addView(capsuleApprovalRow);

        capsule = root;
        attachDrag(root);
    }

    private void buildPanel() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(OverlayUi.SURFACE);
        bg.setCornerRadius(dp(20));
        bg.setStroke(dp(1), OverlayUi.STROKE);
        root.setBackground(bg);
        int pad = dp(14);
        root.setPadding(pad, pad, pad, 0);

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        attachDrag(header);
        header.setContentDescription("任务状态标题，可拖动；点按收起");
        header.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));

        headerSpinner = new ProgressBar(this);
        LinearLayout.LayoutParams hslp = new LinearLayout.LayoutParams(dp(16), dp(16));
        hslp.rightMargin = dp(8);
        headerSpinner.setLayoutParams(hslp);
        header.addView(headerSpinner);

        LinearLayout headCol = new LinearLayout(this);
        headCol.setOrientation(LinearLayout.VERTICAL);
        headCol.setLayoutParams(new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        panelPhase = new TextView(this);
        panelPhase.setText("空闲");
        panelPhase.setTextColor(OverlayUi.PRIMARY);
        panelPhase.setTextSize(11);
        panelPhase.setTypeface(Typeface.DEFAULT_BOLD);
        headCol.addView(panelPhase);
        panelTitle = new TextView(this);
        panelTitle.setText("当前任务");
        panelTitle.setTextColor(OverlayUi.TEXT);
        panelTitle.setTextSize(15);
        panelTitle.setTypeface(Typeface.DEFAULT_BOLD);
        panelTitle.setSingleLine(true);
        panelTitle.setEllipsize(TextUtils.TruncateAt.END);
        headCol.addView(panelTitle);
        panelTimer = new TextView(this);
        panelTimer.setText("等待新任务");
        panelTimer.setTextColor(OverlayUi.TEXT_SECONDARY);
        panelTimer.setTextSize(11);
        panelTimer.setSingleLine(true);
        headCol.addView(panelTimer);
        header.addView(headCol);

        Button chevron = actionButton("⌄", new View.OnClickListener() {
            public void onClick(View v) { setExpanded(false, "expanded"); }
        }, ButtonTone.SECONDARY);
        chevron.setContentDescription("收起任务状态面板");
        setSquareTouchTarget(chevron);
        header.addView(chevron);
        Button closeBtn = actionButton("×", new View.OnClickListener() {
            public void onClick(View v) { closeFloatingViews(); }
        }, ButtonTone.SECONDARY);
        closeBtn.setContentDescription("关闭统一悬浮窗，桥和任务继续在后台运行");
        setSquareTouchTarget(closeBtn);
        header.addView(closeBtn);
        root.addView(header);

        tabBar = new LinearLayout(this);
        tabBar.setOrientation(LinearLayout.HORIZONTAL);
        tabBar.setGravity(Gravity.CENTER_VERTICAL);
        taskTabButton = actionButton("任务", new View.OnClickListener() {
            public void onClick(View v) { selectTab(UnifiedOverlayPolicy.Tab.TASK); }
        }, ButtonTone.SECONDARY);
        bridgeTabButton = actionButton("桥", new View.OnClickListener() {
            public void onClick(View v) { selectTab(UnifiedOverlayPolicy.Tab.BRIDGE); }
        }, ButtonTone.SECONDARY);
        taskTabButton.setContentDescription("显示任务悬浮内容");
        bridgeTabButton.setContentDescription("显示桥控制内容");
        tabBar.addView(taskTabButton);
        tabBar.addView(bridgeTabButton);
        root.addView(tabBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));

        bodyScroll = new ScrollView(this);
        bodyScroll.setFillViewport(true);
        bodyScroll.setClipToPadding(false);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f);
        slp.topMargin = dp(10);
        bodyScroll.setLayoutParams(slp);
        root.addView(bodyScroll);

        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(0, 0, 0, dp(OverlayUi.RESIZE_HANDLE_DP));
        taskBody = body;

        LinearLayout bodyHost = new LinearLayout(this);
        bodyHost.setOrientation(LinearLayout.VERTICAL);
        bodyHost.addView(body, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));
        bridgeBody = bridgeContent.createPanel();
        bridgeBody.setPadding(0, 0, 0, dp(OverlayUi.RESIZE_HANDLE_DP));
        bridgeBody.setVisibility(View.GONE);
        bodyHost.addView(bridgeBody, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));
        bodyScroll.addView(bodyHost, new ScrollView.LayoutParams(
                ScrollView.LayoutParams.MATCH_PARENT, ScrollView.LayoutParams.WRAP_CONTENT));

        LinearLayout primaryZone = new LinearLayout(this);
        primaryZone.setOrientation(LinearLayout.VERTICAL);
        primaryZone.setPadding(dp(12), dp(10), dp(12), dp(10));
        GradientDrawable primaryBg = new GradientDrawable();
        primaryBg.setColor(OverlayUi.SURFACE_HIGH);
        primaryBg.setCornerRadius(dp(14));
        primaryBg.setStroke(dp(1), OverlayUi.STROKE);
        primaryZone.setBackground(primaryBg);

        approvalRow = new LinearLayout(this);
        approvalRow.setOrientation(LinearLayout.HORIZONTAL);
        approvalRow.setGravity(Gravity.CENTER_VERTICAL);
        Button approve = actionButton("批准", new View.OnClickListener() {
            public void onClick(View v) { appendApproval(true); }
        }, ButtonTone.PRIMARY);
        approve.setContentDescription("批准当前工具调用");
        Button deny = actionButton("拒绝", new View.OnClickListener() {
            public void onClick(View v) { appendApproval(false); }
        }, ButtonTone.DANGER);
        deny.setContentDescription("拒绝当前工具调用");
        approvalRow.addView(approve);
        approvalRow.addView(deny);
        approvalRow.setVisibility(View.GONE);
        primaryZone.addView(approvalRow);

        statusText = new TextView(this);
        statusText.setText("输入一条指令开始新任务");
        statusText.setTextColor(OverlayUi.TEXT);
        statusText.setTextSize(14);
        statusText.setTypeface(Typeface.DEFAULT_BOLD);
        statusText.setLineSpacing(0, 1.25f);
        primaryZone.addView(statusText);
        body.addView(primaryZone);

        permissionSection = new OverlayPermissionSection(this,
                permission -> openSystemPermission(permission));
        body.addView(permissionSection.view());

        LinearLayout detailRow = new LinearLayout(this);
        detailRow.setOrientation(LinearLayout.HORIZONTAL);
        detailRow.setGravity(Gravity.CENTER_VERTICAL);
        detailsButton = actionButton("详情", new View.OnClickListener() {
            public void onClick(View v) {
                detailsExpanded = !detailsExpanded;
                refreshDetailsVisibility();
            }
        }, ButtonTone.SECONDARY);
        detailsButton.setContentDescription("展开或收起任务详情");
        detailRow.addView(detailsButton);
        returnTargetButton = actionButton("返回目标应用", new View.OnClickListener() {
            public void onClick(View v) {
                boolean ok = KhyAccessibilityService.Companion.returnToLastTarget();
                Toast.makeText(TaskStatusOverlayService.this,
                        ok ? "正在返回目标应用" : "还没有可返回的目标应用",
                        Toast.LENGTH_SHORT).show();
            }
        }, ButtonTone.PRIMARY);
        returnTargetButton.setContentDescription("返回最近操作的目标应用");
        detailRow.addView(returnTargetButton);
        detailRow.addView(actionButton("截图", new View.OnClickListener() {
            public void onClick(View v) {
                detailsExpanded = true;
                refreshDetailsVisibility();
                shotView.post(new Runnable() {
                    public void run() { shotView.requestRectangleOnScreen(new android.graphics.Rect()); }
                });
            }
        }, ButtonTone.SECONDARY));
        body.addView(detailRow);

        detailsBody = new LinearLayout(this);
        detailsBody.setOrientation(LinearLayout.VERTICAL);
        detailsBody.setPadding(0, dp(8), 0, dp(2));
        detailsBody.setVisibility(View.GONE);
        LinearLayout detailsTop = new LinearLayout(this);
        detailsTop.setOrientation(LinearLayout.HORIZONTAL);
        detailsTop.setGravity(Gravity.TOP);
        shotView = new ImageView(this);
        shotView.setScaleType(ImageView.ScaleType.CENTER_CROP);
        shotView.setBackgroundColor(OverlayUi.PAGE);
        shotView.setContentDescription("最近一次任务截图");
        LinearLayout.LayoutParams svlp = new LinearLayout.LayoutParams(dp(72), dp(96));
        svlp.rightMargin = dp(10);
        shotView.setLayoutParams(svlp);
        detailsTop.addView(shotView);
        detailsMeta = new TextView(this);
        detailsMeta.setTextColor(OverlayUi.TEXT_SECONDARY);
        detailsMeta.setTextSize(11);
        detailsMeta.setLineSpacing(0, 1.35f);
        detailsMeta.setLayoutParams(new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        detailsTop.addView(detailsMeta);
        detailsBody.addView(detailsTop);
        TextView historyLabel = new TextView(this);
        historyLabel.setText("最近步骤");
        historyLabel.setTextColor(OverlayUi.TEXT_SECONDARY);
        historyLabel.setTextSize(11);
        historyLabel.setTypeface(Typeface.DEFAULT_BOLD);
        historyLabel.setPadding(0, dp(8), 0, dp(2));
        detailsBody.addView(historyLabel);
        stepsText = new TextView(this);
        stepsText.setTextColor(OverlayUi.TEXT);
        stepsText.setTextSize(11);
        stepsText.setLineSpacing(0, 1.35f);
        detailsBody.addView(stepsText);
        body.addView(detailsBody);

        localComposer = new OverlayComposer(this, OverlayComposer.Mode.LOCAL_AGENT,
                new OverlayComposer.Host() {
                    @Override public void onSubmit(String text, JSONArray attachments) {
                        submitInboxPrompt(text, attachments);
                    }
                    @Override public void onStop() { appendStop(); }
                    @Override public void onPickAttachments() { openAttachmentPicker(); }
                    @Override public void onAmooEnqueue(String text, boolean immediate) {}
                    @Override public void onComposerFocus(boolean focused) {
                        if (focused) writeTerminalNavigation("deferReturn", "composerFocus");
                    }
                    @Override public void toast(String message) {
                        Toast.makeText(TaskStatusOverlayService.this, message,
                                Toast.LENGTH_SHORT).show();
                    }
                });
        localComposer.restoreDraft(draftText);
        root.addView(localComposer.view());

        terminalActions = new LinearLayout(this);
        terminalActions.setOrientation(LinearLayout.VERTICAL);
        terminalActions.setVisibility(View.GONE);
        returnButton = actionButton("返回 Khy 查看结果", new View.OnClickListener() {
            public void onClick(View v) { explicitReturn(); }
        }, ButtonTone.PRIMARY);
        returnButton.setContentDescription("返回 khy-os 执行页查看结果");
        terminalActions.addView(returnButton);
        LinearLayout secondary = new LinearLayout(this);
        secondary.setOrientation(LinearLayout.HORIZONTAL);
        copyButton = actionButton("复制", new View.OnClickListener() {
            public void onClick(View v) { copyStatus(); }
        }, ButtonTone.SECONDARY);
        shareButton = actionButton("分享", new View.OnClickListener() {
            public void onClick(View v) { shareStatus(); }
        }, ButtonTone.SECONDARY);
        secondary.addView(copyButton);
        secondary.addView(shareButton);
        terminalActions.addView(secondary);
        body.addView(terminalActions);

        panel = root;
        resizeHandle = new View(this);
        resizeHandle.setContentDescription("拖动调整面板高度");
        GradientDrawable handleBg = new GradientDrawable();
        handleBg.setColor(0x66334466);
        handleBg.setCornerRadius(dp(24));
        resizeHandle.setBackground(handleBg);
        resizeHandle.setOnTouchListener(new View.OnTouchListener() {
            private final float[] resizeDownY = new float[] { 0f };
            private final int[] resizeStartHeight = new int[] { 0 };
            public boolean onTouch(View v, MotionEvent e) {
                if (!expanded || overlayRoot == null) return false;
                WindowManager.LayoutParams lp =
                        (WindowManager.LayoutParams) overlayRoot.getLayoutParams();
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        resizeDragging = true;
                        overlayHeightPx = lp.height;
                        resizeDownY[0] = e.getRawY();
                        resizeStartHeight[0] = lp.height;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        lp.height = clamp(resizeStartHeight[0] + (int) (e.getRawY() - resizeDownY[0]),
                                minPanelHeight(), maxPanelHeight());
                        overlayHeightPx = lp.height;
                        try { wm.updateViewLayout(overlayRoot, lp); }
                        catch (Throwable ignored) {}
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        resizeDragging = false;
                        overlayRoot.post(new Runnable() {
                            public void run() { clampOverlay(); }
                        });
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    private void selectTab(UnifiedOverlayPolicy.Tab tab) {
        if (tab == UnifiedOverlayPolicy.Tab.BRIDGE && selectedTab != tab
                && localComposer != null) {
            draftText = localComposer.draft();
            localComposer.clearFocusAndHideIme();
        }
        selectedTab = tab;
        tabRequested = false;
        applySelectedTab();
    }

    private void applySelectedTab() {
        if (overlayRoot == null || taskBody == null || bridgeBody == null) return;
        if (!bridgeEnabled && selectedTab == UnifiedOverlayPolicy.Tab.BRIDGE) {
            selectedTab = UnifiedOverlayPolicy.Tab.TASK;
        }
        if (!taskEligible && bridgeEnabled && selectedTab == UnifiedOverlayPolicy.Tab.TASK
                && !tabRequested) {
            selectedTab = UnifiedOverlayPolicy.Tab.BRIDGE;
        }
        boolean showTask = selectedTab == UnifiedOverlayPolicy.Tab.TASK;
        boolean showBridge = !showTask && bridgeEnabled;
        taskBody.setVisibility(showTask ? View.VISIBLE : View.GONE);
        bridgeBody.setVisibility(showBridge ? View.VISIBLE : View.GONE);
        if (localComposer != null) {
            localComposer.view().setVisibility(showTask ? View.VISIBLE : View.GONE);
        }
        taskBody.setImportantForAccessibility(showTask
                ? View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                : View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        bridgeBody.setImportantForAccessibility(showBridge
                ? View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                : View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        if (bridgeIndicator != null) {
            bridgeIndicator.setVisibility(bridgeEnabled ? View.VISIBLE : View.GONE);
        }
        tabBar.setVisibility(bridgeEnabled && taskEligible ? View.VISIBLE : View.GONE);
        if (taskTabButton != null) {
            styleButton(taskTabButton, "任务", showTask ? ButtonTone.PRIMARY : ButtonTone.SECONDARY);
        }
        if (bridgeTabButton != null) {
            styleButton(bridgeTabButton, "桥", showBridge ? ButtonTone.PRIMARY : ButtonTone.SECONDARY);
        }
        if (showBridge) {
            panelPhase.setText("桥");
            panelPhase.setTextColor(OverlayUi.PRIMARY);
            panelTitle.setText("khy-os 桥");
            panelTimer.setText("状态、Amoo 与工具控制");
            headerSpinner.setVisibility(View.GONE);
        }
        if (bridgeContent != null) {
            if (bridgeEnabled && overlayAttached) bridgeContent.startUpdates();
            else bridgeContent.stopUpdates();
        }
        updateOverlayWindowFlags();
    }

    private void setExpanded(boolean want, String reason) {
        if (want == expanded) return;
        expanded = want;
        if (!ensureOverlay()) {
            expanded = false;
            return;
        }
        if (expanded) {
            if (selectedTab == UnifiedOverlayPolicy.Tab.TASK) {
                writeTerminalNavigation("deferReturn", reason);
            }
            capsule.setVisibility(View.GONE);
            panel.setVisibility(View.VISIBLE);
            resizeHandle.setVisibility(View.VISIBLE);
            if (localComposer != null) {
                localComposer.view().setImportantForAccessibility(
                        View.IMPORTANT_FOR_ACCESSIBILITY_YES);
            }
            WindowManager.LayoutParams lp =
                    (WindowManager.LayoutParams) overlayRoot.getLayoutParams();
            lp.width = Math.min(dp(OverlayUi.OVERLAY_WIDTH_DP),
                    Math.max(1, usableBounds().width() - dp(16)));
            lp.height = Math.max(minPanelHeight(), Math.min(defaultPanelHeight(), maxPanelHeight()));
            overlayWidthPx = lp.width;
            overlayHeightPx = lp.height;
            applySelectedTab();
            if (selectedTab == UnifiedOverlayPolicy.Tab.TASK) {
                overlayRoot.requestFocus();
                panel.requestFocus();
            }
            try { wm.updateViewLayout(overlayRoot, lp); } catch (Throwable ignored) {}
            // Rendering already ran before expansion; only phase-dependent composer
            // policy needs refreshing here (do not overwrite the current title/timer).
            if (localComposer != null) {
                localComposer.setTaskState(currentPhase, approvalIdPending != null);
            }
            overlayRoot.post(new Runnable() { public void run() { clampOverlay(); } });
        } else {
            if (localComposer != null) {
                draftText = localComposer.draft();
                localComposer.clearFocusAndHideIme();
            }
            panel.setVisibility(View.GONE);
            resizeHandle.setVisibility(View.GONE);
            panel.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            capsule.setVisibility(View.VISIBLE);
            applySelectedTab();
            WindowManager.LayoutParams lp =
                    (WindowManager.LayoutParams) overlayRoot.getLayoutParams();
            lp.width = WindowManager.LayoutParams.WRAP_CONTENT;
            lp.height = collapsedHeightPx();
            overlayWidthPx = capsule != null && capsule.getWidth() > 0
                    ? capsule.getWidth() : dp(OverlayUi.OVERLAY_WIDTH_DP);
            overlayHeightPx = lp.height;
            updateOverlayWindowFlags();
            try { wm.updateViewLayout(overlayRoot, lp); } catch (Throwable ignored) {}
            if (!hasDraft() && approvalIdPending == null) {
                writeTerminalNavigation("resumeReturn", "collapsed");
            }
            capsule.post(new Runnable() { public void run() { clampOverlay(); } });
        }
    }

    /** Collapsed stays non-focusable; either expanded composer may own IME focus. */
    private void updateOverlayWindowFlags() {
        if (overlayRoot == null) return;
        try {
            WindowManager.LayoutParams lp =
                    (WindowManager.LayoutParams) overlayRoot.getLayoutParams();
            boolean focusable = expanded;
            lp.flags &= ~WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            if (!focusable) lp.flags |= WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            if (expanded) {
                lp.flags &= ~WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL;
            } else {
                lp.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL;
            }
            lp.softInputMode = focusable
                    ? WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                    : WindowManager.LayoutParams.SOFT_INPUT_STATE_UNSPECIFIED;
            wm.updateViewLayout(overlayRoot, lp);
        } catch (Throwable ignored) {}
    }

    private void detachOverlay() {
        if (localComposer != null) {
            draftText = localComposer.draft();
            localComposer.clearFocusAndHideIme();
        }
        if (bridgeContent != null) bridgeContent.stopUpdates();
        if (overlayRoot != null && overlayAttached) {
            try { wm.removeView(overlayRoot); } catch (Throwable ignored) {}
        }
        overlayAttached = false;
    }

    private void disposeOverlay() {
        detachOverlay();
        overlayRoot = null;
        capsule = null;
        bridgeIndicator = null;
        capsuleSummary = null;
        capsuleTimer = null;
        capsuleSpinner = null;
        capsuleReturnButton = null;
        panel = null;
        bodyScroll = null;
        tabBar = null;
        taskTabButton = null;
        bridgeTabButton = null;
        taskBody = null;
        bridgeBody = null;
        bridgeContent = null;
        panelPhase = null;
        panelTimer = null;
        headerSpinner = null;
        panelTitle = null;
        statusText = null;
        approvalRow = null;
        detailsButton = null;
        returnTargetButton = null;
        detailsBody = null;
        detailsMeta = null;
        stepsText = null;
        shotView = null;
        localComposer = null;
        permissionSection = null;
        returnButton = null;
        copyButton = null;
        shareButton = null;
        terminalActions = null;
        capsuleApprovalRow = null;
        capsuleApprove = null;
        capsuleDeny = null;
        resizeHandle = null;
        expanded = false;
        lastCapsuleText = "";
        lastCapsuleTimer = "";
        lastStepsText = "";
        lastPanelTitle = "";
        lastStatusAnnouncement = "";
        lastShotShownPath = "";
    }

    private void trackOverlaySize() {
        overlayRoot.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
            public void onLayoutChange(View v, int left, int top, int right, int bottom,
                                       int oldLeft, int oldTop, int oldRight, int oldBottom) {
                int w = right - left;
                int h = bottom - top;
                if (w <= 0 || h <= 0) return;
                overlayWidthPx = w;
                overlayHeightPx = h;
                clampOverlay();
            }
        });
        overlayRoot.getViewTreeObserver().addOnGlobalLayoutListener(new android.view.ViewTreeObserver.OnGlobalLayoutListener() {
            public void onGlobalLayout() {
                clampOverlay();
            }
        });
    }

    private void refreshDetailsVisibility() {
        if (detailsBody != null) {
            detailsBody.setVisibility(detailsExpanded ? View.VISIBLE : View.GONE);
        }
        if (detailsButton != null) {
            detailsButton.setText(detailsExpanded ? "收起详情" : "详情");
            detailsButton.setContentDescription(detailsExpanded
                    ? "收起任务详情" : "展开任务详情");
        }
    }

    /** 用户主动关掉统一悬浮窗：桥与任务继续运行。 */
    private void closeFloatingViews() {
        UnifiedOverlayCoordinator.dismiss(this);
        detachOverlay();
        Toast.makeText(this,
                "统一悬浮窗已收起；桥和任务继续运行，可在设置重新显示",
                Toast.LENGTH_SHORT).show();
    }

    /** 显式返回：先登记延后返回，再沿用原 openStatus + Activity 契约。 */
    private void explicitReturn() {
        setExpanded(false, "explicitReturn");
        writeTerminalNavigation("deferReturn", "explicitReturn");
        String inboxLine = openStatusLine();
        if (!appendInboxLine(inboxLine)) return;
        try {
            startActivity(mainActivityIntent());
        } catch (Throwable t) {
            Toast.makeText(this, "没能拉起主界面：" + t.getMessage(),
                    Toast.LENGTH_SHORT).show();
        }
    }

    /** Terminal notification taps use the same inbox-before-Activity order. */
    private void openTaskStatusScreen() {
        explicitReturn();
    }

    private String openStatusLine() {
        try {
            JSONObject line = new JSONObject();
            line.put("cmd", "openStatus");
            line.put("taskId", currentTaskId);
            line.put("runId", currentRunId);
            line.put("terminalEventId", currentTerminalEventId);
            line.put("eventId", UUID.randomUUID().toString());
            line.put("atMs", System.currentTimeMillis());
            return line.toString();
        } catch (Throwable t) {
            return "{\"cmd\":\"openStatus\"}";
        }
    }

    private void refreshPanel(String phase, OverlayTaskPresentation.Result presentation,
                              int stepIndex, int totalSteps, String timer,
                              String steps, String shotPath) {
        if (panelTitle == null || statusText == null) return;
        if (returnTargetButton != null) {
            String targetPackage = KhyAccessibilityService.Companion.lastTargetPackage();
            returnTargetButton.setVisibility(targetPackage.isEmpty() ? View.GONE : View.VISIBLE);
        }
        panelPhase.setText(OverlayUi.phaseLabel(phase)
                + (totalSteps > 0
                   ? " · 第 " + Math.min(stepIndex, totalSteps) + "/" + totalSteps + " 步"
                   : ""));
        panelPhase.setTextColor(OverlayUi.phaseColor(phase));
        panelTitle.setText("任务");
        panelTimer.setText(timer);
        headerSpinner.setVisibility(
                OverlayUi.isRunning(phase) && !"awaiting_approval".equals(phase)
                        ? View.VISIBLE : View.GONE);

        if (!presentation.approvalVisible) approvalWritePending = false;
        approvalRow.setVisibility(presentation.approvalVisible ? View.VISIBLE : View.GONE);
        if (presentation.approvalVisible) {
            Button approve = (Button) approvalRow.getChildAt(0);
            Button deny = (Button) approvalRow.getChildAt(1);
            String what = OverlayTaskPresentation.abbrev(
                    presentation.approvalTool
                            + (presentation.approvalTarget.length() == 0 ? ""
                               : "（" + OverlayTaskPresentation.abbrev(
                                       presentation.approvalTarget, 16) + "）"), 24);
            approve.setText("批准 " + what);
            deny.setText("拒绝");
            approve.setEnabled(!approvalWritePending);
            deny.setEnabled(!approvalWritePending);
        }

        statusText.setText(presentation.statusBody);
        lastResultPreview = presentation.statusBody;
        statusText.setTextColor(OverlayUi.isTerminal(phase) ? OverlayUi.phaseColor(phase)
                : presentation.approvalVisible ? OverlayUi.WARNING : OverlayUi.TEXT);
        if (!presentation.statusBody.equals(lastStatusAnnouncement)) {
            lastStatusAnnouncement = presentation.statusBody;
            if (expanded && panel.getWindowVisibility() == View.VISIBLE) {
                statusText.announceForAccessibility(presentation.statusBody);
            }
        }

        if (shotView != null) {
            boolean haveShot = shotBitmap != null && shotPath.length() > 0;
            if (haveShot) {
                shotView.setImageBitmap(shotBitmap);
                lastShotShownPath = shotPath;
            } else if (!shotPath.equals(lastShotShownPath)) {
                lastShotShownPath = shotPath;
                shotView.setImageDrawable(null);
            }
            shotView.setVisibility(haveShot ? View.VISIBLE : View.GONE);
        }
        detailsMeta.setText(android.text.TextUtils.join("\n", presentation.metaLines));
        if (!steps.equals(lastStepsText)) {
            lastStepsText = steps;
            stepsText.setText(steps.length() == 0 ? "（还没有步骤）" : steps);
        }
        terminalActions.setVisibility(OverlayUi.isTerminal(phase) ? View.VISIBLE : View.GONE);
        if (OverlayUi.isTerminal(phase)) {
            String label = "done".equals(phase) ? "返回 Khy 查看结果"
                    : "error".equals(phase) ? "返回 Khy 查看原因"
                    : "cancelled".equals(phase) ? "返回 Khy 查看结果"
                    : "返回 Khy 查看状态";
            returnButton.setText(label);
            returnButton.setContentDescription(label);
        }
        if (localComposer != null) {
            localComposer.setTaskState(phase, presentation.approvalVisible);
        }
    }

    private boolean hasDraft() {
        return localComposer != null && localComposer.hasDraft();
    }

    private void copyStatus() {
        String text = statusForSharing();
        if (text.trim().isEmpty()) return;
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            cm.setPrimaryClip(ClipData.newPlainText("Khy 任务状态", text));
            Toast.makeText(this, "任务状态已复制", Toast.LENGTH_SHORT).show();
        } catch (Throwable t) {
            Toast.makeText(this, "复制失败：" + t.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    private void shareStatus() {
        String text = statusForSharing();
        if (text.trim().isEmpty()) return;
        // Release overlay focus before entering the system chooser so Back and
        // chooser touches are handled by the chooser, not the expanded overlay.
        setExpanded(false, "share");
        writeTerminalNavigation("deferReturn", "share");
        // Only invoked from the visible share button's click listener.
        com.khyos.khy_os_client.MainActivity.shareTaskStatus(this, text);
    }

    private String statusForSharing() {
        String body = statusText == null ? lastResultPreview : statusText.getText().toString();
        String label = OverlayUi.phaseLabel(currentPhase);
        return label + (body.trim().isEmpty() ? "" : "\n" + body.trim());
    }

    // ── Inbox writers ───────────────────────────────────────────────────────

    private void submitInboxPrompt(String text, JSONArray attachments) {
        if (localComposer == null) return;
        boolean canCompose = "idle".equals(currentPhase)
                || OverlayUi.isTerminal(currentPhase);
        if (!canCompose) {
            localComposer.setSubmitting(false);
            localComposer.setReceipt(approvalIdPending != null
                    ? "请先处理授权" : "运行中暂不支持插话，草稿已保留");
            return;
        }
        try {
            String eventId = UUID.randomUUID().toString();
            JSONObject line = new JSONObject();
            line.put("eventId", eventId);
            line.put("kind", "prompt");
            line.put("route", "local_agent");
            line.put("text", text);
            line.put("atMs", System.currentTimeMillis());
            if (attachments != null && attachments.length() > 0) {
                line.put("attachmentVersion", 1);
                line.put("attachments", attachments);
            }
            if (appendInboxLine(line.toString())) {
                pendingSubmissionEventId = eventId;
                pendingSubmissionAtMs = SystemClock.elapsedRealtime();
                localComposer.setReceipt("已写入任务信箱，等待执行端确认…");
            } else {
                localComposer.setSubmitting(false);
                localComposer.setReceipt("写入失败，内容与附件已保留");
            }
        } catch (Throwable t) {
            localComposer.setSubmitting(false);
            localComposer.setReceipt("提交失败，内容与附件已保留");
        }
    }

    private void pollSubmissionReceipt() {
        if (pendingSubmissionEventId.length() == 0 || localComposer == null) return;
        OverlayReceiptTracker.Receipt receipt = receiptTracker.poll(
                receiptsFile(), pendingSubmissionEventId);
        if (receipt != null) {
            if ("accepted".equals(receipt.status)) {
                localComposer.clearAfterAccepted();
                localComposer.setSubmitting(false);
                pendingSubmissionEventId = "";
                Toast.makeText(this, "任务已受理", Toast.LENGTH_SHORT).show();
            } else {
                localComposer.setSubmitting(false);
                localComposer.setReceipt(receipt.message.length() == 0
                        ? "未受理：" + receipt.status : receipt.message);
                pendingSubmissionEventId = "";
            }
            return;
        }
        if (SystemClock.elapsedRealtime() - pendingSubmissionAtMs > 5000L) {
            localComposer.setReceipt("已写入任务信箱，执行端尚未确认");
        }
    }

    private void appendStop() {
        if (!OverlayUi.isRunning(currentPhase)
                || "awaiting_approval".equals(currentPhase)) return;
        boolean ok = appendInboxLine(stopLine());
        Toast.makeText(this, ok ? "已请求停止" : "停止请求写入失败",
                Toast.LENGTH_SHORT).show();
    }

    private void appendApproval(boolean allow) {
        if (approvalIdPending == null || approvalIdPending.length() == 0
                || approvalWritePending) return;
        approvalWritePending = true;
        if (capsuleApprove != null) capsuleApprove.setEnabled(false);
        if (capsuleDeny != null) capsuleDeny.setEnabled(false);
        try {
            JSONObject line = new JSONObject();
            line.put("approval", allow ? "y" : "n");
            line.put("id", approvalIdPending);
            line.put("eventId", UUID.randomUUID().toString());
            line.put("taskId", currentTaskId);
            line.put("runId", currentRunId);
            line.put("atMs", System.currentTimeMillis());
            if (appendInboxLine(line.toString())) {
                Toast.makeText(this, "决定已写入，等待执行端确认", Toast.LENGTH_SHORT).show();
            } else {
                approvalWritePending = false;
                Toast.makeText(this, "写入失败，未发送决定", Toast.LENGTH_SHORT).show();
            }
        } catch (Throwable t) {
            approvalWritePending = false;
            Toast.makeText(this, "写入失败，未发送决定", Toast.LENGTH_SHORT).show();
        }
    }

    private String stopLine() {
        try {
            JSONObject line = new JSONObject();
            line.put("cmd", "stop");
            line.put("eventId", UUID.randomUUID().toString());
            line.put("taskId", currentTaskId);
            line.put("runId", currentRunId);
            line.put("atMs", System.currentTimeMillis());
            return line.toString();
        } catch (Throwable t) {
            return "{\"cmd\":\"stop\"}";
        }
    }

    private void writeTerminalNavigation(String action, String reason) {
        if (currentTaskId.length() == 0 || "idle".equals(currentPhase)) return;
        try {
            JSONObject line = new JSONObject();
            line.put("cmd", "terminalNavigation");
            line.put("action", action);
            line.put("taskId", currentTaskId);
            line.put("runId", currentRunId);
            line.put("terminalEventId", currentTerminalEventId);
            line.put("reason", reason);
            line.put("eventId", UUID.randomUUID().toString());
            line.put("atMs", System.currentTimeMillis());
            appendInboxLine(line.toString());
        } catch (Throwable ignored) {}
    }

    private final Object inboxLock = new Object();

    private boolean appendInboxLine(String line) {
        synchronized (inboxLock) {
            FileOutputStream fo = null;
            boolean ok = false;
            try {
                File f = inboxFile();
                File dir = f.getParentFile();
                if (dir != null && !dir.exists()) dir.mkdirs();
                fo = new FileOutputStream(f, true);
                fo.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                fo.flush();
                fo.getFD().sync();
                ok = true;
            } catch (Throwable t) {
                Toast.makeText(this, "信箱写入失败：" + t.getMessage(),
                        Toast.LENGTH_SHORT).show();
            } finally {
                if (fo != null) try { fo.close(); } catch (Throwable ignored) {}
            }
            return ok;
        }
    }

    // ── Single-window geometry, drag and resize ─────────────────────────────

    private WindowManager.LayoutParams overlayParams(int w, int h, int x, int y,
                                                     boolean focusable) {
        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                w, h,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                (focusable ? 0 : WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        lp.x = x;
        lp.y = y;
        if (focusable) lp.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE;
        return lp;
    }

    private android.graphics.Rect usableBounds() {
        android.graphics.Rect r = new android.graphics.Rect();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && wm != null) {
            r.set(wm.getCurrentWindowMetrics().getBounds());
        } else {
            android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
            r.set(0, 0, dm.widthPixels, dm.heightPixels);
        }
        return r;
    }

    private int defaultPanelHeight() {
        return dp(OverlayUi.PANEL_DEFAULT_HEIGHT_DP);
    }

    private int minPanelHeight() {
        return Math.min(dp(OverlayUi.PANEL_MIN_HEIGHT_DP), maxPanelHeight());
    }

    private int maxPanelHeight() {
        android.graphics.Rect b = usableBounds();
        return Math.max(1, Math.min(b.height() - dp(32),
                (int) (b.height() * OverlayUi.PANEL_MAX_HEIGHT_RATIO)));
    }

    private int collapsedHeightPx() {
        boolean approval = approvalIdPending != null && approvalIdPending.length() > 0
                && capsuleApprovalRow != null
                && capsuleApprovalRow.getVisibility() == View.VISIBLE;
        return dp(approval ? 104 : OverlayUi.OVERLAY_COLLAPSED_HEIGHT_DP);
    }

    private void clampOverlay() {
        if (overlayRoot == null || wm == null) return;
        try {
            WindowManager.LayoutParams lp =
                    (WindowManager.LayoutParams) overlayRoot.getLayoutParams();
            if (expanded) {
                lp.width = Math.min(dp(OverlayUi.OVERLAY_WIDTH_DP),
                        Math.max(1, usableBounds().width() - dp(16)));
                if (!resizeDragging) {
                    lp.height = clamp(lp.height, minPanelHeight(), maxPanelHeight());
                } else {
                    lp.height = clamp(lp.height, 1, maxPanelHeight());
                }
            } else {
                lp.width = WindowManager.LayoutParams.WRAP_CONTENT;
                lp.height = collapsedHeightPx();
            }
            int w = lp.width == WindowManager.LayoutParams.WRAP_CONTENT
                    ? Math.max(dp(OverlayUi.OVERLAY_COLLAPSED_HEIGHT_DP), overlayWidthPx) : lp.width;
            int h = lp.height == WindowManager.LayoutParams.WRAP_CONTENT
                    ? Math.max(dp(OverlayUi.OVERLAY_COLLAPSED_HEIGHT_DP), overlayHeightPx) : lp.height;
            int nx = clampX(lp.x, w);
            int ny = clampY(lp.y, h);
            boolean sizeChanged = expanded
                    ? lp.width != w || lp.height != h
                    : lp.height != h;
            if (nx != lp.x || ny != lp.y || sizeChanged) {
                lp.x = nx;
                lp.y = ny;
                wm.updateViewLayout(overlayRoot, lp);
            }
            overlayWidthPx = w;
            overlayHeightPx = h;
        } catch (Throwable ignored) {}
    }

    private void attachDrag(View v) {
        final float[] down = new float[] { 0f, 0f };
        final int[] start = new int[] { 0, 0 };
        final boolean[] moved = new boolean[] { false };
        v.setOnTouchListener(new View.OnTouchListener() {
            public boolean onTouch(View view, MotionEvent e) {
                if (overlayRoot == null) return false;
                WindowManager.LayoutParams lp =
                        (WindowManager.LayoutParams) overlayRoot.getLayoutParams();
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        down[0] = e.getRawX();
                        down[1] = e.getRawY();
                        start[0] = lp.x;
                        start[1] = lp.y;
                        moved[0] = false;
                        return true;
                    case MotionEvent.ACTION_MOVE: {
                        float dx = e.getRawX() - down[0];
                        float dy = e.getRawY() - down[1];
                        if (Math.abs(dx) > dp(OverlayUi.DRAG_SLOP_DP)
                                || Math.abs(dy) > dp(OverlayUi.DRAG_SLOP_DP)) moved[0] = true;
                        lp.x = clampX(start[0] + (int) dx, overlayWidthPx);
                        lp.y = clampY(start[1] + (int) dy, overlayHeightPx);
                        try { wm.updateViewLayout(overlayRoot, lp); }
                        catch (Throwable ignored) {}
                        return true;
                    }
                    case MotionEvent.ACTION_UP:
                        // Release after a drag is deliberately inert; only a tap toggles.
                        if (!moved[0]) setExpanded(!expanded, "expanded");
                        return true;
                    case MotionEvent.ACTION_CANCEL:
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    private int clampX(int v, int width) {
        android.graphics.Rect b = usableBounds();
        return clamp(v, b.left + dp(8),
                Math.max(b.left + dp(8), b.right - width - dp(8)));
    }

    private int clampY(int v, int height) {
        android.graphics.Rect b = usableBounds();
        int top = b.top + dp(24);
        return clamp(v, top, Math.max(top, b.bottom - height - dp(8)));
    }

    private enum ButtonTone {
        PRIMARY, SECONDARY, DANGER
    }

    private Button actionButton(String label, View.OnClickListener l, ButtonTone tone) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(12);
        b.setPadding(dp(12), dp(8), dp(12), dp(8));
        b.setMinWidth(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setMinHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setMinimumWidth(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setMinimumHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        styleButton(b, label, tone);
        b.setOnClickListener(l);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                dp(OverlayUi.TOUCH_TARGET_DP));
        lp.rightMargin = dp(6);
        b.setLayoutParams(lp);
        return b;
    }

    private void styleButton(Button b, String label, ButtonTone tone) {
        b.setText(label);
        int fill;
        int ink;
        int stroke;
        if (tone == ButtonTone.PRIMARY) {
            fill = OverlayUi.PRIMARY;
            ink = OverlayUi.BRAND_INK;
            stroke = fill;
        } else if (tone == ButtonTone.DANGER) {
            fill = OverlayUi.SURFACE_HIGH;
            ink = OverlayUi.ERROR;
            stroke = OverlayUi.ERROR;
        } else {
            fill = OverlayUi.SURFACE_HIGH;
            ink = OverlayUi.TEXT;
            stroke = OverlayUi.STROKE;
        }
        b.setTextColor(ink);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(fill);
        bg.setCornerRadius(dp(999));
        bg.setStroke(dp(1), stroke);
        b.setBackground(bg);
    }

    private void setSquareTouchTarget(Button b) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                dp(OverlayUi.TOUCH_TARGET_DP), dp(OverlayUi.TOUCH_TARGET_DP));
        lp.leftMargin = dp(6);
        b.setLayoutParams(lp);
        b.setPadding(0, 0, 0, 0);
        b.setMinWidth(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setMinHeight(dp(OverlayUi.TOUCH_TARGET_DP));
    }

    private static int clamp(int v, int lo, int hi) {
        if (hi < lo) return lo;
        return v < lo ? lo : (v > hi ? hi : v);
    }

    private static String abbrev(String s, int n) {
        if (s == null) return "";
        return s.length() > n ? s.substring(0, n) + "…" : s;
    }

    private String fmtElapsed(long startedAtMs) {
        if (startedAtMs <= 0) return "0:00";
        long s = Math.max(0, (System.currentTimeMillis() - startedAtMs) / 1000);
        return String.format(Locale.US, "%d:%02d", s / 60, s % 60);
    }

    private String headerTimer(String phase, long startedAt, boolean idle) {
        if (idle) return "等待新任务";
        String elapsed = fmtElapsed(startedAt);
        if ("done".equals(phase)) return "已完成 · " + elapsed;
        if ("error".equals(phase)) return "出错 · " + elapsed;
        if ("cancelled".equals(phase)) return "已取消 · " + elapsed;
        if ("unknown".equals(phase)) return "状态未知 · " + elapsed;
        return elapsed;
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density);
    }
}
