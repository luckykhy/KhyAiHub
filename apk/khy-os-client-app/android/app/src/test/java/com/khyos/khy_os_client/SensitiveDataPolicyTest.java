package com.khyos.khy_os_client;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/** F-12 pure policy pins plus bridge source guards (no network, no system deletes). */
public class SensitiveDataPolicyTest {

    @Test
    public void defaultDisabledAndSupportedKindsAreExact() {
        assertEquals(Arrays.asList("sms", "contacts", "calls", "calendar"), SensitiveDataPolicy.SUPPORTED_KINDS);
        assertFalse(SensitiveDataPolicy.DEFAULT_ENABLED);
        for (String kind : SensitiveDataPolicy.SUPPORTED_KINDS) {
            assertTrue(SensitiveDataPolicy.isSupportedKind(kind));
            assertFalse("kind must default off: " + kind, SensitiveDataPolicy.defaultEnabledFor(kind));
            assertFalse(SensitiveDataPolicy.permissionFor(kind).isEmpty());
        }
        assertTrue(SensitiveDataPolicy.isSupportedKind(" SMS "));
        assertFalse(SensitiveDataPolicy.isSupportedKind("notifications"));
        assertFalse(SensitiveDataPolicy.defaultEnabledFor("notifications"));
    }

    @Test
    public void permissionNamesMatchAndroidManifestIds() {
        assertEquals("android.permission.READ_SMS", SensitiveDataPolicy.permissionFor("sms"));
        assertEquals("android.permission.READ_CONTACTS", SensitiveDataPolicy.permissionFor("contacts"));
        assertEquals("android.permission.READ_CALL_LOG", SensitiveDataPolicy.permissionFor("calls"));
        assertEquals("android.permission.READ_CALENDAR", SensitiveDataPolicy.permissionFor("calendar"));
    }

    @Test
    public void queryValidationCoversKindLimitSinceSearchAndPackage() {
        Map<String, Object> empty = Collections.emptyMap();
        SensitiveDataPolicy.ValidationResult base = SensitiveDataPolicy.validateQuery("sms", empty);
        assertTrue(base.ok);
        assertEquals(50, base.options.limit);
        assertEquals("sms", base.options.kind);
        assertEquals(200, (long) SensitiveDataPolicy.validateQuery("sms",
                Collections.singletonMap("limit", 200)).options.limit);
        assertEquals(1, SensitiveDataPolicy.validateQuery("sms",
                Collections.singletonMap("limit", "1")).options.limit);

        SensitiveDataPolicy.ValidationResult badKind = SensitiveDataPolicy.validateQuery("camera", empty);
        assertFalse(badKind.ok);
        assertEquals("DATA_KIND_UNSUPPORTED", badKind.code);
        assertTrue(badKind.message.contains("仅支持"));
        assertTrue(badKind.message.contains("重试"));

        for (Object badLimit : new Object[]{0, 201, -5, "abc", 1.5}) {
            Map<String, Object> opts = new HashMap<>();
            opts.put("limit", badLimit);
            SensitiveDataPolicy.ValidationResult result = SensitiveDataPolicy.validateQuery("sms", opts);
            assertFalse("limit should be rejected: " + badLimit, result.ok);
            assertEquals("VALIDATION_ERROR", result.code);
            assertTrue(result.message.contains("1..200"));
        }

        SensitiveDataPolicy.ValidationResult badSince = SensitiveDataPolicy.validateQuery(
                "calls", Collections.singletonMap("since_ms", -1));
        assertFalse(badSince.ok);
        assertEquals("VALIDATION_ERROR", badSince.code);
        assertTrue(badSince.message.contains("since_ms"));
        assertEquals(1700000000000L,
                (long) SensitiveDataPolicy.validateQuery("calls",
                        Collections.singletonMap("since_ms", "1700000000000")).options.sinceMs);

        String tooLong = new String(new char[101]).replace('\0', 'a');
        SensitiveDataPolicy.ValidationResult badSearch = SensitiveDataPolicy.validateQuery(
                "contacts", Collections.singletonMap("search", tooLong));
        assertFalse(badSearch.ok);
        assertEquals("VALIDATION_ERROR", badSearch.code);
        assertTrue(badSearch.message.contains("100"));
        assertTrue(SensitiveDataPolicy.validateQuery("contacts",
                Collections.singletonMap("search", new String(new char[100]).replace('\0', 'a'))).ok);

        SensitiveDataPolicy.ValidationResult badPkg = SensitiveDataPolicy.validateQuery(
                "sms", Collections.singletonMap("package", "com.bad pkg"));
        assertFalse(badPkg.ok);
        assertTrue(badPkg.message.contains("package"));
        SensitiveDataPolicy.ValidationResult notAllowed = SensitiveDataPolicy.validateQuery(
                "sms", Collections.singletonMap("package", "com.evil.app"),
                Collections.singletonList("com.example.chat"));
        assertFalse(notAllowed.ok);
        assertEquals("package_not_allowed", notAllowed.reason);
        SensitiveDataPolicy.ValidationResult allowed = SensitiveDataPolicy.validateQuery(
                "sms", Collections.singletonMap("package", "com.example.chat"),
                Collections.singletonList("com.example.chat"));
        assertTrue(allowed.ok);
    }

    @Test
    public void clearRequiresExplicitBooleanConfirm() {
        assertTrue(SensitiveDataPolicy.validateClear("sms", Boolean.TRUE).ok);
        for (Object bad : new Object[]{null, Boolean.FALSE, "true", 1}) {
            SensitiveDataPolicy.ClearValidation result = SensitiveDataPolicy.validateClear("sms", bad);
            assertFalse("confirm must be strict true: " + bad, result.ok);
            assertEquals("VALIDATION_ERROR", result.code);
            assertEquals("confirm_required", result.reason);
            assertTrue(result.message.contains("不会删除系统短信"));
        }
        SensitiveDataPolicy.ClearValidation badKind = SensitiveDataPolicy.validateClear("camera", Boolean.TRUE);
        assertFalse(badKind.ok);
        assertEquals("DATA_KIND_UNSUPPORTED", badKind.code);
    }

    @Test
    public void redactionMasksVerificationCodesAndBankCards() {
        SensitiveDataPolicy.Redaction otp = SensitiveDataPolicy.redactSmsBody(
                "您的验证码是 123456，5 分钟内有效", "10690000");
        assertTrue(otp.sensitive);
        assertTrue(otp.redacted);
        assertEquals("您的验证码是 ******，5 分钟内有效", otp.text);
        assertTrue(otp.reasons.contains("verification_code"));

        SensitiveDataPolicy.Redaction bank = SensitiveDataPolicy.redactSmsBody(
                "工商银行提醒：卡号 6222021234567890123 消费 100.00 元", "95588");
        assertTrue(bank.sensitive);
        assertTrue(bank.redacted);
        assertFalse(bank.text.contains("6222021234567890123"));
        assertTrue(bank.text.contains("0123"));
        assertTrue(bank.reasons.contains("bank_card"));

        SensitiveDataPolicy.Redaction fromAddress = SensitiveDataPolicy.redactSmsBody(
                "卡号 6222021234567890123 已处理", "Bank");
        assertTrue(fromAddress.sensitive);
        assertFalse(fromAddress.text.contains("6222021234567890123"));

        SensitiveDataPolicy.Redaction flaggedOnly = SensitiveDataPolicy.redactText("您的验证码已发送", "");
        assertTrue(flaggedOnly.sensitive);
        assertFalse(flaggedOnly.redacted);
        assertEquals("您的验证码已发送", flaggedOnly.text);

        SensitiveDataPolicy.Redaction plain = SensitiveDataPolicy.redactText("今晚八点一起吃饭", "13800138000");
        assertFalse(plain.sensitive);
        assertFalse(plain.redacted);
        assertEquals("今晚八点一起吃饭", plain.text);
    }

    @Test
    public void redactionIsStableWhenAppliedTwice() {
        SensitiveDataPolicy.Redaction once = SensitiveDataPolicy.redactSmsBody(
                "验证码 987654，请勿泄露", "");
        SensitiveDataPolicy.Redaction twice = SensitiveDataPolicy.redactSmsBody(once.text, "");
        assertEquals(once.text, twice.text);
        assertTrue(once.sensitive);
    }

    @Test
    public void bridgeUsesLocalProvidersAndNeverDeletesSystemRowsOrCallsNetwork() throws Exception {
        String source = NotificationDispatchPolicyTest.readSource(
                "src/main/java/com/khyos/khy_os_client/SensitiveDataBridge.java",
                "android/app/src/main/java/com/khyos/khy_os_client/SensitiveDataBridge.java");
        assertNotNull(source);
        for (String provider : new String[]{
                "Telephony.Sms.CONTENT_URI",
                "ContactsContract.CommonDataKinds.Phone.CONTENT_URI",
                "CallLog.Calls.CONTENT_URI",
                "CalendarContract.Events.CONTENT_URI",
                "CalendarContract.Calendars.CONTENT_URI"
        }) {
            assertTrue("bridge must query " + provider, source.contains(provider));
        }
        assertFalse("bridge must not open HTTP connections", source.contains("HttpURLConnection"));
        assertFalse("bridge must not open sockets", source.contains("new Socket("));
        assertFalse("bridge must not use URL network client", source.contains("new URL("));
        assertFalse("bridge must not delete provider rows", source.contains("resolver.delete(")
                || source.contains("getContentResolver().delete("));
        assertTrue("clear must stay app-local", source.contains("app_local_cache"));
        assertTrue("bridge must document not touching system rows", source.contains("system_data_touched"));
    }
}
