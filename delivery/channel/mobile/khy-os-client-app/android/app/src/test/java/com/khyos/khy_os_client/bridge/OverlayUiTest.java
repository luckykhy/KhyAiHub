package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class OverlayUiTest {
    @Test
    public void terminalPhasesAreNotRunning() {
        for (String phase : new String[] {"done", "error", "cancelled", "unknown"}) {
            assertTrue(OverlayUi.isTerminal(phase));
            assertFalse(OverlayUi.isRunning(phase));
        }
        assertFalse(OverlayUi.isTerminal("idle"));
        assertFalse(OverlayUi.isRunning("idle"));
        assertTrue(OverlayUi.isRunning("acting"));
        assertTrue(OverlayUi.isRunning("awaiting_approval"));
    }

    @Test
    public void phaseLabelsAreUnambiguous() {
        assertEquals("已完成", OverlayUi.phaseLabel("done"));
        assertEquals("出错", OverlayUi.phaseLabel("error"));
        assertEquals("已取消", OverlayUi.phaseLabel("cancelled"));
        assertEquals("状态未知", OverlayUi.phaseLabel("unknown"));
        assertEquals("等你批准", OverlayUi.phaseLabel("awaiting_approval"));
    }

    @Test
    public void terminalColorsMatchSeverity() {
        assertEquals(OverlayUi.SUCCESS, OverlayUi.phaseColor("done"));
        assertEquals(OverlayUi.ERROR, OverlayUi.phaseColor("error"));
        assertEquals(OverlayUi.TEXT_SECONDARY, OverlayUi.phaseColor("cancelled"));
        assertEquals(OverlayUi.WARNING, OverlayUi.phaseColor("unknown"));
    }
}
