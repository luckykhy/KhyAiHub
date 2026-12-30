package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.util.Log;

import com.khyos.khy_os_client.ClipboardWatcher;
import com.khyos.khy_os_client.NotificationMirrorNative;

import io.flutter.FlutterInjector;
import io.flutter.embedding.engine.FlutterEngine;
import io.flutter.embedding.engine.FlutterEngineCache;
import io.flutter.embedding.engine.dart.DartExecutor;
import io.flutter.plugin.common.BinaryMessenger;
import io.flutter.plugin.common.MethodChannel;
import io.flutter.plugins.GeneratedPluginRegistrant;

/**
 * Owns the single background FlutterEngine used by the outbound device link
 * and every background controller (BridgeLink, file transfer, clipboard sync,
 * notification mirror).
 *
 * <p>Order is load-bearing: plugins are registered explicitly before the
 * shared device channel and before the Dart entrypoint runs (AppLogger's
 * path_provider/secure_storage must be bound before Dart executes).
 * {@code backgroundMain} lives in lib/background_entry.dart and never calls
 * runApp. The engine is cached under {@link #CACHE_ID} so any later caller
 * reuses the same isolate instead of executing a second link.
 */
public final class LinkEngineHolder {
    private static final String TAG = "LinkEngineHolder";
    public static final String CACHE_ID = "khy_bg_engine";
    public static final String STATE_NONE = "none";
    public static final String STATE_STARTING = "starting";
    public static final String STATE_RUNNING = "running";
    public static final String STATE_STOPPED = "stopped";

    private static final Object LOCK = new Object();
    private static volatile FlutterEngine engine;
    private static volatile String state = STATE_NONE;
    private static volatile MethodChannel backgroundChannel;
    private static volatile int executions = 0;

    private LinkEngineHolder() {}

    public static FlutterEngine ensureStarted(Context context) {
        FlutterEngine existing = engine;
        if (existing != null && STATE_RUNNING.equals(state)) return existing;
        if (context == null) return null;
        synchronized (LOCK) {
            if (engine != null && STATE_RUNNING.equals(state)) return engine;
            if (STATE_STARTING.equals(state)) return engine;
            state = STATE_STARTING;
            FlutterEngine created = null;
            try {
                Context app = context.getApplicationContext();
                BridgeCore.ensureInit(app);
                FlutterEngine cached = FlutterEngineCache.getInstance().get(CACHE_ID);
                if (cached != null) {
                    created = cached;
                } else {
                    // Third arg false: GeneratedPluginRegistrant is called explicitly below,
                    // BEFORE the shared channel registration and the Dart entrypoint.
                    created = new FlutterEngine(app, new String[0], false);
                    GeneratedPluginRegistrant.registerWith(created);
                    DeviceChannelRegistrar.register(created, app, true);
                    BinaryMessenger messenger = created.getDartExecutor().getBinaryMessenger();
                    // Shared native -> Dart event stream (`discoveryUpdate`, ...).
                    LanDiscovery.attachEvents(messenger);
                    // F-05 clipboard replay + F-06 mirror state replay on link_events.
                    LinkEvents.register(messenger, () -> ClipboardWatcher.pushCurrentToDart(app));
                    LinkEvents.register(messenger, () -> NotificationMirrorNative.replayLatest(app));
                    // F-04 file transfer bridge: background Dart progress -> UI link_events,
                    // and backgroundReady flush for queued fileSend/fileCancel calls.
                    FileTransferBridge.attachBackground(messenger);
                    // F-07/F-08 native -> background event channels (screen frames / control stop).
                    com.khyos.khy_os_client.ScreenStreamBridge.INSTANCE.attachBackground(messenger);
                    com.khyos.khy_os_client.RemoteControlNative.attachBackground(messenger);
                    // Native -> background Dart request channel (`mirrorPending`, ...).
                    backgroundChannel = new MethodChannel(messenger, FileTransferBridge.BG_CHANNEL);
                    FlutterEngineCache.getInstance().put(CACHE_ID, created);
                    String bundlePath = FlutterInjector.instance().flutterLoader().findAppBundlePath();
                    executions += 1;
                    created.getDartExecutor().executeDartEntrypoint(
                            new DartExecutor.DartEntrypoint(bundlePath, "backgroundMain"));
                }
                engine = created;
                state = STATE_RUNNING;
                return created;
            } catch (Throwable t) {
                Log.w(TAG, "后台引擎启动失败: " + t);
                if (created != null) {
                    try {
                        created.destroy();
                    } catch (Throwable ignored) {
                    }
                }
                engine = null;
                backgroundChannel = null;
                state = STATE_STOPPED;
                return null;
            }
        }
    }

    /** The live background engine, or null when it has not started. */
    public static FlutterEngine current() {
        return engine;
    }

    public static String state() {
        return state;
    }

    public static boolean isRunning() {
        return STATE_RUNNING.equals(state) && engine != null;
    }

    /** True when the background engine is running and its request channel exists. */
    public static boolean isBackgroundChannelAvailable() {
        return isRunning() && backgroundChannel != null;
    }

    public static MethodChannel backgroundChannel() {
        return backgroundChannel;
    }

    /** Instrumentation/unit guard: how many times backgroundMain was executed. */
    public static int executionCountForTest() {
        return executions;
    }

    /**
     * Native -> background Dart request on the shared link_bg channel. Callers
     * that need main-thread delivery (notification listener) post to the main
     * looper themselves. Returns false when the engine/channel is unavailable.
     */
    public static boolean invokeBackground(String method, Object args) {
        FlutterEngine current = engine;
        MethodChannel channel = backgroundChannel;
        if (current == null || channel == null || !STATE_RUNNING.equals(state)) return false;
        if (method == null || method.isEmpty()) return false;
        try {
            channel.invokeMethod(method, args, new MethodChannel.Result() {
                @Override
                public void success(Object value) {}

                @Override
                public void error(String code, String message, Object details) {
                    Log.w(TAG, "后台请求 " + method + " 被拒绝 " + code + ": " + message);
                }

                @Override
                public void notImplemented() {
                    Log.w(TAG, "后台请求 " + method + " 未注册处理器");
                }
            });
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "后台请求发送失败 " + method + ": " + t);
            return false;
        }
    }

    /**
     * Native -> background Dart event (e.g. {@code bridgeLinkProbe} on resume,
     * {@code bridgeLinkTargetChanged} after a pairing). Best-effort and safe
     * to call before the engine exists.
     */
    public static void notifyBackground(String method, Object args) {
        FlutterEngine current = engine;
        if (current == null || method == null || method.isEmpty()) return;
        try {
            new MethodChannel(current.getDartExecutor().getBinaryMessenger(),
                    DeviceChannelRegistrar.CHANNEL).invokeMethod(method, args);
        } catch (Throwable t) {
            Log.w(TAG, "后台事件发送失败 " + method + ": " + t);
        }
    }

    /** Test hook: reset the cached static state without touching real Flutter APIs. */
    static void resetForTest() {
        synchronized (LOCK) {
            FlutterEngine current = engine;
            engine = null;
            backgroundChannel = null;
            state = STATE_NONE;
            executions = 0;
            if (current != null) {
                try {
                    current.destroy();
                } catch (Throwable ignored) {
                }
            }
        }
    }
}
