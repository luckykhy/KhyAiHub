package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import io.flutter.embedding.engine.FlutterEngine;
import io.flutter.plugin.common.BinaryMessenger;
import io.flutter.plugin.common.MethodCall;
import io.flutter.plugin.common.MethodChannel;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Native bridge for F-04 file transfer.
 *
 * <p>UI engine calls `link_bg` (`fileSend` / `fileCancel` / snapshot); this
 * class forwards the request to the background Dart engine on the same
 * `link_bg` channel and forwards its reply back to the UI. Background Dart
 * emits progress on `link_bg.fileProgress`; this class fans it out to the UI
 * engine's `link_events` EventChannel (`fileProgress` events) and keeps a
 * bounded latest snapshot for late listeners.
 */
public final class FileTransferBridge {
    private static final String TAG = "FileTransferBridge";
    public static final String EVENT_CHANNEL = LinkEvents.CHANNEL;
    public static final String BG_CHANNEL = "com.khyos.khy_os_client/link_bg";

    private static final int MAX_LATEST = 80;
    private static final int MAX_PENDING = 16;
    private static final Object LOCK = new Object();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static final LinkedHashMap<String, Map<String, Object>> LATEST = new LinkedHashMap<>();
    private static final List<PendingCall> PENDING = new ArrayList<>();
    private static MethodChannel backgroundChannel;
    private static boolean backgroundReady = false;

    private FileTransferBridge() {}

    /** True after background Dart signalled backgroundReady on link_bg. */
    public static boolean isBackgroundReady() {
        synchronized (LOCK) {
            return backgroundReady;
        }
    }

    private static final class PendingCall {
        final Context app;
        final String method;
        final Map<String, Object> payload;
        final MethodChannel.Result result;

        PendingCall(Context app, String method, Map<String, Object> payload, MethodChannel.Result result) {
            this.app = app;
            this.method = method;
            this.payload = payload;
            this.result = result;
        }
    }

    /** Attach the UI engine: event sink + link_bg method handler. */
    public static void attachUi(Context context, BinaryMessenger messenger) {
        final Context app = context.getApplicationContext();
        // Shared event channel hub: replay the bounded snapshot so a freshly
        // opened screen shows in-flight / pinned transfers immediately.
        LinkEvents.register(messenger, FileTransferBridge::replayLatest);

        final MethodChannel channel = new MethodChannel(messenger, BG_CHANNEL);
        channel.setMethodCallHandler((MethodCall call, MethodChannel.Result result) -> {
            try {
                switch (call.method) {
                    case "fileSend":
                    case "fileCancel":
                    // ADR-0006 project sync/lease/build runs in the background link owner.
                    case "projectSync":
                    case "projectSessionLease":
                    case "projectSessionHandoff":
                    case "projectBuild":
                    // F-06 notification mirror + link controls travel the same UI
                    // -> background request channel.
                    case "mirrorConfig":
                    case "linkTargetReload":
                    case "reconnect":
                    // F-11 desktop mirror UI -> background link owner.
                    case "desktopStart":
                    case "desktopStop":
                    case "desktopInput":
                    case "desktopGetState":
                        forwardToBackground(app, call.method, argsMap(call.arguments), result);
                        return;
                    case "getFileTransferSnapshot":
                        result.success(snapshot());
                        return;
                    case "mirrorGetState":
                        result.success(com.khyos.khy_os_client.NotificationMirrorNative.snapshot(app));
                        return;
                    case "getLinkSnapshot":
                        result.success(linkSnapshot(app));
                        return;
                    // F-05 clipboard sync settings RPC. Native owns the persisted
                    // switch and foreground watcher; background Dart mirrors state.
                    case "clipboardSetEnabled":
                        handleClipboardSetEnabled(app, call, result);
                        return;
                    case "clipboardGetState":
                        result.success(com.khyos.khy_os_client.ClipboardWatcher.state(app));
                        return;
                    default:
                        result.notImplemented();
                }
            } catch (Throwable t) {
                Log.w(TAG, "link_bg UI call failed: " + t);
                result.success(errorMap("bridge_error", "传输通道处理失败：" + t.getMessage(), "请重启 App 后重试"));
            }
        });
    }

    /** Attach the background engine: progress sink + backgroundReady flush. */
    public static void attachBackground(BinaryMessenger messenger) {
        final MethodChannel channel = new MethodChannel(messenger, BG_CHANNEL);
        synchronized (LOCK) {
            backgroundChannel = channel;
            backgroundReady = false;
        }
        channel.setMethodCallHandler((MethodCall call, MethodChannel.Result result) -> {
            try {
                switch (call.method) {
                    case "fileProgress":
                        recordProgress(call.arguments);
                        result.success(true);
                        return;
                    case "desktopMirrorEvent":
                        desktopMirrorEvent(call.arguments);
                        result.success(true);
                        return;
                    case "projectSyncEvent":
                        LinkEvents.emit(call.arguments);
                        result.success(true);
                        return;
                    case "backgroundReady":
                        onBackgroundReady();
                        result.success(true);
                        return;
                    default:
                        result.notImplemented();
                }
            } catch (Throwable t) {
                Log.w(TAG, "link_bg background call failed: " + t);
                result.success(false);
            }
        });
    }

    private static void handleClipboardSetEnabled(
            Context app, MethodCall call, MethodChannel.Result result) {
        final boolean enabled = Boolean.TRUE.equals(call.argument("enabled"));
        Map<String, Object> out;
        try {
            out = com.khyos.khy_os_client.ClipboardWatcher.setEnabled(app, enabled);
        } catch (Throwable t) {
            out = errorMap("clipboard_state_failed",
                    "切换剪贴板同步失败：" + t.getMessage(),
                    "请重启 App 后重试");
        }
        result.success(out);
        try {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("enabled", enabled);
            forwardToBackground(app, "clipboardSetEnabled", payload, new MethodChannel.Result() {
                @Override public void success(Object value) {}
                @Override public void error(String code, String message, Object details) {}
                @Override public void notImplemented() {}
            });
        } catch (Throwable ignored) {
            // Native persisted state is authoritative; Dart loads it on start.
        }
    }

    private static void forwardToBackground(
            Context app,
            String method,
            Map<String, Object> payload,
            MethodChannel.Result result) {
        MethodChannel channel;
        synchronized (LOCK) {
            if (backgroundReady && backgroundChannel != null) {
                channel = backgroundChannel;
            } else {
                channel = null;
                if (PENDING.size() >= MAX_PENDING) {
                    result.success(errorMap("queue_full", "传输队列已满：同时排队的请求过多", "请等待当前传输完成后再试"));
                    return;
                }
                PENDING.add(new PendingCall(app, method, payload, result));
            }
        }
        if (channel != null) {
            invokeBackground(channel, method, payload, result);
            return;
        }
        FlutterEngine engine = LinkEngineHolder.ensureStarted(app);
        if (engine == null) {
            synchronized (LOCK) {
                for (int i = PENDING.size() - 1; i >= 0; i--) {
                    if (PENDING.get(i).result == result) {
                        PENDING.remove(i);
                        break;
                    }
                }
            }
            result.success(errorMap("background_not_ready", "发送失败：后台传输引擎未启动", "请重新打开 App 后重试"));
            return;
        }
        MethodChannel startedChannel;
        synchronized (LOCK) {
            startedChannel = backgroundReady ? backgroundChannel : null;
            if (startedChannel != null) {
                for (int i = PENDING.size() - 1; i >= 0; i--) {
                    if (PENDING.get(i).result == result) {
                        PENDING.remove(i);
                        break;
                    }
                }
            }
        }
        if (startedChannel != null) {
            invokeBackground(startedChannel, method, payload, result);
        }
    }

    private static void onBackgroundReady() {
        List<PendingCall> queued;
        MethodChannel channel;
        synchronized (LOCK) {
            backgroundReady = true;
            channel = backgroundChannel;
            queued = new ArrayList<>(PENDING);
            PENDING.clear();
        }
        if (channel == null) return;
        for (PendingCall call : queued) {
            invokeBackground(channel, call.method, call.payload, call.result);
        }
    }

    private static void invokeBackground(
            MethodChannel channel,
            String method,
            Map<String, Object> payload,
            MethodChannel.Result result) {
        try {
            channel.invokeMethod(method, payload, new MethodChannel.Result() {
                @Override
                public void success(Object value) {
                    MAIN.post(() -> {
                        if (value instanceof Map) {
                            result.success(value);
                        } else {
                            Map<String, Object> ok = new LinkedHashMap<>();
                            ok.put("ok", true);
                            Object id = payload.get("transferId");
                            ok.put("transferId", id == null ? "" : id);
                            result.success(ok);
                        }
                    });
                }

                @Override
                public void error(String code, String message, Object details) {
                    Log.w(TAG, "background " + method + " error " + code + ": " + message);
                    MAIN.post(() -> result.success(
                            errorMap("background_error", "传输通道返回错误：" + message, "请稍后重试或重启 App")));
                }

                @Override
                public void notImplemented() {
                    MAIN.post(() -> result.success(
                            errorMap("background_not_ready", "发送失败：后台传输引擎尚未就绪", "请等待后台传输引擎启动后重试")));
                }
            });
        } catch (Throwable t) {
            Log.w(TAG, "background invoke failed: " + t);
            MAIN.post(() -> result.success(
                    errorMap("background_not_ready", "发送失败：后台传输引擎不可用", "请重启 App 后重试")));
        }
    }

    private static void desktopMirrorEvent(Object arguments) {
        Map<String, Object> payload = toStringKeyMap(arguments);
        if (payload == null) return;
        LinkEvents.emit(payload);
    }

    private static void recordProgress(Object arguments) {
        Map<String, Object> payload = toStringKeyMap(arguments);
        if (payload == null) return;
        String transferId = payload.get("transferId") == null ? "" : String.valueOf(payload.get("transferId"));
        synchronized (LOCK) {
            if (!transferId.isEmpty()) {
                LATEST.remove(transferId);
                LATEST.put(transferId, payload);
                while (LATEST.size() > MAX_LATEST) {
                    String oldest = LATEST.keySet().iterator().next();
                    LATEST.remove(oldest);
                }
            }
        }
        LinkEvents.emit(payload);
    }

    private static void replayLatest() {
        List<Map<String, Object>> items;
        synchronized (LOCK) {
            items = new ArrayList<>(LATEST.values());
        }
        for (Map<String, Object> item : items) {
            LinkEvents.emit(item);
        }
    }

    private static Map<String, Object> snapshot() {
        List<Object> items = new ArrayList<>();
        synchronized (LOCK) {
            items.addAll(LATEST.values());
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("items", items);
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
            out.put("mirror", com.khyos.khy_os_client.NotificationMirrorNative.snapshot(app));
            out.put("clipboard", com.khyos.khy_os_client.ClipboardWatcher.state(app));
            out.put("file_transfer", snapshot());
        } catch (Throwable t) {
            out.put("ok", false);
            out.put("code", "snapshot_failed");
            out.put("message", "读取链路快照失败：" + t.getMessage());
        }
        return out;
    }

    private static Map<String, Object> errorMap(String code, String message, String nextStep) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("ok", false);
        map.put("code", code);
        map.put("message", message);
        map.put("nextStep", nextStep);
        return map;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> toStringKeyMap(Object value) {
        if (!(value instanceof Map)) return null;
        Map<?, ?> raw = (Map<?, ?>) value;
        Map<String, Object> out = new LinkedHashMap<>();
        for (Map.Entry<?, ?> entry : raw.entrySet()) {
            out.put(String.valueOf(entry.getKey()), entry.getValue());
        }
        return out;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> argsMap(Object value) {
        Map<String, Object> map = toStringKeyMap(value);
        return map == null ? new LinkedHashMap<String, Object>() : map;
    }
}
