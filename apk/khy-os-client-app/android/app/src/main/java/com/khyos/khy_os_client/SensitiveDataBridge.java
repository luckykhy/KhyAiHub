package com.khyos.khy_os_client;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.os.Build;
import android.provider.CalendarContract;
import android.provider.CallLog;
import android.provider.ContactsContract;
import android.provider.Telephony;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * F-12 native provider bridge. Every method is synchronous and static so the
 * device channel can call it on its worker thread. No network clients are
 * imported here on purpose: sensitive rows are read from the local providers,
 * redacted in-process, and handed back to the Flutter engine only.
 *
 * <p>Why clear() never touches the providers: deleting a user's SMS, call log,
 * contact or calendar event from a sync feature would be destructive and
 * irreversible. "Clear" only wipes this app's local cache/mirror directory and
 * counters; system rows stay untouched.
 */
public final class SensitiveDataBridge {
    private static final String PREFS_NAME = "khy_sensitive_data";
    private static final String KEY_PREFIX = "enabled_";
    private static final String KEY_ALLOWED_PACKAGES = "allowed_packages";
    private static final String CACHE_DIR_NAME = "sensitive-data";
    private static final int REQUEST_CODE_SENSITIVE_DATA = 41012;

    /** App-local mirror counters only (no message/contact payload is retained). */
    private static final Map<String, Integer> CACHE_COUNTS =
            Collections.synchronizedMap(new HashMap<String, Integer>());
    private static final Map<String, Long> LAST_QUERY_AT =
            Collections.synchronizedMap(new HashMap<String, Long>());

    private SensitiveDataBridge() {}

    public static Map<String, Object> query(Context context, String kind, Map<?, ?> opts) {
        Map<String, Object> out = new LinkedHashMap<>();
        String normalized = SensitiveDataPolicy.normalizeKind(kind);
        List<String> allowedPackages = loadAllowedPackages(context);
        SensitiveDataPolicy.ValidationResult validation =
                SensitiveDataPolicy.validateQuery(kind, opts, allowedPackages);
        String permissionName = SensitiveDataPolicy.permissionFor(normalized);
        if (!validation.ok) {
            return errorResult(out, normalized, validation.code, validation.reason, validation.message,
                    context, permissionName);
        }
        if (context == null) {
            return errorResult(out, normalized, SensitiveDataPolicy.CODE_INTERNAL, "context_missing",
                    "读取" + SensitiveDataPolicy.labelFor(normalized)
                            + "失败：原生上下文不可用（context_missing）；请重新打开 App 后重试",
                    null, permissionName);
        }
        if (!isEnabled(context, normalized)) {
            return errorResult(out, normalized, SensitiveDataPolicy.CODE_FORBIDDEN, "kind_disabled",
                    "读取" + SensitiveDataPolicy.labelFor(normalized)
                            + "失败：该类型在本机未开启（默认关闭，enabled=false）；"
                            + "请在手机「权限中心 → 敏感数据」打开对应开关并授予权限后重试",
                    context, permissionName);
        }
        if (!Boolean.TRUE.equals(hasPermission(context, normalized))) {
            return errorResult(out, normalized, SensitiveDataPolicy.CODE_DATA_PERMISSION_DENIED,
                    "permission_denied",
                    "读取" + SensitiveDataPolicy.labelFor(normalized) + "失败：未授予 " + permissionName
                            + " 权限（permission_denied）；请在手机权限中心点击「授权」"
                            + "或到系统设置开启该权限后重试",
                    context, permissionName);
        }
        try {
            ProviderResult result;
            if (SensitiveDataPolicy.KIND_SMS.equals(normalized)) {
                result = querySms(context, validation.options, allowedPackages);
            } else if (SensitiveDataPolicy.KIND_CONTACTS.equals(normalized)) {
                result = queryContacts(context, validation.options, allowedPackages);
            } else if (SensitiveDataPolicy.KIND_CALLS.equals(normalized)) {
                result = queryCalls(context, validation.options, allowedPackages);
            } else {
                result = queryCalendar(context, validation.options, allowedPackages);
            }
            CACHE_COUNTS.put(normalized, result.items.size());
            LAST_QUERY_AT.put(normalized, System.currentTimeMillis());
            out.put("ok", true);
            out.put("kind", normalized);
            out.put("label", SensitiveDataPolicy.labelFor(normalized));
            out.put("items", result.items);
            out.put("total", result.total);
            out.put("truncated", result.truncated);
            out.put("limit", validation.options.limit);
            out.put("permission", "granted");
            out.put("permission_granted", true);
            out.put("permission_name", permissionName);
            out.put("enabled", true);
            out.put("local_only", true);
            out.put("generated_at", System.currentTimeMillis());
            return out;
        } catch (SecurityException e) {
            return errorResult(out, normalized, SensitiveDataPolicy.CODE_DATA_PERMISSION_DENIED,
                    "permission_denied",
                    "读取" + SensitiveDataPolicy.labelFor(normalized) + "失败：系统拒绝访问 " + permissionName
                            + "（permission_denied）；请在权限中心重新授权后重试",
                    context, permissionName);
        } catch (Throwable t) {
            return errorResult(out, normalized, SensitiveDataPolicy.CODE_INTERNAL, "provider_failed",
                    "读取" + SensitiveDataPolicy.labelFor(normalized) + "失败："
                            + t.getClass().getSimpleName() + "（" + safeMessage(t) + "）；"
                            + "请确认系统数据服务可用并已授权后重试",
                    context, permissionName);
        }
    }

    public static Map<String, Object> clear(Context context, String kind, Object confirm) {
        Map<String, Object> out = new LinkedHashMap<>();
        SensitiveDataPolicy.ClearValidation validation = SensitiveDataPolicy.validateClear(kind, confirm);
        String normalized = SensitiveDataPolicy.normalizeKind(kind);
        String permissionName = SensitiveDataPolicy.permissionFor(normalized);
        if (!validation.ok) {
            return errorResult(out, normalized, validation.code, validation.reason, validation.message,
                    context, permissionName);
        }
        Integer cachedCount = CACHE_COUNTS.remove(normalized);
        int cached = cachedCount == null ? 0 : cachedCount;
        LAST_QUERY_AT.remove(normalized);
        int files = 0;
        if (context != null) {
            files = deleteLocalCacheDir(context);
        }
        int cleared = files > 0 ? files : cached;
        out.put("ok", true);
        out.put("kind", normalized);
        out.put("label", SensitiveDataPolicy.labelFor(normalized));
        out.put("permission", permissionStatus(context, normalized));
        out.put("permission_granted", Boolean.TRUE.equals(hasPermission(context, normalized)));
        out.put("permission_name", permissionName);
        out.put("enabled", context != null && isEnabled(context, normalized));
        out.put("item_count", 0);
        out.put("cleared_count", cleared);
        out.put("cleared_scope", "app_local_cache");
        out.put("system_data_touched", false);
        out.put("message", "已清除" + SensitiveDataPolicy.labelFor(normalized)
                + "本机缓存：仅清理 App 本地缓存/镜像（" + cleared
                + " 项），未删除系统短信/联系人/通话记录/日历");
        return out;
    }

    public static Map<String, Object> state(Context context, String kind) {
        Map<String, Object> out = new LinkedHashMap<>();
        String normalized = SensitiveDataPolicy.normalizeKind(kind);
        if (!SensitiveDataPolicy.isSupportedKind(normalized)) {
            out.put("ok", false);
            out.put("kind", normalized);
            out.put("code", SensitiveDataPolicy.CODE_DATA_KIND_UNSUPPORTED);
            out.put("message", "读取敏感数据类型状态失败：不支持的数据类型 \"" + (kind == null ? "" : kind)
                    + "\"（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试");
            out.put("permission", "unknown");
            out.put("permission_granted", false);
            out.put("enabled", false);
            return out;
        }
        boolean enabled = context != null && isEnabled(context, normalized);
        boolean granted = Boolean.TRUE.equals(hasPermission(context, normalized));
        String permission = granted ? "granted" : (context == null ? "unknown" : "denied");
        String permissionName = SensitiveDataPolicy.permissionFor(normalized);
        int itemCount = CACHE_COUNTS.containsKey(normalized)
                ? CACHE_COUNTS.get(normalized) : 0;
        String status;
        String message;
        if (!enabled) {
            status = "disabled";
            message = "未开启：" + SensitiveDataPolicy.labelFor(normalized)
                    + "默认关闭，打开开关后才会读取（仅本机处理）";
        } else if (!granted) {
            status = "permission_denied";
            message = "未授权：缺少 " + permissionName
                    + "，请在手机权限中心点击「授权」或到系统设置开启";
        } else {
            status = "ready";
            message = "已开启：可读取" + SensitiveDataPolicy.labelFor(normalized)
                    + "（仅本机处理、不上传云端）";
        }
        out.put("ok", true);
        out.put("kind", normalized);
        out.put("label", SensitiveDataPolicy.labelFor(normalized));
        out.put("permission", permission);
        out.put("permission_granted", granted);
        out.put("permission_name", permissionName);
        out.put("enabled", enabled);
        out.put("default_enabled", false);
        out.put("item_count", itemCount);
        out.put("parse", "ok");
        out.put("status", status);
        out.put("message", message);
        out.put("updated_at", LAST_QUERY_AT.containsKey(normalized)
                ? LAST_QUERY_AT.get(normalized) : 0L);
        return out;
    }

    public static Map<String, Object> stateAll(Context context) {
        Map<String, Object> out = new LinkedHashMap<>();
        Map<String, Object> kinds = new LinkedHashMap<>();
        for (String kind : SensitiveDataPolicy.SUPPORTED_KINDS) {
            kinds.put(kind, state(context, kind));
        }
        out.put("ok", true);
        out.put("kinds", kinds);
        out.put("states", kinds);
        return out;
    }

    public static Map<String, Object> setEnabled(Context context, String kind, boolean enabled) {
        Map<String, Object> out = new LinkedHashMap<>();
        String normalized = SensitiveDataPolicy.normalizeKind(kind);
        if (!SensitiveDataPolicy.isSupportedKind(normalized)) {
            out.put("ok", false);
            out.put("kind", normalized);
            out.put("code", SensitiveDataPolicy.CODE_DATA_KIND_UNSUPPORTED);
            out.put("message", "切换敏感数据开关失败：不支持的数据类型 \"" + (kind == null ? "" : kind)
                    + "\"（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试");
            return out;
        }
        if (context == null) {
            out.put("ok", false);
            out.put("kind", normalized);
            out.put("code", SensitiveDataPolicy.CODE_INTERNAL);
            out.put("message", "切换敏感数据开关失败：原生上下文不可用（context_missing）；请重新打开 App 后重试");
            return out;
        }
        prefs(context).edit().putBoolean(KEY_PREFIX + normalized, enabled).apply();
        Map<String, Object> snapshot = state(context, normalized);
        snapshot.put("ok", true);
        snapshot.put("message", enabled
                ? "已开启" + SensitiveDataPolicy.labelFor(normalized) + "敏感数据查询（仅本机处理、不上传云端）"
                : "已关闭" + SensitiveDataPolicy.labelFor(normalized) + "敏感数据查询：不再读取该类型数据");
        return snapshot;
    }

    public static Map<String, Object> requestPermission(Context context, String kind) {
        Map<String, Object> out = new LinkedHashMap<>();
        String normalized = SensitiveDataPolicy.normalizeKind(kind);
        String permissionName = SensitiveDataPolicy.permissionFor(normalized);
        if (!SensitiveDataPolicy.isSupportedKind(normalized)) {
            out.put("ok", false);
            out.put("kind", normalized);
            out.put("code", SensitiveDataPolicy.CODE_DATA_KIND_UNSUPPORTED);
            out.put("permission", "unknown");
            out.put("message", "请求敏感数据权限失败：不支持的数据类型 \"" + (kind == null ? "" : kind)
                    + "\"（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试");
            return out;
        }
        out.put("kind", normalized);
        out.put("permission_name", permissionName);
        if (Boolean.TRUE.equals(hasPermission(context, normalized))) {
            out.put("ok", true);
            out.put("permission", "granted");
            out.put("permission_granted", true);
            out.put("already_granted", true);
            out.put("requested", false);
            out.put("message", "已拥有 " + permissionName + " 权限，无需重复授权");
            return out;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            out.put("ok", false);
            out.put("permission", "denied");
            out.put("permission_granted", false);
            out.put("code", SensitiveDataPolicy.CODE_DATA_PERMISSION_DENIED);
            out.put("message", "请求敏感数据权限失败：系统版本低于 Android 6.0，无法运行时授权，"
                    + "请确认 AndroidManifest 已声明 " + permissionName + " 后重装应用");
            return out;
        }
        if (context instanceof Activity) {
            out.put("ok", true);
            out.put("permission", "denied");
            out.put("permission_granted", false);
            out.put("requested", true);
            out.put("code", "");
            try {
                ((Activity) context).requestPermissions(
                        new String[]{permissionName}, REQUEST_CODE_SENSITIVE_DATA);
                out.put("message", "已发起 " + permissionName
                        + " 系统权限请求：请在系统弹窗中允许后返回权限中心重试");
            } catch (Throwable t) {
                out.put("ok", false);
                out.put("code", SensitiveDataPolicy.CODE_INTERNAL);
                out.put("requested", false);
                out.put("message", "请求敏感数据权限失败：" + t.getClass().getSimpleName()
                        + "（" + safeMessage(t) + "）；请到系统设置中手动开启 " + permissionName);
            }
            return out;
        }
        out.put("ok", false);
        out.put("permission", "denied");
        out.put("permission_granted", false);
        out.put("requested", false);
        out.put("code", "requires_ui");
        out.put("message", "请求敏感数据权限失败：需要在前台界面发起系统授权弹窗（requires_ui）；"
                + "请在权限中心点击授权或到系统设置手动开启 " + permissionName);
        return out;
    }

    /** Single dispatch entry for channels that forward a method name + args map. */
    public static Map<String, Object> dispatch(Context context, String method, Map<?, ?> args) {
        Map<?, ?> safe = args == null ? Collections.emptyMap() : args;
        String kind = stringArg(safe, "kind");
        String name = method == null ? "" : method.trim();
        if ("sensitiveDataQuery".equals(name)) {
            return query(context, kind, safe);
        }
        if ("sensitiveDataClear".equals(name)) {
            return clear(context, kind, safe.get("confirm"));
        }
        if ("sensitiveDataState".equals(name)) {
            return kind == null || kind.trim().isEmpty() ? stateAll(context) : state(context, kind);
        }
        if ("sensitiveDataSetEnabled".equals(name)) {
            return setEnabled(context, kind, boolArg(safe, "enabled"));
        }
        if ("sensitiveDataRequestPermission".equals(name)) {
            return requestPermission(context, kind);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", false);
        out.put("code", "UNKNOWN_METHOD");
        out.put("message", "敏感数据通道调用失败：未知方法 \"" + name + "\"；请更新 App 后重试");
        return out;
    }

    private static Map<String, Object> errorResult(
            Map<String, Object> out, String kind, String code, String reason, String message,
            Context context, String permissionName) {
        out.put("ok", false);
        out.put("kind", kind);
        out.put("code", code == null ? SensitiveDataPolicy.CODE_INTERNAL : code);
        if (reason != null && !reason.isEmpty()) out.put("reason", reason);
        out.put("message", message == null ? "敏感数据操作失败" : message);
        out.put("permission", context == null ? "unknown" : permissionStatus(context, kind));
        out.put("permission_granted", Boolean.TRUE.equals(hasPermission(context, kind)));
        out.put("permission_name", permissionName == null ? "" : permissionName);
        out.put("items", new ArrayList<Map<String, Object>>());
        out.put("total", 0);
        out.put("truncated", false);
        return out;
    }

    private static final class ProviderResult {
        final List<Map<String, Object>> items;
        final int total;
        final boolean truncated;

        ProviderResult(List<Map<String, Object>> items, int total, boolean truncated) {
            this.items = items;
            this.total = total;
            this.truncated = truncated;
        }
    }

    private static final class Selection {
        String clause = "";
        String[] args = new String[0];

        void and(String part, List<String> args) {
            clause = clause.isEmpty() ? part : "(" + clause + ") AND (" + part + ")";
            this.args = args.toArray(new String[0]);
        }
    }

    private static Selection baseSelection(SensitiveDataPolicy.QueryOptions opts, String dateColumn, String[] searchColumns) {
        List<String> args = new ArrayList<>();
        StringBuilder clause = new StringBuilder();
        if (opts.sinceMs != null && opts.sinceMs > 0L && dateColumn != null) {
            clause.append(dateColumn).append(" >= ?");
            args.add(String.valueOf(opts.sinceMs));
        }
        if (!opts.search.isEmpty() && searchColumns != null && searchColumns.length > 0) {
            if (clause.length() > 0) clause.append(" AND ");
            String like = "%" + opts.search + "%";
            clause.append("(");
            for (int i = 0; i < searchColumns.length; i++) {
                if (i > 0) clause.append(" OR ");
                clause.append(searchColumns[i]).append(" LIKE ?");
                args.add(like);
            }
            clause.append(")");
        }
        Selection selection = new Selection();
        selection.clause = clause.toString();
        selection.args = args.toArray(new String[0]);
        return selection;
    }

    private static boolean packageMatches(List<String> allowed, String pkgFilter, String itemPackage) {
        boolean filterActive = (pkgFilter != null && !pkgFilter.isEmpty())
                || (allowed != null && !allowed.isEmpty());
        if (!filterActive) return true;
        String pkg = itemPackage == null ? "" : itemPackage.trim().toLowerCase(Locale.US);
        if (pkgFilter != null && !pkgFilter.isEmpty()) {
            if (!pkgFilter.trim().toLowerCase(Locale.US).equals(pkg)) return false;
            if (allowed != null && !allowed.isEmpty()) return SensitiveDataPolicy.isPackageAllowed(allowed, pkg);
            return true;
        }
        return pkg.length() > 0 && SensitiveDataPolicy.isPackageAllowed(allowed, pkg);
    }

    private static ProviderResult querySms(Context context, SensitiveDataPolicy.QueryOptions opts, List<String> allowed) {
        ContentResolver resolver = context.getContentResolver();
        String[] projection = new String[]{
                Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY,
                Telephony.Sms.DATE, Telephony.Sms.DATE_SENT, Telephony.Sms.TYPE,
                Telephony.Sms.READ, Telephony.Sms.SUBJECT
        };
        Selection selection = baseSelection(opts,
                Telephony.Sms.DATE,
                new String[]{Telephony.Sms.ADDRESS, Telephony.Sms.BODY});
        Cursor cursor = resolver.query(Telephony.Sms.CONTENT_URI, projection,
                selection.clause.isEmpty() ? null : selection.clause,
                selection.args.length == 0 ? null : selection.args,
                Telephony.Sms.DATE + " DESC");
        if (cursor == null) return new ProviderResult(new ArrayList<Map<String, Object>>(), 0, false);
        try {
            int idIdx = cursor.getColumnIndex(Telephony.Sms._ID);
            int addrIdx = cursor.getColumnIndex(Telephony.Sms.ADDRESS);
            int bodyIdx = cursor.getColumnIndex(Telephony.Sms.BODY);
            int dateIdx = cursor.getColumnIndex(Telephony.Sms.DATE);
            int sentIdx = cursor.getColumnIndex(Telephony.Sms.DATE_SENT);
            int typeIdx = cursor.getColumnIndex(Telephony.Sms.TYPE);
            int readIdx = cursor.getColumnIndex(Telephony.Sms.READ);
            int subjectIdx = cursor.getColumnIndex(Telephony.Sms.SUBJECT);
            int pkgIdx = cursor.getColumnIndex("creator_package");
            boolean filterActive = !opts.packageName.isEmpty() || !allowed.isEmpty();
            List<Map<String, Object>> items = new ArrayList<>();
            int total = 0;
            while (cursor.moveToNext()) {
                String pkg = pkgIdx >= 0 ? safeString(cursor, pkgIdx) : "";
                if (filterActive && !packageMatches(allowed, opts.packageName, pkg)) continue;
                total += 1;
                if (items.size() >= opts.limit) continue;
                String address = safeString(cursor, addrIdx);
                String body = safeString(cursor, bodyIdx);
                SensitiveDataPolicy.Redaction redaction = SensitiveDataPolicy.redactSmsBody(body, address);
                Map<String, Object> item = new LinkedHashMap<>();
                item.put("id", idIdx >= 0 ? cursor.getLong(idIdx) : total);
                item.put("kind", SensitiveDataPolicy.KIND_SMS);
                item.put("address", address);
                item.put("body", redaction.text);
                item.put("date", dateIdx >= 0 ? cursor.getLong(dateIdx) : 0L);
                item.put("date_sent", sentIdx >= 0 ? cursor.getLong(sentIdx) : 0L);
                item.put("type", typeIdx >= 0 ? cursor.getInt(typeIdx) : 0);
                item.put("read", readIdx >= 0 && cursor.getInt(readIdx) != 0);
                item.put("subject", safeString(cursor, subjectIdx));
                item.put("package", pkg);
                item.put("sensitive", redaction.sensitive);
                item.put("redacted", redaction.redacted);
                item.put("redaction_reasons", new ArrayList<>(redaction.reasons));
                items.add(item);
            }
            int totalRows = filterActive ? total : cursor.getCount();
            boolean truncated = totalRows > items.size();
            return new ProviderResult(items, totalRows, truncated);
        } finally {
            cursor.close();
        }
    }

    private static ProviderResult queryContacts(Context context, SensitiveDataPolicy.QueryOptions opts, List<String> allowed) {
        ContentResolver resolver = context.getContentResolver();
        String[] projection = new String[]{
                ContactsContract.CommonDataKinds.Phone._ID,
                ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                ContactsContract.CommonDataKinds.Phone.NUMBER,
                ContactsContract.CommonDataKinds.Phone.TYPE
        };
        Selection selection = baseSelection(opts, null, new String[]{
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                ContactsContract.CommonDataKinds.Phone.NUMBER
        });
        Cursor cursor = resolver.query(ContactsContract.CommonDataKinds.Phone.CONTENT_URI, projection,
                selection.clause.isEmpty() ? null : selection.clause,
                selection.args.length == 0 ? null : selection.args,
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " ASC");
        if (cursor == null) return new ProviderResult(new ArrayList<Map<String, Object>>(), 0, false);
        try {
            int idIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone._ID);
            int contactIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.CONTACT_ID);
            int nameIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME);
            int numberIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER);
            int typeIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.TYPE);
            boolean filterActive = !opts.packageName.isEmpty() || !allowed.isEmpty();
            List<Map<String, Object>> items = new ArrayList<>();
            int total = 0;
            while (cursor.moveToNext()) {
                if (filterActive && !packageMatches(allowed, opts.packageName, "")) continue;
                total += 1;
                if (items.size() >= opts.limit) continue;
                Map<String, Object> item = new LinkedHashMap<>();
                item.put("id", idIdx >= 0 ? cursor.getLong(idIdx) : total);
                item.put("kind", SensitiveDataPolicy.KIND_CONTACTS);
                item.put("contact_id", contactIdx >= 0 ? cursor.getLong(contactIdx) : 0L);
                item.put("display_name", safeString(cursor, nameIdx));
                item.put("number", safeString(cursor, numberIdx));
                item.put("type", typeIdx >= 0 ? cursor.getInt(typeIdx) : 0);
                item.put("package", "");
                item.put("sensitive", false);
                item.put("redacted", false);
                items.add(item);
            }
            int totalRows = filterActive ? total : cursor.getCount();
            return new ProviderResult(items, totalRows, totalRows > items.size());
        } finally {
            cursor.close();
        }
    }

    private static ProviderResult queryCalls(Context context, SensitiveDataPolicy.QueryOptions opts, List<String> allowed) {
        ContentResolver resolver = context.getContentResolver();
        String[] projection = new String[]{
                CallLog.Calls._ID, CallLog.Calls.NUMBER, CallLog.Calls.TYPE,
                CallLog.Calls.DATE, CallLog.Calls.DURATION, CallLog.Calls.CACHED_NAME,
                CallLog.Calls.GEOCODED_LOCATION
        };
        Selection selection = baseSelection(opts,
                CallLog.Calls.DATE,
                new String[]{CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME, CallLog.Calls.GEOCODED_LOCATION});
        Cursor cursor = resolver.query(CallLog.Calls.CONTENT_URI, projection,
                selection.clause.isEmpty() ? null : selection.clause,
                selection.args.length == 0 ? null : selection.args,
                CallLog.Calls.DATE + " DESC");
        if (cursor == null) return new ProviderResult(new ArrayList<Map<String, Object>>(), 0, false);
        try {
            int idIdx = cursor.getColumnIndex(CallLog.Calls._ID);
            int numberIdx = cursor.getColumnIndex(CallLog.Calls.NUMBER);
            int typeIdx = cursor.getColumnIndex(CallLog.Calls.TYPE);
            int dateIdx = cursor.getColumnIndex(CallLog.Calls.DATE);
            int durationIdx = cursor.getColumnIndex(CallLog.Calls.DURATION);
            int nameIdx = cursor.getColumnIndex(CallLog.Calls.CACHED_NAME);
            int locationIdx = cursor.getColumnIndex(CallLog.Calls.GEOCODED_LOCATION);
            boolean filterActive = !opts.packageName.isEmpty() || !allowed.isEmpty();
            List<Map<String, Object>> items = new ArrayList<>();
            int total = 0;
            while (cursor.moveToNext()) {
                if (filterActive && !packageMatches(allowed, opts.packageName, "")) continue;
                total += 1;
                if (items.size() >= opts.limit) continue;
                long durationSeconds = durationIdx >= 0 ? cursor.getLong(durationIdx) : 0L;
                Map<String, Object> item = new LinkedHashMap<>();
                item.put("id", idIdx >= 0 ? cursor.getLong(idIdx) : total);
                item.put("kind", SensitiveDataPolicy.KIND_CALLS);
                item.put("number", safeString(cursor, numberIdx));
                item.put("type", typeIdx >= 0 ? cursor.getInt(typeIdx) : 0);
                item.put("date", dateIdx >= 0 ? cursor.getLong(dateIdx) : 0L);
                item.put("duration", durationSeconds);
                item.put("duration_ms", durationSeconds * 1000L);
                item.put("cached_name", safeString(cursor, nameIdx));
                item.put("location", safeString(cursor, locationIdx));
                item.put("package", "");
                item.put("sensitive", false);
                item.put("redacted", false);
                items.add(item);
            }
            int totalRows = filterActive ? total : cursor.getCount();
            return new ProviderResult(items, totalRows, totalRows > items.size());
        } finally {
            cursor.close();
        }
    }

    private static ProviderResult queryCalendar(Context context, SensitiveDataPolicy.QueryOptions opts, List<String> allowed) {
        ContentResolver resolver = context.getContentResolver();
        Map<Long, String> calendarNames = loadCalendarNames(resolver);
        String[] projection = new String[]{
                CalendarContract.Events._ID, CalendarContract.Events.CALENDAR_ID,
                CalendarContract.Events.TITLE, CalendarContract.Events.DESCRIPTION,
                CalendarContract.Events.DTSTART, CalendarContract.Events.DTEND,
                CalendarContract.Events.EVENT_LOCATION, CalendarContract.Events.ALL_DAY
        };
        Selection selection = baseSelection(opts,
                CalendarContract.Events.DTSTART,
                new String[]{CalendarContract.Events.TITLE, CalendarContract.Events.DESCRIPTION,
                        CalendarContract.Events.EVENT_LOCATION});
        Cursor cursor = resolver.query(CalendarContract.Events.CONTENT_URI, projection,
                selection.clause.isEmpty() ? null : selection.clause,
                selection.args.length == 0 ? null : selection.args,
                CalendarContract.Events.DTSTART + " DESC");
        if (cursor == null) return new ProviderResult(new ArrayList<Map<String, Object>>(), 0, false);
        try {
            int idIdx = cursor.getColumnIndex(CalendarContract.Events._ID);
            int calIdx = cursor.getColumnIndex(CalendarContract.Events.CALENDAR_ID);
            int titleIdx = cursor.getColumnIndex(CalendarContract.Events.TITLE);
            int descIdx = cursor.getColumnIndex(CalendarContract.Events.DESCRIPTION);
            int startIdx = cursor.getColumnIndex(CalendarContract.Events.DTSTART);
            int endIdx = cursor.getColumnIndex(CalendarContract.Events.DTEND);
            int locIdx = cursor.getColumnIndex(CalendarContract.Events.EVENT_LOCATION);
            int allDayIdx = cursor.getColumnIndex(CalendarContract.Events.ALL_DAY);
            boolean filterActive = !opts.packageName.isEmpty() || !allowed.isEmpty();
            List<Map<String, Object>> items = new ArrayList<>();
            int total = 0;
            while (cursor.moveToNext()) {
                if (filterActive && !packageMatches(allowed, opts.packageName, "")) continue;
                total += 1;
                if (items.size() >= opts.limit) continue;
                long calendarId = calIdx >= 0 ? cursor.getLong(calIdx) : 0L;
                String title = safeString(cursor, titleIdx);
                String description = safeString(cursor, descIdx);
                String location = safeString(cursor, locIdx);
                SensitiveDataPolicy.Redaction descRedaction =
                        SensitiveDataPolicy.redactText(description, "");
                SensitiveDataPolicy.Redaction titleRedaction = SensitiveDataPolicy.redactText(title, "");
                SensitiveDataPolicy.Redaction locationRedaction = SensitiveDataPolicy.redactText(location, "");
                boolean sensitive = descRedaction.sensitive || titleRedaction.sensitive || locationRedaction.sensitive;
                Map<String, Object> item = new LinkedHashMap<>();
                item.put("id", idIdx >= 0 ? cursor.getLong(idIdx) : total);
                item.put("kind", SensitiveDataPolicy.KIND_CALENDAR);
                item.put("calendar_id", calendarId);
                item.put("calendar_name", calendarNames.containsKey(calendarId)
                        ? calendarNames.get(calendarId) : "");
                item.put("title", title);
                item.put("description", descRedaction.text);
                item.put("dtstart", startIdx >= 0 ? cursor.getLong(startIdx) : 0L);
                item.put("dtend", endIdx >= 0 ? cursor.getLong(endIdx) : 0L);
                item.put("location", location);
                item.put("all_day", allDayIdx >= 0 && cursor.getInt(allDayIdx) != 0);
                item.put("package", "");
                item.put("sensitive", sensitive);
                item.put("redacted", descRedaction.redacted);
                item.put("redaction_reasons", new ArrayList<>(descRedaction.reasons));
                items.add(item);
            }
            int totalRows = filterActive ? total : cursor.getCount();
            return new ProviderResult(items, totalRows, totalRows > items.size());
        } finally {
            cursor.close();
        }
    }

    private static Map<Long, String> loadCalendarNames(ContentResolver resolver) {
        Map<Long, String> names = new HashMap<>();
        Cursor cursor = null;
        try {
            cursor = resolver.query(CalendarContract.Calendars.CONTENT_URI,
                    new String[]{
                            CalendarContract.Calendars._ID,
                            CalendarContract.Calendars.CALENDAR_DISPLAY_NAME
                    }, null, null, null);
            if (cursor == null) return names;
            int idIdx = cursor.getColumnIndex(CalendarContract.Calendars._ID);
            int nameIdx = cursor.getColumnIndex(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME);
            while (cursor.moveToNext()) {
                if (idIdx >= 0 && nameIdx >= 0) {
                    names.put(cursor.getLong(idIdx), safeString(cursor, nameIdx));
                }
            }
        } catch (Throwable ignored) {
            // Calendar name enrichment is best-effort; Events rows remain usable.
        } finally {
            if (cursor != null) cursor.close();
        }
        return names;
    }

    private static void deleteRecursively(File target, int[] count) {
        if (target == null || !target.exists()) return;
        if (target.isDirectory()) {
            File[] children = target.listFiles();
            if (children != null) {
                for (File child : children) deleteRecursively(child, count);
            }
        } else if (target.delete()) {
            count[0] += 1;
        }
    }

    private static int deleteLocalCacheDir(Context context) {
        try {
            File dir = new File(context.getCacheDir(), CACHE_DIR_NAME);
            int[] deleted = new int[]{0};
            deleteRecursively(dir, deleted);
            return deleted[0];
        } catch (Throwable ignored) {
            return 0;
        }
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static boolean isEnabled(Context context, String kind) {
        if (context == null || !SensitiveDataPolicy.isSupportedKind(kind)) return false;
        return prefs(context).getBoolean(
                KEY_PREFIX + SensitiveDataPolicy.normalizeKind(kind),
                SensitiveDataPolicy.defaultEnabledFor(kind));
    }

    private static List<String> loadAllowedPackages(Context context) {
        if (context == null) return Collections.emptyList();
        String raw = prefs(context).getString(KEY_ALLOWED_PACKAGES, "");
        if (raw == null || raw.trim().isEmpty()) return Collections.emptyList();
        List<String> out = new ArrayList<>();
        for (String part : raw.split(",")) {
            String trimmed = part.trim();
            if (!trimmed.isEmpty()) out.add(trimmed);
        }
        return out;
    }

    private static Boolean hasPermission(Context context, String kind) {
        String permission = SensitiveDataPolicy.permissionFor(kind);
        if (context == null || permission.isEmpty()) return null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                return context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
            }
            return context.getPackageManager().checkPermission(permission, context.getPackageName())
                    == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static String permissionStatus(Context context, String kind) {
        Boolean granted = hasPermission(context, kind);
        if (granted == null) return "unknown";
        return granted ? "granted" : "denied";
    }

    private static String safeString(Cursor cursor, int index) {
        if (index < 0 || cursor.isNull(index)) return "";
        String value = cursor.getString(index);
        return value == null ? "" : value;
    }

    private static String safeMessage(Throwable t) {
        String message = t == null ? "" : t.getMessage();
        return message == null || message.trim().isEmpty() ? t == null ? "" : t.getClass().getSimpleName() : message;
    }

    private static String stringArg(Map<?, ?> args, String key) {
        if (args == null) return "";
        Object value = args.get(key);
        return value == null ? "" : String.valueOf(value);
    }

    private static boolean boolArg(Map<?, ?> args, String key) {
        if (args == null) return false;
        Object value = args.get(key);
        if (value instanceof Boolean) return (Boolean) value;
        if (value instanceof Number) return ((Number) value).intValue() != 0;
        if (value instanceof CharSequence) {
            String text = value.toString().trim().toLowerCase(Locale.US);
            return "true".equals(text) || "1".equals(text);
        }
        return false;
    }
}
