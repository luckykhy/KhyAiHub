package com.khyos.khy_os_client;

import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.util.Base64;

/**
 * Lets the PC control panel set the phone clipboard (so Chinese / any
 * Unicode text can be pasted with KEYCODE_PASTE, since `adb shell input
 * text` only handles ASCII).
 * Triggered by: adb shell am broadcast -p com.khyos.khy_os_client -a com.khyos.khy_os_client.SET_CLIP --es b64 <base64>
 */
public class ClipReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        String text = null;
        String b64 = intent.getStringExtra("b64");
        if (b64 != null) {
            try {
                text = new String(Base64.decode(b64, Base64.DEFAULT), "UTF-8");
            } catch (Exception ignored) {
            }
        }
        if (text == null) text = intent.getStringExtra("text");
        if (text == null) return;
        ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            try {
                cm.setPrimaryClip(ClipData.newPlainText("khy_multiscreen", text));
            } catch (Exception ignored) {
            }
        }
    }
}
