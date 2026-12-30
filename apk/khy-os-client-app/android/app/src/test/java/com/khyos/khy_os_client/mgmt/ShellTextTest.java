package com.khyos.khy_os_client.mgmt;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** Input validation and quoting on the shell boundary. */
public class ShellTextTest {

    @Test
    public void quoteEscapesSingleQuotesPosixStyle() {
        assertEquals("'it'\\''s'", ShellText.quote("it's"));
        assertEquals("''", ShellText.quote(""));
        assertEquals("'a b'", ShellText.quote("a b"));
    }

    @Test
    public void packageValidationRejectsInjectionCharacters() {
        assertTrue(ShellText.isSafePackage("com.example.app"));
        assertTrue(ShellText.isSafePackage("com.example.app_1"));
        assertFalse(ShellText.isSafePackage("com.example; rm -rf /"));
        assertFalse(ShellText.isSafePackage("com.example app"));
        assertFalse(ShellText.isSafePackage(""));
    }

    @Test
    public void settingValidationChecksNamespaceKeyAndValue() {
        assertTrue(ShellText.isSafeNamespace("system"));
        assertTrue(ShellText.isSafeNamespace("secure"));
        assertTrue(ShellText.isSafeNamespace("global"));
        assertFalse(ShellText.isSafeNamespace("vendor"));
        assertTrue(ShellText.isSafeSettingKey("screen_off_timeout"));
        assertFalse(ShellText.isSafeSettingKey("key;reboot"));
        assertTrue(ShellText.isSafeSettingValue("5 minutes"));
        assertFalse(ShellText.isSafeSettingValue("line1\nline2"));
        assertFalse(ShellText.isSafeSettingValue("null\0"));
    }

    @Test
    public void apkPathValidationRejectsTraversalAndNonApk() {
        assertTrue(ShellText.isValidApkPath("/sdcard/Download/app.apk"));
        assertTrue(ShellText.isValidApkPath("/data/local/tmp/base.apk"));
        assertFalse(ShellText.isValidApkPath("relative/app.apk"));
        assertFalse(ShellText.isValidApkPath("/sdcard/Download/../../data/app.apk"));
        assertFalse(ShellText.isValidApkPath("/sdcard/Download/app.zip"));
        assertFalse(ShellText.isValidApkPath("/sdcard/Download/app.apk\nrm"));
    }

    @Test
    public void shellReadableRootsAreNarrow() {
        assertTrue(ShellText.isShellReadablePath("/sdcard/Download/a.apk"));
        assertTrue(ShellText.isShellReadablePath("/data/local/tmp/a.apk"));
        assertFalse(ShellText.isShellReadablePath("/data/user/0/com.khyos.khy_os_client/cache/a.apk"));
        assertFalse(ShellText.isShellReadablePath("/data/data/com.foo/a.apk"));
    }

    @Test
    public void splitNameIsSanitizedAndKeepsApkSuffix() {
        assertEquals("base.apk", ShellText.splitNameFromPath("/sdcard/Download/base.apk"));
        assertEquals("split_config.arm64-v8a.apk",
                ShellText.splitNameFromPath("/sdcard/Download/split_config.arm64-v8a.apk"));
        assertEquals("weird_name_.apk",
                ShellText.splitNameFromPath("/sdcard/Download/weird name!.apk"));
        assertEquals("", ShellText.splitNameFromPath("/sdcard/Download/not-apk"));
    }
}
