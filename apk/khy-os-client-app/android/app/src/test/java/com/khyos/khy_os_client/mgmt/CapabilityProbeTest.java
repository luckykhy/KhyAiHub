package com.khyos.khy_os_client.mgmt;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/** Capability probe: happy path, shell outage, owner outage and conflicts. */
public class CapabilityProbeTest {

    private static FakeShellExecutor wireHappy(FakeShellExecutor sh) {
        final String[] appopMode = {"allow"};
        sh.whenContains("getenforce",
                (cmd, in) -> ShellExecutor.Result.of(0, "Enforcing\nu:r:shell:s0\n", "", false));
        sh.whenContains("printf khy-probe",
                (cmd, in) -> ShellExecutor.Result.of(0, "khy-probe\n", "", false));
        sh.whenContains("pm path android",
                (cmd, in) -> ShellExecutor.Result.of(0,
                        "package:/system/framework/framework-res.apk\n", "", false));
        sh.whenContains("pm help 2>&1",
                (cmd, in) -> ShellExecutor.Result.of(0,
                        "usage: pm [list|path|install|install-create|install-write|install-commit"
                                + "|uninstall|grant|revoke|disable-user|hide|suspend]\n", "", false));
        sh.whenContains("settings put global",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        sh.whenContains("settings get global",
                (cmd, in) -> ShellExecutor.Result.of(0, "1\n", "", false));
        sh.whenContains("settings delete global",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        sh.whenContains("appops get",
                (cmd, in) -> ShellExecutor.Result.of(0, "VIBRATE: " + appopMode[0] + "\n", "", false));
        sh.whenContains("appops set", (cmd, in) -> {
            if (cmd.endsWith(" ignore")) appopMode[0] = "ignore";
            else if (cmd.endsWith(" allow")) appopMode[0] = "allow";
            else if (cmd.endsWith(" deny")) appopMode[0] = "deny";
            return ShellExecutor.Result.of(0, "", "", false);
        });
        sh.whenContains("dpm list-owners",
                (cmd, in) -> ShellExecutor.Result.of(0, "No device owner\n", "", false));
        sh.whenContains("dumpsys account",
                (cmd, in) -> ShellExecutor.Result.of(0, "Accounts: 0\n", "", false));
        sh.whenContains("pm list users",
                (cmd, in) -> ShellExecutor.Result.of(0,
                        "Users:\n  UserInfo{0:Owner:c13} running\n", "", false));
        sh.whenContains("ro.miui.ui.version.name", (cmd, in) -> ShellExecutor.Result.of(0,
                "miui=\nhyper=\nmfr=Google\nbrand=google\nmodel=Pixel\nrelease=16\nsdk=36\n",
                "", false));
        return sh;
    }

    @Test
    public void happyPathReportsEveryCapabilityTrue() throws Exception {
        FakeShellExecutor sh = wireHappy(new FakeShellExecutor());
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");

        assertTrue(p.getJSONObject("shell_2000").getBoolean("available"));
        assertEquals(2000, p.getJSONObject("shell_2000").getInt("uid"));
        assertTrue(p.getJSONObject("tmp_writable").getBoolean("available"));
        assertTrue(p.getJSONObject("pm_install").getBoolean("available"));
        assertTrue(p.getJSONObject("pm_install_session").getBoolean("available"));
        assertTrue(p.getJSONObject("pm_permission").getBoolean("available"));
        assertTrue(p.getJSONObject("pm_package_state").getBoolean("available"));
        assertTrue(p.getJSONObject("settings_put").getBoolean("available"));
        assertTrue(p.getJSONObject("settings_put").getBoolean("cleanup_ok"));
        assertTrue(p.getJSONObject("settings_get").getBoolean("available"));
        assertTrue(p.getJSONObject("appops_set").getBoolean("available"));
        assertTrue(p.getJSONObject("appops_set").getBoolean("restored"));
        assertEquals("allow", p.getJSONObject("appops_set").getString("original_mode"));
        assertEquals("Enforcing", p.getJSONObject("selinux").getString("mode"));
        assertEquals("u:r:shell:s0", p.getJSONObject("selinux").getString("context"));
        assertTrue(p.getJSONObject("selinux").getBoolean("shell_domain_boundary"));

        JSONObject dpm = p.getJSONObject("dpm_set_device_owner");
        assertTrue(dpm.getBoolean("available"));
        assertFalse(dpm.getBoolean("already_owner"));
        assertEquals(0, dpm.getJSONArray("blockers").length());
        assertEquals("other", dpm.getJSONObject("oem").getString("name"));
        assertEquals("shell_only", p.getString("mode"));
        assertFalse(p.getJSONObject("device_owner").getBoolean("active"));
    }

    @Test
    public void ownerActiveMovesModeToShellAndDeviceOwner() throws Exception {
        FakeShellExecutor sh = wireHappy(new FakeShellExecutor());
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        bridge.owner = true;
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");
        assertEquals("shell_and_device_owner", p.getString("mode"));
        assertTrue(p.getJSONObject("device_owner").getBoolean("active"));
        assertTrue(p.getJSONObject("dpm_set_device_owner").getBoolean("already_owner"));
    }

    @Test
    public void shellUnavailableStillReportsPersistentDeviceOwnerOnlyMode() throws Exception {
        FakeShellExecutor sh = new FakeShellExecutor();
        sh.available = false;
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        bridge.owner = true;
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");
        assertEquals("device_owner_only", p.getString("mode"));
        assertFalse(p.getJSONObject("shell_2000").getBoolean("available"));
        assertEquals("needs_shell", p.getJSONObject("shell_2000").getString("error_code"));
        assertTrue(p.getJSONObject("device_owner").getBoolean("active"));
        assertTrue(p.getJSONObject("dpm_set_device_owner").getBoolean("already_owner"));
        assertFalse(p.getJSONObject("pm_install").getBoolean("available"));
        assertTrue(p.getJSONObject("device_owner").getBoolean("persistent_without_shell"));
    }

    @Test
    public void accountConflictBlocksDeviceOwnerWithStructuredReason() throws Exception {
        FakeShellExecutor sh = new FakeShellExecutor();
        sh.whenContains("dumpsys account", (cmd, in) -> ShellExecutor.Result.of(0,
                "Accounts: 1\n  Account {name=user@example.com, type=com.google}\n", "", false));
        wireHappy(sh);
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");
        JSONObject dpm = p.getJSONObject("dpm_set_device_owner");
        assertFalse(dpm.getBoolean("available"));
        assertEquals("accounts_conflict", dpm.getString("reason"));
        assertTrue(arrayContains(dpm.getJSONArray("blockers"), "accounts_conflict"));
        JSONObject accounts = dpm.getJSONObject("accounts");
        assertTrue(accounts.getBoolean("known"));
        assertEquals(1, accounts.getInt("count"));
        assertEquals("user@example.com",
                accounts.getJSONArray("accounts").getJSONObject(0).getString("name"));
        assertEquals("shell_only", p.getString("mode"));
    }

    @Test
    public void secondaryUserAndWorkProfileBlockDeviceOwner() throws Exception {
        FakeShellExecutor sh = new FakeShellExecutor();
        sh.whenContains("pm list users", (cmd, in) -> ShellExecutor.Result.of(0,
                "Users:\n  UserInfo{0:Owner:c13} running\n"
                        + "  UserInfo{10:Work profile:30} running\n", "", false));
        wireHappy(sh);
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");
        JSONObject dpm = p.getJSONObject("dpm_set_device_owner");
        assertEquals("users_conflict", dpm.getString("reason"));
        assertTrue(arrayContains(dpm.getJSONArray("blockers"), "users_conflict"));
        assertEquals(1, dpm.getJSONObject("users").getJSONArray("secondary").length());
        assertEquals(10, dpm.getJSONObject("users").getJSONArray("secondary")
                .getJSONObject(0).getInt("id"));
    }

    @Test
    public void existingOtherOwnerBlocksDeviceOwner() throws Exception {
        FakeShellExecutor sh = new FakeShellExecutor();
        sh.whenContains("dpm list-owners", (cmd, in) -> ShellExecutor.Result.of(0,
                "Device Owner: com.other.app/.Admin\n", "", false));
        wireHappy(sh);
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");
        JSONObject dpm = p.getJSONObject("dpm_set_device_owner");
        assertFalse(dpm.getBoolean("available"));
        assertEquals("device_owner_conflict", dpm.getString("reason"));
        assertEquals("com.other.app/com.other.app.Admin",
                dpm.getJSONObject("existing_owner").getString("device_owner"));
        assertFalse(dpm.getJSONObject("existing_owner").getBoolean("is_ours"));
    }

    @Test
    public void miuiFamilyIsDetectedWithSecuritySettingsHint() throws Exception {
        FakeShellExecutor sh = new FakeShellExecutor();
        sh.whenContains("ro.miui.ui.version.name", (cmd, in) -> ShellExecutor.Result.of(0,
                "miui=14\nhyper=OS2.0\nmfr=Xiaomi\nbrand=Xiaomi\nmodel=23127PN0CC\n"
                        + "release=14\nsdk=34\n", "", false));
        wireHappy(sh);
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");
        JSONObject oem = p.getJSONObject("dpm_set_device_owner").getJSONObject("oem");
        assertEquals("hyperos", oem.getString("name"));
        assertTrue(oem.getBoolean("miui_family"));
        assertTrue(oem.getString("miui_security_hint").contains("USB 调试（安全设置）"));
    }

    @Test
    public void selinuxDeniedOnSettingsMarksCapabilityUnavailable() throws Exception {
        FakeShellExecutor sh = new FakeShellExecutor();
        sh.whenContains("settings put global", (cmd, in) -> ShellExecutor.Result.of(
                1, "", "avc: denied { write } for service=settings", false));
        wireHappy(sh);
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        JSONObject p = CapabilityProbe.probe(sh, bridge, "tok");
        JSONObject settings = p.getJSONObject("settings_put");
        assertFalse(settings.getBoolean("available"));
        assertEquals("selinux_denied", settings.getString("error_code"));
    }

    @Test
    public void quickSnapshotTracksShellAndOwnerSeparately() throws Exception {
        FakeShellExecutor up = new FakeShellExecutor();
        FakeDeviceOwnerBridge bridge = new FakeDeviceOwnerBridge();
        JSONObject q = CapabilityProbe.quick(up, bridge);
        assertEquals("shell_only", q.getString("mode"));
        assertTrue(q.getBoolean("shell_available"));
        assertEquals(2000, q.getInt("shell_uid"));

        FakeShellExecutor down = new FakeShellExecutor();
        down.available = false;
        bridge.owner = true;
        JSONObject q2 = CapabilityProbe.quick(down, bridge);
        assertEquals("device_owner_only", q2.getString("mode"));
        assertFalse(q2.getBoolean("shell_available"));
        assertTrue(q2.getBoolean("device_owner"));
    }

    private static boolean arrayContains(JSONArray arr, String value) {
        for (int i = 0; i < arr.length(); i++) {
            if (value.equals(arr.optString(i))) return true;
        }
        return false;
    }
}
