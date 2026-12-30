package com.khyos.khy_os_client.bridge.amoo;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;

import org.json.JSONObject;

import java.security.MessageDigest;

/** Identifies the retired companion before offering the system uninstall UI. */
public final class AmooLegacyPackageMigrator {
    private static final String LEGACY_PACKAGE = "com.khyos.amoomitm";
    private static final String LEGACY_CERT_SHA256 =
            "8FF047E4F790D9030E00DD2712E592A5DD6685EF1164ED28318864E0B5427C5B";

    private AmooLegacyPackageMigrator() {}

    public static JSONObject status(Context context) {
        JSONObject out = new JSONObject();
        try {
            PackageManager pm = context.getPackageManager();
            PackageInfo info = pm.getPackageInfo(LEGACY_PACKAGE, PackageManager.GET_SIGNING_CERTIFICATES);
            Signature[] signatures = info.signatures != null ? info.signatures : info.signingInfo != null
                    ? info.signingInfo.getApkContentsSigners() : null;
            boolean recognized = false;
            if (signatures != null) {
                for (Signature signature : signatures) {
                    byte[] digest = MessageDigest.getInstance("SHA-256").digest(signature.toByteArray());
                    StringBuilder hex = new StringBuilder();
                    for (byte value : digest) hex.append(String.format(java.util.Locale.US, "%02X", value & 0xFF));
                    if (LEGACY_CERT_SHA256.contentEquals(hex)) {
                        recognized = true;
                        break;
                    }
                }
            }
            out.put("ok", true);
            out.put("installed", true);
            out.put("recognized", recognized);
            out.put("package", LEGACY_PACKAGE);
            out.put("hint", recognized
                    ? "已验证旧 APK 签名。移除前请确认 Khyaihub 内置提供商、AgentBus 与 Apex/回退路径可用。"
                    : "已安装同包名应用，但签名不在已登记白名单；不会自动移除。");
            return out;
        } catch (PackageManager.NameNotFoundException e) {
            try {
                out.put("ok", true);
                out.put("installed", false);
                out.put("recognized", false);
                out.put("package", LEGACY_PACKAGE);
                return out;
            } catch (Throwable ignored) {
                return out;
            }
        } catch (Throwable e) {
            try {
                out.put("ok", false);
                out.put("code", "legacy_status_failed");
                out.put("message", String.valueOf(e.getMessage()));
            } catch (Throwable ignored) {
            }
            return out;
        }
    }

    /** Caller must show its own confirmation first. Android still shows system UI. */
    public static Intent removeIntent(Context context) {
        return new Intent(Intent.ACTION_DELETE, Uri.parse("package:" + LEGACY_PACKAGE))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }
}
