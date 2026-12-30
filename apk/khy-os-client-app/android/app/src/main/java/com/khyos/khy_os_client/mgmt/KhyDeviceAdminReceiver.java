package com.khyos.khy_os_client.mgmt;

import android.app.admin.DeviceAdminReceiver;
import android.content.ComponentName;
import android.content.Context;

/**
 * Device admin receiver used for the optional Device Owner layer.
 *
 * The manifest entry and res/xml/device_admin_khy.xml declare it, so
 * "dpm set-device-owner <package>/<this class>" has a real admin component to
 * target. Without it dpm refuses with an unknown-admin error even though the
 * shell command itself ran.
 */
public class KhyDeviceAdminReceiver extends DeviceAdminReceiver {

    public static ComponentName component(Context context) {
        return new ComponentName(context, KhyDeviceAdminReceiver.class);
    }

    public static String componentString(Context context) {
        return context.getPackageName() + "/" + KhyDeviceAdminReceiver.class.getName();
    }
}
