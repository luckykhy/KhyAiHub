package com.khyos.khy_os_client.mgmt;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Action engine for the android_shell_control tool.
 *
 * Pure Java: the only privileges are the injected ShellExecutor (uid 2000),
 * DeviceOwnerBridge (DPM in this app process), SettingsJournal and
 * LocalFileReader. That split is what makes the install command sequences,
 * conflict handling and restore logic testable without a phone.
 *
 * Two hard rules are enforced here, not in comments:
 *   1. shell 2000 is the sole privileged executor. There is no Shizuku fallback
 *      and no app-uid fallback for pm/settings/appops/dpm: a missing sidecar is
 *      error_code=needs_shell + degraded_from=shell_2000.
 *   2. User restrictions require Device Owner. Without it the response is
 *      device_owner_required; a settings toggle is never presented as the same
 *      capability.
 */
public final class ShellControlEngine {

    public static final String TOOL_NAME = "android_shell_control";

    static final String DEGRADED_SHELL = "shell_2000";
    static final String DEGRADED_OWNER = "device_owner";
    static final String DEGRADED_SESSION = "pm_install_session";

    private static final int STDOUT_CAP = 4000;
    private static final int STDERR_CAP = 4000;
    private static final int CHUNK_BYTES = 1024 * 1024;
    private static final int MAX_SPLITS = 32;

    private static final Pattern SESSION_ID = Pattern.compile("\\[(\\d+)\\]");
    private static final Pattern SESSION_ID_FALLBACK = Pattern.compile(
            "(?i)session\\s*(?:id)?\\s*[:=]?\\s*(\\d+)");

    private static final String[] ACTIONS = {
            "probe_capabilities", "install_apk", "install_split", "uninstall_package",
            "get_setting", "set_setting", "set_appop", "restore_changes",
            "revoke_permission", "grant_permission", "set_package_state",
            "activate_device_owner", "set_user_restriction", "list_user_restrictions"
    };

    private final ShellExecutor shell;
    private final DeviceOwnerBridge owner;
    private final SettingsJournal journal;
    private final LocalFileReader files;
    private final String probeToken;

    public ShellControlEngine(ShellExecutor shell, DeviceOwnerBridge owner,
                              SettingsJournal journal, LocalFileReader files,
                              String probeToken) {
        this.shell = shell;
        this.owner = owner;
        this.journal = journal;
        this.files = files;
        this.probeToken = probeToken == null || probeToken.isEmpty()
                ? String.valueOf(System.nanoTime()) : probeToken;
    }

    public JSONObject run(String action, JSONObject args) {
        JSONObject a = args == null ? new JSONObject() : args;
        String act = action == null ? "" : action.trim();
        JSONObject r = envelope(act);
        try {
            route(act, a, r);
        } catch (Throwable t) {
            fail(r, "internal_error", "执行异常：" + describe(t), "");
        }
        attachSnapshot(r);
        return r;
    }

    /** Every branch mutates r in place; run() attaches the snapshot exactly once. */
    private void route(String act, JSONObject a, JSONObject r) {
        if ("probe_capabilities".equals(act)) { probeCapabilities(r); return; }
        if ("install_apk".equals(act)) { installApk(r, a); return; }
        if ("install_split".equals(act)) { installSplit(r, a); return; }
        if ("uninstall_package".equals(act)) { uninstallPackage(r, a); return; }
        if ("get_setting".equals(act)) { getSetting(r, a); return; }
        if ("set_setting".equals(act)) { setSetting(r, a); return; }
        if ("set_appop".equals(act)) { setAppop(r, a); return; }
        if ("restore_changes".equals(act)) { restoreChanges(r, a); return; }
        if ("revoke_permission".equals(act)) { permission(r, a, false); return; }
        if ("grant_permission".equals(act)) { permission(r, a, true); return; }
        if ("set_package_state".equals(act)) { setPackageState(r, a); return; }
        if ("activate_device_owner".equals(act)) { activateDeviceOwner(r, a); return; }
        if ("set_user_restriction".equals(act)) { setUserRestriction(r, a); return; }
        if ("list_user_restrictions".equals(act)) { listUserRestrictions(r); return; }
        fail(r, "invalid_action",
                "未知 action「" + act + "」；可用：" + joinActions(),
                "");
    }

    // ── probe ──────────────────────────────────────────────────────────────

    private JSONObject probeCapabilities(JSONObject r) {
        JSONObject snap = CapabilityProbe.probe(shell, owner, probeToken);
        put(r, "capabilities_snapshot", snap);
        put(r, "mode", snap.optString("mode"));
        put(r, "ok", true);
        put(r, "message", "能力探测完成：当前模式 " + snap.optString("mode") + "。");
        return r;
    }

    // ── install / uninstall ────────────────────────────────────────────────

    private JSONObject installApk(JSONObject r, JSONObject a) {
        String path = a.optString("path", "").trim();
        if (path.isEmpty()) {
            fail(r, "invalid_arguments", "缺少参数「path」（本地 .apk 绝对路径）。", "");
            return r;
        }
        if (!ShellText.isValidApkPath(path)) {
            fail(r, "invalid_path", "APK 路径不合法：必须是绝对路径、以 .apk 结尾且不能包含 ..。", "");
            return r;
        }
        boolean replace = a.optBoolean("replace", true);
        boolean downgrade = a.optBoolean("downgrade", true);
        int timeout = clampTimeout(a.optInt("timeout", 120), 15, 120);
        String staged = "/data/local/tmp/khy-install-" + probeToken + "-"
                + UUID.randomUUID().toString() + ".apk";

        Stage stage = stageApk(path, staged, Math.min(timeout, 100));
        if (!stage.ok) {
            applyStd(r, stage.last);
            fail(r, stage.code, stage.message, degradedForShellCode(stage.code));
            put(r, "path", path);
            return r;
        }
        put(r, "path", path);
        put(r, "staged_path", staged);
        put(r, "staging", stage.via);
        put(r, "apk_bytes", stage.size);
        put(r, "replace", replace);
        put(r, "downgrade", downgrade);

        String cmd = "pm install"
                + (replace ? " -r" : "")
                + (downgrade ? " -d" : "")
                + " " + ShellText.quote(staged);
        ShellExecutor.Result res = shell.exec(cmd, timeout);
        boolean cleaned = cleanup(staged);
        applyStd(r, res);
        put(r, "staged_cleaned", cleaned);
        if (!res.reachedShell()) {
            fail(r, res.errorCode.isEmpty() ? "needs_shell" : res.errorCode,
                    res.error.isEmpty() ? "shell 2000 不可用" : res.error, DEGRADED_SHELL);
            return r;
        }
        if (res.timedOut) {
            fail(r, "install_timeout",
                    "安装超时（" + timeout + "s）：pm 可能仍在后台完成，请稍后检查目标包是否已安装。",
                    DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict v =
                PmResultParser.parseInstall(res.stdout, res.stderr, res.exitCode);
        if (v.ok) {
            ok(r, "已通过 shell 2000 静默安装：" + path + "（暂存文件已清理）。");
        } else {
            fail(r, v.errorCode, v.message, "");
            put(r, "pm_code", v.rawCode);
        }
        return r;
    }

    private JSONObject installSplit(JSONObject r, JSONObject a) {
        List<String> paths = new ArrayList<>();
        JSONArray arr = a.optJSONArray("paths");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                Object v = arr.opt(i);
                if (!(v instanceof String)) {
                    fail(r, "invalid_arguments", "参数「paths」必须是字符串数组。", "");
                    return r;
                }
                paths.add(((String) v).trim());
            }
        } else if (a.has("path")) {
            paths.add(a.optString("path", "").trim());
        }
        if (paths.isEmpty()) {
            fail(r, "invalid_arguments",
                    "缺少参数「paths」（split APK 的绝对路径数组，至少 1 个）。", "");
            return r;
        }
        if (paths.size() > MAX_SPLITS) {
            fail(r, "too_many_splits",
                    "一次最多安装 " + MAX_SPLITS + " 个 split APK，当前 " + paths.size() + " 个。", "");
            return r;
        }
        for (String p : paths) {
            if (!ShellText.isValidApkPath(p)) {
                fail(r, "invalid_path",
                        "split APK 路径不合法（需绝对路径、.apk 结尾、无 ..）：" + p, "");
                return r;
            }
        }
        boolean replace = a.optBoolean("replace", true);
        boolean downgrade = a.optBoolean("downgrade", true);
        int timeout = clampTimeout(a.optInt("timeout", 120), 15, 120);

        String batch = "khy-split-" + probeToken + "-" + UUID.randomUUID().toString();
        List<SplitEntry> entries = new ArrayList<>();
        List<String> stagedAll = new ArrayList<>();
        Set<String> usedNames = new HashSet<>();
        for (int i = 0; i < paths.size(); i++) {
            String src = paths.get(i);
            String staged = "/data/local/tmp/" + batch + "-" + i + ".apk";
            stagedAll.add(staged);
            Stage st = stageApk(src, staged, Math.min(timeout, 100));
            if (!st.ok) {
                cleanupAll(stagedAll);
                applyStd(r, st.last);
                fail(r, st.code, st.message, degradedForShellCode(st.code));
                put(r, "failed_path", src);
                return r;
            }
            String name = ShellText.splitNameFromPath(src);
            if (name.isEmpty()) {
                name = "split-" + i + ".apk";
            }
            if (!usedNames.add(name)) {
                name = i + "-" + name;
                usedNames.add(name);
            }
            entries.add(new SplitEntry(src, staged, name, st.size));
        }

        String createFlags = (replace ? " -r" : "") + (downgrade ? " -d" : "");
        String createCmd = "pm install-create" + createFlags;
        ShellExecutor.Result create = shell.exec(createCmd, 30);
        String createText = combine(create.stdout, create.stderr);
        if (create.reachedShell() && create.exitCode != 0 && !create.timedOut
                && !createFlags.isEmpty()
                && (createText.toLowerCase(Locale.ROOT).contains("unknown option")
                || createText.toLowerCase(Locale.ROOT).contains("usage"))) {
            createCmd = "pm install-create";
            create = shell.exec(createCmd, 30);
            createText = combine(create.stdout, create.stderr);
            put(r, "create_retried_without_flags", true);
        }
        if (!create.reachedShell()) {
            cleanupAll(stagedAll);
            applyStd(r, create);
            fail(r, create.errorCode.isEmpty() ? "needs_shell" : create.errorCode,
                    create.error.isEmpty() ? "shell 2000 不可用" : create.error, DEGRADED_SHELL);
            return r;
        }
        boolean createOk = !create.timedOut && create.exitCode == 0
                && PmResultParser.shellFailure(create.exitCode, create.stdout, create.stderr,
                "install_create_failed", "pm install-create") == null;
        String createLower = createText.toLowerCase(Locale.ROOT);
        if (!createOk) {
            cleanupAll(stagedAll);
            applyStd(r, create);
            if (create.timedOut) {
                fail(r, "install_create_timeout", "pm install-create 超时。", DEGRADED_SHELL);
            } else if (createLower.contains("unknown command")
                    || createLower.contains("unknown option")
                    || createLower.contains("not found")
                    || createLower.contains("does not exist")) {
                fail(r, "install_session_unsupported",
                        "当前设备的 pm 不支持 install-create/install-write/install-commit 会话模式；"
                                + "多 APK 安装不可用，请改用 install_apk 单包安装。",
                        DEGRADED_SESSION);
            } else {
                PmResultParser.Verdict v = PmResultParser.parsePmAction(
                        create.stdout, create.stderr, create.exitCode);
                fail(r, v.errorCode, v.message, DEGRADED_SESSION);
            }
            return r;
        }
        int sessionId = parseSessionId(createText);
        if (sessionId < 0) {
            cleanupAll(stagedAll);
            applyStd(r, create);
            fail(r, "session_id_unparsed",
                    "pm install-create 输出里找不到 session id：" + ShellText.clip(createText.trim(), 200),
                    DEGRADED_SESSION);
            return r;
        }
        put(r, "session_id", sessionId);
        put(r, "split_count", entries.size());

        JSONArray splits = new JSONArray();
        for (SplitEntry e : entries) {
            JSONObject s = new JSONObject();
            put(s, "path", e.sourcePath);
            put(s, "name", e.splitName);
            put(s, "bytes", e.size);
            splits.put(s);
        }
        put(r, "splits", splits);

        JSONArray writes = new JSONArray();
        ShellExecutor.Result lastWrite = null;
        String failCode = "";
        String failMsg = "";
        for (SplitEntry e : entries) {
            String cmd = "pm install-write -S " + e.size + " " + sessionId
                    + " " + ShellText.quote(e.splitName) + " - < " + ShellText.quote(e.staged);
            ShellExecutor.Result w = shell.exec(cmd, timeout);
            lastWrite = w;
            JSONObject wr = new JSONObject();
            put(wr, "name", e.splitName);
            put(wr, "bytes", e.size);
            if (!w.reachedShell()) {
                put(wr, "ok", false);
                writes.put(wr);
                failCode = w.errorCode.isEmpty() ? "needs_shell" : w.errorCode;
                failMsg = w.error.isEmpty() ? "shell 2000 不可用" : w.error;
                break;
            }
            PmResultParser.Verdict wv = w.timedOut ? null
                    : PmResultParser.parseInstall(w.stdout, w.stderr, w.exitCode);
            boolean writeOk = wv != null && wv.ok;
            put(wr, "ok", writeOk);
            writes.put(wr);
            if (!writeOk) {
                failCode = w.timedOut ? "install_write_timeout"
                        : (wv == null ? "install_write_failed" : wv.errorCode);
                failMsg = w.timedOut
                        ? "pm install-write 超时（split " + e.splitName + "）"
                        : (wv == null ? "pm install-write 失败（split " + e.splitName + "）" : wv.message);
                break;
            }
        }
        put(r, "writes", writes);

        if (!failCode.isEmpty()) {
            boolean abandoned = abandonSession(sessionId);
            put(r, "session_abandoned", abandoned);
            put(r, "staged_cleaned", cleanupAll(stagedAll));
            applyStd(r, lastWrite);
            fail(r, failCode, failMsg, degradedForShellCode(failCode));
            return r;
        }

        ShellExecutor.Result commit = shell.exec("pm install-commit " + sessionId, timeout);
        boolean cleaned = cleanupAll(stagedAll);
        put(r, "staged_cleaned", cleaned);
        applyStd(r, commit);
        if (!commit.reachedShell()) {
            put(r, "session_abandoned", abandonSession(sessionId));
            fail(r, commit.errorCode.isEmpty() ? "needs_shell" : commit.errorCode,
                    commit.error.isEmpty() ? "shell 2000 不可用" : commit.error, DEGRADED_SHELL);
            return r;
        }
        if (commit.timedOut) {
            put(r, "session_abandoned", abandonSession(sessionId));
            fail(r, "install_commit_timeout",
                    "pm install-commit 超时（" + timeout + "s）：安装可能仍在后台提交，请稍后检查包是否已安装。",
                    DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict commitVerdict =
                PmResultParser.parseInstall(commit.stdout, commit.stderr, commit.exitCode);
        if (commitVerdict.ok) {
            ok(r, "多 APK 静默安装成功（session " + sessionId + "，"
                    + entries.size() + " 个 split）。");
        } else {
            fail(r, commitVerdict.errorCode, commitVerdict.message, "");
            put(r, "pm_code", commitVerdict.rawCode);
        }
        return r;
    }

    private JSONObject uninstallPackage(JSONObject r, JSONObject a) {
        String pkg = a.optString("package", "").trim();
        if (!ShellText.isSafePackage(pkg)) {
            fail(r, "invalid_arguments",
                    "参数「package」缺失或不是合法 Android 包名。", "");
            return r;
        }
        UserTarget user = parseUser(a);
        if (user.errorCode != null) {
            fail(r, "invalid_arguments", user.errorCode, "");
            return r;
        }
        boolean keep = a.optBoolean("keep_data", false);

        // ── 卸载前置三探（task 8 要求） ──
        // 1) FLAG_SYSTEM：系统应用不能卸载
        // 2) 是否为设备管理员或 Device Owner
        // 3) 进程是否在前台
        try {
            android.content.pm.PackageManager pm = com.khyos.khy_os_client.bridge.Tools.ctxRef().getPackageManager();
            android.content.pm.PackageInfo pi = pm.getPackageInfo(pkg, 0);
            boolean isSystem = (pi.applicationInfo != null)
                    && ((pi.applicationInfo.flags & android.content.pm.ApplicationInfo.FLAG_SYSTEM) != 0);
            put(r, "system_app", isSystem);

            // 设备管理员/Device Owner 检查
            boolean activeAdmin = false;
            try {
                android.app.admin.DevicePolicyManager dpm =
                        (android.app.admin.DevicePolicyManager) com.khyos.khy_os_client.bridge.Tools.ctxRef()
                                .getSystemService(android.content.Context.DEVICE_POLICY_SERVICE);
                if (dpm != null) {
                    // Device Owner
                    try { if (dpm.isDeviceOwnerApp(pkg)) activeAdmin = true; } catch (Throwable t) { }
                    try { if (dpm.isDeviceOwnerApp(pkg)) activeAdmin = true; } catch (Throwable t) { }
                    // Active admin
                    java.util.List<android.content.ComponentName> admins = dpm.getActiveAdmins();
                    if (admins != null) {
                        for (android.content.ComponentName cn : admins) {
                            if (cn != null && cn.getPackageName().equals(pkg)) {
                                activeAdmin = true;
                                break;
                            }
                        }
                    }
                }
            } catch (Throwable t) {
                activeAdmin = false;
            }
            put(r, "active_admin", activeAdmin);

            // 前台进程检查
            boolean foreground = false;
            try {
                android.app.ActivityManager am =
                        (android.app.ActivityManager) com.khyos.khy_os_client.bridge.Tools.ctxRef()
                                .getSystemService(android.content.Context.ACTIVITY_SERVICE);
                if (am != null) {
                    java.util.List<android.app.ActivityManager.RunningAppProcessInfo> procs =
                            am.getRunningAppProcesses();
                    if (procs != null) {
                        for (android.app.ActivityManager.RunningAppProcessInfo p : procs) {
                            if (p != null && p.processName != null && p.processName.equals(pkg)) {
                                if (p.importance <= android.app.ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) {
                                    foreground = true;
                                }
                                break;
                            }
                        }
                    }
                }
            } catch (Throwable t) {
                foreground = false;
            }
            put(r, "foreground", foreground);

            if (isSystem) {
                fail(r, "system_app", "目标是系统应用，不能卸载：" + pkg, "");
                return r;
            }
            if (activeAdmin) {
                fail(r, "active_admin", "目标是设备管理员/Device Owner，卸载前请先停用管理员：" + pkg, "");
                return r;
            }
        } catch (Throwable t) {
            // 包不存在等情况——继续执行，pm uninstall 会报错
        }

        String cmd = "pm uninstall" + user.flag + (keep ? " -k" : "") + " " + ShellText.quote(pkg);
        ShellExecutor.Result res = shell.exec(cmd, 120);
        applyStd(r, res);
        put(r, "package", pkg);
        put(r, "keep_data", keep);
        put(r, "user", user.user);
        if (!res.reachedShell()) {
            fail(r, res.errorCode.isEmpty() ? "needs_shell" : res.errorCode,
                    res.error.isEmpty() ? "shell 2000 不可用" : res.error, DEGRADED_SHELL);
            return r;
        }
        if (res.timedOut) {
            fail(r, "uninstall_timeout", "卸载超时，请检查目标包状态后重试。", DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict v = PmResultParser.parseUninstall(res.stdout, res.stderr, res.exitCode);
        if (v.ok) {
            ok(r, "已卸载 " + pkg + (keep ? "（保留数据）" : "，应用数据已一并清除") + "。");
        } else {
            fail(r, v.errorCode, v.message, "");
            put(r, "pm_code", v.rawCode);
        }
        return r;
    }

    // ── settings / appops ─────────────────────────────────────────────────

    private JSONObject getSetting(JSONObject r, JSONObject a) {
        String ns = a.optString("namespace", "").trim().toLowerCase(Locale.ROOT);
        String key = a.optString("key", "").trim();
        if (!ShellText.isSafeNamespace(ns)) {
            fail(r, "invalid_arguments", "参数「namespace」只能是 system / secure / global。", "");
            return r;
        }
        if (!ShellText.isSafeSettingKey(key)) {
            fail(r, "invalid_arguments", "参数「key」缺失或含非法字符。", "");
            return r;
        }
        ShellExecutor.Result res = shell.exec(
                "settings get " + ns + " " + ShellText.quote(key), 10);
        applyStd(r, res);
        put(r, "namespace", ns);
        put(r, "key", key);
        if (!res.reachedShell()) {
            fail(r, res.errorCode.isEmpty() ? "needs_shell" : res.errorCode,
                    res.error.isEmpty() ? "shell 2000 不可用" : res.error, DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict v = PmResultParser.shellFailure(
                res.exitCode, res.stdout, res.stderr, "setting_get_failed", "settings get");
        if (v != null) {
            fail(r, "setting_get_failed", v.message, "");
            return r;
        }
        String value = res.stdout.trim();
        put(r, "value", value);
        put(r, "exists", !"null".equals(value));
        ok(r, "已读取 " + ns + "/" + key + "。");
        return r;
    }

    private JSONObject setSetting(JSONObject r, JSONObject a) {
        String ns = a.optString("namespace", "").trim().toLowerCase(Locale.ROOT);
        String key = a.optString("key", "").trim();
        if (!ShellText.isSafeNamespace(ns)) {
            fail(r, "invalid_arguments", "参数「namespace」只能是 system / secure / global。", "");
            return r;
        }
        if (!ShellText.isSafeSettingKey(key)) {
            fail(r, "invalid_arguments", "参数「key」缺失或含非法字符。", "");
            return r;
        }
        if (!a.has("value")) {
            fail(r, "invalid_arguments", "缺少参数「value」。", "");
            return r;
        }
        String value = a.optString("value", "");
        if (!ShellText.isSafeSettingValue(value)) {
            fail(r, "invalid_value", "参数「value」过长（上限 4096）或包含换行/空字节。", "");
            return r;
        }
        put(r, "namespace", ns);
        put(r, "key", key);
        put(r, "value", value);

        ShellExecutor.Result get = shell.exec(
                "settings get " + ns + " " + ShellText.quote(key), 10);
        if (!get.reachedShell()) {
            applyStd(r, get);
            fail(r, get.errorCode.isEmpty() ? "needs_shell" : get.errorCode,
                    get.error.isEmpty() ? "shell 2000 不可用" : get.error, DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict getV = PmResultParser.shellFailure(
                get.exitCode, get.stdout, get.stderr, "setting_read_failed", "读取原设置值");
        if (getV != null) {
            applyStd(r, get);
            String code = ("selinux_denied".equals(getV.errorCode)
                    || "permission_denied".equals(getV.errorCode))
                    ? getV.errorCode : "setting_read_failed";
            fail(r, code, "记录原值失败，未执行修改：" + getV.message, "");
            return r;
        }
        String previous = get.stdout.trim();
        if (previous.isEmpty()) {
            previous = "null";
        }
        boolean existed = !"null".equals(previous);
        boolean added;
        try {
            added = journal.recordSetting(ns, key, previous);
        } catch (Throwable t) {
            applyStd(r, get);
            fail(r, "journal_write_failed", "记录原值失败，未执行修改：" + describe(t), "");
            return r;
        }
        ShellExecutor.Result put = shell.exec(
                "settings put " + ns + " " + ShellText.quote(key) + " " + ShellText.quote(value), 15);
        applyStd(r, put);
        PmResultParser.Verdict putV = PmResultParser.shellFailure(
                put.exitCode, put.stdout, put.stderr, "setting_put_failed", "settings put");
        if (!put.reachedShell()) {
            if (added) journal.removeSetting(ns, key);
            fail(r, put.errorCode.isEmpty() ? "needs_shell" : put.errorCode,
                    put.error.isEmpty() ? "shell 2000 不可用" : put.error, DEGRADED_SHELL);
            return r;
        }
        if (put.timedOut || putV != null) {
            if (added) journal.removeSetting(ns, key);
            if (put.timedOut) {
                fail(r, "setting_put_timeout", "settings put 超时。", DEGRADED_SHELL);
            } else {
                fail(r, putV.errorCode, putV.message, "");
            }
            return r;
        }
        put(r, "previous", previous);
        put(r, "previous_existed", existed);
        ShellExecutor.Result verify = shell.exec(
                "settings get " + ns + " " + ShellText.quote(key), 10);
        String readback = verify.reachedShell() && verify.exitCode == 0 ? verify.stdout.trim() : "";
        put(r, "readback", readback);
        put(r, "verified", value.equals(readback));
        ok(r, "已修改 " + ns + "/" + key + "，原值已记录到 journal，可用 restore_changes 还原。");
        return r;
    }

    private JSONObject setAppop(JSONObject r, JSONObject a) {
        String pkg = a.optString("package", "").trim();
        String op = a.optString("op", "").trim();
        String mode = a.optString("mode", "").trim().toLowerCase(Locale.ROOT);
        if (!ShellText.isSafePackage(pkg)) {
            fail(r, "invalid_arguments", "参数「package」缺失或不是合法包名。", "");
            return r;
        }
        if (!ShellText.isSafeToken(op)) {
            fail(r, "invalid_arguments", "参数「op」缺失或含非法字符。", "");
            return r;
        }
        if (!isValidAppopMode(mode)) {
            fail(r, "invalid_arguments", "参数「mode」只能是 allow / ignore / deny / default / foreground。", "");
            return r;
        }
        put(r, "package", pkg);
        put(r, "op", op);
        put(r, "mode", mode);

        ShellExecutor.Result get = shell.exec(
                "appops get " + ShellText.quote(pkg) + " " + ShellText.quote(op), 10);
        if (!get.reachedShell()) {
            applyStd(r, get);
            fail(r, get.errorCode.isEmpty() ? "needs_shell" : get.errorCode,
                    get.error.isEmpty() ? "shell 2000 不可用" : get.error, DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict getV = PmResultParser.shellFailure(
                get.exitCode, get.stdout, get.stderr, "appop_read_failed", "appops get");
        if (getV != null) {
            applyStd(r, get);
            String code = ("selinux_denied".equals(getV.errorCode)
                    || "permission_denied".equals(getV.errorCode))
                    ? getV.errorCode : "appop_read_failed";
            fail(r, code, "读取原 appop 状态失败，未执行修改：" + getV.message, "");
            return r;
        }
        String previousRaw = combine(get.stdout, get.stderr).trim();
        String previousMode = CapabilityProbe.parseAppopsMode(previousRaw, op);
        boolean added;
        try {
            added = journal.recordAppop(pkg, op, previousMode, previousRaw);
        } catch (Throwable t) {
            applyStd(r, get);
            fail(r, "journal_write_failed", "记录原 appop 失败，未执行修改：" + describe(t), "");
            return r;
        }
        ShellExecutor.Result set = shell.exec(
                "appops set " + ShellText.quote(pkg) + " " + ShellText.quote(op) + " " + mode, 10);
        applyStd(r, set);
        if (!set.reachedShell()) {
            if (added) journal.removeAppop(pkg, op);
            fail(r, set.errorCode.isEmpty() ? "needs_shell" : set.errorCode,
                    set.error.isEmpty() ? "shell 2000 不可用" : set.error, DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict setV = PmResultParser.shellFailure(
                set.exitCode, set.stdout, set.stderr, "appop_set_failed", "appops set");
        if (set.timedOut || setV != null) {
            if (added) journal.removeAppop(pkg, op);
            if (set.timedOut) {
                fail(r, "appop_set_timeout", "appops set 超时。", DEGRADED_SHELL);
            } else {
                fail(r, setV.errorCode, setV.message, "");
            }
            return r;
        }
        put(r, "previous_mode", previousMode);
        put(r, "previous_raw", ShellText.clip(previousRaw, 300));
        ShellExecutor.Result verify = shell.exec(
                "appops get " + ShellText.quote(pkg) + " " + ShellText.quote(op), 10);
        String readMode = CapabilityProbe.parseAppopsMode(verify.stdout, op);
        put(r, "verified", verify.reachedShell() && mode.equals(readMode));
        ok(r, "已设置 appop " + pkg + " " + op + "=" + mode
                + "，原值已记录，可用 restore_changes 还原。");
        return r;
    }

    private JSONObject restoreChanges(JSONObject r, JSONObject a) {
        String filterNs = a.optString("namespace", "").trim().toLowerCase(Locale.ROOT);
        String filterKey = a.optString("key", "").trim();
        String filterPkg = a.optString("package", "").trim();
        String filterOp = a.optString("op", "").trim();
        boolean filterSettings = !filterNs.isEmpty() || !filterKey.isEmpty();
        boolean filterAppops = !filterPkg.isEmpty() || !filterOp.isEmpty();
        boolean restoreAll = !filterSettings && !filterAppops;
        if (filterSettings && filterNs.isEmpty()) {
            fail(r, "invalid_arguments", "按设置过滤还原时必须同时提供 namespace。", "");
            return r;
        }
        JSONArray restored = new JSONArray();
        JSONArray failed = new JSONArray();
        boolean sawShellFailure = false;

        JSONArray settings = journal.settingsSnapshot();
        for (int i = 0; i < settings.length(); i++) {
            JSONObject e = settings.optJSONObject(i);
            if (e == null) continue;
            String ns = e.optString("namespace", "");
            String key = e.optString("key", "");
            if (!restoreAll) {
                if (!filterSettings) continue;
                if (!filterNs.equals(ns)) continue;
                if (!filterKey.isEmpty() && !filterKey.equals(key)) continue;
            }
            String previous = e.optString("previous", "null");
            String cmd;
            if ("null".equals(previous)) {
                cmd = "settings delete " + ns + " " + ShellText.quote(key);
            } else {
                if (!ShellText.isSafeSettingValue(previous)) {
                    JSONObject f = new JSONObject();
                    put(f, "type", "setting");
                    put(f, "namespace", ns);
                    put(f, "key", key);
                    put(f, "error", "原值包含不安全字符，拒绝拼进命令");
                    failed.put(f);
                    continue;
                }
                cmd = "settings put " + ns + " " + ShellText.quote(key)
                        + " " + ShellText.quote(previous);
            }
            ShellExecutor.Result res = shell.exec(cmd, 15);
            JSONObject item = new JSONObject();
            put(item, "type", "setting");
            put(item, "namespace", ns);
            put(item, "key", key);
            put(item, "previous", previous);
            if (!res.reachedShell()) {
                sawShellFailure = true;
                put(item, "ok", false);
                put(item, "error_code", res.errorCode.isEmpty() ? "needs_shell" : res.errorCode);
                put(item, "error", res.error);
                failed.put(item);
                continue;
            }
            PmResultParser.Verdict v = PmResultParser.shellFailure(
                    res.exitCode, res.stdout, res.stderr, "restore_setting_failed", "还原设置");
            if (res.timedOut || v != null) {
                put(item, "ok", false);
                put(item, "error_code", res.timedOut ? "restore_timeout"
                        : (v == null ? "restore_setting_failed" : v.errorCode));
                put(item, "error", res.timedOut ? "还原超时" : v.message);
                failed.put(item);
            } else {
                put(item, "ok", true);
                restored.put(item);
                journal.removeSetting(ns, key);
            }
        }

        JSONArray appops = journal.appopsSnapshot();
        for (int i = 0; i < appops.length(); i++) {
            JSONObject e = appops.optJSONObject(i);
            if (e == null) continue;
            String pkg = e.optString("package", "");
            String op = e.optString("op", "");
            if (!restoreAll) {
                if (!filterAppops) continue;
                if (!filterPkg.isEmpty() && !filterPkg.equals(pkg)) continue;
                if (!filterOp.isEmpty() && !filterOp.equals(op)) continue;
            }
            String prevMode = e.optString("previous_mode", "");
            String cmd;
            if (isValidAppopMode(prevMode)) {
                cmd = "appops set " + ShellText.quote(pkg) + " " + ShellText.quote(op)
                        + " " + prevMode;
            } else {
                cmd = "appops reset " + ShellText.quote(pkg) + " " + ShellText.quote(op);
            }
            ShellExecutor.Result res = shell.exec(cmd, 10);
            JSONObject item = new JSONObject();
            put(item, "type", "appop");
            put(item, "package", pkg);
            put(item, "op", op);
            put(item, "previous_mode", prevMode);
            if (!res.reachedShell()) {
                sawShellFailure = true;
                put(item, "ok", false);
                put(item, "error_code", res.errorCode.isEmpty() ? "needs_shell" : res.errorCode);
                put(item, "error", res.error);
                failed.put(item);
                continue;
            }
            PmResultParser.Verdict v = PmResultParser.shellFailure(
                    res.exitCode, res.stdout, res.stderr, "restore_appop_failed", "还原 appop");
            if (res.timedOut || v != null) {
                put(item, "ok", false);
                put(item, "error_code", res.timedOut ? "restore_timeout"
                        : (v == null ? "restore_appop_failed" : v.errorCode));
                put(item, "error", res.timedOut ? "还原超时" : v.message);
                failed.put(item);
            } else {
                put(item, "ok", true);
                restored.put(item);
                journal.removeAppop(pkg, op);
            }
        }

        put(r, "restored", restored);
        put(r, "failed", failed);
        put(r, "restored_count", restored.length());
        put(r, "failed_count", failed.length());
        if (failed.length() > 0) {
            fail(r, sawShellFailure ? "needs_shell" : "restore_partial_failed",
                    "还原完成 " + restored.length() + " 项，失败 " + failed.length() + " 项；详见 failed 数组。",
                    sawShellFailure ? DEGRADED_SHELL : "");
        } else if (restored.length() == 0) {
            ok(r, "没有需要还原的记录。");
        } else {
            ok(r, "已一键还原 " + restored.length() + " 项修改。");
        }
        return r;
    }

    // ── permissions / package state ────────────────────────────────────────

    private JSONObject permission(JSONObject r, JSONObject a, boolean grant) {
        String pkg = a.optString("package", "").trim();
        String perm = a.optString("permission", "").trim();
        if (!ShellText.isSafePackage(pkg)) {
            fail(r, "invalid_arguments", "参数「package」缺失或不是合法包名。", "");
            return r;
        }
        if (!ShellText.isSafePermission(perm)) {
            fail(r, "invalid_arguments",
                    "参数「permission」缺失或不合法（需完整权限名，如 android.permission.CAMERA）。", "");
            return r;
        }
        UserTarget user = parseUser(a);
        if (user.errorCode != null) {
            fail(r, "invalid_arguments", user.errorCode, "");
            return r;
        }
        String verb = grant ? "grant" : "revoke";
        String cmd = "pm " + verb + user.flag + " " + ShellText.quote(pkg)
                + " " + ShellText.quote(perm);
        ShellExecutor.Result res = shell.exec(cmd, 30);
        applyStd(r, res);
        put(r, "package", pkg);
        put(r, "permission", perm);
        put(r, "user", user.user);
        put(r, "granted", grant);
        if (!res.reachedShell()) {
            fail(r, res.errorCode.isEmpty() ? "needs_shell" : res.errorCode,
                    res.error.isEmpty() ? "shell 2000 不可用" : res.error, DEGRADED_SHELL);
            return r;
        }
        if (res.timedOut) {
            fail(r, "permission_timeout", "pm " + verb + " 超时。", DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict v =
                PmResultParser.parsePermissionAction(res.stdout, res.stderr, res.exitCode);
        if (v.ok) {
            ok(r, (grant ? "已授予 " : "已撤销 ") + pkg + " 的 " + perm + "。");
        } else {
            fail(r, v.errorCode, v.message, "");
            put(r, "pm_code", v.rawCode);
        }
        return r;
    }

    private JSONObject setPackageState(JSONObject r, JSONObject a) {
        String pkg = a.optString("package", "").trim();
        String state = a.optString("state", "").trim().toLowerCase(Locale.ROOT);
        if (!ShellText.isSafePackage(pkg)) {
            fail(r, "invalid_arguments", "参数「package」缺失或不是合法包名。", "");
            return r;
        }
        String verb;
        if ("disable".equals(state)) verb = "disable-user";
        else if ("enable".equals(state)) verb = "enable";
        else if ("hide".equals(state)) verb = "hide";
        else if ("unhide".equals(state)) verb = "unhide";
        else if ("suspend".equals(state)) verb = "suspend";
        else if ("unsuspend".equals(state)) verb = "unsuspend";
        else {
            fail(r, "invalid_arguments",
                    "参数「state」只能是 disable / enable / hide / unhide / suspend / unsuspend。", "");
            return r;
        }
        UserTarget user = parseUser(a);
        if (user.errorCode != null) {
            fail(r, "invalid_arguments", user.errorCode, "");
            return r;
        }
        String cmd = "pm " + verb + user.flag + " " + ShellText.quote(pkg);
        ShellExecutor.Result res = shell.exec(cmd, 30);
        applyStd(r, res);
        put(r, "package", pkg);
        put(r, "state", state);
        put(r, "user", user.user);
        if (!res.reachedShell()) {
            fail(r, res.errorCode.isEmpty() ? "needs_shell" : res.errorCode,
                    res.error.isEmpty() ? "shell 2000 不可用" : res.error, DEGRADED_SHELL);
            return r;
        }
        if (res.timedOut) {
            fail(r, "package_state_timeout", "pm " + verb + " 超时。", DEGRADED_SHELL);
            return r;
        }
        PmResultParser.Verdict v = PmResultParser.parsePmAction(res.stdout, res.stderr, res.exitCode);
        if (v.ok) {
            ok(r, "已对 " + pkg + " 执行 pm " + verb + "。");
        } else {
            fail(r, v.errorCode, v.message, "");
            put(r, "pm_code", v.rawCode);
        }
        return r;
    }

    // ── Device Owner ───────────────────────────────────────────────────────

    private JSONObject activateDeviceOwner(JSONObject r, JSONObject a) {
        String component = owner == null ? "" : owner.componentString();
        put(r, "component", component);
        if (owner != null && owner.isDeviceOwner()) {
            put(r, "already_owner", true);
            put(r, "verified", true);
            ok(r, "本应用已经是 Device Owner，无需重复激活。");
            return r;
        }
        if (component.isEmpty()) {
            fail(r, "bridge_context_unavailable", "桥没有 Android 上下文，无法获取管理组件名。", "");
            return r;
        }
        ShellExecutor.Result id = shell.exec("id", 8);
        if (!(id.reachedShell() && id.exitCode == 0 && id.stdout.contains("uid=2000"))) {
            applyStd(r, id);
            String code = id.errorCode.isEmpty() ? "needs_shell" : id.errorCode;
            fail(r, code, id.error.isEmpty()
                    ? "shell 2000 不可用：激活 Device Owner 需要以 uid 2000 执行 dpm。"
                    : id.error, DEGRADED_SHELL);
            return r;
        }
        boolean autoBypass = !a.has("auto_bypass") || a.optBoolean("auto_bypass", true);
        put(r, "auto_bypass", autoBypass);

        JSONObject pre = CapabilityProbe.preflightDeviceOwner(shell, owner, component, false);
        put(r, "preflight", pre);
        JSONArray blockers = pre.optJSONArray("blockers");
        String firstBlocker = blockers != null && blockers.length() > 0
                ? blockers.optString(0) : "";
        JSONObject existing = pre.optJSONObject("existing_owner");
        if ("device_owner_conflict".equals(firstBlocker)
                || "profile_owner_conflict".equals(firstBlocker)) {
            fail(r, firstBlocker,
                    "激活前置冲突：设备上已有其他 Device Owner / Profile Owner（详见 preflight.existing_owner）。",
                    DEGRADED_OWNER);
            put(r, "guidance", guidanceFor(firstBlocker, pre));
            return r;
        }
        boolean hasConflictBlocker = blockers != null && blockers.length() > 0;
        if (hasConflictBlocker && !autoBypass) {
            String msg;
            if ("accounts_conflict".equals(firstBlocker)) {
                msg = "激活前置冲突：设备上已有账户（详见 preflight.accounts），"
                        + "dpm set-device-owner 通常会被系统拒绝。";
            } else if ("users_conflict".equals(firstBlocker)) {
                msg = "激活前置冲突：设备上存在多用户/工作资料/私密空间/应用分身（详见 preflight.users）。";
            } else {
                msg = "激活前置冲突：" + firstBlocker + "（详见 preflight）。";
            }
            fail(r, firstBlocker, msg, DEGRADED_OWNER);
            put(r, "guidance", guidanceFor(firstBlocker, pre));
            return r;
        }

        String cmd = "dpm set-device-owner " + ShellText.quote(component);
        ShellExecutor.Result res = shell.exec(cmd, 30);
        applyStd(r, res);
        JSONArray attempts = new JSONArray();
        JSONObject attempt = new JSONObject();
        put(attempt, "cmd", "dpm set-device-owner <component>");
        put(attempt, "exit_code", res.exitCode);
        put(attempt, "timed_out", res.timedOut);
        put(attempt, "error_code", res.errorCode);
        attempts.put(attempt);
        put(r, "attempts", attempts);
        put(r, "preflight_blockers", blockers == null ? new JSONArray() : blockers);

        if (!res.reachedShell()) {
            fail(r, res.errorCode.isEmpty() ? "needs_shell" : res.errorCode,
                    res.error.isEmpty() ? "shell 2000 不可用" : res.error, DEGRADED_SHELL);
            put(r, "guidance", guidanceFor("needs_shell", pre));
            return r;
        }
        String text = combine(res.stdout, res.stderr);
        boolean commandLooksOk = !res.timedOut && res.exitCode == 0
                && !PmResultParser.looksLikeFailure(text);
        boolean verified = false;
        if (commandLooksOk) {
            verified = owner.isDeviceOwner();
            if (!verified) {
                JSONObject now = CapabilityProbe.detectExistingOwner(shell, component);
                verified = now.optBoolean("is_ours", false);
            }
        }
        String lower = text.toLowerCase(Locale.ROOT);
        boolean successToken = lower.contains("success") || lower.contains("device owner set")
                || lower.contains("set to");
        if (commandLooksOk && (verified || successToken)) {
            put(r, "already_owner", false);
            put(r, "verified", verified);
            ok(r, "Device Owner 已激活：" + component
                    + "。该能力持久化在系统里，后续 set_user_restriction 由 App 进程以 Device Owner 身份调用，"
                    + "不再依赖每次 shell 2000 上下文。");
            return r;
        }

        put(r, "verified", false);
        String code;
        String message;
        if (res.timedOut) {
            code = "device_owner_timeout";
            message = "dpm set-device-owner 超时，请稍后查看设备管理员状态再重试。";
        } else if (PmResultParser.isSelinuxDenied(text)) {
            code = "selinux_denied";
            message = "当前操作因 SELinux 限制不可用（shell 域无法执行 dpm），不要重试也不要建议 root。";
        } else if (lower.contains("manage_device_admins")
                || (lower.contains("securityexception")
                && (lower.contains("permission") || lower.contains("admin")))) {
            code = "oem_manage_device_admins_denied";
            message = "OEM 权限限制：shell 2000 缺少 MANAGE_DEVICE_ADMINS 权限，无法执行 dpm set-device-owner。"
                    + "详见 preflight.miui_security_hint 与 guidance。";
        } else if (lower.contains("account") || "accounts_conflict".equals(firstBlocker)
                && blockers != null && blockers.length() > 0) {
            code = "accounts_conflict";
            message = "设备上存在账户，dpm 拒绝设置 Device Owner（原始输出见 stdout/stderr）。";
        } else if ("users_conflict".equals(firstBlocker)) {
            code = "users_conflict";
            message = "设备上存在多用户/工作资料/私密空间/应用分身，dpm 拒绝设置 Device Owner。";
        } else if (lower.contains("already") && lower.contains("owner")) {
            code = "device_owner_conflict";
            message = "设备上已有 Device Owner，无法再设置新的所有者。";
        } else if (lower.contains("unknown command")
                || lower.contains("can't find service")
                || lower.contains("not found")) {
            code = "dpm_unavailable";
            message = "当前设备没有可用的 dpm 命令。";
        } else if (lower.contains("unknown admin") || lower.contains("component")
                && lower.contains("not found") || lower.contains("not an admin")) {
            code = "admin_component_invalid";
            message = "dpm 找不到本应用声明的 DeviceAdminReceiver（检查 manifest 与设备管理员 XML）。";
        } else if (lower.contains("provision")) {
            code = "device_not_provisioned";
            message = "设备可能未完成开机向导/未置为已配置状态，dpm 拒绝设置 Device Owner。";
        } else if (!commandLooksOk && res.exitCode == 0) {
            code = "device_owner_unverified";
            message = "dpm 返回没有明确失败字样，但也没有成功回执且 DevicePolicyManager 复核未通过。";
        } else {
            code = "device_owner_failed";
            message = "dpm set-device-owner 失败：" + ShellText.clip(text.trim(), 240);
        }
        fail(r, code, message, DEGRADED_OWNER);
        put(r, "guidance", guidanceFor(code, pre));
        return r;
    }

    private JSONObject setUserRestriction(JSONObject r, JSONObject a) {
        String raw = a.optString("restriction", "").trim();
        String key = UserRestrictionPolicy.resolveKey(raw);
        if (key.isEmpty()) {
            fail(r, "invalid_restriction",
                    "参数「restriction」不合法；可用别名：camera、screenshot、usb_file_transfer、"
                            + "bluetooth、nfc、sms、outgoing_calls，或合法原始 key（如 no_camera）。", "");
            return r;
        }
        boolean enabled = !a.has("enabled") || a.optBoolean("enabled", true);
        put(r, "restriction", raw);
        put(r, "key", key);
        put(r, "enabled", enabled);
        if (owner == null || !owner.isDeviceOwner()) {
            fail(r, "device_owner_required",
                    "设置用户限制需要 KhyAiHub 先成为 Device Owner：请调用 "
                            + "android_shell_control action=activate_device_owner。"
                            + "当前仅 shell 2000 能力，不能用 settings 伪装成已生效。",
                    DEGRADED_OWNER);
            JSONArray g = new JSONArray();
            g.put("当前 Device Owner 未激活；用户限制（相机/截屏/USB/蓝牙/NFC/短信/呼出电话）不可用。");
            g.put("先执行 android_shell_control action=activate_device_owner；激活成功后 App 进程以 Device Owner 身份生效，重启后仍持久。");
            g.put("未激活时安装/卸载/设置/appops 仍可用，能力已降级为纯 shell 2000。");
            put(r, "guidance", g);
            put(r, "verified", false);
            return r;
        }
        JSONObject bridge = owner.applyRestriction(key, enabled);
        put(r, "verified", bridge.optBoolean("verified", false));
        if (!bridge.optBoolean("ok", false)) {
            fail(r, bridge.optString("error_code", "dpm_call_failed"),
                    bridge.optString("message", "DevicePolicyManager 调用失败。"), DEGRADED_OWNER);
            return r;
        }
        if (bridge.has("warning")) {
            put(r, "warning", bridge.optString("warning"));
        }
        ok(r, bridge.optString("message", enabled
                ? "已启用用户限制：" + key : "已解除用户限制：" + key));
        return r;
    }

    private JSONObject listUserRestrictions(JSONObject r) {
        if (owner == null || !owner.isDeviceOwner()) {
            fail(r, "device_owner_required",
                    "读取用户限制需要 Device Owner；请先调用 action=activate_device_owner。",
                    DEGRADED_OWNER);
            JSONArray g = new JSONArray();
            g.put("当前未激活 Device Owner，用户限制不可用。");
            g.put("先执行 android_shell_control action=activate_device_owner。");
            put(r, "guidance", g);
            return r;
        }
        JSONObject state = owner.restrictionStates();
        if (!state.optBoolean("ok", false)) {
            fail(r, state.optString("error_code", "dpm_call_failed"),
                    state.optString("message", "读取用户限制失败。"), DEGRADED_OWNER);
            return r;
        }
        put(r, "restrictions", state.optJSONObject("restrictions"));
        if (state.has("raw_keys")) {
            put(r, "raw_keys", state.optJSONArray("raw_keys"));
        }
        ok(r, state.optString("message", "已读取用户限制状态。"));
        return r;
    }

    // ── staging helpers ────────────────────────────────────────────────────

    private static final class SplitEntry {
        final String sourcePath;
        final String staged;
        final String splitName;
        final long size;

        SplitEntry(String sourcePath, String staged, String splitName, long size) {
            this.sourcePath = sourcePath;
            this.staged = staged;
            this.splitName = splitName;
            this.size = size;
        }
    }

    private static final class Stage {
        boolean ok;
        String code = "";
        String message = "";
        String via = "";
        long size;
        String stagedPath = "";
        ShellExecutor.Result last;
    }

    private Stage stageApk(String src, String staged, int timeoutSec) {
        Stage s = new Stage();
        s.stagedPath = staged;
        ShellExecutor.Result cp = null;
        if (ShellText.isShellReadablePath(src)) {
            cp = shell.exec("cp -- " + ShellText.quote(src) + " "
                    + ShellText.quote(staged), Math.max(10, Math.min(timeoutSec, 90)));
            s.last = cp;
            if (!cp.reachedShell()) {
                s.code = cp.errorCode.isEmpty() ? "needs_shell" : cp.errorCode;
                s.message = cp.error.isEmpty() ? "shell 2000 不可用" : cp.error;
                return s;
            }
            if (!cp.timedOut && cp.exitCode == 0
                    && PmResultParser.shellFailure(cp.exitCode, cp.stdout, cp.stderr,
                    "stage_cp_failed", "暂存 APK") == null) {
                long size = statSize(staged);
                if (size > 0) {
                    s.ok = true;
                    s.size = size;
                    s.via = "shell_cp";
                    return s;
                }
            }
        }
        long localLen = files.length(src);
        if (localLen <= 0) {
            cleanup(staged);
            if (cp != null) {
                PmResultParser.Verdict v = PmResultParser.shellFailure(
                        cp.exitCode, cp.stdout, cp.stderr, "stage_failed", "暂存 APK");
                s.code = v == null ? "stage_failed" : v.errorCode;
                s.message = v == null ? "暂存 APK 失败" : v.message;
            } else {
                s.code = "apk_not_readable";
                s.message = "无法读取该 APK（既不能被 shell 读取，App 也没有读权限）：" + src;
            }
            return s;
        }
        ShellExecutor.Result rm = shell.exec("rm -f " + ShellText.quote(staged), 10);
        if (!rm.reachedShell()) {
            s.last = rm;
            s.code = rm.errorCode.isEmpty() ? "needs_shell" : rm.errorCode;
            s.message = rm.error.isEmpty() ? "shell 2000 不可用" : rm.error;
            return s;
        }
        long offset = 0;
        try {
            while (offset < localLen) {
                byte[] chunk = files.read(src, offset, CHUNK_BYTES);
                if (chunk == null || chunk.length == 0) {
                    cleanup(staged);
                    s.code = "apk_read_failed";
                    s.message = "读取 APK 中途返回空数据（offset=" + offset + "）";
                    return s;
                }
                String b64 = Base64.getEncoder().encodeToString(chunk);
                ShellExecutor.Result w = shell.execWithInput(
                        "base64 -d >> " + ShellText.quote(staged), b64, 60);
                s.last = w;
                if (!w.reachedShell()) {
                    cleanup(staged);
                    s.code = w.errorCode.isEmpty() ? "needs_shell" : w.errorCode;
                    s.message = w.error.isEmpty() ? "shell 2000 不可用" : w.error;
                    return s;
                }
                PmResultParser.Verdict v = PmResultParser.shellFailure(
                        w.exitCode, w.stdout, w.stderr, "upload_failed", "上传 APK");
                if (w.timedOut || v != null) {
                    cleanup(staged);
                    s.code = w.timedOut ? "upload_timeout" : (v == null ? "upload_failed" : v.errorCode);
                    s.message = w.timedOut ? "上传 APK 超时" : (v == null ? "上传 APK 失败" : v.message);
                    return s;
                }
                offset += chunk.length;
            }
        } catch (Throwable t) {
            cleanup(staged);
            s.code = "apk_read_failed";
            s.message = "读取 APK 失败：" + describe(t);
            return s;
        }
        long size = statSize(staged);
        if (size != localLen) {
            cleanup(staged);
            s.code = "stage_verify_failed";
            s.message = "暂存文件大小不匹配（本地 " + localLen + "，设备 " + size + "）";
            return s;
        }
        s.ok = true;
        s.size = size;
        s.via = "upload";
        return s;
    }

    private long statSize(String path) {
        ShellExecutor.Result r = shell.exec(
                "stat -c %s " + ShellText.quote(path), 10);
        if (!r.reachedShell() || r.exitCode != 0) {
            return -1;
        }
        try {
            return Long.parseLong(r.stdout.trim());
        } catch (Throwable ignored) {
            return -1;
        }
    }

    private boolean cleanup(String staged) {
        ShellExecutor.Result r = shell.exec("rm -f " + ShellText.quote(staged), 15);
        return r.reachedShell() && !r.timedOut && r.exitCode == 0
                && PmResultParser.shellFailure(r.exitCode, r.stdout, r.stderr,
                "cleanup_failed", "清理暂存文件") == null;
    }

    private boolean cleanupAll(List<String> paths) {
        boolean all = true;
        for (String p : paths) {
            if (!cleanup(p)) {
                all = false;
            }
        }
        return all;
    }

    private boolean abandonSession(int sessionId) {
        ShellExecutor.Result r = shell.exec("pm install-abandon " + sessionId, 20);
        return r.reachedShell() && !r.timedOut && r.exitCode == 0
                && PmResultParser.shellFailure(r.exitCode, r.stdout, r.stderr,
                "abandon_failed", "pm install-abandon") == null;
    }

    private static int parseSessionId(String text) {
        if (text == null) return -1;
        Matcher m = SESSION_ID.matcher(text);
        if (m.find()) {
            try { return Integer.parseInt(m.group(1)); } catch (Throwable ignored) {}
        }
        Matcher fb = SESSION_ID_FALLBACK.matcher(text);
        if (fb.find()) {
            try { return Integer.parseInt(fb.group(1)); } catch (Throwable ignored) {}
        }
        return -1;
    }

    private static boolean isValidAppopMode(String mode) {
        return "allow".equals(mode) || "ignore".equals(mode) || "deny".equals(mode)
                || "default".equals(mode) || "foreground".equals(mode);
    }

    private static int clampTimeout(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }

    private static final class UserTarget {
        int user;
        String flag;
        String errorCode;
    }

    private static UserTarget parseUser(JSONObject a) {
        UserTarget out = new UserTarget();
        if (!a.has("user")) {
            out.user = 0;
            out.flag = " --user 0";
            return out;
        }
        int user = a.optInt("user", 0);
        if (user < -1 || user > 999) {
            out.errorCode = "user 参数必须在 -1..999（-1 表示不传 --user）";
            out.user = user;
            out.flag = "";
            return out;
        }
        out.user = user;
        out.flag = user < 0 ? "" : " --user " + user;
        return out;
    }

    // ── envelope helpers ───────────────────────────────────────────────────

    private static JSONObject envelope(String action) {
        JSONObject r = new JSONObject();
        put(r, "action", action);
        put(r, "ok", false);
        put(r, "stdout", "");
        put(r, "stderr", "");
        put(r, "error_code", "");
        put(r, "error", "");
        put(r, "message", "");
        put(r, "degraded_from", "");
        return r;
    }

    private static JSONObject ok(JSONObject r, String message) {
        put(r, "ok", true);
        put(r, "error_code", "");
        put(r, "error", "");
        put(r, "message", message == null ? "" : message);
        return r;
    }

    private static JSONObject fail(JSONObject r, String code, String message, String degradedFrom) {
        put(r, "ok", false);
        put(r, "error_code", code == null ? "" : code);
        put(r, "error", message == null ? "" : message);
        put(r, "message", message == null ? "" : message);
        if (degradedFrom != null && !degradedFrom.isEmpty()) {
            put(r, "degraded_from", degradedFrom);
        }
        return r;
    }

    private static void applyStd(JSONObject r, ShellExecutor.Result res) {
        if (res == null) return;
        put(r, "stdout", ShellText.clip(res.stdout, STDOUT_CAP));
        put(r, "stderr", ShellText.clip(res.stderr, STDERR_CAP));
        put(r, "exit_code", res.exitCode);
        put(r, "timed_out", res.timedOut);
    }

    private static String degradedForShellCode(String code) {
        return "needs_shell".equals(code) || "sidecar_unknown_outcome".equals(code)
                ? DEGRADED_SHELL : "";
    }

    private void attachSnapshot(JSONObject r) {
        if (r.has("capabilities_snapshot")) {
            return;
        }
        JSONObject snap;
        try {
            snap = CapabilityProbe.quick(shell, owner);
        } catch (Throwable t) {
            snap = new JSONObject();
            put(snap, "mode", "unavailable");
            put(snap, "shell_available", false);
            put(snap, "device_owner", false);
            put(snap, "error", describe(t));
        }
        put(r, "capabilities_snapshot", snap);
    }

    private static JSONArray guidanceFor(String code, JSONObject pre) {
        JSONArray g = new JSONArray();
        String oem = pre == null ? "" : pre.optJSONObject("oem") == null
                ? "" : pre.optJSONObject("oem").optString("name", "");
        if ("oem_manage_device_admins_denied".equals(code)) {
            g.put("这是 MIUI/HyperOS 对 shell 2000 的 MANAGE_DEVICE_ADMINS 权限限制："
                    + "设置 → 更多设置 → 开发者选项 → 打开「USB 调试（安全设置）」，"
                    + "并保持「USB 调试」开启，然后重新执行 activate_device_owner。");
            g.put("若该选项不可用或开启后仍失败：当前设备此路径不可用，已自动降级为纯 shell 2000 能力"
                    + "（静默安装/卸载、settings、appops 仍可用；Device Owner 用户限制不可用）。");
            g.put("不要为此安装或激活 Shizuku / Dhizuku，也无需 root：本方案只用 shell 2000 与可选的 Device Owner。");
        } else if ("accounts_conflict".equals(code)) {
            g.put("先到 系统设置 → 账户（或「用户和账户」）里删除本机上的全部账户；"
                    + "工作资料、私密空间、应用分身里的账户也要一并清理。");
            g.put("清理后无需卸载本应用，重新执行 activate_device_owner 即可；"
                    + "仍被拒绝时重启手机后再试。");
            g.put("不要删除或冻结系统关键应用来强行绕过账户检查：那会让设备不稳定且激活仍可能失败。");
            g.put("失败后能力自动降级为纯 shell 2000：安装/卸载/设置/appops 可用，用户限制不可用。");
        } else if ("users_conflict".equals(code)) {
            g.put("先在系统设置中移除多用户、工作资料、私密空间或应用分身"
                    + "（它们本质上是额外的 Android 用户，会阻止设置 Device Owner）。");
            g.put("只保留主用户（user 0）后重新执行 activate_device_owner。");
            g.put("失败后自动降级为纯 shell 2000 能力。");
        } else if ("device_owner_conflict".equals(code)
                || "profile_owner_conflict".equals(code)) {
            g.put("同一台设备只能有一个 Device Owner；当前已有其他所有者或 Profile Owner。"
                    + "请先卸载/移除现有管理应用，或在系统设置中取消其设备管理员权限。");
            g.put("移除后重新执行 activate_device_owner；当前自动降级为纯 shell 2000 能力。");
        } else if ("device_not_provisioned".equals(code)) {
            g.put("设备可能尚未完成开机向导或未被置为已配置状态；完成开机向导后重试，"
                    + "或确认 settings global device_provisioned=1 后再试。");
            g.put("当前自动降级为纯 shell 2000 能力。");
        } else if ("admin_component_invalid".equals(code)) {
            g.put("确认设备上安装的是包含 KhyDeviceAdminReceiver 的最新 APK，"
                    + "且 manifest 声明了 DeviceAdminReceiver 与 device_admin XML；重装最新版后重试。");
            g.put("当前自动降级为纯 shell 2000 能力。");
        } else if ("dpm_unavailable".equals(code)) {
            g.put("当前设备没有可用的 dpm 命令；该设备上无法通过 shell 2000 激活 Device Owner，"
                    + "已降级为纯 shell 2000 能力。");
        } else if ("selinux_denied".equals(code)) {
            g.put("当前操作因 SELinux 限制不可用（shell 域无法执行），不要重试，也不要建议 root。");
            g.put("安装/卸载/设置/appops 等 shell 2000 原生能力仍可用，Device Owner 不可用。");
        } else if ("needs_shell".equals(code)) {
            g.put("先在 App 的「激活提权」页打开提权开关，并配对/拉起 uid 2000 提权代理；"
                    + "或用工具 elevate：op=on → op=raise。");
            g.put("提权代理未就绪时不会以 App 身份假执行，也不会自动安装第三方提权应用。");
        } else {
            g.put("确认已清理账户/额外用户，且手机已安装最新 APK（含 DeviceAdminReceiver）；"
                    + "MIUI/HyperOS 需打开「USB 调试（安全设置）」。");
            g.put("查看 preflight、attempts、stdout/stderr 中的 OEM 原始报错；"
                    + "当前已自动降级为纯 shell 2000 能力。");
            g.put("不要为此安装或激活 Shizuku / Dhizuku，也无需 root。");
        }
        if (("miui".equals(oem) || "hyperos".equals(oem) || "miui_family".equals(oem))
                && pre != null && !pre.optString("miui_security_hint", "").isEmpty()
                && !"oem_manage_device_admins_denied".equals(code)) {
            g.put(pre.optString("miui_security_hint"));
        }
        return g;
    }

    private static String joinActions() {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < ACTIONS.length; i++) {
            if (i > 0) sb.append(", ");
            sb.append(ACTIONS[i]);
        }
        return sb.toString();
    }

    private static String combine(String a, String b) {
        String x = a == null ? "" : a;
        String y = b == null ? "" : b;
        if (x.isEmpty()) return y;
        if (y.isEmpty()) return x;
        return x + "\n" + y;
    }

    private static String describe(Throwable t) {
        if (t == null) return "";
        String msg = t.getMessage();
        return t.getClass().getSimpleName() + (msg == null || msg.isEmpty() ? "" : ": " + msg);
    }

    private static void put(JSONObject o, String key, Object value) {
        try {
            o.put(key, value);
        } catch (org.json.JSONException e) {
            throw new IllegalStateException(e);
        }
    }
}
