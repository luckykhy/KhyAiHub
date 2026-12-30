// khy-canary: Khy-20261229-001-ELEVATIONPROMPT
package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class ElevationPromptResultTest {

    @Test
    public void postedPromptReportsSuccessAndCurrentAuthorization() throws Exception {
        JSONObject r = Tools.elevationPromptResult(true, "unpaired");
        assertTrue(r.getBoolean("ok"));
        assertTrue(r.getBoolean("notification_posted"));
        assertEquals("unpaired", r.getString("device_auth"));
        assertTrue(r.getString("message").contains("下拉通知栏"));
    }

    @Test
    public void failedNotificationNeverReportsSuccess() throws Exception {
        JSONObject r = Tools.elevationPromptResult(false, "expired");
        assertFalse(r.getBoolean("ok"));
        assertFalse(r.getBoolean("notification_posted"));
        assertEquals("expired", r.getString("device_auth"));
        assertTrue(r.getString("message").contains("通知权限"));
    }

    @Test
    public void bridgeAndMethodChannelBothExposePrompt() throws Exception {
        String tools = readSource("app/src/main/java/com/khyos/khy_os_client/bridge/Tools.java");
        assertTrue(tools.contains("if (\"prompt\".equals(op))"));
        assertTrue(tools.contains("BridgeService.notifyPairingPrompt()"));
        assertTrue(tools.contains("elevationPromptResult(posted, deviceAuth)"));
        assertTrue(tools.contains("status | prompt | pair | raise | on | off"));

        String activity = readSource("app/src/main/kotlin/com/khyos/khy_os_client/MainActivity.kt");
        assertTrue(activity.contains("\"prompt\" ->"));
        assertTrue(activity.contains("BridgeService.notifyPairingPrompt()"));
        assertTrue(activity.contains("status | prompt | pair | raise | on | off"));
    }

    @Test
    public void catalogAndAdviceTellKhyaihubHowToRestartPairing() throws Exception {
        boolean advertised = false;
        for (String[] row : Tools.CATALOG) {
            if ("elevate".equals(row[1]) && row[2].contains("prompt")) {
                advertised = true;
            }
        }
        assertTrue("elevate catalog must advertise op=prompt", advertised);
        assertTrue(Tools.elevationAdvice(false).contains("elevate op=prompt"));
        assertTrue(readSource("app/src/main/java/com/khyos/khy_os_client/bridge/Tools.java")
                .contains("授权记录消失了，重新发起配对"));
    }

    private static String readSource(String relative) throws Exception {
        java.util.List<String> tried = new java.util.ArrayList<String>();
        for (String base : new String[] {
                System.getProperty("user.dir", "."),
                Tools.class.getProtectionDomain().getCodeSource().getLocation().getPath(),
        }) {
            java.io.File cur = new java.io.File(base);
            for (int up = 0; up < 6 && cur != null;
                    up++, cur = cur.getParentFile()) {
                java.io.File c = new java.io.File(cur, relative);
                tried.add(c.getAbsolutePath());
                if (c.isFile()) {
                    return new String(java.nio.file.Files.readAllBytes(c.toPath()),
                            java.nio.charset.StandardCharsets.UTF_8);
                }
            }
        }
        throw new IllegalStateException("找不到 " + relative + "，已试：" + tried);
    }
}
