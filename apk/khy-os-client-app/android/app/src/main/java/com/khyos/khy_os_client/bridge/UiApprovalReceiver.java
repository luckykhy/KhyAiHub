package com.khyos.khy_os_client.bridge;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Notification actions are local PendingIntents, not remotely callable. */
public final class UiApprovalReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!"com.khyos.khy_os_client.bridge.UI_APPROVAL_APPROVE".equals(action)
                && !"com.khyos.khy_os_client.bridge.UI_APPROVAL_DENY".equals(action)) return;
        String id = intent.getStringExtra(UiApprovalActivity.EXTRA_ID);
        UiApprovalNotifier.decide(id,
                "com.khyos.khy_os_client.bridge.UI_APPROVAL_APPROVE".equals(action));
    }
}
