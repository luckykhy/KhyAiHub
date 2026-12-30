package com.khyos.khy_os_client;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure validation/redaction policy for F-12 sensitive Android data. No Android
 * imports so JVM unit tests can pin the same limits the Dart and PC mirrors use.
 */
public final class SensitiveDataPolicy {
    public static final String KIND_SMS = "sms";
    public static final String KIND_CONTACTS = "contacts";
    public static final String KIND_CALLS = "calls";
    public static final String KIND_CALENDAR = "calendar";

    public static final List<String> SUPPORTED_KINDS = Collections.unmodifiableList(
            Arrays.asList(KIND_SMS, KIND_CONTACTS, KIND_CALLS, KIND_CALENDAR));

    /** Every kind is off until the user explicitly turns it on in the permission center. */
    public static final boolean DEFAULT_ENABLED = false;

    public static final int DEFAULT_LIMIT = 50;
    public static final int MIN_LIMIT = 1;
    public static final int MAX_LIMIT = 200;
    public static final int MAX_SEARCH_LENGTH = 100;
    public static final int MAX_PACKAGE_LENGTH = 128;
    public static final int MAX_RESULT_ITEMS = 200;
    public static final int MAX_QUERY_ID_LENGTH = 128;

    public static final String CODE_VALIDATION_ERROR = "VALIDATION_ERROR";
    public static final String CODE_DATA_KIND_UNSUPPORTED = "DATA_KIND_UNSUPPORTED";
    public static final String CODE_DATA_PERMISSION_DENIED = "DATA_PERMISSION_DENIED";
    public static final String CODE_DATA_CLEAR_FAILED = "DATA_CLEAR_FAILED";
    public static final String CODE_FORBIDDEN = "FORBIDDEN";
    public static final String CODE_INTERNAL = "INTERNAL";

    public static final String PERMISSION_SMS = "android.permission.READ_SMS";
    public static final String PERMISSION_CONTACTS = "android.permission.READ_CONTACTS";
    public static final String PERMISSION_CALLS = "android.permission.READ_CALL_LOG";
    public static final String PERMISSION_CALENDAR = "android.permission.READ_CALENDAR";

    private static final Pattern PACKAGE_NAME = Pattern.compile("^[A-Za-z0-9_.]+$");
    private static final Pattern OTP_KEYWORD = Pattern.compile(
            "(验证码|校验码|动态码|确认码|安全码|verification\\s*code|verify\\s*code|otp)",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern BANK_KEYWORD = Pattern.compile(
            "(银行|信用卡|借记卡|储蓄卡|还款|账单|入账|余额|消费|扣款|转账|bank|credit\\s*card|debit\\s*card)",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern CARD_NUMBER = Pattern.compile("(?<!\\d)\\d{12,19}(?!\\d)");
    private static final Pattern OTP_NUMBER = Pattern.compile("(?<!\\d)\\d{4,8}(?!\\d)");

    private SensitiveDataPolicy() {}

    public static final class QueryOptions {
        public final String kind;
        public final int limit;
        public final Long sinceMs;
        public final String search;
        public final String packageName;

        QueryOptions(String kind, int limit, Long sinceMs, String search, String packageName) {
            this.kind = kind;
            this.limit = limit;
            this.sinceMs = sinceMs;
            this.search = search;
            this.packageName = packageName;
        }
    }

    public static final class ValidationResult {
        public final boolean ok;
        public final String code;
        public final String reason;
        public final String message;
        public final QueryOptions options;

        private ValidationResult(boolean ok, String code, String reason, String message, QueryOptions options) {
            this.ok = ok;
            this.code = code;
            this.reason = reason;
            this.message = message;
            this.options = options;
        }

        static ValidationResult success(QueryOptions options) {
            return new ValidationResult(true, "", "", "", options);
        }

        static ValidationResult failure(String code, String reason, String message) {
            return new ValidationResult(false, code, reason, message, null);
        }
    }

    public static final class ClearValidation {
        public final boolean ok;
        public final String kind;
        public final String code;
        public final String reason;
        public final String message;

        private ClearValidation(boolean ok, String kind, String code, String reason, String message) {
            this.ok = ok;
            this.kind = kind;
            this.code = code;
            this.reason = reason;
            this.message = message;
        }
    }

    public static final class Redaction {
        public final String text;
        public final boolean sensitive;
        public final boolean redacted;
        public final List<String> reasons;

        private Redaction(String text, boolean sensitive, boolean redacted, List<String> reasons) {
            this.text = text;
            this.sensitive = sensitive;
            this.redacted = redacted;
            this.reasons = Collections.unmodifiableList(reasons);
        }
    }

    public static String normalizeKind(String raw) {
        if (raw == null) return "";
        return raw.trim().toLowerCase(Locale.US);
    }

    public static boolean isSupportedKind(String raw) {
        return SUPPORTED_KINDS.contains(normalizeKind(raw));
    }

    public static boolean defaultEnabledFor(String raw) {
        return isSupportedKind(raw) && DEFAULT_ENABLED;
    }

    public static String labelFor(String raw) {
        String kind = normalizeKind(raw);
        if (KIND_SMS.equals(kind)) return "短信";
        if (KIND_CONTACTS.equals(kind)) return "联系人";
        if (KIND_CALLS.equals(kind)) return "通话记录";
        if (KIND_CALENDAR.equals(kind)) return "日历";
        return "未知类型";
    }

    public static String permissionFor(String raw) {
        String kind = normalizeKind(raw);
        if (KIND_SMS.equals(kind)) return PERMISSION_SMS;
        if (KIND_CONTACTS.equals(kind)) return PERMISSION_CONTACTS;
        if (KIND_CALLS.equals(kind)) return PERMISSION_CALLS;
        if (KIND_CALENDAR.equals(kind)) return PERMISSION_CALENDAR;
        return "";
    }

    public static boolean isPackageNameValid(String pkg) {
        if (pkg == null) return false;
        String trimmed = pkg.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_PACKAGE_LENGTH) return false;
        return PACKAGE_NAME.matcher(trimmed).matches();
    }

    public static boolean isPackageAllowed(List<String> allowedPackages, String pkg) {
        if (allowedPackages == null || allowedPackages.isEmpty()) return true;
        String normalized = pkg == null ? "" : pkg.trim().toLowerCase(Locale.US);
        if (normalized.isEmpty()) return false;
        for (String item : allowedPackages) {
            if (item == null) continue;
            if (item.trim().toLowerCase(Locale.US).equals(normalized)) return true;
        }
        return false;
    }

    public static ValidationResult validateQuery(String rawKind, Map<?, ?> rawOptions) {
        return validateQuery(rawKind, rawOptions, Collections.<String>emptyList());
    }

    public static ValidationResult validateQuery(
            String rawKind, Map<?, ?> rawOptions, List<String> allowedPackages) {
        String kind = normalizeKind(rawKind);
        if (!isSupportedKind(kind)) {
            return ValidationResult.failure(
                    CODE_DATA_KIND_UNSUPPORTED,
                    "kind_unsupported",
                    "不支持的数据类型 \"" + (rawKind == null ? "" : rawKind)
                            + "\"：仅支持 sms/contacts/calls/calendar；请改用支持的类型后重试");
        }
        Map<?, ?> opts = rawOptions == null ? Collections.emptyMap() : rawOptions;

        Object rawLimit = opts.get("limit");
        int limit = DEFAULT_LIMIT;
        if (rawLimit != null && !"".equals(rawLimit)) {
            Integer parsed = parseInteger(rawLimit);
            if (parsed == null || parsed < MIN_LIMIT || parsed > MAX_LIMIT) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "limit_out_of_range",
                        "查询条数上限无效（limit=" + rawLimit + "）：必须为 " + MIN_LIMIT
                                + ".." + MAX_LIMIT + " 的整数（默认 " + DEFAULT_LIMIT
                                + "）；请修正 limit 后重试");
            }
            limit = parsed;
        }

        Long sinceMs = null;
        Object rawSince = opts.containsKey("since_ms") ? opts.get("since_ms") : opts.get("sinceMs");
        if (rawSince != null && !"".equals(rawSince)) {
            Long parsed = parseLong(rawSince);
            if (parsed == null || parsed < 0L) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "since_ms_invalid",
                        "查询起始时间无效（since_ms=" + rawSince
                                + "）：必须为非负毫秒时间戳；请修正 since_ms 后重试");
            }
            sinceMs = parsed;
        }

        String search = "";
        Object rawSearch = opts.get("search");
        if (rawSearch != null) {
            if (!(rawSearch instanceof CharSequence) && !(rawSearch instanceof Number)) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "search_invalid",
                        "搜索关键字无效：search 必须是文本；请修正 search 后重试");
            }
            search = String.valueOf(rawSearch).trim();
            if (search.indexOf('\u0000') >= 0) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "search_invalid",
                        "搜索关键字无效：不能包含空字符；请修正 search 后重试");
            }
            if (search.length() > MAX_SEARCH_LENGTH) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "search_too_long",
                        "搜索关键字过长（" + search.length() + " 字符，上限 " + MAX_SEARCH_LENGTH
                                + "）：请缩短关键字后重试");
            }
        }

        String pkg = "";
        Object rawPackage = opts.get("package");
        if (rawPackage != null) {
            if (!(rawPackage instanceof CharSequence)) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "package_invalid",
                        "包名过滤无效：package 必须是文本；请修正 package 后重试");
            }
            pkg = String.valueOf(rawPackage).trim();
            if (!pkg.isEmpty() && !isPackageNameValid(pkg)) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "package_invalid",
                        "包名过滤无效（package=" + pkg + "）：长度不得超过 " + MAX_PACKAGE_LENGTH
                                + " 且只能包含字母、数字、下划线和点；请修正 package 后重试");
            }
            if (!pkg.isEmpty() && !isPackageAllowed(allowedPackages, pkg)) {
                return ValidationResult.failure(
                        CODE_VALIDATION_ERROR,
                        "package_not_allowed",
                        "包名过滤 " + pkg + " 不在允许的包名白名单中；"
                                + "请改用白名单内的包名或留空后重试");
            }
        }

        return ValidationResult.success(new QueryOptions(kind, limit, sinceMs, search, pkg));
    }

    public static ClearValidation validateClear(String rawKind, Object confirm) {
        String kind = normalizeKind(rawKind);
        if (!isSupportedKind(kind)) {
            return new ClearValidation(false, kind, CODE_DATA_KIND_UNSUPPORTED, "kind_unsupported",
                    "清除本机缓存失败：不支持的数据类型 \"" + (rawKind == null ? "" : rawKind)
                            + "\"（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试");
        }
        if (!Boolean.TRUE.equals(confirm)) {
            return new ClearValidation(false, kind, CODE_VALIDATION_ERROR, "confirm_required",
                    "清除本机缓存失败：必须显式确认（confirm=true），且只会清理 App 本机缓存/镜像，"
                            + "不会删除系统短信、联系人、通话记录或日历；请在界面确认后重试");
        }
        return new ClearValidation(true, kind, "", "", "");
    }

    public static Redaction redactSmsBody(String body, String address) {
        return redactText(body, address);
    }

    /**
     * Masks bank card numbers only when the message looks bank-related and masks
     * short numeric codes when a verification-code keyword is present. Flagging
     * the item as sensitive even without a match lets the UI warn honestly.
     */
    public static Redaction redactText(String text, String address) {
        String original = text == null ? "" : text;
        String sender = address == null ? "" : address;
        boolean bankRelated = BANK_KEYWORD.matcher(original).find()
                || BANK_KEYWORD.matcher(sender).find();
        boolean otpRelated = OTP_KEYWORD.matcher(original).find();
        List<String> reasons = new ArrayList<>();
        String masked = original;
        if (bankRelated) {
            masked = maskWithPattern(masked, CARD_NUMBER, true);
            reasons.add("bank_card");
        }
        if (otpRelated) {
            masked = maskWithPattern(masked, OTP_NUMBER, false);
            reasons.add("verification_code");
        }
        boolean sensitive = bankRelated || otpRelated;
        return new Redaction(masked, sensitive, !masked.equals(original), reasons);
    }

    private static String maskWithPattern(String text, Pattern pattern, boolean keepLastFour) {
        Matcher matcher = pattern.matcher(text);
        StringBuffer out = new StringBuffer();
        boolean found = false;
        while (matcher.find()) {
            String digits = matcher.group();
            StringBuilder replacement = new StringBuilder();
            if (keepLastFour && digits.length() > 4) {
                for (int i = 0; i < digits.length() - 4; i++) replacement.append('*');
                replacement.append(digits.substring(digits.length() - 4));
            } else {
                for (int i = 0; i < digits.length(); i++) replacement.append('*');
            }
            matcher.appendReplacement(out, Matcher.quoteReplacement(replacement.toString()));
            found = true;
        }
        if (!found) return text;
        matcher.appendTail(out);
        return out.toString();
    }

    private static Integer parseInteger(Object raw) {
        Long parsed = parseLong(raw);
        if (parsed == null) return null;
        if (parsed < Integer.MIN_VALUE || parsed > Integer.MAX_VALUE) return null;
        return parsed.intValue();
    }

    private static Long parseLong(Object raw) {
        if (raw instanceof Number) {
            double d = ((Number) raw).doubleValue();
            if (Double.isNaN(d) || Double.isInfinite(d) || d != Math.rint(d)) return null;
            if (d < Long.MIN_VALUE || d > Long.MAX_VALUE) return null;
            return (long) d;
        }
        if (raw instanceof CharSequence) {
            String text = raw.toString().trim();
            if (text.isEmpty()) return null;
            try {
                return Long.parseLong(text);
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }
}
