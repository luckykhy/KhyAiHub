package com.khyos.khy_os_client;

/**
 * Decides whether a new notification should wake the background Dart engine
 * immediately or only stay queued in {@link MirrorPendingStore}.
 *
 * <p>Android 12+ forbids starting a foreground service from the notification
 * listener's background context (and the listener never calls
 * startForegroundService). When the shared background engine is RUNNING and
 * its request channel is available we invoke {@code mirrorPending} on the main
 * thread; otherwise the item waits in the persisted queue for the next engine
 * start / link reconnect.
 */
public final class NotificationDispatchPolicy {
    public enum Action {
        WAKE_BACKGROUND,
        QUEUE_ONLY
    }

    private NotificationDispatchPolicy() {}

    public static Action decide(boolean engineRunning, boolean backgroundChannelAvailable) {
        return engineRunning && backgroundChannelAvailable ? Action.WAKE_BACKGROUND : Action.QUEUE_ONLY;
    }

    public static boolean shouldWake(boolean engineRunning, boolean backgroundChannelAvailable) {
        return decide(engineRunning, backgroundChannelAvailable) == Action.WAKE_BACKGROUND;
    }

    public static String queueOnlyReason(boolean engineRunning, boolean backgroundChannelAvailable) {
        if (!engineRunning) return "engine_not_running";
        if (!backgroundChannelAvailable) return "channel_unavailable";
        return "";
    }
}
