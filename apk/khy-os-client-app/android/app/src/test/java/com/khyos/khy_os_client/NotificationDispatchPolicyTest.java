package com.khyos.khy_os_client;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * F-06 dispatch policy + source guards:
 *  - RUNNING engine + available background channel => wake immediately;
 *  - engine absent/channel absent => queue only (never startForegroundService);
 *  - shared DeviceChannelRegistrar carries the full background method set and
 *    answers activity-only calls with requires_ui.
 */
public class NotificationDispatchPolicyTest {

    @Test
    public void runningEngineWithChannelWakesImmediately() {
        assertTrue(NotificationDispatchPolicy.shouldWake(true, true));
        assertEquals(NotificationDispatchPolicy.Action.WAKE_BACKGROUND,
                NotificationDispatchPolicy.decide(true, true));
    }

    @Test
    public void missingEngineOrChannelOnlyQueues() {
        assertFalse(NotificationDispatchPolicy.shouldWake(true, false));
        assertFalse(NotificationDispatchPolicy.shouldWake(false, true));
        assertFalse(NotificationDispatchPolicy.shouldWake(false, false));
        assertEquals(NotificationDispatchPolicy.Action.QUEUE_ONLY,
                NotificationDispatchPolicy.decide(true, false));
        assertEquals(NotificationDispatchPolicy.Action.QUEUE_ONLY,
                NotificationDispatchPolicy.decide(false, true));
        assertEquals("engine_not_running",
                NotificationDispatchPolicy.queueOnlyReason(false, true));
        assertEquals("channel_unavailable",
                NotificationDispatchPolicy.queueOnlyReason(true, false));
        assertEquals("", NotificationDispatchPolicy.queueOnlyReason(true, true));
    }

    @Test
    public void listenerNeverStartsForegroundServiceAndWakesOnMainThread() throws Exception {
        String source = readSource(
                "src/main/java/com/khyos/khy_os_client/KhyNotificationListener.java",
                "android/app/src/main/java/com/khyos/khy_os_client/KhyNotificationListener.java");
        assertFalse("listener must not startForegroundService",
                source.contains("startForegroundService"));
        assertFalse("listener must not startForeground",
                source.contains("startForeground("));
        assertFalse("listener must not call startService",
                source.contains("startService("));
        assertTrue("listener must ask the background engine to flush",
                source.contains("mirrorPending"));
        assertTrue("listener must gate wake on NotificationDispatchPolicy",
                source.contains("NotificationDispatchPolicy"));
        assertTrue("listener must dispatch the wake on the main looper",
                source.contains("MAIN.post"));
        assertTrue("listener must invoke the background request channel",
                source.contains("LinkEngineHolder.invokeBackground"));
        assertTrue("listener must enqueue into the persisted store",
                source.contains("MirrorPendingStore.enqueue"));
    }

    @Test
    public void registrarCarriesFullBackgroundMethodSetAndRequiresUiGuard() throws Exception {
        String source = readSource(
                "src/main/java/com/khyos/khy_os_client/bridge/DeviceChannelRegistrar.java",
                "android/app/src/main/java/com/khyos/khy_os_client/bridge/DeviceChannelRegistrar.java");
        for (String method : new String[]{
                "consoleExec", "consoleTools", "consoleHistory",
                "getClipboard", "setClipboard", "notify", "toast", "openUrl",
                "bridgeStatus", "bridgeLinkConfig", "bridgeLinkState",
                "bridgeLinkSignEnroll", "bridgeLinkSetTarget",
                "discoveryStart", "discoveryStop",
                "mirrorGetState", "mirrorSetConfig", "mirrorListPending",
                "mirrorAck", "mirrorCancel", "mirrorReportState", "broadcastLinkEvent"
        }) {
            assertTrue("registrar missing method " + method, source.contains("\"" + method + "\""));
        }
        assertTrue("activity-only methods must return requires_ui",
                source.contains("requires_ui"));
        assertTrue("activity-only set must include picker/media/permission methods",
                source.contains("pickAttachments")
                        && source.contains("mediaPickAndStage")
                        && source.contains("requestNotificationListener"));
        assertTrue("openUrl must run from application context with NEW_TASK",
                source.contains("FLAG_ACTIVITY_NEW_TASK"));
        assertTrue("originator source check must be enforced",
                source.contains("wrong_originator"));
        assertFalse("background registrar must not reference MainActivity",
                source.contains("MainActivity"));
    }

    @Test
    public void manifestDeclaresNotificationListenerServiceWithBindPermission() throws Exception {
        String manifest = readSource(
                "src/main/AndroidManifest.xml",
                "android/app/src/main/AndroidManifest.xml");
        assertTrue(manifest.contains("KhyNotificationListener"));
        assertTrue(manifest.contains("android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"));
        assertTrue(manifest.contains("android.service.notification.NotificationListenerService"));
        assertTrue(manifest.contains("android:name=\".KhyApplication\""));
    }

    static String readSource(String moduleRelative, String repoRelative) throws IOException {
        File[] candidates = new File[]{
                new File(moduleRelative),
                new File("android/app/" + moduleRelative.replaceFirst("^src/", "src/")),
                new File(repoRelative),
                new File("apk/khy-os-client-app/" + moduleRelative.replaceFirst("^src/", "android/app/src/")),
                new File("../" + moduleRelative),
                new File("../" + "../" + moduleRelative)
        };
        for (File candidate : candidates) {
            if (candidate.isFile()) {
                return new String(Files.readAllBytes(candidate.toPath()), StandardCharsets.UTF_8);
            }
        }
        throw new IOException("source not found: " + repoRelative + " (from " + new File(".").getAbsolutePath() + ")");
    }
}
