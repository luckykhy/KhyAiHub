package com.khyos.khy_os_client.mgmt;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Capability probe for the Android shell 2000 control surface.
 *
 * The matrix is discovered, never assumed. shell 2000 is uid 2000, not root:
 * SELinux keeps it in the shell domain, OEMs can remove pm subcommands or
 * gate dpm behind a developer-options switch, and /data/local/tmp can be
 * unwritable on a hardened build. Each row therefore returns its own
 * {available, reason, error_code} instead of a single boolean.
 *
 * Probes are deliberately conservative:
 *   - settings writes a random key and deletes it;
 *   - appops changes a harmless op on this app and restores its first mode;
 *   - dpm checks owner/accounts/users/oem without invoking set-device-owner.
 */
public final class CapabilityProbe {

    private CapabilityProbe() {}

    private static final Pattern UID = Pattern.compile("uid=(\\d+)");
    private static final Pattern ACCOUNT_BLOCK = Pattern.compile("Account\\s*\\{([^}]*)\\}");
    private static final Pattern ACCOUNT_FIELD = Pattern.compile("(name|type)=([^,}\\s]+)");
    private static final Pattern ACCOUNT_COUNT = Pattern.compile("Accounts:\\s*(\\d+)");
    private static final Pattern USER_INFO = Pattern.compile("UserInfo\\{(\\d+):([^:}]+)(?::([^}]*))?\\}");

    /** Full machine-readable matrix for probe_capabilities. */
    public static JSONObject probe(ShellExecutor shell, DeviceOwnerBridge owner, String probeId) {
        JSONObject root = new JSONObject();
        String component = owner == null ? "" : owner.componentString();
        String selfPackage = owner == null ? "" : owner.packageName();
        boolean bridgeOwner = owner != null && owner.isDeviceOwner();
        String token = probeId == null || probeId.isEmpty()
                ? String.valueOf(System.nanoTime()) : probeId;

        ShellExecutor.Result id = shell.exec("id", 10);
        String idText = id.stdout.trim();
        int uid = -1;
        Matcher uidMatcher = UID.matcher(idText);
        if (uidMatcher.find()) {
            try { uid = Integer.parseInt(uidMatcher.group(1)); } catch (Throwable ignored) {}
        }
        boolean shellOk = id.reachedShell() && id.exitCode == 0
                && idText.contains("uid=2000");
        JSONObject shellObj = new JSONObject();
        put(shellObj, "available", shellOk);
        put(shellObj, "uid", uid);
        put(shellObj, "raw", ShellText.clip(idText, 200));
        put(shellObj, "error_code", shellOk ? "" : (id.errorCode.isEmpty() ? "shell_uid_not_2000" : id.errorCode));
        put(shellObj, "reason", shellOk ? "" : (id.error.isEmpty()
                ? "期望 uid=2000(shell)，实际输出：" + ShellText.clip(idText.isEmpty() ? id.stderr : idText, 160)
                : id.error));
        put(root, "shell_2000", shellObj);

        if (!shellOk) {
            putUnavailable(root, "tmp_writable", shellObj.optString("error_code", "needs_shell"),
                    shellObj.optString("reason"));
            putUnavailable(root, "pm_install", "needs_shell", "shell 2000 不可用");
            putUnavailable(root, "pm_install_session", "needs_shell", "shell 2000 不可用");
            putUnavailable(root, "pm_permission", "needs_shell", "shell 2000 不可用");
            putUnavailable(root, "pm_package_state", "needs_shell", "shell 2000 不可用");
            putUnavailable(root, "settings_put", "needs_shell", "shell 2000 不可用");
            putUnavailable(root, "settings_get", "needs_shell", "shell 2000 不可用");
            putUnavailable(root, "appops_set", "needs_shell", "shell 2000 不可用");
            JSONObject selinux = new JSONObject();
            put(selinux, "available", false);
            put(selinux, "mode", "");
            put(selinux, "context", "");
            put(selinux, "error_code", shellObj.optString("error_code", "needs_shell"));
            put(selinux, "reason", shellObj.optString("reason"));
            put(root, "selinux", selinux);
            JSONObject dpm = new JSONObject();
            put(dpm, "available", bridgeOwner);
            put(dpm, "already_owner", bridgeOwner);
            put(dpm, "reason", bridgeOwner ? "already_owner" : "shell_unavailable");
            put(dpm, "blockers", new JSONArray());
            put(dpm, "oem", emptyOem());
            put(dpm, "existing_owner", new JSONObject());
            put(dpm, "accounts", new JSONObject());
            put(dpm, "users", new JSONObject());
            put(dpm, "component", component);
            put(dpm, "miui_security_hint", "");
            put(root, "dpm_set_device_owner", dpm);
            put(root, "mode", modeFor(false, bridgeOwner));
            put(root, "device_owner", ownerSummary(bridgeOwner, component));
            put(root, "probed_at", System.currentTimeMillis());
            put(root, "note", "shell 2000 不可用：仅报告 App 侧 Device Owner 状态；需先在 App 激活提权并拉起代理。");
            return root;
        }

        // SELinux: getenforce gives the mode, /proc/self/attr/current gives the
        // shell domain. Recording both keeps "shell 2000 ≠ root" visible.
        JSONObject selinux = new JSONObject();
        ShellExecutor.Result se = shell.exec(
                "getenforce; cat /proc/self/attr/current 2>/dev/null", 10);
        String seText = combine(se.stdout, se.stderr).trim();
        String seMode = "";
        String seContext = "";
        for (String line : seText.split("\\r?\\n")) {
            String t = line.trim();
            if (t.isEmpty()) continue;
            if (t.contains(":")) {
                if (seContext.isEmpty()) seContext = t;
            } else if (seMode.isEmpty()) {
                seMode = t;
            }
        }
        put(selinux, "available", !seMode.isEmpty() || !seContext.isEmpty());
        put(selinux, "mode", seMode);
        put(selinux, "context", seContext);
        put(selinux, "shell_domain_boundary", true);
        put(selinux, "error_code", se.reachedShell() ? "" : se.errorCode);
        put(selinux, "reason", se.reachedShell()
                ? "shell 域（不是 root）：不能突破 SELinux 策略或改只读系统分区"
                : se.error);
        put(root, "selinux", selinux);

        // /data/local/tmp writable.
        JSONObject tmp = new JSONObject();
        String probePath = "/data/local/tmp/.khy-probe-" + token;
        ShellExecutor.Result tw = shell.exec(
                "printf khy-probe > " + ShellText.quote(probePath)
                        + " && cat " + ShellText.quote(probePath)
                        + " && rm -f " + ShellText.quote(probePath), 15);
        boolean tmpOk = tw.ok() && tw.stdout.contains("khy-probe");
        put(tmp, "available", tmpOk);
        put(tmp, "path", "/data/local/tmp");
        put(tmp, "error_code", tmpOk ? "" : failureCode(tw, "tmp_write_failed"));
        put(tmp, "reason", tmpOk ? "" : failureText(tw, "无法写入 /data/local/tmp"));
        put(root, "tmp_writable", tmp);

        // pm availability + help. pm path android is cheap and proves the pm
        // wrapper runs; help tells us which subcommands this build has.
        ShellExecutor.Result pmPath = shell.exec("pm path android", 10);
        boolean pmWorks = pmPath.ok() && pmPath.stdout.contains("package:");
        String pmHelp = readPmHelp(shell, pmWorks);
        String helpLower = pmHelp.toLowerCase(Locale.ROOT);
        boolean hasInstall = hasWord(helpLower, "install");
        JSONObject pmInstall = new JSONObject();
        put(pmInstall, "available", pmWorks && hasInstall);
        put(pmInstall, "pm_works", pmWorks);
        put(pmInstall, "error_code", pmWorks && hasInstall
                ? "" : (pmWorks ? "pm_help_unavailable" : failureCode(pmPath, "pm_unavailable")));
        put(pmInstall, "reason", pmWorks && hasInstall
                ? "pm 可执行且 help 列出 install"
                : (pmWorks ? "读不到 pm help 或 help 未列出 install，安装前请用 test APK 验证"
                : failureText(pmPath, "pm 不可用")));
        put(root, "pm_install", pmInstall);

        JSONObject pmSession = new JSONObject();
        boolean sessionOk = pmWorks && hasWord(helpLower, "install-create")
                && hasWord(helpLower, "install-write")
                && hasWord(helpLower, "install-commit");
        put(pmSession, "available", sessionOk);
        put(pmSession, "error_code", sessionOk ? "" : (pmWorks ? "pm_session_unsupported" : "needs_shell"));
        put(pmSession, "reason", sessionOk
                ? "pm 支持 install-create/install-write/install-commit 会话模式"
                : "当前设备 pm 不支持完整会话子命令；多 APK 安装禁用，单 APK 走 install_apk");
        put(root, "pm_install_session", pmSession);

        JSONObject pmPermission = new JSONObject();
        boolean permOk = pmWorks && hasWord(helpLower, "grant") && hasWord(helpLower, "revoke");
        put(pmPermission, "available", permOk);
        put(pmPermission, "error_code", permOk ? "" : "pm_permission_unsupported");
        put(pmPermission, "reason", permOk ? "" : "pm help 未同时列出 grant/revoke，权限变更可能不可用");
        put(root, "pm_permission", pmPermission);

        JSONObject pmState = new JSONObject();
        boolean disableOk = hasWord(helpLower, "disable-user");
        boolean hideOk = hasWord(helpLower, "hide");
        boolean suspendOk = hasWord(helpLower, "suspend");
        put(pmState, "available", pmWorks && (disableOk || hideOk || suspendOk));
        put(pmState, "disable_user", disableOk);
        put(pmState, "hide", hideOk);
        put(pmState, "suspend", suspendOk);
        put(pmState, "error_code", pmWorks && (disableOk || hideOk || suspendOk)
                ? "" : "pm_package_state_unsupported");
        put(pmState, "reason", pmWorks && (disableOk || hideOk || suspendOk)
                ? "" : "pm help 未列出 disable-user/hide/suspend");
        put(root, "pm_package_state", pmState);

        // settings: write a random global key, read it back, delete it.
        String settingKey = "khy_probe_" + token;
        ShellExecutor.Result sPut = shell.exec(
                "settings put global " + ShellText.quote(settingKey) + " 1", 15);
        ShellExecutor.Result sGet = shell.exec(
                "settings get global " + ShellText.quote(settingKey), 10);
        ShellExecutor.Result sDel = shell.exec(
                "settings delete global " + ShellText.quote(settingKey), 10);
        boolean putOk = sPut.reachedShell() && sPut.exitCode == 0
                && PmResultParser.shellFailure(sPut.exitCode, sPut.stdout, sPut.stderr,
                "settings_put_failed", "settings put") == null;
        boolean getOk = sGet.ok() && "1".equals(sGet.stdout.trim());
        JSONObject settingsGet = new JSONObject();
        boolean readOk = sGet.reachedShell() && sGet.exitCode == 0
                && PmResultParser.shellFailure(sGet.exitCode, sGet.stdout, sGet.stderr,
                "settings_get_failed", "settings get") == null;
        put(settingsGet, "available", readOk);
        put(settingsGet, "error_code", readOk ? "" : failureCode(sGet, "settings_get_failed"));
        put(settingsGet, "reason", readOk ? "" : failureText(sGet, "无法读取设置项"));
        put(root, "settings_get", settingsGet);

        JSONObject settingsPut = new JSONObject();
        boolean settingsOk = putOk && getOk;
        boolean cleanupOk = sDel.reachedShell() && !sDel.timedOut && sDel.exitCode == 0
                && PmResultParser.shellFailure(sDel.exitCode, sDel.stdout, sDel.stderr,
                "settings_cleanup_failed", "settings delete") == null;
        put(settingsPut, "available", settingsOk);
        put(settingsPut, "probe_key", settingKey);
        put(settingsPut, "cleanup_ok", cleanupOk);
        put(settingsPut, "error_code", settingsOk ? ""
                : (putOk ? "settings_probe_readback_mismatch"
                : failureCode(sPut, "settings_put_failed")));
        put(settingsPut, "reason", settingsOk ? "settings put/get/delete 可用"
                : (putOk && !getOk
                ? "settings put 成功但回读值不是 1（可能被 OEM 拦截或 provider 只读）"
                : failureText(sPut, "settings 读写探测失败")));
        put(root, "settings_put", settingsPut);

        // appops: read VIBRATE on our own package, toggle, restore first mode.
        JSONObject appops = new JSONObject();
        put(appops, "available", false);
        put(appops, "probe_op", "VIBRATE");
        put(appops, "error_code", "");
        put(appops, "reason", "");
        if (selfPackage.isEmpty()) {
            put(appops, "error_code", "bridge_context_unavailable");
            put(appops, "reason", "拿不到本应用包名，无法做无副作用的 appops 探测");
        } else {
            ShellExecutor.Result aGet = shell.exec(
                    "appops get " + ShellText.quote(selfPackage) + " VIBRATE", 10);
            String original = parseAppopsMode(aGet.stdout, "VIBRATE");
            if (!aGet.reachedShell()) {
                put(appops, "error_code", aGet.errorCode);
                put(appops, "reason", aGet.error);
            } else if (original.isEmpty()) {
                put(appops, "error_code", "appops_get_unparsed");
                put(appops, "reason", "appops get 未返回可解析的模式："
                        + ShellText.clip(combine(aGet.stdout, aGet.stderr).trim(), 120));
            } else {
                String target = "ignore".equals(original) ? "allow" : "ignore";
                ShellExecutor.Result aSet = shell.exec(
                        "appops set " + ShellText.quote(selfPackage) + " VIBRATE " + target, 10);
                ShellExecutor.Result aVerify = shell.exec(
                        "appops get " + ShellText.quote(selfPackage) + " VIBRATE", 10);
                boolean setOk = aSet.reachedShell() && aSet.exitCode == 0
                        && PmResultParser.shellFailure(aSet.exitCode, aSet.stdout, aSet.stderr,
                        "appops_set_failed", "appops set") == null
                        && target.equals(parseAppopsMode(aVerify.stdout, "VIBRATE"));
                ShellExecutor.Result aRestore = shell.exec(
                        "appops set " + ShellText.quote(selfPackage) + " VIBRATE " + original, 10);
                boolean restoreOk = aRestore.reachedShell() && aRestore.exitCode == 0
                        && PmResultParser.shellFailure(aRestore.exitCode, aRestore.stdout,
                        aRestore.stderr, "appops_restore_failed", "appops restore") == null;
                put(appops, "available", setOk && restoreOk);
                put(appops, "original_mode", original);
                put(appops, "restored", restoreOk);
                put(appops, "error_code", setOk && restoreOk ? ""
                        : failureCode(setOk ? aRestore : aSet, "appops_set_failed"));
                put(appops, "reason", setOk && restoreOk ? "appops set/get 可用并已还原"
                        : failureText(setOk ? aRestore : aSet, "appops 试写或还原失败"));
            }
        }
        put(root, "appops_set", appops);

        // Device Owner preflight.
        JSONObject preflight = preflightDeviceOwner(shell, owner, component, bridgeOwner);
        put(root, "dpm_set_device_owner", preflight);
        boolean ownerActive = bridgeOwner || preflight.optBoolean("already_owner", false);
        put(root, "mode", modeFor(true, ownerActive));
        put(root, "device_owner", ownerSummary(ownerActive, component));
        put(root, "probed_at", System.currentTimeMillis());
        return root;
    }

    /** Lightweight snapshot embedded in every action result. */
    public static JSONObject quick(ShellExecutor shell, DeviceOwnerBridge owner) {
        JSONObject out = new JSONObject();
        ShellExecutor.Result id = shell.exec("id", 8);
        String idText = id.stdout.trim();
        boolean shellOk = id.reachedShell() && id.exitCode == 0 && idText.contains("uid=2000");
        int uid = -1;
        Matcher m = UID.matcher(idText);
        if (m.find()) {
            try { uid = Integer.parseInt(m.group(1)); } catch (Throwable ignored) {}
        }
        boolean ownerActive = owner != null && owner.isDeviceOwner();
        put(out, "mode", modeFor(shellOk, ownerActive));
        put(out, "shell_available", shellOk);
        put(out, "shell_uid", uid);
        put(out, "shell_reason", shellOk ? "" : (id.error.isEmpty()
                ? ShellText.clip(idText.isEmpty() ? id.stderr : idText, 160) : id.error));
        put(out, "device_owner", ownerActive);
        put(out, "device_owner_component", owner == null ? "" : owner.componentString());
        put(out, "detailed", false);
        put(out, "hint", "完整能力矩阵请调用 android_shell_control action=probe_capabilities");
        put(out, "probed_at", System.currentTimeMillis());
        return out;
    }

    /**
     * Checks what would block dpm set-device-owner without running it.
     * Shared by probe_capabilities and activate_device_owner so the two never
     * disagree about whether activation is allowed.
     */
    static JSONObject preflightDeviceOwner(ShellExecutor shell, DeviceOwnerBridge owner,
                                           String component, boolean bridgeOwner) {
        JSONObject out = new JSONObject();
        JSONObject oem = detectOem(shell);
        JSONObject existing = detectExistingOwner(shell, component);
        JSONObject accounts = detectAccounts(shell);
        JSONObject users = detectUsers(shell);
        boolean existingOurs = existing.optBoolean("is_ours", false);
        boolean alreadyOwner = bridgeOwner || existingOurs;

        JSONArray blockers = new JSONArray();
        JSONArray warnings = new JSONArray();
        String deviceOwner = existing.optString("device_owner", "");
        String profileOwner = existing.optString("profile_owner", "");
        if (!alreadyOwner && !deviceOwner.isEmpty()) {
            blockers.put("device_owner_conflict");
        }
        if (!alreadyOwner && !profileOwner.isEmpty()) {
            blockers.put("profile_owner_conflict");
        }
        if (accounts.optBoolean("known", false)) {
            if (accounts.optInt("count", 0) > 0) {
                blockers.put("accounts_conflict");
            }
        } else {
            warnings.put("accounts_unknown");
        }
        if (users.optBoolean("known", false)) {
            if (users.optJSONArray("secondary") != null
                    && users.optJSONArray("secondary").length() > 0) {
                blockers.put("users_conflict");
            }
        } else {
            warnings.put("users_unknown");
        }
        boolean canAttempt = blockers.length() == 0 && !alreadyOwner;
        put(out, "available", alreadyOwner || canAttempt);
        put(out, "already_owner", alreadyOwner);
        put(out, "reason", alreadyOwner ? "already_owner"
                : (blockers.length() == 0 ? "" : blockers.optString(0)));
        put(out, "blockers", blockers);
        put(out, "warnings", warnings);
        put(out, "existing_owner", existing);
        put(out, "accounts", accounts);
        put(out, "users", users);
        put(out, "oem", oem);
        put(out, "component", component);
        put(out, "miui_security_hint", oem.optString("miui_security_hint", ""));
        return out;
    }

    static JSONObject detectOem(ShellExecutor shell) {
        JSONObject out = emptyOem();
        ShellExecutor.Result r = shell.exec(
                "printf 'miui=%s\\n' \"$(getprop ro.miui.ui.version.name)\"; "
                        + "printf 'hyper=%s\\n' \"$(getprop ro.mi.os.version.name)\"; "
                        + "printf 'mfr=%s\\n' \"$(getprop ro.product.manufacturer)\"; "
                        + "printf 'brand=%s\\n' \"$(getprop ro.product.brand)\"; "
                        + "printf 'model=%s\\n' \"$(getprop ro.product.model)\"; "
                        + "printf 'release=%s\\n' \"$(getprop ro.build.version.release)\"; "
                        + "printf 'sdk=%s\\n' \"$(getprop ro.build.version.sdk)\"", 10);
        if (!r.reachedShell()) {
            put(out, "known", false);
            put(out, "error_code", r.errorCode);
            return out;
        }
        String miui = "";
        String hyper = "";
        String mfr = "";
        String brand = "";
        String model = "";
        String release = "";
        String sdk = "";
        for (String line : r.stdout.split("\\r?\\n")) {
            int eq = line.indexOf('=');
            if (eq <= 0) continue;
            String k = line.substring(0, eq).trim();
            String v = line.substring(eq + 1).trim();
            if ("miui".equals(k)) miui = v;
            else if ("hyper".equals(k)) hyper = v;
            else if ("mfr".equals(k)) mfr = v;
            else if ("brand".equals(k)) brand = v;
            else if ("model".equals(k)) model = v;
            else if ("release".equals(k)) release = v;
            else if ("sdk".equals(k)) sdk = v;
        }
        String family = (mfr + " " + brand + " " + model).toLowerCase(Locale.ROOT);
        boolean xiaomi = family.contains("xiaomi") || family.contains("redmi")
                || family.contains("poco");
        String oemName = "other";
        if (!hyper.isEmpty()) oemName = "hyperos";
        else if (!miui.isEmpty()) oemName = "miui";
        else if (xiaomi) oemName = "miui_family";
        boolean miuiFamily = !"other".equals(oemName);
        put(out, "known", true);
        put(out, "name", oemName);
        put(out, "miui_family", miuiFamily);
        put(out, "miui_version", miui);
        put(out, "hyperos_version", hyper);
        put(out, "manufacturer", mfr);
        put(out, "brand", brand);
        put(out, "model", model);
        put(out, "release", release);
        put(out, "sdk", sdk);
        put(out, "miui_security_hint", miuiFamily
                ? "MIUI/HyperOS 可能要求：设置 → 更多设置 → 开发者选项 → 打开「USB 调试（安全设置）」，"
                + "并保持「USB 调试」开启；若该选项不可用，本机无法设置 Device Owner，"
                + "自动降级为纯 shell 2000 能力。"
                : "");
        return out;
    }

    static JSONObject detectExistingOwner(ShellExecutor shell, String ourComponent) {
        JSONObject out = new JSONObject();
        ShellExecutor.Result list = shell.exec("dpm list-owners 2>&1", 10);
        String text = combine(list.stdout, list.stderr);
        String source = "dpm list-owners";
        String listLower = text.toLowerCase(Locale.ROOT);
        boolean dpmSeemsUnsupported = !list.reachedShell()
                || listLower.contains("unknown command")
                || listLower.contains("unknown option")
                || list.exitCode != 0 && (listLower.contains("permission denial")
                || listLower.contains("usage"));
        if (dpmSeemsUnsupported) {
            ShellExecutor.Result dump = shell.exec("dumpsys device_policy 2>&1", 15);
            if (dump.reachedShell()) {
                text = combine(dump.stdout, dump.stderr);
                source = "dumpsys device_policy";
                list = dump;
            }
        }
        put(out, "source", source);
        put(out, "raw", ShellText.clip(text.trim(), 400));
        if (!list.reachedShell()) {
            put(out, "known", false);
            put(out, "device_owner", "");
            put(out, "profile_owner", "");
            put(out, "is_ours", false);
            put(out, "error_code", list.errorCode);
            return out;
        }
        String deviceOwner = "";
        String profileOwner = "";
        String section = "";
        String lower = text.toLowerCase(Locale.ROOT);
        if (lower.contains("no device owner")) {
            put(out, "known", true);
            put(out, "device_owner", "");
            put(out, "profile_owner", "");
            put(out, "is_ours", false);
            return out;
        }
        for (String line : text.split("\\r?\\n")) {
            String low = line.toLowerCase(Locale.ROOT);
            if (low.contains("device owner")) {
                section = "device";
            } else if (low.contains("profile owner")) {
                section = "profile";
            }
            String comp = extractComponent(line);
            if (comp.isEmpty()) {
                continue;
            }
            if ("device".equals(section) && deviceOwner.isEmpty()) {
                deviceOwner = comp;
            } else if ("profile".equals(section) && profileOwner.isEmpty()) {
                profileOwner = comp;
            }
        }
        // Some dumpsys layouts print the owner component on a following line
        // with no section keyword; catching that would mean scanning unrelated
        // admin records, so an explicit marker is required. A blank result is
        // reported as unknown rather than "no owner".
        boolean known = text.toLowerCase(Locale.ROOT).contains("owner") || list.exitCode == 0;
        put(out, "known", known);
        put(out, "device_owner", deviceOwner);
        put(out, "profile_owner", profileOwner);
        boolean ours = sameComponent(deviceOwner, ourComponent)
                || sameComponent(profileOwner, ourComponent);
        put(out, "is_ours", ours);
        if (!known) {
            put(out, "error_code", "owner_probe_unparsed");
        }
        return out;
    }

    static JSONObject detectAccounts(ShellExecutor shell) {
        JSONObject out = new JSONObject();
        ShellExecutor.Result r = shell.exec("dumpsys account 2>&1", 12);
        put(out, "count", 0);
        put(out, "accounts", new JSONArray());
        put(out, "known", false);
        put(out, "error_code", "");
        if (!r.reachedShell()) {
            put(out, "error_code", r.errorCode);
            return out;
        }
        String text = combine(r.stdout, r.stderr);
        String lower = text.toLowerCase(Locale.ROOT);
        if (lower.contains("unknown command") || lower.contains("can't find service")) {
            put(out, "error_code", "account_service_unavailable");
            put(out, "raw", ShellText.clip(text.trim(), 200));
            return out;
        }
        JSONArray list = new JSONArray();
        Matcher block = ACCOUNT_BLOCK.matcher(text);
        while (block.find()) {
            String inside = block.group(1);
            String name = "";
            String type = "";
            Matcher field = ACCOUNT_FIELD.matcher(inside);
            while (field.find()) {
                if ("name".equals(field.group(1))) name = field.group(2);
                else if ("type".equals(field.group(1))) type = field.group(2);
            }
            if (!name.isEmpty() || !type.isEmpty()) {
                JSONObject a = new JSONObject();
                put(a, "name", name);
                put(a, "type", type);
                list.put(a);
            }
        }
        int headerCount = -1;
        Matcher header = ACCOUNT_COUNT.matcher(text);
        if (header.find()) {
            try { headerCount = Integer.parseInt(header.group(1)); } catch (Throwable ignored) {}
        }
        boolean hasMarker = headerCount >= 0 || text.contains("Account {") || lower.contains("accounts:");
        if (!hasMarker && r.exitCode != 0) {
            put(out, "error_code", failureCode(r, "accounts_probe_failed"));
            put(out, "raw", ShellText.clip(text.trim(), 200));
            return out;
        }
        int count = Math.max(list.length(), Math.max(headerCount, 0));
        put(out, "known", hasMarker || r.exitCode == 0);
        put(out, "count", count);
        put(out, "accounts", list);
        return out;
    }

    static JSONObject detectUsers(ShellExecutor shell) {
        JSONObject out = new JSONObject();
        put(out, "known", false);
        put(out, "users", new JSONArray());
        put(out, "secondary", new JSONArray());
        put(out, "error_code", "");
        ShellExecutor.Result r = shell.exec("pm list users 2>&1", 10);
        if (!r.reachedShell()) {
            put(out, "error_code", r.errorCode);
            return out;
        }
        String text = combine(r.stdout, r.stderr);
        JSONArray users = new JSONArray();
        JSONArray secondary = new JSONArray();
        for (String line : text.split("\\r?\\n")) {
            Matcher m = USER_INFO.matcher(line);
            if (!m.find()) continue;
            int id = 0;
            try { id = Integer.parseInt(m.group(1)); } catch (Throwable ignored) {}
            String name = m.group(2) == null ? "" : m.group(2).trim();
            String flags = m.group(3) == null ? "" : m.group(3).trim();
            JSONObject u = new JSONObject();
            put(u, "id", id);
            put(u, "name", name);
            put(u, "flags", flags);
            put(u, "running", line.toLowerCase(Locale.ROOT).contains("running"));
            users.put(u);
            if (id != 0) {
                secondary.put(u);
            }
        }
        boolean known = users.length() > 0 || text.contains("Users:");
        if (!known) {
            put(out, "error_code", failureCode(r, "users_probe_failed"));
            put(out, "raw", ShellText.clip(text.trim(), 200));
            return out;
        }
        put(out, "known", true);
        put(out, "users", users);
        put(out, "secondary", secondary);
        return out;
    }

    static String parseAppopsMode(String text, String op) {
        if (text == null || text.trim().isEmpty()) {
            return "";
        }
        String lower = text.toLowerCase(Locale.ROOT);
        if (lower.contains("no operations") || lower.contains("no such operation")) {
            return "";
        }
        Pattern named = Pattern.compile(
                "(?im)(?:^|\\n)\\s*(?:android:)?" + Pattern.quote(op)
                        + "\\s*[:=]\\s*(allow|ignore|deny|default|foreground|errored|ask)\\b");
        Matcher m = named.matcher(text);
        if (m.find()) {
            return m.group(1).toLowerCase(Locale.ROOT);
        }
        Pattern generic = Pattern.compile(
                "(?i)\\b(?:mode|op)?\\s*[:=]\\s*(allow|ignore|deny|default|foreground|errored|ask)\\b");
        m = generic.matcher(text);
        if (m.find()) {
            return m.group(1).toLowerCase(Locale.ROOT);
        }
        return "";
    }

    static String extractComponent(String text) {
        if (text == null || text.isEmpty()) {
            return "";
        }
        Matcher ci = Pattern.compile("ComponentInfo\\{([^}]+)\\}").matcher(text);
        if (ci.find()) {
            return normalizeComponent(ci.group(1));
        }
        Matcher direct = Pattern.compile(
                "\\b([A-Za-z][A-Za-z0-9_.]*)/([A-Za-z0-9_.$]+)\\b").matcher(text);
        if (direct.find()) {
            return normalizeComponent(direct.group(1) + "/" + direct.group(2));
        }
        return "";
    }

    static boolean sameComponent(String a, String b) {
        String na = normalizeComponent(a);
        String nb = normalizeComponent(b);
        return !na.isEmpty() && na.equals(nb);
    }

    private static String normalizeComponent(String raw) {
        if (raw == null) {
            return "";
        }
        String s = raw.trim();
        int slash = s.indexOf('/');
        if (slash <= 0 || slash + 1 >= s.length()) {
            return s;
        }
        String pkg = s.substring(0, slash);
        String cls = s.substring(slash + 1);
        if (cls.startsWith(".")) {
            cls = pkg + cls;
        }
        return pkg + "/" + cls;
    }

    static String modeFor(boolean shellOk, boolean ownerActive) {
        if (shellOk && ownerActive) return "shell_and_device_owner";
        if (shellOk) return "shell_only";
        if (ownerActive) return "device_owner_only";
        return "unavailable";
    }

    private static JSONObject ownerSummary(boolean active, String component) {
        JSONObject o = new JSONObject();
        put(o, "active", active);
        put(o, "component", component);
        put(o, "persistent_without_shell", active);
        return o;
    }

    private static JSONObject emptyOem() {
        JSONObject oem = new JSONObject();
        put(oem, "known", false);
        put(oem, "name", "");
        put(oem, "miui_family", false);
        put(oem, "manufacturer", "");
        put(oem, "brand", "");
        put(oem, "model", "");
        put(oem, "release", "");
        put(oem, "sdk", "");
        put(oem, "miui_security_hint", "");
        return oem;
    }

    private static String readPmHelp(ShellExecutor shell, boolean pmWorks) {
        ShellExecutor.Result r = shell.exec("pm help 2>&1", 10);
        String text = combine(r.stdout, r.stderr);
        if (pmWorks && text.trim().length() < 16
                && !text.toLowerCase(Locale.ROOT).contains("install")) {
            ShellExecutor.Result plain = shell.exec("pm 2>&1", 8);
            String more = combine(plain.stdout, plain.stderr);
            if (more.length() > text.length()) {
                text = more;
            }
        }
        return text;
    }

    private static boolean hasWord(String lowerText, String word) {
        return Pattern.compile("\\b" + Pattern.quote(word) + "\\b").matcher(lowerText).find();
    }

    private static void putUnavailable(JSONObject root, String key, String code, String reason) {
        JSONObject o = new JSONObject();
        put(o, "available", false);
        put(o, "error_code", code == null ? "" : code);
        put(o, "reason", reason == null ? "" : reason);
        put(root, key, o);
    }

    private static String failureCode(ShellExecutor.Result r, String fallback) {
        if (r == null) return fallback;
        if (!r.available || !r.errorCode.isEmpty()) {
            return r.errorCode.isEmpty() ? "needs_shell" : r.errorCode;
        }
        if (r.timedOut) return "timeout";
        PmResultParser.Verdict v = PmResultParser.shellFailure(
                r.exitCode, r.stdout, r.stderr, fallback, "probe");
        return v == null ? "" : v.errorCode;
    }

    private static String failureText(ShellExecutor.Result r, String fallback) {
        if (r == null) return fallback;
        if (!r.available || !r.errorCode.isEmpty()) {
            return r.error.isEmpty() ? fallback : r.error;
        }
        if (r.timedOut) return "命令超时（timeout）";
        String combined = combine(r.stdout, r.stderr).trim();
        if (combined.isEmpty() && r.exitCode == 0) return "";
        PmResultParser.Verdict v = PmResultParser.shellFailure(
                r.exitCode, r.stdout, r.stderr, "probe_failed", fallback);
        if (v != null) return v.message;
        return combined.isEmpty() ? "退出码 " + r.exitCode : ShellText.clip(combined, 200);
    }

    private static String combine(String a, String b) {
        String x = a == null ? "" : a;
        String y = b == null ? "" : b;
        if (x.isEmpty()) return y;
        if (y.isEmpty()) return x;
        return x + "\n" + y;
    }

    private static void put(JSONObject o, String key, Object value) {
        try {
            o.put(key, value);
        } catch (org.json.JSONException e) {
            throw new IllegalStateException(e);
        }
    }
}
