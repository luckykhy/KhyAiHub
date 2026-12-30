package com.khyos.khy_os_client;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.khyos.khy_os_client.bridge.LinkEngineHolder;

import org.junit.Test;

/**
 * F-06 double-engine guards:
 *  - ensureStarted is idempotent and executes backgroundMain only once;
 *  - GeneratedPluginRegistrant registration comes before executeDartEntrypoint;
 *  - lib/background_entry.dart has no runApp and no UI import;
 *  - background and UI engines keep separate channel registrations;
 *  - BridgeService only ensures the engine and never executes Dart itself.
 */
public class LinkEngineHolderPolicyTest {

    @Test
    public void holderStartsInNoneStateAndNullContextIsSafe() {
        assertEquals(LinkEngineHolder.STATE_NONE, LinkEngineHolder.state());
        assertFalse(LinkEngineHolder.isRunning());
        assertFalse(LinkEngineHolder.isBackgroundChannelAvailable());
        assertNull(LinkEngineHolder.ensureStarted(null));
        assertFalse(LinkEngineHolder.isRunning());
    }

    @Test
    public void linkEngineHolderSourceOrdersPluginRegistrantBeforeRegistrarBeforeExecute() throws Exception {
        String source = NotificationDispatchPolicyTest.readSource(
                "src/main/java/com/khyos/khy_os_client/bridge/LinkEngineHolder.java",
                "android/app/src/main/java/com/khyos/khy_os_client/bridge/LinkEngineHolder.java");
        int plugins = source.indexOf("GeneratedPluginRegistrant.registerWith(created)");
        int registrar = source.indexOf("DeviceChannelRegistrar.register(created, app, true)");
        int execute = source.indexOf("executeDartEntrypoint");
        assertTrue("GeneratedPluginRegistrant registration missing", plugins >= 0);
        assertTrue("DeviceChannelRegistrar registration missing", registrar >= 0);
        assertTrue("executeDartEntrypoint missing", execute >= 0);
        assertTrue("GeneratedPluginRegistrant must register before DeviceChannelRegistrar",
                plugins < registrar);
        assertTrue("DeviceChannelRegistrar must register before executeDartEntrypoint",
                registrar < execute);
        int firstExecute = source.indexOf("executeDartEntrypoint");
        int secondExecute = source.indexOf("executeDartEntrypoint", firstExecute + 1);
        assertEquals("backgroundMain must be executed only once in LinkEngineHolder",
                -1, secondExecute);
        assertTrue("engine must be cached under khy_bg_engine",
                source.contains("khy_bg_engine"));
        assertTrue("engine cache put missing", source.contains("FlutterEngineCache"));
        assertTrue("state machine must expose all four states",
                source.contains("\"none\"") && source.contains("\"starting\"")
                        && source.contains("\"running\"") && source.contains("\"stopped\""));
        assertTrue("BridgeCore shared init missing",
                source.contains("BridgeCore.ensureInit(app)"));
        assertTrue("backgroundMain entrypoint name missing",
                source.contains("\"backgroundMain\""));
    }

    @Test
    public void backgroundEntrypointHasNoRunAppOrUiImports() throws Exception {
        String source = NotificationDispatchPolicyTest.readSource(
                "../../lib/background_entry.dart",
                "apk/khy-os-client-app/lib/background_entry.dart");
        // Repository-relative candidate too (when run from repo root).
        if (!source.contains("backgroundMain")) {
            source = NotificationDispatchPolicyTest.readSource(
                    "lib/background_entry.dart",
                    "apk/khy-os-client-app/lib/background_entry.dart");
        }
        assertTrue("backgroundMain missing", source.contains("void backgroundMain"));
        assertTrue("binding init missing",
                source.contains("WidgetsFlutterBinding.ensureInitialized()"));
        assertFalse("backgroundMain must not call runApp", source.contains("runApp"));
        assertFalse("backgroundMain must not import UI files",
                source.contains("import 'ui/")
                        || source.contains("import 'package:khy_os_client/ui/")
                        || source.contains("import '../ui/"));
        for (String runtime : new String[]{
                "BridgeLink.instance.ensureStarted()",
                "DeviceFileTransferRuntime.instance.ensureStarted()",
                "ClipboardSyncRuntime.instance.ensureStarted()",
                "NotificationMirrorRuntime.instance.ensureStarted()"
        }) {
            assertTrue("backgroundMain missing " + runtime, source.contains(runtime));
        }
    }

    @Test
    public void mainDartDoesNotStartBackgroundControllers() throws Exception {
        String source = NotificationDispatchPolicyTest.readSource(
                "../../lib/main.dart",
                "apk/khy-os-client-app/lib/main.dart");
        if (!source.contains("void main")) {
            source = NotificationDispatchPolicyTest.readSource(
                    "lib/main.dart",
                    "apk/khy-os-client-app/lib/main.dart");
        }
        assertTrue("root library must keep a backgroundMain symbol for DartEntrypoint lookup",
                source.contains("backgroundMain"));
        assertTrue("main.dart should delegate backgroundMain to background_entry.dart",
                source.contains("background_entry.dart"));
        assertFalse("main.dart must not start the background BridgeLink controller",
                source.contains("BridgeLink.instance.ensureStarted"));
        assertFalse("main.dart must not start the background clipboard controller",
                source.contains("ClipboardSyncRuntime.instance.ensureStarted"));
        assertFalse("main.dart must not start the background file transfer controller",
                source.contains("DeviceFileTransferRuntime.instance.ensureStarted"));
        assertFalse("main.dart must not start the background mirror controller",
                source.contains("NotificationMirrorRuntime.instance.ensureStarted"));
    }

    @Test
    public void uiAndBackgroundEnginesKeepSeparateChannelRegistration() throws Exception {
        String mainActivity = NotificationDispatchPolicyTest.readSource(
                "src/main/kotlin/com/khyos/khy_os_client/MainActivity.kt",
                "android/app/src/main/kotlin/com/khyos/khy_os_client/MainActivity.kt");
        assertFalse("MainActivity must not register the shared background registrar on the UI engine",
                mainActivity.contains("DeviceChannelRegistrar.register"));
        assertTrue("MainActivity owns the UI engine channel on its own binaryMessenger",
                mainActivity.contains("MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL)"));

        String service = NotificationDispatchPolicyTest.readSource(
                "src/main/java/com/khyos/khy_os_client/bridge/BridgeService.java",
                "android/app/src/main/java/com/khyos/khy_os_client/bridge/BridgeService.java");
        assertTrue("BridgeService must ensure the shared background engine",
                service.contains("LinkEngineHolder.ensureStarted(this)"));
        assertFalse("BridgeService must not execute Dart itself",
                service.contains("executeDartEntrypoint"));
    }
}
