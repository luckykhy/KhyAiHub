// khy-canary: Khy-20261202-UNIFIEDPOLICYTEST
package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.khyos.khy_os_client.bridge.UnifiedOverlayPolicy.BridgeBadgePriority;
import com.khyos.khy_os_client.bridge.UnifiedOverlayPolicy.Tab;
import com.khyos.khy_os_client.bridge.UnifiedOverlayPolicy.TaskSnapshot;
import com.khyos.khy_os_client.bridge.UnifiedOverlayPolicy.VisibilityInput;
import com.khyos.khy_os_client.bridge.UnifiedOverlayPolicy.VisibilityResult;

import org.junit.Test;

public final class UnifiedOverlayPolicyTest {
    private static final long NOW = 10_000_000L;

    @Test
    public void idleIsFreshOnlyBeforeThirtySeconds() {
        assertTrue(eligible("idle", NOW - UnifiedOverlayPolicy.IDLE_FRESH_MS + 1));
        assertFalse(eligible("idle", NOW - UnifiedOverlayPolicy.IDLE_FRESH_MS));
        assertFalse(eligible("idle", NOW - UnifiedOverlayPolicy.IDLE_FRESH_MS - 1));
        assertFalse(eligible("idle", 0));
    }

    @Test
    public void activeIsStaleOnlyAfterTwoHours() {
        assertTrue(eligible("acting", NOW - UnifiedOverlayPolicy.ACTIVE_STALE_MS));
        assertFalse(eligible("acting", NOW - UnifiedOverlayPolicy.ACTIVE_STALE_MS - 1));
        assertTrue(eligible("acting", NOW));
    }

    @Test
    public void terminalNeverBecomesStale() {
        for (String phase : new String[] {"done", "error", "cancelled", "unknown"}) {
            assertTrue(eligible(phase, NOW - 24L * 60 * 60 * 1000));
            assertTrue(eligible(phase, 0));
        }
    }

    @Test
    public void missingOrNonFloatingSnapshotIsNotEligible() {
        assertFalse(UnifiedOverlayPolicy.isTaskEligible(null, NOW));
        assertFalse(UnifiedOverlayPolicy.isTaskEligible(
                new TaskSnapshot("acting", false, NOW), NOW));
    }

    @Test
    public void rootRequiresPermissionAndNotDismissed() {
        VisibilityResult permitted = evaluate(task("acting", true, NOW), false, false, true);
        assertTrue(permitted.rootVisible());
        assertTrue(permitted.taskVisible());
        assertFalse(permitted.bridgeVisible());

        assertFalse(evaluate(task("acting", true, NOW), false, false, false).rootVisible());
        assertFalse(evaluate(task("acting", true, NOW), false, true, true).rootVisible());
    }

    @Test
    public void bridgeCanKeepRootVisibleWithoutEligibleTask() {
        VisibilityResult bridgeOnly = evaluate(null, true, false, true);
        assertTrue(bridgeOnly.rootVisible());
        assertFalse(bridgeOnly.taskVisible());
        assertTrue(bridgeOnly.bridgeVisible());
        assertEquals(Tab.BRIDGE, bridgeOnly.defaultTab());

        assertFalse(evaluate(null, false, false, true).rootVisible());
    }

    @Test
    public void staleTaskFallsBackToEnabledBridge() {
        VisibilityResult result = evaluate(
                task("acting", true, NOW - UnifiedOverlayPolicy.ACTIVE_STALE_MS - 1),
                true, false, true);
        assertTrue(result.rootVisible());
        assertFalse(result.taskVisible());
        assertTrue(result.bridgeVisible());
        assertEquals(Tab.TASK, result.defaultTab());
    }

    @Test
    public void defaultTabPrefersTaskExceptFreshIdleWithBridge() {
        for (String phase : new String[] {
                "thinking", "acting", "reflecting", "awaiting_approval",
                "done", "error", "cancelled", "unknown"
        }) {
            assertEquals(Tab.TASK, UnifiedOverlayPolicy.defaultTab(phase, true));
            assertEquals(Tab.TASK, UnifiedOverlayPolicy.defaultTab(phase, false));
        }
        assertEquals(Tab.BRIDGE, UnifiedOverlayPolicy.defaultTab("idle", true));
        assertEquals(Tab.TASK, UnifiedOverlayPolicy.defaultTab("idle", false));
        assertEquals(Tab.TASK, UnifiedOverlayPolicy.defaultTab(null, true));
    }

    @Test
    public void newRunForcesTaskTab() {
        TaskSnapshot oldRun = snapshot("acting", "task-1", "run-1", "", "");
        TaskSnapshot newRun = snapshot("thinking", "task-1", "run-2", "", "");
        assertTrue(UnifiedOverlayPolicy.forcesTaskTab(oldRun, newRun));
        assertTrue(UnifiedOverlayPolicy.forcesTaskTab(null, newRun));
    }

    @Test
    public void newApprovalForcesTaskTabButRefreshDoesNot() {
        TaskSnapshot acting = snapshot("acting", "task-1", "run-1", "", "");
        TaskSnapshot approval = snapshot("awaiting_approval", "task-1", "run-1", "approval-1", "");
        TaskSnapshot refreshedApproval = snapshot("awaiting_approval", "task-1", "run-1",
                "approval-1", "");
        TaskSnapshot nextApproval = snapshot("awaiting_approval", "task-1", "run-1",
                "approval-2", "");

        assertTrue(UnifiedOverlayPolicy.forcesTaskTab(acting, approval));
        assertFalse(UnifiedOverlayPolicy.forcesTaskTab(approval, refreshedApproval));
        assertTrue(UnifiedOverlayPolicy.forcesTaskTab(approval, nextApproval));
    }

    @Test
    public void newTerminalForcesTaskTabButRepeatedSnapshotDoesNot() {
        TaskSnapshot acting = snapshot("acting", "task-1", "run-1", "", "");
        TaskSnapshot done = snapshot("done", "task-1", "run-1", "", "terminal-1");
        TaskSnapshot repeatedDone = snapshot("done", "task-1", "run-1", "", "terminal-1");

        assertTrue(UnifiedOverlayPolicy.forcesTaskTab(acting, done));
        assertFalse(UnifiedOverlayPolicy.forcesTaskTab(done, repeatedDone));
        assertFalse(UnifiedOverlayPolicy.forcesTaskTab(done, null));
    }

    @Test
    public void routineRefreshAndFloatingToggleDoNotForceTaskTab() {
        TaskSnapshot previous = new TaskSnapshot("acting", true, NOW - 1000,
                "task-1", "run-1", "", "");
        TaskSnapshot refresh = new TaskSnapshot("acting", true, NOW,
                "task-1", "run-1", "", "");
        TaskSnapshot hidden = new TaskSnapshot("acting", false, NOW,
                "task-1", "run-1", "", "");

        assertFalse(UnifiedOverlayPolicy.forcesTaskTab(previous, refresh));
        assertFalse(UnifiedOverlayPolicy.forcesTaskTab(previous, hidden));
    }

    @Test
    public void bridgeBadgePriorityMatchesExistingOrdering() {
        assertEquals(BridgeBadgePriority.BUSY,
                UnifiedOverlayPolicy.bridgeBadgePriority(true, true, false, false));
        assertEquals(BridgeBadgePriority.ERROR,
                UnifiedOverlayPolicy.bridgeBadgePriority(false, true, false, false));
        assertEquals(BridgeBadgePriority.A11Y_WARNING,
                UnifiedOverlayPolicy.bridgeBadgePriority(false, false, false, false));
        assertEquals(BridgeBadgePriority.OFFLINE,
                UnifiedOverlayPolicy.bridgeBadgePriority(false, false, true, false));
        assertEquals(BridgeBadgePriority.IDLE,
                UnifiedOverlayPolicy.bridgeBadgePriority(false, false, true, true));
    }

    private static boolean eligible(String phase, long updatedAtMs) {
        return UnifiedOverlayPolicy.isTaskEligible(new TaskSnapshot(phase, true, updatedAtMs),
                NOW);
    }

    private static TaskSnapshot task(String phase, boolean floating, long updatedAtMs) {
        return new TaskSnapshot(phase, floating, updatedAtMs);
    }

    private static TaskSnapshot snapshot(String phase, String taskId, String runId,
                                         String approvalId, String terminalEventId) {
        return new TaskSnapshot(phase, true, NOW, taskId, runId, approvalId, terminalEventId);
    }

    private static VisibilityResult evaluate(TaskSnapshot task, boolean bridgeEnabled,
                                             boolean dismissed, boolean permissionGranted) {
        return UnifiedOverlayPolicy.evaluate(new VisibilityInput(NOW, task, bridgeEnabled,
                dismissed, permissionGranted));
    }
}
