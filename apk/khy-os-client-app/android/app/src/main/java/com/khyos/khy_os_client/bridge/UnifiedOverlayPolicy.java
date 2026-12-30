// khy-canary: Khy-20261202-UNIFIEDPOLICY
package com.khyos.khy_os_client.bridge;

import java.util.Objects;

/**
 * Pure decisions for the unified task/bridge overlay.
 *
 * <p>This class deliberately has no Android dependencies. Callers supply wall-clock
 * time and an immutable snapshot so rendering never has to read the clock, disk or
 * Android state while deciding what is visible.
 */
public final class UnifiedOverlayPolicy {
    public static final long IDLE_FRESH_MS = 30_000L;
    public static final long ACTIVE_STALE_MS = 2L * 60 * 60 * 1000;

    public enum Tab { TASK, BRIDGE }

    /** Same priority as the existing bridge badge. */
    public enum BridgeBadgePriority { BUSY, ERROR, A11Y_WARNING, OFFLINE, IDLE }

    /** A decoded task snapshot; null means no snapshot was available. */
    public static final class TaskSnapshot {
        private final String phase;
        private final boolean floating;
        private final long updatedAtMs;
        private final String taskId;
        private final String runId;
        private final String approvalId;
        private final String terminalEventId;

        public TaskSnapshot(String phase, boolean floating, long updatedAtMs) {
            this(phase, floating, updatedAtMs, "", "", "", "");
        }

        public TaskSnapshot(String phase, boolean floating, long updatedAtMs,
                            String taskId, String runId, String approvalId,
                            String terminalEventId) {
            this.phase = safe(phase);
            this.floating = floating;
            this.updatedAtMs = updatedAtMs;
            this.taskId = safe(taskId);
            this.runId = safe(runId);
            this.approvalId = safe(approvalId);
            this.terminalEventId = safe(terminalEventId);
        }

        public String phase() { return phase; }
        public boolean floating() { return floating; }
        public long updatedAtMs() { return updatedAtMs; }
        public String taskId() { return taskId; }
        public String runId() { return runId; }
        public String approvalId() { return approvalId; }
        public String terminalEventId() { return terminalEventId; }
    }

    /** All inputs to one visibility decision, including the explicit clock. */
    public static final class VisibilityInput {
        private final long nowMs;
        private final TaskSnapshot task;
        private final boolean bridgeEnabled;
        private final boolean dismissed;
        private final boolean permissionGranted;

        public VisibilityInput(long nowMs, TaskSnapshot task, boolean bridgeEnabled,
                               boolean dismissed, boolean permissionGranted) {
            this.nowMs = nowMs;
            this.task = task;
            this.bridgeEnabled = bridgeEnabled;
            this.dismissed = dismissed;
            this.permissionGranted = permissionGranted;
        }

        public VisibilityInput(long nowMs, String taskPhase, boolean taskFloating,
                               long taskUpdatedAtMs, boolean bridgeEnabled,
                               boolean dismissed, boolean permissionGranted) {
            this(nowMs, new TaskSnapshot(taskPhase, taskFloating, taskUpdatedAtMs),
                    bridgeEnabled, dismissed, permissionGranted);
        }

        public long nowMs() { return nowMs; }
        public TaskSnapshot task() { return task; }
        public boolean bridgeEnabled() { return bridgeEnabled; }
        public boolean dismissed() { return dismissed; }
        public boolean permissionGranted() { return permissionGranted; }
    }

    /** Surface visibility is separate from the chosen initial tab. */
    public static final class VisibilityResult {
        private final boolean rootVisible;
        private final boolean taskVisible;
        private final boolean bridgeVisible;
        private final Tab defaultTab;

        private VisibilityResult(boolean rootVisible, boolean taskVisible,
                                  boolean bridgeVisible, Tab defaultTab) {
            this.rootVisible = rootVisible;
            this.taskVisible = taskVisible;
            this.bridgeVisible = bridgeVisible;
            this.defaultTab = defaultTab;
        }

        public boolean rootVisible() { return rootVisible; }
        public boolean taskVisible() { return taskVisible; }
        public boolean bridgeVisible() { return bridgeVisible; }
        public Tab defaultTab() { return defaultTab; }
    }

    private UnifiedOverlayPolicy() {}

    public static VisibilityResult evaluate(VisibilityInput input) {
        Objects.requireNonNull(input, "input");
        boolean taskEligible = isTaskEligible(input.task(), input.nowMs());
        boolean rootVisible = input.permissionGranted() && !input.dismissed()
                && (input.bridgeEnabled() || taskEligible);
        Tab tab = rootVisible
                ? defaultTab(input.task() == null ? "idle" : input.task().phase(),
                        input.bridgeEnabled())
                : Tab.TASK;
        return new VisibilityResult(rootVisible, rootVisible && taskEligible,
                rootVisible && input.bridgeEnabled(), tab);
    }

    /** Preserves the task service's idle-fresh / active-stale rules. */
    public static boolean isTaskEligible(TaskSnapshot task, long nowMs) {
        if (task == null || !task.floating()) return false;
        if (isIdle(task.phase())) {
            return task.updatedAtMs() > 0
                    && nowMs - task.updatedAtMs() < IDLE_FRESH_MS;
        }
        // Terminal snapshots never become stale. Active snapshots with no
        // timestamp retain the existing service's not-known-stale behaviour.
        return !(task.updatedAtMs() > 0
                && nowMs - task.updatedAtMs() > ACTIVE_STALE_MS);
    }

    public static Tab defaultTab(String taskPhase, boolean bridgeEnabled) {
        return isIdle(taskPhase) && bridgeEnabled ? Tab.BRIDGE : Tab.TASK;
    }

    /**
     * Only meaningful transitions steal focus back to TASK. Timestamp refreshes,
     * repeated snapshots and floating toggles do not.
     */
    public static boolean forcesTaskTab(TaskSnapshot previous, TaskSnapshot current) {
        if (current == null) return false;
        if (previous == null) return !current.runId().isEmpty();

        if (!current.runId().isEmpty()
                && !current.runId().equals(previous.runId())) {
            return true;
        }
        if (isApproval(current.phase())
                && (!isApproval(previous.phase())
                || !current.approvalId().equals(previous.approvalId()))) {
            return true;
        }
        if (isTerminal(current.phase())
                && (!current.phase().equals(previous.phase())
                || !current.terminalEventId().equals(previous.terminalEventId()))) {
            return true;
        }
        return false;
    }

    /** BUSY > ERROR > A11Y_WARNING > OFFLINE > IDLE. */
    public static BridgeBadgePriority bridgeBadgePriority(boolean busy, boolean hasError,
                                                           boolean accessibilityReady,
                                                           boolean online) {
        if (busy) return BridgeBadgePriority.BUSY;
        if (hasError) return BridgeBadgePriority.ERROR;
        if (!accessibilityReady) return BridgeBadgePriority.A11Y_WARNING;
        if (!online) return BridgeBadgePriority.OFFLINE;
        return BridgeBadgePriority.IDLE;
    }

    public static boolean isIdle(String phase) { return "idle".equals(phase); }

    public static boolean isApproval(String phase) {
        return "awaiting_approval".equals(phase);
    }

    public static boolean isTerminal(String phase) {
        return "done".equals(phase) || "error".equals(phase)
                || "cancelled".equals(phase) || "unknown".equals(phase);
    }

    private static String safe(String value) { return value == null ? "" : value; }
}
