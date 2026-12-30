package com.khyos.khy_os_client;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** F-08 notification action receiver: phone-side one-tap stop of PC control. */
public final class RemoteControlStopReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null) return;
        if (intent == null || intent.getAction() == null || !RemoteControlNative.ACTION_STOP.equals(intent.getAction())) return;
        RemoteControlNative.stopFromIndicator(context.getApplicationContext());
    }
}
