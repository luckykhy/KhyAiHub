package com.khyos.khy_os_client.bridge;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import org.json.JSONObject;

/** Phone-only approval surface: a dialog plus notification actions. */
public final class UiApprovalNotifier {
    private UiApprovalNotifier() {}

    private static final String CHANNEL = "ui_approval";
    private static final String APPROVE = "com.khyos.khy_os_client.bridge.UI_APPROVAL_APPROVE";
    private static final String DENY = "com.khyos.khy_os_client.bridge.UI_APPROVAL_DENY";

    public static void requested(String approvalId) {
        Context context = Tools.ctxRef();
        if (context == null || approvalId == null) return;
        JSONObject status = UiApprovalStore.status(approvalId);
        if (!status.optBoolean("ok", false) || !"pending".equals(status.optString("status"))) return;
        String title = "UI 操作待确认";
        String text = status.optString("packageName") + " · "
                + status.optString("targetLabel") + "（"
                + Math.max(1, status.optInt("remainingMs", 0) / 1000) + " 秒内有效）";
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL,
                    "UI 操作审批", NotificationManager.IMPORTANCE_HIGH));
        }
        Intent open = new Intent(context, UiApprovalActivity.class)
                .putExtra(UiApprovalActivity.EXTRA_ID, approvalId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(context, CHANNEL)
                : new Notification.Builder(context);
        builder.setSmallIcon(android.R.drawable.stat_notify_error)
                .setContentTitle(title).setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text
                        + "\n" + status.optString("tool") + "\n" + status.optString("intent")))
                .setContentIntent(PendingIntent.getActivity(context, notificationId(approvalId),
                        open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
                .addAction(new Notification.Action.Builder(android.R.drawable.ic_menu_close_clear_cancel,
                        "拒绝", action(context, approvalId, DENY)).build())
                .addAction(new Notification.Action.Builder(android.R.drawable.ic_menu_manage,
                        "批准", action(context, approvalId, APPROVE)).build())
                .setOngoing(true).setAutoCancel(false).setOnlyAlertOnce(true);
        manager.notify(notificationId(approvalId), builder.build());
        try {
            context.startActivity(open);
        } catch (Throwable ignored) {
            // Background activity starts can be blocked; the notification remains usable.
        }
    }

    public static JSONObject decide(String approvalId, boolean approved) {
        JSONObject result = UiApprovalStore.decide(approvalId, approved);
        cancel(approvalId);
        return result;
    }

    public static void cancel(String approvalId) {
        Context context = Tools.ctxRef();
        if (context == null || approvalId == null) return;
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) manager.cancel(notificationId(approvalId));
    }

    private static PendingIntent action(Context context, String approvalId, String action) {
        Intent intent = new Intent(action)
                .setComponent(new android.content.ComponentName(context, UiApprovalReceiver.class))
                .putExtra(UiApprovalActivity.EXTRA_ID, approvalId);
        return PendingIntent.getBroadcast(context, notificationId(approvalId), intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static int notificationId(String approvalId) {
        return 0x55490000 ^ approvalId.hashCode();
    }
}
