package com.khyos.khy_os_client;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;

import androidx.test.platform.app.InstrumentationRegistry;

import com.khyos.khy_os_client.bridge.FileTransferBridge;
import com.khyos.khy_os_client.bridge.KhyConsole;
import com.khyos.khy_os_client.bridge.LinkEngineHolder;

import io.flutter.embedding.engine.FlutterEngine;
import io.flutter.embedding.engine.FlutterEngineCache;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.junit.runners.JUnit4;

/**
 * F-06 device-side smoke test (needs a device/emulator):
 *  - process cold-started without an Activity lets KhyApplication create the
 *    background engine and execute backgroundMain once;
 *  - GeneratedPluginRegistrant plugins and the background link_bg handler are
 *    up so console commands (consoleExec path) execute successfully;
 *  - launching MainActivity afterwards does not execute backgroundMain again.
 *
 * Run with `gradlew connectedDebugAndroidTest` (uses AndroidJUnitRunner).
 */
@RunWith(JUnit4.class)
public class NotificationMirrorInstrumentationTest {

    private interface Condition {
        boolean ok();
    }

    private static void waitFor(String what, Condition condition, long timeoutMs) {
        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        while (SystemClock.uptimeMillis() < deadline) {
            if (condition.ok()) return;
            SystemClock.sleep(100L);
        }
        assertTrue("超时等待：" + what, condition.ok());
    }

    @Test
    public void coldStartBackgroundEngineRunsOnceAndCommandExecutes() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertNotNull(context);

        waitFor("后台引擎进入 RUNNING", LinkEngineHolder::isRunning, 20000L);
        assertEquals("KhyApplication 冷启只执行一次 backgroundMain",
                1, LinkEngineHolder.executionCountForTest());

        FlutterEngine engine = FlutterEngineCache.getInstance().get(LinkEngineHolder.CACHE_ID);
        assertNotNull("后台引擎应缓存到 khy_bg_engine", engine);
        assertTrue(
                "GeneratedPluginRegistrant 先于背景入口注册（flutter_secure_storage）",
                engine.getPlugins().has(
                        com.it_nomads.fluttersecurestorage.FlutterSecureStoragePlugin.class));

        waitFor("后台 Dart backgroundMain 完成（backgroundReady）",
                FileTransferBridge::isBackgroundReady, 20000L);
        assertTrue("运行时希望 invokeBackground 返回 true",
                LinkEngineHolder.invokeBackground("mirrorPending", null));

        // Simulated command through the shared console execution surface used
        // by consoleExec in DeviceChannelRegistrar.
        JSONObject out = KhyConsole.exec(
                KhyConsole.ORIGIN_MANUAL,
                "{\"tool\":\"ping\",\"args\":{}}",
                "", "", "", true);
        assertEquals(KhyConsole.STATUS_OK, out.optString("status"));

        // Launching the UI activity must reuse the background engine (no second
        // backgroundMain execution / no duplicate WSS).
        Intent intent = new Intent(context, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        MainActivity activity = (MainActivity) InstrumentationRegistry.getInstrumentation()
                .startActivitySync(intent);
        assertNotNull(activity);
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
        SystemClock.sleep(1000L);
        assertEquals("UI 启动不得重复执行 backgroundMain",
                1, LinkEngineHolder.executionCountForTest());
        assertTrue(LinkEngineHolder.isRunning());
        assertTrue(LinkEngineHolder.isBackgroundChannelAvailable());
    }
}
