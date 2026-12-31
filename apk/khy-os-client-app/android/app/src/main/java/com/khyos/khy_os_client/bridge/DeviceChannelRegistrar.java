package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.media.MediaScannerConnection;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;

import java.io.File;
import java.security.MessageDigest;

import com.khyos.khy_os_client.KhyNotificationListener;
import com.khyos.khy_os_client.NotificationMirrorNative;

import io.flutter.embedding.engine.FlutterEngine;
import io.flutter.plugin.common.MethodCall;
import io.flutter.plugin.common.MethodChannel;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Shared device-channel handler for the background Flutter engine (and, when
 * registered with isBackground=false, for any UI engine that opts in).
 *
 * <p>F-06 completes the method set so the background isolate can run commands
 * (consoleExec/consoleTools/consoleHistory), clipboard, discovery, bridge link,
 * notification mirror methods, notify/toast/openUrl, and the shared
 * link_events broadcast. Activity-only methods (pickers, MediaProjection,
 * permission UI) return {@code {ok:false, code:'requires_ui'}} on the
 * background engine instead of throwing or silently failing.
 *
 * <p>Originator check: state-changing background methods carry a {@code source}
 * argument; when present it must match the engine that owns this registrar
 * ({"background","listener"} for the background engine, {"ui","activity"} for a
 * UI engine). Missing source is tolerated for older callers.
 */
public final class DeviceChannelRegistrar {
    public static final String CHANNEL = "com.khyos.khy_os_client/device";
    public static final String CODE_REQUIRES_UI = "requires_ui";

    private static final ExecutorService EXEC = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "bridge-link-channel");
        t.setDaemon(true);
        return t;
    });
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static final Set<String> ACTIVITY_ONLY = new HashSet<>(Arrays.asList(
            "pickAttachments",
            "mediaPickAndStage",
            "startScreenCapture",
            "captureFrame",
            "stopScreenCapture",
            "requestNotifications",
            "requestOverlay",
            "requestAccessibility",
            "requestNotificationListener",
            "openNotificationListenerSettings",
            "openAccessibilitySettings",
            "openWirelessDebuggingSettings",
            "openDeveloperSettings",
            "requestIgnoreBatteryOptimizations",
            "openBatteryGuideStep",
            "openApp",
            "shareTaskStatus",
            "shareTaskFiles",
            "installApk",
            "amooMitmStart",
            "netCaptureStart",
            "consumeSharedText",
            "consumePendingRoute",
            "consumePendingTaskOpen",
            "useScreenCapture"
    ));

    private DeviceChannelRegistrar() {}

    /** Preferred entry: register on the given engine's own binaryMessenger. */
    public static void register(FlutterEngine engine, Context context, boolean isBackground) {
        if (engine == null) return;
        MethodChannel channel = new MethodChannel(
                engine.getDartExecutor().getBinaryMessenger(), CHANNEL);
        register(context, channel, isBackground);
    }

    /** Compatibility overload: UI-style registration defaults to UI originator. */
    public static void register(Context context, MethodChannel channel) {
        register(context, channel, false);
    }

    public static void register(final Context context, MethodChannel channel, final boolean isBackground) {
        if (channel == null) return;
        final Context app = context == null ? null : context.getApplicationContext();
        channel.setMethodCallHandler((call, result) -> {
            try {
                dispatch(app, call, result, isBackground);
            } catch (Throwable t) {
                Map<String, Object> failure = new HashMap<>();
                failure.put("ok", false);
                failure.put("code", "handler_failed");
                failure.put("message", "设备通道处理失败：" + t.getClass().getSimpleName()
                        + "（" + t.getMessage() + "）；请重新打开 App 后重试");
                result.success(failure);
            }
        });
    }

    private static void dispatch(Context app, MethodCall call, MethodChannel.Result result, boolean isBackground) {
        final String method = call.method == null ? "" : call.method;
        switch (method) {
            // --- bridge link (F-01/F-02) ---
            case "bridgeLinkConfig":
                result.success(BridgeLinkNative.config(app));
                return;
            case "bridgeLinkState":
                bridgeLinkState(call, result);
                return;
            case "bridgeLinkSetTarget": {
                Map<String, Object> out;
                if (Boolean.TRUE.equals(call.argument("relayConfigured"))) {
                    out = BridgeLinkNative.setTarget(
                            app,
                            stringArg(call, "endpoint"),
                            stringArg(call, "ticket"),
                            stringArg(call, "certFingerprint"),
                            stringArg(call, "source"),
                            stringArg(call, "relayUrl"),
                            stringArg(call, "relayRoom"),
                            stringArg(call, "relayPeerDeviceId"),
                            stringArg(call, "relayCertFingerprint"));
                } else {
                    out = BridgeLinkNative.setTarget(
                            app,
                            stringArg(call, "endpoint"),
                            stringArg(call, "ticket"),
                            stringArg(call, "certFingerprint"),
                            stringArg(call, "source"));
                }
                if (Boolean.TRUE.equals(out.get("ok"))) {
                    LinkEngineHolder.notifyBackground("bridgeLinkTargetChanged", null);
                }
                result.success(out);
                return;
            }
            case "pairingScanOpen": {
                boolean open = Boolean.TRUE.equals(call.argument("open"));
                HttpBridge.setPairingScanOpen(open);
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("ok", true);
                out.put("open", open);
                result.success(out);
                return;
            }
            case "bridgeLinkClearTarget": {
                Map<String, Object> out = BridgeLinkNative.clearTarget(app);
                if (Boolean.TRUE.equals(out.get("ok"))) {
                    LinkEngineHolder.notifyBackground("bridgeLinkTargetChanged", null);
                }
                result.success(out);
                return;
            }
            case "bridgeLinkSignEnroll":
                result.success(BridgeLinkNative.signEnroll(
                        app, stringArg(call, "ticket"), longArgOrNull(call, "ts")));
                return;
            case "bridgeLinkSignRelay":
                result.success(BridgeLinkNative.signRelayAuth(app, longArgOrNull(call, "ts")));
                return;
            case "bridgeLinkRemoteEvent":
                result.success(BridgeLinkNative.postRemoteEvent(
                        app, stringArg(call, "payloadJson").isEmpty() ? "{}" : stringArg(call, "payloadJson")));
                return;

            // --- LAN discovery (F-02) ---
            case "discoveryStart":
                result.success(LanDiscovery.start(
                        app,
                        intArg(call, "port", LanDiscovery.DISCOVERY_PORT),
                        stringArg(call, "certPin"),
                        longArg(call, "ttlMs", LanDiscovery.TTL_MS)));
                return;
            case "discoveryStop":
                result.success(LanDiscovery.stop());
                return;

            // --- console (command execution for background engine) ---
            case "consoleExec":
                consoleExec(call, result);
                return;
            case "consoleTools":
                result.success(jsonToMap(KhyConsole.describeTools()));
                return;
            case "consoleHistory":
                consoleHistory(call, result);
                return;
            case "consoleRecord":
                consoleRecord(call, result);
                return;
            case "consoleValidate":
                consoleValidate(call, result);
                return;
            case "consoleClear":
                EXEC.execute(() -> {
                    JSONObject out = KhyConsole.clearHistory();
                    MAIN.post(() -> result.success(jsonToMap(out)));
                });
                return;

            // --- clipboard (F-05) ---
            case "getClipboard":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.getClipboardText(app));
                return;
            case "setClipboard":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.setClipboardLocal(
                        app, stringArg(call, "text")));
                return;
            case "clipboardSetEnabled":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.setEnabled(
                        app, Boolean.TRUE.equals(call.argument("enabled"))));
                return;
            case "clipboardGetState":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.state(app));
                return;
            case "clipboardPendingApply":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.pendingApplyRequested(app));
                return;
            case "clipboardApplyPending":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.applyPendingClipboard(
                        app, stringArg(call, "text")));
                return;
            case "clipboardNotifyPending":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.showPendingNotification(app));
                return;
            case "clipboardCancelPending":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.cancelPendingNotification(app));
                return;
            case "clipboardIsForeground":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.isForeground(app));
                return;
            case "clipboardReportState":
                result.success(com.khyos.khy_os_client.ClipboardWatcher.reportState(
                        app, call.arguments() instanceof Map ? (Map<?, ?>) call.arguments() : null));
                return;

            // --- notification mirror (F-06) ---
            case "mirrorGetState":
            case "mirrorState":
            case "mirrorGetConfig":
                result.success(NotificationMirrorNative.snapshot(app));
                return;
            case "mirrorSetConfig":
            case "mirrorSetPrefs":
            case "mirrorConfig": {
                String error = originatorError(call, isBackground);
                if (error != null) {
                    result.success(errorMap("wrong_originator", error));
                    return;
                }
                result.success(NotificationMirrorNative.setConfig(app, argsMap(call)));
                return;
            }
            case "mirrorListPending":
            case "mirrorPending":
                result.success(NotificationMirrorNative.pending(app));
                return;
            case "mirrorAck": {
                String error = originatorError(call, isBackground);
                if (error != null) {
                    result.success(errorMap("wrong_originator", error));
                    return;
                }
                result.success(NotificationMirrorNative.ack(app, argsMap(call)));
                return;
            }
            case "mirrorCancel": {
                String error = originatorError(call, isBackground);
                if (error != null) {
                    result.success(errorMap("wrong_originator", error));
                    return;
                }
                result.success(NotificationMirrorNative.cancel(app, argsMap(call)));
                return;
            }
            case "mirrorReportState": {
                String error = originatorError(call, isBackground);
                if (error != null) {
                    result.success(errorMap("wrong_originator", error));
                    return;
                }
                result.success(NotificationMirrorNative.report(argsMap(call)));
                return;
            }
            case "broadcastLinkEvent": {
                String error = originatorError(call, isBackground);
                if (error != null) {
                    result.success(errorMap("wrong_originator", error));
                    return;
                }
                Map<String, Object> payload = toStringKeyMap(argsMap(call));
                Object nested = call.argument("payload");
                if (payload.isEmpty() && nested instanceof Map) {
                    payload = toStringKeyMap((Map<?, ?>) nested);
                }
                if (payload == null || payload.isEmpty()) {
                    result.success(errorMap("validation_error", "广播事件失败：缺少事件内容"));
                    return;
                }
                LinkEvents.emit(payload);
                result.success(true);
                return;
            }

            // --- screen streaming (F-07) ---
            case "screenStreamStart": {
                com.khyos.khy_os_client.ScreenCaptureService svc =
                        com.khyos.khy_os_client.ScreenCaptureService.Companion.getInstance();
                if (svc == null) {
                    result.success(errorMap("SCREEN_PERMISSION_DENIED",
                            "手机端屏幕捕获服务未运行：请在 App 内开启看屏授权（MediaProjection）后再试"));
                    return;
                }
                result.success(svc.startStream(argsMap(call)));
                return;
            }
            case "screenStreamStop": {
                com.khyos.khy_os_client.ScreenCaptureService svc =
                        com.khyos.khy_os_client.ScreenCaptureService.Companion.getInstance();
                if (svc == null) {
                    Map<String, Object> ok = new HashMap<>();
                    ok.put("ok", true);
                    ok.put("stopped", false);
                    result.success(ok);
                    return;
                }
                result.success(svc.stopStream(stringArg(call, "reason")));
                return;
            }
            case "screenStreamState": {
                com.khyos.khy_os_client.ScreenCaptureService svc =
                        com.khyos.khy_os_client.ScreenCaptureService.Companion.getInstance();
                Map<String, Object> out = new HashMap<>();
                out.put("ok", true);
                out.put("streaming", svc != null && svc.isStreaming());
                out.put("projection_ready", svc != null && svc.isProjectionReady());
                result.success(out);
                return;
            }

            // --- sensitive data (F-12) ---
            case "sensitiveDataQuery":
            case "sensitiveDataClear":
            case "sensitiveDataState":
            case "sensitiveDataSetEnabled":
            case "sensitiveDataRequestPermission":
                result.success(com.khyos.khy_os_client.SensitiveDataBridge.dispatch(
                        app, method, argsMap(call)));
                return;

            // --- reverse control (F-08) ---
            case "remoteControlGetState":
                result.success(com.khyos.khy_os_client.RemoteControlNative.state(app));
                return;
            case "remoteControlSetEnabled":
                result.success(com.khyos.khy_os_client.RemoteControlNative.setEnabled(
                        app, Boolean.TRUE.equals(call.argument("enabled"))));
                return;
            case "remoteControlStart":
                result.success(com.khyos.khy_os_client.RemoteControlNative.start(app, argsMap(call)));
                return;
            case "remoteControlStop":
                result.success(com.khyos.khy_os_client.RemoteControlNative.stop(app, argsMap(call), false));
                return;
            case "remoteControlInput":
                result.success(com.khyos.khy_os_client.RemoteControlNative.input(app, argsMap(call)));
                return;

            // --- UI/bridge helpers ---
            case "bridgeStatus":
                result.success(bridgeStatusMap(app));
                return;
            case "petState":
                result.success(PetOverlayService.state(app));
                return;
            case "petSetEnabled":
                String petError = originatorError(call, isBackground);
                if (petError != null) {
                    result.success(errorMap("wrong_originator", petError));
                    return;
                }
                result.success(PetOverlayService.setEnabled(
                        app, Boolean.TRUE.equals(call.argument("enabled"))));
                return;
            case "getLinkSnapshot":
                result.success(linkSnapshot(app));
                return;
            case "notify":
                result.success(notifyUser(app, call));
                return;
            case "toast":
                result.success(toastUser(app, call));
                return;
            case "openUrl":
                result.success(openUrl(app, stringArg(call, "url")));
                return;
            case "remoteApprovalRequest":
                result.success(remoteApprovalRequest(call));
                return;
            case "setPermissionMode":
                result.success(setPermissionMode(app, stringArg(call, "mode")));
                return;
            case "configureImageGen":
                result.success(jsonToMap(ImageGenTool.configure(
                        stringArg(call, "baseUrl"), stringArg(call, "token"))));
                return;
            case "scanMedia": {
                List<String> paths = stringList(call, "paths");
                List<String> mimes = stringList(call, "mimes");
                result.success(scanMediaPaths(app, paths, mimes));
                return;
            }
            case "getPermissionMode":
                result.success(getPermissionMode(app));
                return;
            case "remoteApprovalStatus": {
                String approvalId = stringArg(call, "approvalId");
                result.success(jsonToMap(UiApprovalStore.status(approvalId)));
                return;
            }
            case "inspectApk":
                result.success(inspectApk(app, stringArg(call, "path")));
                return;
            default:
                if (ACTIVITY_ONLY.contains(method)) {
                    if (isBackground) {
                        result.success(requiresUi(method));
                    } else {
                        result.notImplemented();
                    }
                    return;
                }
                result.notImplemented();
        }
    }

    private static Map<String, Object> inspectApk(Context app, String path) {
        Map<String, Object> out = new HashMap<>();
        try {
            if (app == null || path == null || path.isEmpty()) {
                out.put("ok", false);
                out.put("message", "缺少 APK 路径");
                return out;
            }
            File file = new File(path);
            String canonical = file.getCanonicalPath();
            String khyRoot = new File("/sdcard/khy-os").getCanonicalPath() + File.separator;
            String downloadRoot = new File("/sdcard/Download").getCanonicalPath() + File.separator;
            if (!canonical.startsWith(khyRoot) && !canonical.startsWith(downloadRoot)) {
                out.put("ok", false);
                out.put("message", "APK 必须位于 /sdcard/khy-os 或 /sdcard/Download 下");
                return out;
            }
            if (!file.isFile()) {
                out.put("ok", false);
                out.put("message", "APK 文件不存在");
                return out;
            }
            PackageManager pm = app.getPackageManager();
            PackageInfo info = pm.getPackageArchiveInfo(
                    canonical, PackageManager.GET_SIGNING_CERTIFICATES);
            if (info == null) {
                out.put("ok", false);
                out.put("message", "无法解析 APK 包信息");
                return out;
            }
            out.put("ok", true);
            out.put("packageName", info.packageName == null ? "" : info.packageName);
            out.put("versionName", info.versionName == null ? "" : info.versionName);
            long code = Build.VERSION.SDK_INT >= 28
                    ? info.getLongVersionCode()
                    : (info.versionCode & 0xffffffffL);
            out.put("versionCode", code);
            boolean debuggable = info.applicationInfo != null
                    && (info.applicationInfo.flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            out.put("debuggable", debuggable);
            List<String> signers = new ArrayList<>();
            Set<String> signerSet = new HashSet<>();
            SigningInfo signing = info.signingInfo;
            if (signing != null) {
                Signature[] arr = signing.getApkContentsSigners();
                if (arr != null) {
                    for (Signature sig : arr) {
                        String hex = hexDigest(sig.toByteArray());
                        signers.add(hex);
                        signerSet.add(hex);
                    }
                }
            }
            out.put("signers", signers);
            if (signerSet.isEmpty()) {
                out.put("ok", false);
                out.put("message", "APK 缺少签名证书");
                return out;
            }
            try {
                PackageInfo current = pm.getPackageInfo(
                        info.packageName, PackageManager.GET_SIGNING_CERTIFICATES);
                Set<String> currentSet = new HashSet<>();
                if (current.signingInfo != null
                        && current.signingInfo.getApkContentsSigners() != null) {
                    for (Signature sig : current.signingInfo.getApkContentsSigners()) {
                        currentSet.add(hexDigest(sig.toByteArray()));
                    }
                }
                out.put("installed", true);
                out.put("matchesInstalledSigner", currentSet.equals(signerSet));
            } catch (PackageManager.NameNotFoundException notInstalled) {
                out.put("installed", false);
            }
            return out;
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("message", "检查 APK 失败：" + t.getMessage());
            return out;
        }
    }

    private static String hexDigest(byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(data);
        StringBuilder sb = new StringBuilder();
        for (byte b : digest) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    public static Map<String, Object> scanMediaPaths(Context app, List<String> paths, List<String> mimes) {
        Map<String, Object> out = new HashMap<>();
        try {
            if (app == null || paths == null || paths.isEmpty()) {
                out.put("ok", false);
                out.put("message", "没有可扫描的媒体文件");
                return out;
            }
            MediaScannerConnection.scanFile(app,
                    paths.toArray(new String[0]),
                    mimes == null || mimes.isEmpty() ? null : mimes.toArray(new String[0]),
                    null);
            out.put("ok", true);
            out.put("count", paths.size());
        } catch (Throwable error) {
            out.put("ok", false);
            out.put("message", "媒体扫描失败：" + error.getMessage());
        }
        return out;
    }

    private static List<String> stringList(MethodCall call, String key) {
        List<String> out = new ArrayList<>();
        Object raw = call.argument(key);
        if (raw instanceof List) {
            for (Object item : (List<?>) raw) {
                if (item instanceof String && !((String) item).trim().isEmpty()) out.add((String) item);
            }
        }
        return out;
    }

    public static Map<String, Object> setPermissionMode(Context app, String rawMode) {
        Map<String, Object> out = new HashMap<>();
        try {
            String mode = rawMode == null ? "" : rawMode.trim();
            if (!Arrays.asList("default", "auto", "bypass", "remote_approval").contains(mode)) {
                mode = "default";
            }
            if (app == null) {
                out.put("ok", false);
                out.put("message", "缺少应用上下文");
                return out;
            }
            app.getSharedPreferences("khy_permission", Context.MODE_PRIVATE)
                    .edit().putString("permission_mode", mode).apply();
            out.put("ok", true);
            out.put("permissionMode", mode);
            return out;
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("message", "保存权限模式失败：" + t.getMessage());
            return out;
        }
    }

    public static Map<String, Object> getPermissionMode(Context app) {
        Map<String, Object> out = new HashMap<>();
        String mode = "default";
        try {
            if (app != null) {
                mode = app.getSharedPreferences("khy_permission", Context.MODE_PRIVATE)
                        .getString("permission_mode", "default");
            }
        } catch (Throwable ignored) {
            mode = "default";
        }
        out.put("ok", true);
        out.put("permissionMode", mode);
        return out;
    }

    private static Map<String, Object> remoteApprovalRequest(MethodCall call) {
        try {
            String tool = stringArg(call, "tool");
            if (tool.isEmpty()) tool = "remote_action";
            String summary = stringArg(call, "summary");
            String target = stringArg(call, "target");
            JSONObject args = new JSONObject();
            args.put("intent", summary);
            String id = UiApprovalStore.request(
                    tool,
                    args,
                    new JSONObject(),
                    target.isEmpty() ? "远端动作" : target);
            UiApprovalNotifier.requested(id);
            return jsonToMap(UiApprovalStore.status(id));
        } catch (Throwable t) {
            Map<String, Object> fail = new HashMap<>();
            fail.put("ok", false);
            fail.put("code", "approval_error");
            fail.put("message", "审批创建失败：" + t.getMessage());
            return fail;
        }
    }

    private static void bridgeLinkState(MethodCall call, MethodChannel.Result result) {
        try {
            BridgeLinkState.update(
                    Boolean.TRUE.equals(call.argument("connected")),
                    numberArg(call, "lastPongMs"),
                    numberArg(call, "reconnectCount"),
                    stringArg(call, "endpoint"),
                    stringArg(call, "authState").isEmpty() ? "none" : stringArg(call, "authState"),
                    stringArg(call, "authCode"));
            BridgeLinkState.updateFingerprint(
                    stringArg(call, "certPinSha256"),
                    stringArg(call, "certFp"),
                    call.argument("pinMatch") instanceof Boolean ? (Boolean) call.argument("pinMatch") : null);
            result.success(true);
        } catch (Throwable t) {
            result.success(false);
        }
    }

    private static void consoleExec(MethodCall call, MethodChannel.Result result) {
        final String json = stringArg(call, "json");
        final String origin = stringArg(call, "origin").isEmpty()
                ? KhyConsole.ORIGIN_MANUAL
                : stringArg(call, "origin");
        final String intentId = stringArg(call, "intent_id");
        final String suggestionId = stringArg(call, "suggestion_id");
        final String rawSha256 = stringArg(call, "raw_sha256");
        EXEC.execute(() -> {
            JSONObject out;
            try {
                out = KhyConsole.exec(origin, json, intentId, suggestionId, rawSha256, true);
            } catch (Throwable t) {
                try {
                    out = new JSONObject()
                            .put("ok", false)
                            .put("status", KhyConsole.STATUS_EXEC_ERROR)
                            .put("error_class", KhyConsole.STATUS_EXEC_ERROR)
                            .put("error", "控制台内部异常：" + t.getClass().getSimpleName() + ": " + t.getMessage())
                            .put("tool", "")
                            .put("args", new JSONObject())
                            .put("result", new JSONObject());
                } catch (Throwable ignored) {
                    out = new JSONObject();
                }
            }
            final Map<String, Object> map = jsonToMap(out);
            MAIN.post(() -> result.success(map));
        });
    }

    private static void consoleHistory(MethodCall call, MethodChannel.Result result) {
        final int limit = intArg(call, "limit", 100);
        final String kind = stringArg(call, "kind").isEmpty() ? KhyConsole.RECORD_COMMAND : stringArg(call, "kind");
        EXEC.execute(() -> {
            JSONObject out = KhyConsole.history(limit, kind);
            MAIN.post(() -> result.success(jsonToMap(out)));
        });
    }

    private static void consoleRecord(MethodCall call, MethodChannel.Result result) {
        final String id = stringArg(call, "id");
        EXEC.execute(() -> {
            JSONObject out = KhyConsole.record(id);
            MAIN.post(() -> result.success(jsonToMap(out)));
        });
    }

    private static void consoleValidate(MethodCall call, MethodChannel.Result result) {
        final String json = stringArg(call, "json");
        EXEC.execute(() -> {
            JSONObject out = KhyConsole.validateOnly(json);
            MAIN.post(() -> result.success(jsonToMap(out)));
        });
    }

    private static Map<String, Object> bridgeStatusMap(Context app) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            String token = HttpBridge.currentToken();
            String masked;
            if (token == null || token.isEmpty()) {
                masked = "未启动";
            } else if (token.length() > 8) {
                masked = token.substring(0, 4) + "…" + token.substring(token.length() - 4);
            } else {
                masked = token;
            }
            out.put("online", HttpBridge.healthy());
            out.put("port", HttpBridge.port());
            out.put("tokenMasked", masked);
            out.put("tokenPersisted", HttpBridge.persisted());
            out.put("uiReady", Tools.uiReady());
            out.put("toolCount", Tools.NAMES.length);
            out.put("overlayRunning", UnifiedOverlayCoordinator.isBridgeSurfaceRunning(app));
            out.put("overlayGranted", Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(app));
            out.put("allFiles", Build.VERSION.SDK_INT < 30
                    || android.os.Environment.isExternalStorageManager());
            out.put("pcReachable", HttpBridge.pcReachable());
            out.put("link", BridgeLinkState.link());
            out.put("linkAuth", BridgeLinkState.authState());
            out.put("authCode", BridgeLinkState.authCode());
            out.put("lastPongMs", BridgeLinkState.lastPongMs());
            out.put("lastPongAgeMs", BridgeLinkState.lastPongAgeMs());
            out.put("reconnectCount", BridgeLinkState.reconnectCount());
            out.put("linkEndpoint", BridgeLinkState.endpoint());
            out.put("certPinSha256", BridgeLinkState.certPinSha256());
            out.put("certFp", BridgeLinkState.certFp());
            out.put("linkPinMatch", BridgeLinkState.pinMatch());
            out.put("linkTicketPending", !BridgeLinkNative.storedTicket(app).isEmpty());
            out.put("linkSource", BridgeLinkNative.source(app));
            out.put("mirror", NotificationMirrorNative.snapshot(app));
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "bridge_status_failed");
            out.put("message", "读取桥状态失败：" + t.getMessage());
        }
        return out;
    }

    private static Map<String, Object> linkSnapshot(Context app) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            out.put("ok", true);
            out.put("engine_state", LinkEngineHolder.state());
            Map<String, Object> link = new LinkedHashMap<>();
            link.put("connected", BridgeLinkState.alive());
            link.put("mode", BridgeLinkState.link());
            link.put("auth", BridgeLinkState.authState());
            link.put("auth_code", BridgeLinkState.authCode());
            link.put("last_pong_ms", BridgeLinkState.lastPongMs());
            link.put("last_pong_age_ms", BridgeLinkState.lastPongAgeMs());
            link.put("reconnect_count", BridgeLinkState.reconnectCount());
            link.put("endpoint", BridgeLinkState.endpoint());
            link.put("cert_pin_sha256", BridgeLinkState.certPinSha256());
            link.put("cert_fp", BridgeLinkState.certFp());
            link.put("pin_match", BridgeLinkState.pinMatch());
            out.put("link", link);
            out.put("mirror", NotificationMirrorNative.snapshot(app));
            out.put("clipboard", com.khyos.khy_os_client.ClipboardWatcher.state(app));
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "snapshot_failed");
            out.put("message", "读取链路快照失败：" + t.getMessage());
        }
        return out;
    }

    private static Map<String, Object> notifyUser(Context app, MethodCall call) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            String title = stringArg(call, "title");
            if (title.isEmpty()) title = "khy-os";
            String text = stringArg(call, "text");
            BridgeService.notifyText(title, text);
            out.put("ok", true);
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "notify_failed");
            out.put("message", "发送通知失败：" + t.getMessage() + "；请检查通知权限后重试");
        }
        return out;
    }

    private static Map<String, Object> toastUser(Context app, MethodCall call) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            String text = stringArg(call, "text");
            if (text.isEmpty()) {
                out.put("ok", false);
                out.put("code", "validation_error");
                out.put("message", "弹出提示失败：缺少 text");
                return out;
            }
            Tools.toastLong(text);
            out.put("ok", true);
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "toast_failed");
            out.put("message", "弹出提示失败：" + t.getMessage());
        }
        return out;
    }

    private static Map<String, Object> openUrl(Context app, String url) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            String trimmed = url == null ? "" : url.trim();
            if (trimmed.isEmpty()) {
                out.put("success", false);
                out.put("message", "打开链接失败：url 为空");
                return out;
            }
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(trimmed));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            app.startActivity(intent);
            out.put("success", true);
            out.put("message", "已打开链接");
        } catch (Throwable t) {
            out.put("success", false);
            out.put("message", "打开链接失败：" + t.getMessage());
        }
        return out;
    }

    private static String originatorError(MethodCall call, boolean isBackground) {
        Object raw = call.argument("source");
        if (raw == null) return null;
        String source = String.valueOf(raw).trim().toLowerCase(Locale.US);
        if (source.isEmpty()) return null;
        if (isBackground) {
            if ("background".equals(source) || "listener".equals(source)
                    || "native".equals(source) || "host".equals(source)) {
                return null;
            }
            return "来源标识不匹配：后台引擎请求的 source 应为 background";
        }
        if ("ui".equals(source) || "activity".equals(source) || "renderer".equals(source)) {
            return null;
        }
        return "来源标识不匹配：界面引擎请求的 source 应为 ui";
    }

    private static Map<String, Object> requiresUi(String method) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", false);
        out.put("code", CODE_REQUIRES_UI);
        out.put("message", "调用 " + method + " 失败：该方法需要 App 界面（Activity）才能执行"
                + "（requires_ui）；请在 App 前台操作或从界面发起");
        return out;
    }

    private static Map<String, Object> errorMap(String code, String message) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", false);
        out.put("code", code);
        out.put("message", message);
        return out;
    }

    private static Map<String, Object> argsMap(MethodCall call) {
        Map<String, Object> out = new LinkedHashMap<>();
        Object args = call.arguments();
        if (args instanceof Map) {
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) args).entrySet()) {
                if (entry.getKey() != null) out.put(String.valueOf(entry.getKey()), entry.getValue());
            }
        }
        return out;
    }

    private static Map<String, Object> toStringKeyMap(Map<?, ?> raw) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (raw == null) return out;
        for (Map.Entry<?, ?> entry : raw.entrySet()) {
            if (entry.getKey() != null) out.put(String.valueOf(entry.getKey()), entry.getValue());
        }
        return out;
    }

    private static String stringArg(MethodCall call, String key) {
        Object v = call.argument(key);
        return v == null ? "" : String.valueOf(v);
    }

    private static long numberArg(MethodCall call, String key) {
        Object v = call.argument(key);
        return v instanceof Number ? ((Number) v).longValue() : 0L;
    }

    private static int intArg(MethodCall call, String key, int fallback) {
        Object v = call.argument(key);
        return v instanceof Number ? ((Number) v).intValue() : fallback;
    }

    private static long longArg(MethodCall call, String key, long fallback) {
        Object v = call.argument(key);
        return v instanceof Number ? ((Number) v).longValue() : fallback;
    }

    private static Long longArgOrNull(MethodCall call, String key) {
        Object v = call.argument(key);
        return v instanceof Number ? Long.valueOf(((Number) v).longValue()) : null;
    }

    private static Map<String, Object> jsonToMap(JSONObject object) {
        Map<String, Object> out = new HashMap<>();
        if (object == null) return out;
        java.util.Iterator<String> keys = object.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            Object value = object.opt(key);
            out.put(key, jsonValue(value));
        }
        return out;
    }

    private static Object jsonValue(Object value) {
        if (value == null || value == JSONObject.NULL) return null;
        if (value instanceof JSONObject) return jsonToMap((JSONObject) value);
        if (value instanceof JSONArray) {
            JSONArray array = (JSONArray) value;
            List<Object> list = new ArrayList<>();
            for (int i = 0; i < array.length(); i++) {
                list.add(jsonValue(array.opt(i)));
            }
            return list;
        }
        return value;
    }
}
