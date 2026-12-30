package com.khyos.khy_os_client.bridge;

import android.content.Context;

/**
 * Idempotent native-side initialization shared by the background engine, the
 * bridge service and the UI activity. Everything here is process-wide static
 * state, so calling it twice must be harmless.
 */
public final class BridgeCore {
    private static final Object LOCK = new Object();
    private static volatile boolean initialized = false;

    private BridgeCore() {}

    public static void ensureInit(Context context) {
        if (context == null) return;
        if (initialized) return;
        synchronized (LOCK) {
            if (initialized) return;
            Context app = context.getApplicationContext();
            Tools.init(app);
            HttpBridge.ensureContext(app);
            initialized = true;
        }
    }

    /** Test hook: clear the initialized flag so a JVM test can re-run init. */
    static void resetForTest() {
        synchronized (LOCK) {
            initialized = false;
        }
    }
}
