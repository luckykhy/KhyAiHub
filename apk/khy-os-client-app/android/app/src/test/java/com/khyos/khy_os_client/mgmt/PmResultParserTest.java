package com.khyos.khy_os_client.mgmt;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** Parsers for pm output, especially the exit-0-with-Failure trap. */
public class PmResultParserTest {

    @Test
    public void installSuccessOnExitZero() {
        PmResultParser.Verdict v = PmResultParser.parseInstall("Success\n", "", 0);
        assertTrue(v.ok);
        assertEquals("", v.errorCode);
    }

    @Test
    public void installFailureTextOnExitZeroIsNotSuccess() {
        PmResultParser.Verdict v = PmResultParser.parseInstall(
                "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]\n", "", 0);
        assertFalse(v.ok);
        assertEquals("install_update_incompatible", v.errorCode);
        assertEquals("INSTALL_FAILED_UPDATE_INCOMPATIBLE", v.rawCode);
        assertTrue(v.message.contains("签名不一致"));
    }

    @Test
    public void installUserRestrictedMentionsOemInstallGate() {
        PmResultParser.Verdict v = PmResultParser.parseInstall(
                "Failure [INSTALL_FAILED_USER_RESTRICTED]", "", 0);
        assertFalse(v.ok);
        assertEquals("install_user_restricted", v.errorCode);
        assertTrue(v.message.contains("MIUI/HyperOS"));
    }

    @Test
    public void installParseFailureIsMappedToInvalidApkFamily() {
        PmResultParser.Verdict v = PmResultParser.parseInstall(
                "Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES]", "", 0);
        assertFalse(v.ok);
        assertEquals("install_parse_failed", v.errorCode);
        assertTrue(v.message.contains("APK 解析失败"));
    }

    @Test
    public void installDowngradeIsMappedToActionableFix() {
        PmResultParser.Verdict v = PmResultParser.parseInstall(
                "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]", "", 0);
        assertEquals("install_version_downgrade", v.errorCode);
        assertTrue(v.message.contains("downgrade=true"));
    }

    @Test
    public void selinuxDenialIsSeparatedAndNeverSuggestsRoot() {
        PmResultParser.Verdict v = PmResultParser.parseInstall("",
                "avc: denied { read } for service=package scontext=u:r:shell:s0", 1);
        assertFalse(v.ok);
        assertEquals("selinux_denied", v.errorCode);
        assertTrue(v.message.contains("SELinux 限制不可用"));
        assertTrue(v.message.contains("不要建议 root"));
    }

    @Test
    public void permissionDenialIsReportedAsPermissionDenied() {
        PmResultParser.Verdict p = PmResultParser.parseInstall("",
                "java.lang.SecurityException: Permission Denial: install requires INSTALL_PACKAGES", 1);
        assertEquals("permission_denied", p.errorCode);
        assertTrue(p.message.contains("权限不足"));
    }

    @Test
    public void uninstallMapsDeleteFailuresAndMissingPackages() {
        PmResultParser.Verdict ok = PmResultParser.parseUninstall("Success\n", "", 0);
        assertTrue(ok.ok);
        PmResultParser.Verdict missing = PmResultParser.parseUninstall(
                "Failure [DELETE_FAILED_INTERNAL_ERROR]\n", "Unknown package: com.foo", 1);
        assertEquals("uninstall_internal_error", missing.errorCode);
        PmResultParser.Verdict notInstalled = PmResultParser.parseUninstall(
                "", "Unknown package: com.foo", 1);
        assertEquals("package_not_installed", notInstalled.errorCode);
        PmResultParser.Verdict policy = PmResultParser.parseUninstall(
                "Failure [DELETE_FAILED_DEVICE_POLICY_MANAGER]", "", 0);
        assertEquals("uninstall_blocked_by_device_policy", policy.errorCode);
    }

    @Test
    public void permissionActionRecognizesNonChangeablePermission() {
        PmResultParser.Verdict v = PmResultParser.parsePermissionAction(
                "Error: Permission android.permission.INTERNET is not a changeable permission type",
                "", 1);
        assertFalse(v.ok);
        assertEquals("permission_not_changeable", v.errorCode);
    }

    @Test
    public void genericPmActionMapsUnknownSubcommand() {
        PmResultParser.Verdict v = PmResultParser.parsePmAction(
                "Unknown command: suspend", "", 1);
        assertFalse(v.ok);
        assertEquals("pm_subcommand_unavailable", v.errorCode);
    }

    @Test
    public void shellFailureReturnsNullForCleanOutputAndNonNullForFailures() {
        assertNull(PmResultParser.shellFailure(0, "300\n", "", "setting_put_failed", "settings put"));
        PmResultParser.Verdict cleanButExitOne = PmResultParser.shellFailure(
                1, "", "Error: denied", "setting_put_failed", "settings put");
        assertNotNull(cleanButExitOne);
        assertEquals("setting_put_failed", cleanButExitOne.errorCode);
        PmResultParser.Verdict avc = PmResultParser.shellFailure(
                0, "avc: denied { write }", "", "setting_put_failed", "settings put");
        assertEquals("selinux_denied", avc.errorCode);
    }
}
