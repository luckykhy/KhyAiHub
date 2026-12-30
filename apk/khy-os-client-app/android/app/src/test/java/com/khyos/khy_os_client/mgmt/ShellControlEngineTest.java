package com.khyos.khy_os_client.mgmt;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;

import java.io.IOException;
import java.util.HashMap;
import java.util.Map;

/** End-to-end action tests against fake shell/DPM/journal/file dependencies. */
public class ShellControlEngineTest {

    private static final class MemoryStore implements SettingsJournal.Store {
        JSONObject saved;

        @Override
        public JSONObject load() {
            if (saved == null) return new JSONObject();
            try {
                return new JSONObject(saved.toString());
            } catch (org.json.JSONException e) {
                throw new IllegalStateException(e);
            }
        }

        @Override
        public void save(JSONObject data) {
            try {
                saved = new JSONObject(data.toString());
            } catch (org.json.JSONException e) {
                throw new IllegalStateException(e);
            }
        }
    }

    private static final class FakeFiles implements LocalFileReader {
        final Map<String, byte[]> data = new HashMap<>();

        @Override
        public boolean exists(String path) {
            return data.containsKey(path);
        }

        @Override
        public long length(String path) {
            byte[] b = data.get(path);
            return b == null ? -1 : b.length;
        }

        @Override
        public byte[] read(String path, long offset, int maxBytes) throws IOException {
            byte[] b = data.get(path);
            if (b == null || offset >= b.length) return new byte[0];
            int len = (int) Math.min(maxBytes, b.length - offset);
            byte[] out = new byte[len];
            System.arraycopy(b, (int) offset, out, 0, len);
            return out;
        }
    }

    private FakeShellExecutor shell;
    private FakeDeviceOwnerBridge bridge;
    private SettingsJournal journal;
    private FakeFiles files;
    private ShellControlEngine engine;

    @Before
    public void setUp() {
        shell = new FakeShellExecutor();
        bridge = new FakeDeviceOwnerBridge();
        journal = new SettingsJournal(new MemoryStore());
        files = new FakeFiles();
        engine = new ShellControlEngine(shell, bridge, journal, files, "tok");
    }

    private JSONObject run(String action, JSONObject args) {
        return engine.run(action, args);
    }

    private static boolean arrayContains(JSONArray arr, String value) {
        for (int i = 0; i < arr.length(); i++) {
            if (value.equals(arr.optString(i))) return true;
        }
        return false;
    }

    private void wireInstallStage() {
        shell.whenContains("cp -- ", (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        shell.whenContains("stat -c %s", (cmd, in) -> {
            if (cmd.contains("-1.apk")) return ShellExecutor.Result.of(0, "20\n", "", false);
            if (cmd.contains("-0.apk")) return ShellExecutor.Result.of(0, "100\n", "", false);
            return ShellExecutor.Result.of(0, "12345\n", "", false);
        });
    }

    private void wireOwnerPreflight() {
        shell.whenContains("dpm list-owners",
                (cmd, in) -> ShellExecutor.Result.of(0, "No device owner\n", "", false));
        shell.whenContains("dumpsys account",
                (cmd, in) -> ShellExecutor.Result.of(0, "Accounts: 0\n", "", false));
        shell.whenContains("pm list users",
                (cmd, in) -> ShellExecutor.Result.of(0,
                        "Users:\n  UserInfo{0:Owner:c13} running\n", "", false));
        shell.whenContains("ro.miui.ui.version.name", (cmd, in) -> ShellExecutor.Result.of(0,
                "miui=\nhyper=\nmfr=Google\nbrand=google\nmodel=Pixel\nrelease=16\nsdk=36\n",
                "", false));
    }

    // ── install / uninstall ────────────────────────────────────────────────

    @Test
    public void installApkStagesToLocalTmpUsesReplaceDumpAndCleansUp() throws Exception {
        wireInstallStage();
        shell.whenContains("pm install -r -d",
                (cmd, in) -> ShellExecutor.Result.of(0, "Success\n", "", false));
        JSONObject r = run("install_apk",
                new JSONObject().put("path", "/sdcard/Download/app.apk"));
        assertTrue(r.getString("message"), r.getBoolean("ok"));
        assertEquals("", r.getString("error_code"));
        assertEquals("", r.getString("degraded_from"));
        assertEquals("shell_cp", r.getString("staging"));
        assertEquals(12345L, r.getLong("apk_bytes"));
        assertTrue(r.getBoolean("staged_cleaned"));
        assertEquals("install_apk", r.getString("action"));
        assertTrue(r.has("stdout"));
        assertTrue(r.has("stderr"));
        assertTrue(r.has("capabilities_snapshot"));
        boolean installCmd = false;
        boolean cleanup = false;
        for (String c : shell.commands) {
            if (c.startsWith("pm install -r -d '/data/local/tmp/khy-install-")) installCmd = true;
            if (c.startsWith("rm -f '/data/local/tmp/khy-install-")) cleanup = true;
        }
        assertTrue("安装命令应走 /data/local/tmp 暂存路径", installCmd);
        assertTrue("装完必须清理暂存文件", cleanup);
    }

    @Test
    public void appPrivateApkIsStreamedBase64ToLocalTmp() throws Exception {
        files.data.put("/data/user/0/com.khyos.khy_os_client/cache/app.apk",
                new byte[]{1, 2, 3});
        shell.whenContains("stat -c %s",
                (cmd, in) -> ShellExecutor.Result.of(0, "3\n", "", false));
        shell.whenContains("pm install -r -d",
                (cmd, in) -> ShellExecutor.Result.of(0, "Success\n", "", false));
        JSONObject r = run("install_apk", new JSONObject()
                .put("path", "/data/user/0/com.khyos.khy_os_client/cache/app.apk"));
        assertTrue(r.getString("message"), r.getBoolean("ok"));
        assertEquals("upload", r.getString("staging"));
        assertTrue(shell.inputStdin.contains("AQID"));
        boolean upload = false;
        for (String c : shell.inputCommands) {
            if (c.startsWith("base64 -d >> '/data/local/tmp/khy-install-")) upload = true;
        }
        assertTrue("私有目录 APK 必须经 stdin 上传，而不是交给 shell cp/pm", upload);
        assertFalse(shell.ran("cp -- '/data/user/0/"));
    }

    @Test
    public void installFailureOnExitZeroIsReportedNotSwallowed() throws Exception {
        wireInstallStage();
        shell.whenContains("pm install -r -d", (cmd, in) -> ShellExecutor.Result.of(
                0, "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]\n", "", false));
        JSONObject r = run("install_apk",
                new JSONObject().put("path", "/sdcard/Download/app.apk"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("install_update_incompatible", r.getString("error_code"));
        assertTrue(r.getString("stdout").contains("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]"));
        assertTrue(r.getString("message").contains("签名不一致"));
        assertTrue(r.getBoolean("staged_cleaned"));
    }

    @Test
    public void installWithoutShellFailsClosedWithNeedsShell() throws Exception {
        shell.available = false;
        JSONObject r = run("install_apk",
                new JSONObject().put("path", "/sdcard/Download/app.apk"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("needs_shell", r.getString("error_code"));
        assertEquals("shell_2000", r.getString("degraded_from"));
        assertEquals("unavailable", r.getJSONObject("capabilities_snapshot").getString("mode"));
    }

    @Test
    public void installRejectsNonApkAndTraversal() throws Exception {
        JSONObject r = run("install_apk",
                new JSONObject().put("path", "/sdcard/Download/../data/app.apk"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("invalid_path", r.getString("error_code"));
        JSONObject r2 = run("install_apk", new JSONObject());
        assertEquals("invalid_arguments", r2.getString("error_code"));
    }

    @Test
    public void installSplitRunsCreateWriteCommitSessionAndCleansTempFiles() throws Exception {
        wireInstallStage();
        shell.whenContains("pm install-create",
                (cmd, in) -> ShellExecutor.Result.of(0,
                        "Success: created install session [4242]\n", "", false));
        shell.whenContains("pm install-write",
                (cmd, in) -> ShellExecutor.Result.of(0, "Success: streamed bytes\n", "", false));
        shell.whenContains("pm install-commit",
                (cmd, in) -> ShellExecutor.Result.of(0, "Success\n", "", false));
        JSONArray paths = new JSONArray()
                .put("/sdcard/Download/base.apk")
                .put("/sdcard/Download/split_config.arm64_v8a.apk");
        JSONObject r = run("install_split", new JSONObject().put("paths", paths));
        assertTrue(r.getString("message"), r.getBoolean("ok"));
        assertEquals(4242, r.getInt("session_id"));
        assertEquals(2, r.getInt("split_count"));
        assertEquals(2, r.getJSONArray("writes").length());
        assertTrue(r.getBoolean("staged_cleaned"));
        assertTrue(shell.ran("pm install-create -r -d"));
        boolean write1 = false;
        boolean write2 = false;
        boolean commit = false;
        for (String c : shell.commands) {
            if (c.startsWith("pm install-write -S 100 4242 'base.apk' - < '/data/local/tmp/khy-split-")) {
                write1 = true;
            }
            if (c.startsWith("pm install-write -S 20 4242 'split_config.arm64_v8a.apk' - < '/data/local/tmp/khy-split-")) {
                write2 = true;
            }
            if (c.equals("pm install-commit 4242")) commit = true;
        }
        assertTrue("write base split", write1);
        assertTrue("write config split", write2);
        assertTrue("commit session", commit);
        assertTrue(shell.ran("rm -f '/data/local/tmp/khy-split-"));
    }

    @Test
    public void installSplitWriteFailureAbandonsSessionAndMapsInstallCode() throws Exception {
        wireInstallStage();
        shell.whenContains("pm install-create",
                (cmd, in) -> ShellExecutor.Result.of(0,
                        "Success: created install session [4242]\n", "", false));
        shell.whenContains("pm install-write", (cmd, in) -> ShellExecutor.Result.of(
                0, "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]\n", "", false));
        shell.whenContains("pm install-abandon",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        JSONArray paths = new JSONArray().put("/sdcard/Download/base.apk");
        JSONObject r = run("install_split", new JSONObject().put("paths", paths));
        assertFalse(r.getBoolean("ok"));
        assertEquals("install_insufficient_storage", r.getString("error_code"));
        assertTrue(r.getString("message").contains("存储空间不足"));
        assertTrue(r.getBoolean("session_abandoned"));
        assertTrue(shell.ran("pm install-abandon 4242"));
        assertFalse(shell.ran("pm install-commit"));
    }

    @Test
    public void installSplitUnsupportedDegradesClearly() throws Exception {
        wireInstallStage();
        shell.whenContains("pm install-create",
                (cmd, in) -> ShellExecutor.Result.of(1, "Unknown command: install-create", "", false));
        JSONObject r = run("install_split", new JSONObject()
                .put("paths", new JSONArray().put("/sdcard/Download/base.apk")));
        assertFalse(r.getBoolean("ok"));
        assertEquals("install_session_unsupported", r.getString("error_code"));
        assertEquals("pm_install_session", r.getString("degraded_from"));
        assertTrue(r.getString("message").contains("install_apk"));
        assertFalse(shell.ran("pm install-write"));
    }

    @Test
    public void uninstallBuildsUserAndKeepDataFlags() throws Exception {
        shell.whenStartsWith("pm uninstall",
                (cmd, in) -> ShellExecutor.Result.of(0, "Success\n", "", false));
        JSONObject r = run("uninstall_package", new JSONObject()
                .put("package", "com.example.app").put("keep_data", true).put("user", 0));
        assertTrue(r.getBoolean("ok"));
        assertTrue(shell.ran("pm uninstall --user 0 -k 'com.example.app'"));
    }

    @Test
    public void uninstallMissingPackageIsMachineReadable() throws Exception {
        shell.whenStartsWith("pm uninstall", (cmd, in) -> ShellExecutor.Result.of(
                1, "", "Unknown package: com.example.app", false));
        JSONObject r = run("uninstall_package",
                new JSONObject().put("package", "com.example.app"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("package_not_installed", r.getString("error_code"));
    }

    // ── settings / appops ─────────────────────────────────────────────────

    @Test
    public void setSettingRecordsOriginalThenRestoreRestoresIt() throws Exception {
        final String[] current = {"30\n"};
        shell.whenContains("settings get global",
                (cmd, in) -> ShellExecutor.Result.of(0, current[0], "", false));
        shell.whenContains("settings put global", (cmd, in) -> {
            current[0] = "300\n";
            return ShellExecutor.Result.of(0, "", "", false);
        });
        JSONObject r = run("set_setting", new JSONObject()
                .put("namespace", "global").put("key", "screen_off_timeout").put("value", "300"));
        assertTrue(r.getString("message"), r.getBoolean("ok"));
        assertEquals("30", r.getString("previous"));
        assertTrue(r.getBoolean("verified"));
        assertEquals(1, journal.settingsSnapshot().length());
        assertEquals("30", journal.settingsSnapshot().getJSONObject(0).getString("previous"));

        JSONObject r2 = run("set_setting", new JSONObject()
                .put("namespace", "global").put("key", "screen_off_timeout").put("value", "600"));
        assertTrue(r2.getBoolean("ok"));
        assertEquals("300", r2.getString("previous"));
        assertEquals("30", journal.settingsSnapshot().getJSONObject(0).getString("previous"));

        // restore_changes: the second put sets current to 300, so assert on the command issued.
        JSONObject restored = run("restore_changes", new JSONObject());
        assertTrue(restored.getString("message"), restored.getBoolean("ok"));
        assertEquals(1, restored.getInt("restored_count"));
        assertEquals(0, restored.getInt("failed_count"));
        assertTrue(shell.ran("settings put global 'screen_off_timeout' '30'"));
        assertEquals(0, journal.settingsSnapshot().length());
    }

    @Test
    public void restoringAnUnsetSettingDeletesIt() throws Exception {
        shell.whenContains("settings get global",
                (cmd, in) -> ShellExecutor.Result.of(0, "null\n", "", false));
        shell.whenContains("settings put global",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        shell.whenContains("settings delete global",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        JSONObject r = run("set_setting", new JSONObject()
                .put("namespace", "global").put("key", "khy_new_key").put("value", "1"));
        assertTrue(r.getBoolean("ok"));
        assertEquals("null", r.getString("previous"));
        assertFalse(r.getBoolean("previous_existed"));
        JSONObject restored = run("restore_changes", new JSONObject());
        assertTrue(restored.getBoolean("ok"));
        assertTrue(shell.ran("settings delete global 'khy_new_key'"));
    }

    @Test
    public void failedSettingPutRemovesJournalEntry() throws Exception {
        shell.whenContains("settings get global",
                (cmd, in) -> ShellExecutor.Result.of(0, "10\n", "", false));
        shell.whenContains("settings put global", (cmd, in) -> ShellExecutor.Result.of(
                1, "", "Error: security denied", false));
        JSONObject r = run("set_setting", new JSONObject()
                .put("namespace", "global").put("key", "x").put("value", "20"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("setting_put_failed", r.getString("error_code"));
        assertEquals(0, journal.settingsSnapshot().length());
    }

    @Test
    public void setAppopRecordsModeAndRestoreUsesSetOrReset() throws Exception {
        final String[] mode = {"allow"};
        shell.whenContains("appops get",
                (cmd, in) -> ShellExecutor.Result.of(0, "CAMERA: " + mode[0] + "\n", "", false));
        shell.whenContains("appops set", (cmd, in) -> {
            if (cmd.endsWith(" ignore")) mode[0] = "ignore";
            else if (cmd.endsWith(" allow")) mode[0] = "allow";
            else if (cmd.endsWith(" deny")) mode[0] = "deny";
            return ShellExecutor.Result.of(0, "", "", false);
        });
        JSONObject r = run("set_appop", new JSONObject()
                .put("package", "com.example").put("op", "CAMERA").put("mode", "ignore"));
        assertTrue(r.getString("message"), r.getBoolean("ok"));
        assertEquals("allow", r.getString("previous_mode"));
        assertTrue(r.getBoolean("verified"));
        assertEquals(1, journal.appopsSnapshot().length());
        JSONObject restored = run("restore_changes", new JSONObject());
        assertTrue(restored.getString("message"), restored.getBoolean("ok"));
        assertTrue(shell.ran("appops set 'com.example' 'CAMERA' allow"));
        assertEquals(0, journal.appopsSnapshot().length());

        // An op with no explicit override restores via appops reset.
        shell = new FakeShellExecutor();
        journal = new SettingsJournal(new MemoryStore());
        engine = new ShellControlEngine(shell, bridge, journal, files, "tok");
        shell.whenContains("appops get",
                (cmd, in) -> ShellExecutor.Result.of(0, "No operations.\n", "", false));
        shell.whenContains("appops set", (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        shell.whenContains("appops reset", (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        JSONObject r2 = run("set_appop", new JSONObject()
                .put("package", "com.example").put("op", "WAKE_LOCK").put("mode", "deny"));
        assertTrue(r2.getBoolean("ok"));
        assertEquals("", r2.getString("previous_mode"));
        JSONObject restored2 = run("restore_changes", new JSONObject());
        assertTrue(restored2.getBoolean("ok"));
        assertTrue(shell.ran("appops reset 'com.example' 'WAKE_LOCK'"));
    }

    @Test
    public void getSettingReturnsNullAsNotExisting() throws Exception {
        shell.whenContains("settings get secure",
                (cmd, in) -> ShellExecutor.Result.of(0, "null\n", "", false));
        JSONObject r = run("get_setting", new JSONObject()
                .put("namespace", "secure").put("key", "enabled_services"));
        assertTrue(r.getBoolean("ok"));
        assertEquals("null", r.getString("value"));
        assertFalse(r.getBoolean("exists"));
    }

    // ── permissions / package state ────────────────────────────────────────

    @Test
    public void revokeAndGrantPermissionsUseShellPm() throws Exception {
        shell.whenStartsWith("pm revoke",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        shell.whenStartsWith("pm grant",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        JSONObject revoke = run("revoke_permission", new JSONObject()
                .put("package", "com.example").put("permission", "android.permission.CAMERA"));
        assertTrue(revoke.getBoolean("ok"));
        assertFalse(revoke.getBoolean("granted"));
        assertTrue(shell.ran("pm revoke --user 0 'com.example' 'android.permission.CAMERA'"));
        JSONObject grant = run("grant_permission", new JSONObject()
                .put("package", "com.example").put("permission", "android.permission.CAMERA"));
        assertTrue(grant.getBoolean("ok"));
        assertTrue(grant.getBoolean("granted"));
        assertTrue(shell.ran("pm grant --user 0 'com.example' 'android.permission.CAMERA'"));
    }

    @Test
    public void revokeMapsNonChangeablePermission() throws Exception {
        shell.whenStartsWith("pm revoke", (cmd, in) -> ShellExecutor.Result.of(
                1, "Error: Permission android.permission.INTERNET is not a changeable permission type",
                "", false));
        JSONObject r = run("revoke_permission", new JSONObject()
                .put("package", "com.example").put("permission", "android.permission.INTERNET"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("permission_not_changeable", r.getString("error_code"));
    }

    @Test
    public void setPackageStateBuildsEachPmVerb() throws Exception {
        shell.whenStartsWith("pm disable-user",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        shell.whenStartsWith("pm suspend",
                (cmd, in) -> ShellExecutor.Result.of(0, "", "", false));
        JSONObject r = run("set_package_state", new JSONObject()
                .put("package", "com.example").put("state", "disable"));
        assertTrue(r.getBoolean("ok"));
        assertTrue(shell.ran("pm disable-user --user 0 'com.example'"));
        JSONObject r2 = run("set_package_state", new JSONObject()
                .put("package", "com.example").put("state", "suspend"));
        assertTrue(r2.getBoolean("ok"));
        assertTrue(shell.ran("pm suspend --user 0 'com.example'"));
        JSONObject r3 = run("set_package_state", new JSONObject()
                .put("package", "com.example").put("state", "nope"));
        assertFalse(r3.getBoolean("ok"));
        assertEquals("invalid_arguments", r3.getString("error_code"));
    }

    // ── Device Owner ───────────────────────────────────────────────────────

    @Test
    public void activateDeviceOwnerSuccessReportsPersistence() throws Exception {
        wireOwnerPreflight();
        shell.whenContains("dpm set-device-owner", (cmd, in) -> {
            bridge.owner = true;
            return ShellExecutor.Result.of(0,
                    "Success: Device owner set to package ComponentInfo{" + bridge.component + "}\n",
                    "", false);
        });
        JSONObject r = run("activate_device_owner", new JSONObject());
        assertTrue(r.getString("message"), r.getBoolean("ok"));
        assertFalse(r.getBoolean("already_owner"));
        assertTrue(r.getBoolean("verified"));
        assertEquals("", r.getString("degraded_from"));
        assertTrue(r.has("preflight"));
        assertEquals(1, r.getJSONArray("attempts").length());
        assertTrue(r.getString("message").contains("持久化"));
        assertTrue(shell.ran("dpm set-device-owner '" + bridge.component + "'"));
    }

    @Test
    public void alreadyDeviceOwnerIsIdempotentWithoutCallingDpm() throws Exception {
        bridge.owner = true;
        JSONObject r = run("activate_device_owner", new JSONObject());
        assertTrue(r.getBoolean("ok"));
        assertTrue(r.getBoolean("already_owner"));
        assertFalse(shell.ran("dpm set-device-owner"));
    }

    @Test
    public void accountConflictReturnsStructuredErrorAndGuidanceWhenBypassDisabled() throws Exception {
        shell.whenContains("dumpsys account", (cmd, in) -> ShellExecutor.Result.of(0,
                "Accounts: 1\n  Account {name=user@example.com, type=com.google}\n", "", false));
        wireOwnerPreflight();
        JSONObject r = run("activate_device_owner", new JSONObject().put("auto_bypass", false));
        assertFalse(r.getBoolean("ok"));
        assertEquals("accounts_conflict", r.getString("error_code"));
        assertEquals("device_owner", r.getString("degraded_from"));
        assertTrue(arrayContains(r.getJSONArray("guidance"), r.getJSONArray("guidance").optString(0)));
        boolean mentionsAccounts = false;
        for (int i = 0; i < r.getJSONArray("guidance").length(); i++) {
            if (r.getJSONArray("guidance").optString(i).contains("账户")) mentionsAccounts = true;
        }
        assertTrue(mentionsAccounts);
        assertEquals(1, r.getJSONObject("preflight").getJSONObject("accounts").getInt("count"));
        assertFalse("auto_bypass=false must not invoke dpm", shell.ran("dpm set-device-owner"));
    }

    @Test
    public void accountConflictWithAutoBypassAttemptsOnceThenReportsStructuredError() throws Exception {
        shell.whenContains("dumpsys account", (cmd, in) -> ShellExecutor.Result.of(0,
                "Accounts: 1\n  Account {name=user@example.com, type=com.google}\n", "", false));
        wireOwnerPreflight();
        shell.whenContains("dpm set-device-owner", (cmd, in) -> ShellExecutor.Result.of(
                1, "", "java.lang.IllegalStateException: Not allowed to set the device owner "
                        + "because there are already some accounts on the device", false));
        JSONObject r = run("activate_device_owner", new JSONObject().put("auto_bypass", true));
        assertFalse(r.getBoolean("ok"));
        assertEquals("accounts_conflict", r.getString("error_code"));
        assertEquals("device_owner", r.getString("degraded_from"));
        assertEquals(1, r.getJSONArray("attempts").length());
        assertTrue("auto_bypass=true should attempt a non-destructive dpm call",
                shell.ran("dpm set-device-owner"));
        boolean mentionsShellFallback = false;
        for (int i = 0; i < r.getJSONArray("guidance").length(); i++) {
            if (r.getJSONArray("guidance").optString(i).contains("纯 shell 2000")) {
                mentionsShellFallback = true;
            }
        }
        assertTrue(mentionsShellFallback);
    }

    @Test
    public void miuiManageDeviceAdminsSecurityExceptionGetsSpecificCodeAndHint() throws Exception {
        shell.whenContains("ro.miui.ui.version.name", (cmd, in) -> ShellExecutor.Result.of(0,
                "miui=14\nhyper=OS2.0\nmfr=Xiaomi\nbrand=Xiaomi\nmodel=23127PN0CC\n"
                        + "release=14\nsdk=34\n", "", false));
        wireOwnerPreflight();
        shell.whenContains("dpm set-device-owner", (cmd, in) -> ShellExecutor.Result.of(
                1, "", "java.lang.SecurityException: Calling package:com.android.shell does not "
                        + "have permission android.permission.MANAGE_DEVICE_ADMINS", false));
        JSONObject r = run("activate_device_owner", new JSONObject());
        assertFalse(r.getBoolean("ok"));
        assertEquals("oem_manage_device_admins_denied", r.getString("error_code"));
        assertEquals("device_owner", r.getString("degraded_from"));
        assertEquals("hyperos", r.getJSONObject("preflight").getJSONObject("oem")
                .getString("name"));
        boolean hint = false;
        boolean noShizuku = false;
        for (int i = 0; i < r.getJSONArray("guidance").length(); i++) {
            String g = r.getJSONArray("guidance").optString(i);
            if (g.contains("USB 调试（安全设置）")) hint = true;
            if (g.contains("Shizuku")) noShizuku = true;
        }
        assertTrue(hint);
        assertTrue(noShizuku);
    }

    @Test
    public void existingOtherOwnerBlocksBeforeCallingDpm() throws Exception {
        shell.whenContains("dpm list-owners", (cmd, in) -> ShellExecutor.Result.of(0,
                "Device Owner: com.other.app/.Admin\n", "", false));
        wireOwnerPreflight();
        JSONObject r = run("activate_device_owner", new JSONObject());
        assertFalse(r.getBoolean("ok"));
        assertEquals("device_owner_conflict", r.getString("error_code"));
        assertEquals("device_owner", r.getString("degraded_from"));
        assertFalse(shell.ran("dpm set-device-owner"));
        assertTrue(shell.commands.size() > 0);
    }

    @Test
    public void unknownAdminComponentIsClassified() throws Exception {
        wireOwnerPreflight();
        shell.whenContains("dpm set-device-owner", (cmd, in) -> ShellExecutor.Result.of(
                1, "", "Error: Unknown admin: ComponentInfo{" + bridge.component + "}", false));
        JSONObject r = run("activate_device_owner", new JSONObject());
        assertFalse(r.getBoolean("ok"));
        assertEquals("admin_component_invalid", r.getString("error_code"));
    }

    @Test
    public void activateWithoutShellFailsClosed() throws Exception {
        shell.available = false;
        JSONObject r = run("activate_device_owner", new JSONObject());
        assertFalse(r.getBoolean("ok"));
        assertEquals("needs_shell", r.getString("error_code"));
        assertEquals("shell_2000", r.getString("degraded_from"));
    }

    // ── user restrictions ──────────────────────────────────────────────────

    @Test
    public void userRestrictionsRequireDeviceOwnerAndNeverPretend() throws Exception {
        bridge.owner = false;
        JSONObject r = run("set_user_restriction", new JSONObject()
                .put("restriction", "camera").put("enabled", true));
        assertFalse(r.getBoolean("ok"));
        assertEquals("device_owner_required", r.getString("error_code"));
        assertEquals("device_owner", r.getString("degraded_from"));
        assertTrue(r.getString("message").contains("activate_device_owner"));
        assertEquals(0, bridge.applied.size());
        assertEquals("no_camera", UserRestrictionPolicy.resolveKey("camera"));
        JSONObject list = run("list_user_restrictions", new JSONObject());
        assertFalse(list.getBoolean("ok"));
        assertEquals("device_owner_required", list.getString("error_code"));
    }

    @Test
    public void activeDeviceOwnerAppliesNormalizedRestrictionKeys() throws Exception {
        bridge.owner = true;
        JSONObject r = run("set_user_restriction", new JSONObject()
                .put("restriction", "camera").put("enabled", true));
        assertTrue(r.getString("message"), r.getBoolean("ok"));
        assertEquals("no_camera", r.getString("key"));
        assertTrue(r.getBoolean("verified"));
        assertEquals(1, bridge.applied.size());
        assertEquals("enable:no_camera", bridge.applied.get(0));

        JSONObject r2 = run("set_user_restriction", new JSONObject()
                .put("restriction", "screenshot").put("enabled", false));
        assertTrue(r2.getBoolean("ok"));
        assertEquals("disable:no_screenshot", bridge.applied.get(1));

        JSONObject r3 = run("set_user_restriction", new JSONObject()
                .put("restriction", "not a restriction!"));
        assertFalse(r3.getBoolean("ok"));
        assertEquals("invalid_restriction", r3.getString("error_code"));
    }

    @Test
    public void restrictionAliasesResolveToAospKeys() {
        assertEquals("no_usb_file_transfer", UserRestrictionPolicy.resolveKey("usb_file_transfer"));
        assertEquals("no_near_field_communication_radio", UserRestrictionPolicy.resolveKey("nfc"));
        assertEquals("no_outgoing_calls", UserRestrictionPolicy.resolveKey("calls"));
        assertEquals("no_bluetooth", UserRestrictionPolicy.resolveKey("no_bluetooth"));
    }

    @Test
    public void listUserRestrictionsReturnsStateWhenOwner() throws Exception {
        bridge.owner = true;
        JSONObject r = run("list_user_restrictions", new JSONObject());
        assertTrue(r.getBoolean("ok"));
        assertNotNull(r.getJSONObject("restrictions"));
        assertFalse(r.getJSONObject("restrictions").getBoolean("camera"));
    }

    // ── probe / envelope ───────────────────────────────────────────────────

    @Test
    public void probeCapabilitiesReturnsMatrixInsideSnapshot() throws Exception {
        JSONObject r = run("probe_capabilities", new JSONObject());
        assertTrue(r.getBoolean("ok"));
        JSONObject snap = r.getJSONObject("capabilities_snapshot");
        assertTrue(snap.getJSONObject("shell_2000").getBoolean("available"));
        assertEquals("shell_only", r.getString("mode"));
        assertEquals("probe_capabilities", r.getString("action"));
        assertTrue(r.has("stdout"));
        assertTrue(r.has("stderr"));
        assertTrue(r.has("error_code"));
        assertTrue(r.has("degraded_from"));
    }

    @Test
    public void unknownActionIsRejectedWithActionList() throws Exception {
        JSONObject r = run("teleport", new JSONObject());
        assertFalse(r.getBoolean("ok"));
        assertEquals("invalid_action", r.getString("error_code"));
        assertTrue(r.getString("message").contains("install_apk"));
        assertTrue(r.has("capabilities_snapshot"));
    }
}
