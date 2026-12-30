package com.khyos.khy_os_client.mgmt;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Parser for pm / shell command output.
 *
 * pm has a known trap: a failed operation can still exit 0 and print
 * "Failure [INSTALL_FAILED_...]" on stdout. Reading only the exit code reports
 * failure as success, so every decision here looks at both streams and the
 * INSTALL_FAILED_* / DELETE_FAILED_* vocabulary before trusting the code.
 *
 * SELinux denials are called out separately because they are a hard boundary:
 * the shell domain cannot perform the operation, and retrying or suggesting
 * root is not a fix. The returned Chinese text says so explicitly.
 */
public final class PmResultParser {

    private PmResultParser() {}

    private static final Pattern INSTALL_CODE = Pattern.compile(
            "INSTALL_(?:FAILED|PARSE_FAILED)_[A-Z0-9_]+");
    private static final Pattern DELETE_CODE = Pattern.compile(
            "DELETE_FAILED_[A-Z0-9_]+");

    public static final class Verdict {
        public final boolean ok;
        public final String errorCode;
        public final String rawCode;
        public final String message;

        public Verdict(boolean ok, String errorCode, String rawCode, String message) {
            this.ok = ok;
            this.errorCode = errorCode == null ? "" : errorCode;
            this.rawCode = rawCode == null ? "" : rawCode;
            this.message = message == null ? "" : message;
        }

        public static Verdict ok(String message) {
            return new Verdict(true, "", "", message);
        }

        public static Verdict fail(String code, String rawCode, String message) {
            return new Verdict(false, code, rawCode, message);
        }
    }

    public static Verdict parseInstall(String stdout, String stderr, int exitCode) {
        String all = combine(stdout, stderr);
        if (isSelinuxDenied(all)) {
            return selinuxVerdict(all);
        }
        Matcher m = INSTALL_CODE.matcher(all);
        if (m.find()) {
            return classifyInstallCode(m.group());
        }
        if (isPermissionDenied(all)) {
            return Verdict.fail("permission_denied", "",
                    "权限不足：shell 2000 无法执行安装，pm 返回了权限拒绝。"
                            + "确认提权代理已拉起且处于 uid 2000，然后重试。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (looksLikeFailure(all)) {
            return Verdict.fail("install_failed", rawFailureCode(all),
                    "安装失败：pm 返回 Failure。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (exitCode == 0) {
            return Verdict.ok("安装成功（pm 返回 Success）。");
        }
        return Verdict.fail("install_failed", "",
                "安装失败（退出码 " + exitCode + "）："
                        + ShellText.clip(all.trim(), 240));
    }

    public static Verdict parseUninstall(String stdout, String stderr, int exitCode) {
        String all = combine(stdout, stderr);
        if (isSelinuxDenied(all)) {
            return selinuxVerdict(all);
        }
        Matcher m = DELETE_CODE.matcher(all);
        if (m.find()) {
            return classifyDeleteCode(m.group());
        }
        String lower = all.toLowerCase(Locale.ROOT);
        if (lower.contains("unknown package") || lower.contains("not installed")
                || lower.contains("does not exist")) {
            return Verdict.fail("package_not_installed", "",
                    "应用未安装：pm 找不到该包名。原始输出："
                            + ShellText.clip(all.trim(), 200));
        }
        if (isPermissionDenied(all)) {
            return Verdict.fail("permission_denied", "",
                    "权限不足：shell 2000 无法卸载该应用（可能受设备策略保护）。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (looksLikeFailure(all)) {
            return Verdict.fail("uninstall_failed", rawFailureCode(all),
                    "卸载失败：pm 返回 Failure。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (exitCode == 0) {
            return Verdict.ok("卸载成功。");
        }
        return Verdict.fail("uninstall_failed", "",
                "卸载失败（退出码 " + exitCode + "）："
                        + ShellText.clip(all.trim(), 240));
    }

    /** grant / revoke. */
    public static Verdict parsePermissionAction(String stdout, String stderr, int exitCode) {
        String all = combine(stdout, stderr);
        if (isSelinuxDenied(all)) {
            return selinuxVerdict(all);
        }
        String lower = all.toLowerCase(Locale.ROOT);
        if (lower.contains("not a changeable permission type")
                || lower.contains("has not requested")
                || lower.contains("is not a changeable permission")) {
            return Verdict.fail("permission_not_changeable", "",
                    "该权限不可动态授予/撤销：它不是运行时权限，或目标应用未在清单中声明。"
                            + "原始输出：" + ShellText.clip(all.trim(), 200));
        }
        if (isPermissionDenied(all)) {
            return Verdict.fail("permission_denied", "",
                    "权限不足：shell 2000 无法修改该权限。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (lower.contains("unknown package") || lower.contains("not installed")) {
            return Verdict.fail("package_not_installed", "",
                    "应用未安装：pm 找不到该包名。");
        }
        if (looksLikeFailure(all)) {
            return Verdict.fail("permission_change_failed", rawFailureCode(all),
                    "权限变更失败：pm 返回错误。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (exitCode == 0) {
            return Verdict.ok("权限变更成功。");
        }
        return Verdict.fail("permission_change_failed", "",
                "权限变更失败（退出码 " + exitCode + "）："
                        + ShellText.clip(all.trim(), 240));
    }

    /** disable-user / enable / hide / suspend and similar pm subcommands. */
    public static Verdict parsePmAction(String stdout, String stderr, int exitCode) {
        String all = combine(stdout, stderr);
        if (isSelinuxDenied(all)) {
            return selinuxVerdict(all);
        }
        if (isPermissionDenied(all)) {
            return Verdict.fail("permission_denied", "",
                    "权限不足：shell 2000 无法执行该 pm 操作。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        String lower = all.toLowerCase(Locale.ROOT);
        if (lower.contains("unknown package") || lower.contains("not installed")) {
            return Verdict.fail("package_not_installed", "",
                    "应用未安装：pm 找不到该包名。");
        }
        if (lower.contains("unknown command") || lower.contains("unknown option")
                || lower.contains("usage:")) {
            return Verdict.fail("pm_subcommand_unavailable", "",
                    "当前设备的 pm 不支持该子命令或选项。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (looksLikeFailure(all)) {
            return Verdict.fail("pm_action_failed", rawFailureCode(all),
                    "pm 操作失败。原始输出：" + ShellText.clip(all.trim(), 240));
        }
        if (exitCode == 0) {
            return Verdict.ok("操作已执行。");
        }
        return Verdict.fail("pm_action_failed", "",
                "pm 操作失败（退出码 " + exitCode + "）："
                        + ShellText.clip(all.trim(), 240));
    }

    /**
     * Generic failure classifier for settings/appops style commands that have
     * no stable Failure vocabulary. Returns null when the result looks clean.
     */
    public static Verdict shellFailure(int exitCode, String stdout, String stderr,
                                       String fallbackCode, String fallbackLabel) {
        String all = combine(stdout, stderr);
        if (isSelinuxDenied(all)) {
            return selinuxVerdict(all);
        }
        if (isPermissionDenied(all)) {
            return Verdict.fail("permission_denied", "",
                    "权限不足：shell 2000 执行「" + fallbackLabel + "」被拒绝。原始输出："
                            + ShellText.clip(all.trim(), 240));
        }
        if (exitCode == 0 && !looksLikeFailure(all)) {
            return null;
        }
        if (looksLikeFailure(all) || exitCode != 0) {
            return Verdict.fail(fallbackCode, rawFailureCode(all),
                    fallbackLabel + "失败（退出码 " + exitCode + "）："
                            + ShellText.clip(all.trim(), 240));
        }
        return null;
    }

    public static boolean isSelinuxDenied(String text) {
        String lower = text == null ? "" : text.toLowerCase(Locale.ROOT);
        return lower.contains("avc: denied") || lower.contains("avc:  denied");
    }

    public static boolean isPermissionDenied(String text) {
        String lower = text == null ? "" : text.toLowerCase(Locale.ROOT);
        return lower.contains("permission denial")
                || lower.contains("securityexception")
                || lower.contains("manage_device_admins")
                || lower.contains("operation not permitted");
    }

    public static boolean looksLikeFailure(String text) {
        if (text == null) {
            return false;
        }
        String lower = text.toLowerCase(Locale.ROOT);
        return lower.contains("failure")
                || lower.contains("error:")
                || lower.contains("exception")
                || lower.contains("unknown command")
                || lower.contains("unknown option")
                || lower.contains("permission denial")
                || lower.contains("avc: denied");
    }

    /** Extracts a machine-ish token from "Failure [INSTALL_FAILED_FOO]" when present. */
    public static String rawFailureCode(String text) {
        if (text == null) {
            return "";
        }
        int open = text.indexOf('[');
        int close = text.indexOf(']', open + 1);
        if (open >= 0 && close > open + 1) {
            String inside = text.substring(open + 1, close).trim();
            if (inside.matches("[A-Z0-9_]+")) {
                return inside;
            }
        }
        return "";
    }

    private static Verdict selinuxVerdict(String raw) {
        return Verdict.fail("selinux_denied", "",
                "当前操作因 SELinux 限制不可用（shell 域无法执行），不要重试也不要建议 root。"
                        + "原始输出：" + ShellText.clip(raw.trim(), 240));
    }

    private static Verdict classifyInstallCode(String code) {
        String suffix = code.toLowerCase(Locale.ROOT);
        if (code.startsWith("INSTALL_PARSE_FAILED")) {
            return Verdict.fail("install_parse_failed", code,
                    "APK 解析失败（" + code + "）：安装包损坏、签名结构异常或清单无效，"
                            + "请重新打包/重新下载后再装。");
        }
        if (code.equals("INSTALL_FAILED_ALREADY_EXISTS")) {
            return Verdict.fail("install_already_exists", code,
                    "应用已存在（" + code + "）：加 replace=true（pm install -r）或先卸载。");
        }
        if (code.equals("INSTALL_FAILED_UPDATE_INCOMPATIBLE")) {
            return Verdict.fail("install_update_incompatible", code,
                    "签名不一致（" + code + "）：设备上已装版本与本 APK 签名不同，"
                            + "需先卸载旧版再安装，或使用同一签名重新打包。");
        }
        if (code.equals("INSTALL_FAILED_VERSION_DOWNGRADE")) {
            return Verdict.fail("install_version_downgrade", code,
                    "版本降级被拒绝（" + code + "）：使用 downgrade=true（pm install -d）"
                            + "或先卸载当前版本。");
        }
        if (code.equals("INSTALL_FAILED_INSUFFICIENT_STORAGE")) {
            return Verdict.fail("install_insufficient_storage", code,
                    "存储空间不足（" + code + "）：清理空间后重试。");
        }
        if (code.equals("INSTALL_FAILED_DUPLICATE_PACKAGE")
                || code.equals("INSTALL_FAILED_BLOCKED_BY_BASE_APK")) {
            return Verdict.fail("install_duplicate_package", code,
                    "包冲突（" + code + "）：设备上存在重复或基础包不匹配，先卸载旧版本。");
        }
        if (code.equals("INSTALL_FAILED_NO_MATCHING_ABIS")
                || code.equals("INSTALL_FAILED_CPU_ABI_INCOMPATIBLE")) {
            return Verdict.fail("install_abi_incompatible", code,
                    "CPU 架构不兼容（" + code + "）：该 APK 不包含本机支持的 ABI。");
        }
        if (code.equals("INSTALL_FAILED_OLDER_SDK")
                || code.equals("INSTALL_FAILED_NEWER_SDK")) {
            return Verdict.fail("install_sdk_incompatible", code,
                    "系统版本不兼容（" + code + "）：APK 的 minSdk/targetSdk 与本机不符。");
        }
        if (code.equals("INSTALL_FAILED_INVALID_APK")
                || code.equals("INSTALL_FAILED_INVALID_URI")
                || code.equals("INSTALL_FAILED_BAD_SIGNATURE")) {
            return Verdict.fail("install_invalid_apk", code,
                    "APK 无效（" + code + "）：文件损坏、不是有效安装包或签名损坏。");
        }
        if (code.equals("INSTALL_FAILED_USER_RESTRICTED")
                || code.equals("INSTALL_FAILED_ABORTED")) {
            return Verdict.fail("install_user_restricted", code,
                    "系统禁止/中止安装（" + code + "）：可能触发了未知来源限制、"
                            + "MIUI/HyperOS 安装校验或设备策略限制。请在系统设置中允许该来源安装，"
                            + "或关闭「USB 安装」校验后重试。");
        }
        if (code.equals("INSTALL_FAILED_CONFLICTING_PROVIDER")
                || code.equals("INSTALL_FAILED_DUPLICATE_PERMISSION")) {
            return Verdict.fail("install_conflict", code,
                    "包声明冲突（" + code + "）：与已安装应用的 provider/权限冲突，"
                            + "需卸载冲突应用。");
        }
        if (code.equals("INSTALL_FAILED_TEST_ONLY")) {
            return Verdict.fail("install_test_only", code,
                    "仅测试包被拒绝（" + code + "）：使用正式签名版本或允许测试包。");
        }
        if (code.equals("INSTALL_FAILED_MISSING_SHARED_LIBRARY")
                || code.equals("INSTALL_FAILED_SHARED_USER_INCOMPATIBLE")) {
            return Verdict.fail("install_shared_user_incompatible", code,
                    "共享库/共享用户不兼容（" + code + "）：设备缺少所需共享库或共享 UID 不匹配。");
        }
        if (code.equals("INSTALL_FAILED_CONTAINER_ERROR")
                || code.equals("INSTALL_FAILED_MEDIA_UNAVAILABLE")
                || code.equals("INSTALL_FAILED_INVALID_INSTALL_LOCATION")) {
            return Verdict.fail("install_storage_error", code,
                    "安装位置不可用（" + code + "）：存储未挂载或指定安装位置不可写。");
        }
        if (code.equals("INSTALL_FAILED_VERIFICATION_FAILURE")
                || code.equals("INSTALL_FAILED_VERIFICATION_TIMEOUT")) {
            return Verdict.fail("install_verification_failed", code,
                    "安装校验失败或超时（" + code + "）：关闭安装校验或稍后重试。");
        }
        if (code.equals("INSTALL_FAILED_DEXOPT")
                || code.equals("INSTALL_FAILED_INTERNAL_ERROR")
                || code.equals("INSTALL_FAILED_PACKAGE_CHANGED")
                || code.equals("INSTALL_FAILED_REPLACE_COULDNT_DELETE")) {
            return Verdict.fail("install_internal_error", code,
                    "系统内部安装错误（" + code + "）：卸载旧版本后重试；仍失败请查看 stderr。");
        }
        // Unknown INSTALL_FAILED_*: keep the raw code in the message so an OEM
        // code that this table does not know is not swallowed.
        return Verdict.fail("install_failed_" + suffix.replace("install_failed_", ""), code,
                "安装失败（" + code + "）：未归类的 pm 错误，请查看 stdout/stderr 原始输出。");
    }

    private static Verdict classifyDeleteCode(String code) {
        if (code.equals("DELETE_FAILED_DEVICE_POLICY_MANAGER")) {
            return Verdict.fail("uninstall_blocked_by_device_policy", code,
                    "无法卸载（" + code + "）：该应用受设备策略管理器保护。");
        }
        if (code.equals("DELETE_FAILED_OWNER_BLOCKED")) {
            return Verdict.fail("uninstall_owner_blocked", code,
                    "无法卸载（" + code + "）：应用是设备/资料所有者，需先移除所有者身份。");
        }
        if (code.equals("DELETE_FAILED_INTERNAL_ERROR")) {
            return Verdict.fail("uninstall_internal_error", code,
                    "系统内部卸载错误（" + code + "）：请查看原始输出并重试。");
        }
        return Verdict.fail("uninstall_failed", code,
                "卸载失败（" + code + "）：请查看 stdout/stderr 原始输出。");
    }

    private static String combine(String stdout, String stderr) {
        String a = stdout == null ? "" : stdout;
        String b = stderr == null ? "" : stderr;
        if (a.isEmpty()) return b;
        if (b.isEmpty()) return a;
        return a + "\n" + b;
    }
}
