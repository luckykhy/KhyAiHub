package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import org.junit.Test;

/** Window-ownership guard for the unified overlay refactor. */
public final class UnifiedOverlayArchitectureTest {
    @Test
    public void onlyTaskServiceOwnsOverlayAttachment() throws Exception {
        String task = readSource("src/main/java/com/khyos/khy_os_client/bridge/TaskStatusOverlayService.java");
        String bridge = readSource("src/main/java/com/khyos/khy_os_client/bridge/BridgeOverlayContent.java");
        assertTrue(task.contains("wm.addView(overlayRoot"));
        assertFalse("bridge content must not attach a second window",
                bridge.contains("WindowManager") && bridge.contains("addView"));
    }

    @Test
    public void manifestDoesNotDeclareRetiredBridgeService() throws Exception {
        String manifest = readSource("src/main/AndroidManifest.xml");
        assertFalse(manifest.contains(".bridge.BridgeOverlayService"));
        assertTrue(manifest.contains(".bridge.TaskStatusOverlayService"));
    }

    @Test
    public void systemActionsAreExplicitAndInternal() throws Exception {
        String manifest = readSource("src/main/AndroidManifest.xml");
        String task = readSource("src/main/java/com/khyos/khy_os_client/bridge/TaskStatusOverlayService.java");
        String helper = readSource("src/main/java/com/khyos/khy_os_client/bridge/OverlaySystemActionActivity.java");
        assertTrue(manifest.contains(".bridge.OverlaySystemActionActivity"));
        assertTrue(manifest.contains("android:theme=\"@style/OverlaySystemActionTheme\""));
        assertTrue(manifest.contains("android:exported=\"false\""));
        assertFalse(helper.contains("ACTION_MAIN"));
        assertFalse(helper.contains("CATEGORY_LAUNCHER"));
        assertTrue(task.contains("ACTION_OPEN_DOCUMENT"));
        assertTrue(task.contains("ACTION_REQUEST_NOTIFICATIONS"));
        assertFalse(helper.contains("startService("));
    }

    @Test
    public void attachmentStagingSharesFlutterPrivateRoot() throws Exception {
        String store = readSource("src/main/java/com/khyos/khy_os_client/bridge/OverlayAttachmentStore.java");
        String helper = readSource("src/main/java/com/khyos/khy_os_client/bridge/OverlaySystemActionActivity.java");
        assertTrue(store.contains("context.getDataDir()"));
        assertTrue(store.contains("\"app_flutter\""));
        assertFalse(store.contains("getExternalFilesDir"));
        assertTrue(helper.contains("new File(getDataDir(), \"app_flutter\")"));
        assertTrue(helper.contains("\"attachment_result.json\""));
    }

    @Test
    public void pdfExtractionUsesAndroidRendererInsteadOfAwtPdfBox() throws Exception {
        String extractor = readSource("src/main/java/com/khyos/khy_os_client/bridge/OverlayPdfOcrExtractor.java");
        String gradle = readSource("build.gradle");
        assertTrue(extractor.contains("PdfRenderer"));
        assertTrue(extractor.contains("ChineseTextRecognizer"));
        assertFalse(gradle.contains("org.apache.pdfbox"));
    }

    @Test
    public void externalPickerTemporarilyReleasesOverlayWindow() throws Exception {
        String task = readSource("src/main/java/com/khyos/khy_os_client/bridge/TaskStatusOverlayService.java");
        assertTrue(task.contains("externalActionActive"));
        assertTrue(task.contains("startActivity(i);"));
        assertTrue(task.contains("setExpanded(false, \"attachmentPicker\");"));
        assertTrue(task.contains("detachOverlay();"));
    }

    @Test
    public void gestureFeedbackIsNonTouchableAndDoesNotAddPermissions() throws Exception {
        String feedback = readSource("src/main/kotlin/com/khyos/khy_os_client/GestureFeedbackOverlay.kt");
        String service = readSource("src/main/kotlin/com/khyos/khy_os_client/KhyAccessibilityService.kt");
        assertTrue(feedback.contains("TYPE_ACCESSIBILITY_OVERLAY"));
        assertTrue(feedback.contains("FLAG_NOT_TOUCHABLE"));
        assertTrue(feedback.contains("FLAG_NOT_FOCUSABLE"));
        assertTrue(feedback.contains("getRealMetrics"));
        assertTrue(feedback.contains("removeIfDisplayGeometryChanged"));
        assertFalse("feedback must use the real display coordinate space",
                feedback.contains("MATCH_PARENT"));
        assertTrue(service.contains("GestureFeedbackOverlay.show"));
        assertTrue(service.contains("GestureFeedbackOverlay.complete"));
        assertTrue(service.contains("fun clickNode"));
    }

    @Test
    public void appFunctionGesturesDoNotBlockTheFeedbackMainLooper() throws Exception {
        String functions = readSource("src/main/java/com/khyos/khy_os_client/bridge/KhyAppFunctions.java");
        assertTrue(functions.contains("\"ui_swipe\".equals(tool)"));
        assertTrue(functions.contains("\"ui-gesture-appfunction\""));
    }

    @Test
    public void screenRecognitionHasLocalOcrAndTargetReturnRoutes() throws Exception {
        String ocr = readSource("src/main/java/com/khyos/khy_os_client/bridge/ScreenOcr.java");
        String activity = readSource("src/main/kotlin/com/khyos/khy_os_client/MainActivity.kt");
        String service = readSource("src/main/kotlin/com/khyos/khy_os_client/KhyAccessibilityService.kt");
        assertTrue(ocr.contains("ChineseTextRecognizer"));
        assertTrue(activity.contains("\"a11yOcr\""));
        assertTrue(activity.contains("\"returnToTargetApp\""));
        assertTrue(activity.contains("\"getDisplayInventory\""));
        assertTrue(service.contains("rememberTargetPackage"));
        assertTrue(service.contains("returnToLastTarget"));
        assertTrue(service.contains("focusedDisplayId"));
        assertTrue(service.contains("listDisplays"));
    }

    private static String readSource(String name) throws Exception {
        for (String base : new String[] {
                System.getProperty("user.dir", "."),
                AmooLoop.class.getProtectionDomain().getCodeSource().getLocation().getPath()
        }) {
            try {
                return new String(Files.readAllBytes(Paths.get(base, name)), StandardCharsets.UTF_8);
            } catch (Exception ignored) {
            }
        }
        throw new IllegalStateException("source not found: " + name);
    }
}
