package com.khyos.khy_os_client;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Pure filter/extraction policy for F-06 notification mirroring. Kept free of
 * Android classes so the JVM test suite can pin every rule without a device.
 *
 * <p>Limits mirror `core/runtime/node/backend/src/constants/serviceDefaults.js`:
 * NOTIFICATION_MAX_ITEMS=200, NOTIFICATION_BATCH_MAX=15,
 * NOTIFICATION_BATCH_WINDOW=1200ms, NOTIFICATION_TEXT=2000.
 */
public final class KhyNotificationFilter {
    public static final int MAX_PENDING = 200;
    public static final int BATCH_MAX = 15;
    public static final long BATCH_WINDOW_MS = 1200L;
    public static final int TEXT_MAX = 2000;
    public static final String SOURCE_PHONE = "phone";

    public enum Verdict {
        ALLOW,
        DISABLED,
        OWN_PACKAGE,
        EMPTY,
        NOT_WHITELISTED,
        SENSITIVE_BLOCKED
    }

    private static final Set<String> BANK_PACKAGE_MARKERS = new HashSet<>(Arrays.asList(
            "com.icbc",
            "com.chinamworld",
            "com.android.bankabc",
            "com.abchina",
            "com.ccb",
            "com.boc",
            "com.bankcomm",
            "com.cmbchina",
            "com.cmbc",
            "com.psbc",
            "com.spdb",
            "com.ecitic",
            "com.cib",
            "com.pingan",
            "com.cgbchina",
            "com.cgb",
            "cn.com.cmbc",
            "com.bankofbeijing",
            "com.bob",
            "com.shbank"
    ));

    private static final List<String> BANK_NAME_KEYWORDS = Arrays.asList(
            "工商银行",
            "建设银行",
            "农业银行",
            "中国银行",
            "交通银行",
            "招商银行",
            "邮政储蓄",
            "浦发银行",
            "中信银行",
            "光大银行",
            "华夏银行",
            "民生银行",
            "广发银行",
            "平安银行",
            "兴业银行",
            "浙商银行",
            "恒丰银行",
            "渤海银行",
            "北京银行",
            "上海银行",
            "江苏银行",
            "宁波银行",
            "网商银行",
            "微众银行",
            "农村商业银行",
            "信用社"
    );

    private static final List<String> OTP_KEYWORDS = Arrays.asList(
            "验证码",
            "驗證碼",
            "校验码",
            "校驗碼",
            "动态码",
            "動態碼",
            "动态密码",
            "支付密码",
            "verification code",
            "verify code",
            "security code",
            "one-time password",
            "one time password",
            "one-time code",
            "otp"
    );

    private KhyNotificationFilter() {}

    /**
     * Empty whitelist means "no package restriction" (mirror all apps once the
     * user has explicitly enabled mirroring). A non-empty whitelist mirrors
     * only the listed package names.
     */
    public static boolean allowPackage(Set<String> whitelist, String packageName) {
        if (whitelist == null || whitelist.isEmpty()) return true;
        if (packageName == null || packageName.trim().isEmpty()) return false;
        String pkg = packageName.trim().toLowerCase(Locale.US);
        for (String allowed : whitelist) {
            if (allowed == null) continue;
            if (allowed.trim().toLowerCase(Locale.US).equals(pkg)) return true;
        }
        return false;
    }

    public static boolean isSensitive(String packageName, String appLabel, String title, String text) {
        String pkg = lower(packageName);
        String label = lower(appLabel);
        String titleLower = lower(title);
        String content = lower((title == null ? "" : title) + "\n" + (text == null ? "" : text));

        if (isBankPackage(pkg) || containsBankName(label) || containsBankName(titleLower)) {
            return true;
        }
        if (containsBankName(content)) {
            // A message mentioning a bank by name is treated as banking context.
            return true;
        }
        return containsOtpKeyword(content);
    }

    private static boolean isBankPackage(String pkg) {
        if (pkg.isEmpty()) return false;
        for (String marker : BANK_PACKAGE_MARKERS) {
            if (pkg.equals(marker) || pkg.startsWith(marker + ".") || pkg.contains(marker)) {
                return true;
            }
        }
        return pkg.contains(".bank") || pkg.endsWith("bank") || pkg.contains("bank.");
    }

    private static boolean containsBankName(String text) {
        if (text == null || text.isEmpty()) return false;
        if (text.contains("银行") || text.contains("銀行")) return true;
        for (String name : BANK_NAME_KEYWORDS) {
            if (text.contains(lower(name))) return true;
        }
        return false;
    }

    private static boolean containsOtpKeyword(String content) {
        if (content == null || content.isEmpty()) return false;
        for (String keyword : OTP_KEYWORDS) {
            if (content.contains(lower(keyword))) return true;
        }
        return false;
    }

    public static Verdict decide(
            MirrorConfig config,
            String ownPackage,
            String packageName,
            String appLabel,
            String title,
            String text) {
        MirrorConfig cfg = config == null ? MirrorConfig.defaults() : config;
        if (!cfg.enabled) return Verdict.DISABLED;
        if (packageName == null || packageName.trim().isEmpty()) return Verdict.OWN_PACKAGE;
        String pkg = packageName.trim();
        if (ownPackage != null && ownPackage.equals(pkg)) return Verdict.OWN_PACKAGE;
        if (!allowPackage(cfg.whitelist, pkg)) return Verdict.NOT_WHITELISTED;
        String safeTitle = sanitize(title);
        String safeText = sanitize(text);
        if (safeTitle.isEmpty() && safeText.isEmpty()) return Verdict.EMPTY;
        if (cfg.blockSensitive && isSensitive(pkg, appLabel, safeTitle, safeText)) {
            return Verdict.SENSITIVE_BLOCKED;
        }
        return Verdict.ALLOW;
    }

    public static Verdict decide(
            MirrorConfig config,
            String ownPackage,
            String packageName,
            String appLabel,
            String title,
            String text,
            boolean unusedCompat) {
        return decide(config, ownPackage, packageName, appLabel, title, text);
    }

    /** Strip NULs and cap at TEXT_MAX code units (contract NOTIFICATION_TEXT=2000). */
    public static String sanitize(String text) {
        if (text == null) return "";
        String cleaned = text.replace("\u0000", "").trim();
        if (cleaned.length() > TEXT_MAX) cleaned = cleaned.substring(0, TEXT_MAX);
        return cleaned;
    }

    public static JSONObject buildItem(
            String key,
            String packageName,
            String appLabel,
            String title,
            String text,
            long postTime,
            long seq) {
        JSONObject item = new JSONObject();
        try {
            String safePkg = packageName == null ? "" : packageName.trim();
            String safeKey = key == null ? "" : key.trim();
            String id = safeKey.isEmpty() ? safePkg + ":" + postTime : safeKey;
            String safeTitle = sanitize(title);
            String safeText = sanitize(text);
            item.put("id", id);
            item.put("key", safeKey.isEmpty() ? id : safeKey);
            item.put("packageName", safePkg);
            item.put("package_name", safePkg);
            item.put("appName", appLabel == null ? "" : appLabel.trim());
            item.put("title", safeTitle);
            item.put("body", safeText);
            item.put("text", safeText);
            item.put("timestamp", postTime);
            item.put("postTime", postTime);
            item.put("source", SOURCE_PHONE);
            if (seq > 0) item.put("seq", seq);
        } catch (Throwable ignored) {
        }
        return item;
    }

    public static boolean containsSensitiveKeyword(String text) {
        return containsOtpKeyword(lower(text)) || containsBankName(lower(text));
    }

    private static String lower(String value) {
        return value == null ? "" : value.toLowerCase(Locale.US);
    }
}
