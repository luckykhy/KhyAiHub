package com.khyos.khy_os_client;

import android.app.Application;
import android.util.Log;

import com.khyos.khy_os_client.bridge.BridgeCore;
import com.khyos.khy_os_client.bridge.LinkEngineHolder;

/**
 * Application entry point. Starts the background engine that owns the
 * outbound device link so the link survives the UI activity being destroyed.
 * Any failure is logged and swallowed: the app still starts and the UI can
 * report the link as unavailable.
 */
public class KhyApplication extends Application {
    private static final String TAG = "KhyApplication";

    @Override
    public void onCreate() {
        super.onCreate();
        try {
            BridgeCore.ensureInit(this);
            // F-05 foreground clipboard watcher (default off, persisted in prefs).
            ClipboardWatcher.ensureAttached(this);
            LinkEngineHolder.ensureStarted(this);
        } catch (Throwable t) {
            Log.w(TAG, "后台引擎初始化失败: " + t);
        }
    }
}
