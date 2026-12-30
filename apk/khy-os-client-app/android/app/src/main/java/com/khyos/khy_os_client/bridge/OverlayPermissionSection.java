package com.khyos.khy_os_client.bridge;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.khyos.khy_os_client.KhyAccessibilityService;

/** Inline Android permission status; every recovery action is an explicit click. */
final class OverlayPermissionSection {
    interface Host {
        void onRequestPermission(String permission);
    }

    private final Context context;
    private final Host host;
    private final LinearLayout root;
    private final TextView summary;
    private final Button notifications;
    private final Button overlay;
    private final Button accessibility;

    OverlayPermissionSection(Context context, Host host) {
        this.context = context;
        this.host = host;
        root = new LinearLayout(context);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(12), dp(10), dp(12), dp(10));
        root.setBackground(cardBackground());

        TextView title = new TextView(context);
        title.setText("Android 权限");
        title.setTextColor(OverlayUi.TEXT);
        title.setTextSize(13);
        title.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        root.addView(title);

        summary = new TextView(context);
        summary.setTextColor(OverlayUi.TEXT_SECONDARY);
        summary.setTextSize(11);
        summary.setPadding(0, dp(4), 0, dp(6));
        root.addView(summary);

        notifications = row("通知", "notifications");
        overlay = row("悬浮窗", "overlay");
        accessibility = row("无障碍", "accessibility");
        refresh();
    }

    View view() { return root; }

    void refresh() {
        boolean notif = notificationsGranted();
        boolean over = overlayGranted();
        boolean a11y = KhyAccessibilityService.Companion.isReady();
        style(notifications, "通知", notif);
        style(overlay, "悬浮窗", over);
        style(accessibility, "无障碍", a11y);
        int granted = (notif ? 1 : 0) + (over ? 1 : 0) + (a11y ? 1 : 0);
        summary.setText(granted == 3 ? "三项均已允许" : granted + "/3 已允许 · 仅在你点击后打开系统授权");
    }

    private Button row(String label, String permission) {
        Button b = new Button(context);
        b.setAllCaps(false);
        b.setTextSize(12);
        b.setMinHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setMinimumHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setPadding(dp(12), dp(8), dp(12), dp(8));
        b.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
        b.setOnClickListener(v -> host.onRequestPermission(permission));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(OverlayUi.TOUCH_TARGET_DP));
        lp.bottomMargin = dp(6);
        root.addView(b, lp);
        b.setContentDescription(label + "权限状态与恢复");
        return b;
    }

    private void style(Button b, String label, boolean granted) {
        b.setText(label + (granted ? "  已允许" : "  去开启"));
        b.setTextColor(granted ? OverlayUi.SUCCESS : OverlayUi.WARNING);
        b.setBackground(cardBackground());
    }

    private boolean notificationsGranted() {
        return Build.VERSION.SDK_INT < 33
                || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean overlayGranted() {
        return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(context);
    }

    private android.graphics.drawable.GradientDrawable cardBackground() {
        android.graphics.drawable.GradientDrawable bg =
                new android.graphics.drawable.GradientDrawable();
        bg.setColor(OverlayUi.SURFACE_HIGH);
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(1), OverlayUi.STROKE);
        return bg;
    }

    private int dp(int value) {
        return (int) (value * context.getResources().getDisplayMetrics().density + 0.5f);
    }
}
