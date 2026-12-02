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
    public void commandRoutingStillDelegatesToAmooLoop() throws Exception {
        String bridge = readSource("src/main/java/com/khyos/khy_os_client/bridge/BridgeOverlayContent.java");
        assertTrue(bridge.contains("queueHeadIsCommand()"));
        assertTrue(bridge.contains("AmooLoop.looksLikeCommand(AmooLoop.pendingPromptHead())"));
        assertTrue(bridge.contains("AmooLoop.runCommandLocally(head)"));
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
