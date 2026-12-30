package com.khyos.khy_os_client;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.File;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * Pure JVM pins for F-06 notification mirror policy: defaults (off / empty
 * whitelist / sensitive blocked), whitelist semantics, sensitive filter,
 * text cap, pending queue cap 200 + dedupe + ack + atomic persistence.
 */
public class KhyNotificationFilterTest {

    @Test
    public void defaultsAreOffEmptyWhitelistAndSensitiveBlocked() {
        MirrorConfig defaults = MirrorConfig.defaults();
        assertFalse(defaults.enabled);
        assertTrue(defaults.whitelist.isEmpty());
        assertEquals(0, defaults.whitelistCount());
        assertTrue(defaults.blockSensitive);
        assertEquals(KhyNotificationFilter.Verdict.DISABLED,
                KhyNotificationFilter.decide(defaults, "com.khyos.khy_os_client",
                        "com.example.chat", "聊天", "标题", "正文"));
    }

    @Test
    public void contractLimitsMatchServiceDefaults() {
        assertEquals(200, KhyNotificationFilter.MAX_PENDING);
        assertEquals(15, KhyNotificationFilter.BATCH_MAX);
        assertEquals(1200L, KhyNotificationFilter.BATCH_WINDOW_MS);
        assertEquals(2000, KhyNotificationFilter.TEXT_MAX);
    }

    @Test
    public void whitelistEmptyAllowsAllAndNonEmptyRestrictsPackages() {
        MirrorConfig enabled = MirrorConfig.defaults().withEnabled(true);
        assertTrue(KhyNotificationFilter.allowPackage(Collections.<String>emptySet(), "com.any.app"));
        assertEquals(KhyNotificationFilter.Verdict.ALLOW,
                KhyNotificationFilter.decide(enabled, "com.khyos.khy_os_client",
                        "com.any.app", "Any", "hello", "world"));

        MirrorConfig listed = enabled.withWhitelist(
                MirrorConfig.normalizeWhitelist(Arrays.asList(" com.allowed ", "COM.Allowed", "", "com.second")));
        assertEquals(2, listed.whitelistCount());
        assertEquals(KhyNotificationFilter.Verdict.ALLOW,
                KhyNotificationFilter.decide(listed, "com.khyos.khy_os_client",
                        "com.allowed", "Allowed", "hi", "there"));
        assertEquals(KhyNotificationFilter.Verdict.NOT_WHITELISTED,
                KhyNotificationFilter.decide(listed, "com.khyos.khy_os_client",
                        "com.blocked", "Blocked", "hi", "there"));
        assertEquals(KhyNotificationFilter.Verdict.OWN_PACKAGE,
                KhyNotificationFilter.decide(enabled, "com.khyos.khy_os_client",
                        "com.khyos.khy_os_client", "khy-os", "mirror", "loop"));
        assertEquals(KhyNotificationFilter.Verdict.EMPTY,
                KhyNotificationFilter.decide(enabled, "com.khyos.khy_os_client",
                        "com.any.app", "Any", "   ", "\u0000"));
    }

    @Test
    public void sensitiveFilterBlocksVerificationCodesAndBanksByDefault() {
        MirrorConfig enabled = MirrorConfig.defaults().withEnabled(true);
        assertEquals(KhyNotificationFilter.Verdict.SENSITIVE_BLOCKED,
                KhyNotificationFilter.decide(enabled, "com.khyos.khy_os_client",
                        "com.icbc.mobile", "工商银行", "动账提醒", "支出 100 元"));
        assertEquals(KhyNotificationFilter.Verdict.SENSITIVE_BLOCKED,
                KhyNotificationFilter.decide(enabled, "com.khyos.khy_os_client",
                        "com.example.sms", "短信", "登录验证码", "您的验证码是 123456"));
        assertEquals(KhyNotificationFilter.Verdict.SENSITIVE_BLOCKED,
                KhyNotificationFilter.decide(enabled, "com.khyos.khy_os_client",
                        "com.example.sms", "短信", "Verification code", "Use OTP 654321"));
        assertEquals(KhyNotificationFilter.Verdict.ALLOW,
                KhyNotificationFilter.decide(enabled, "com.khyos.khy_os_client",
                        "com.example.chat", "聊天", "晚上吃什么", "火锅还是烧烤"));

        MirrorConfig unblocked = enabled.withBlockSensitive(false);
        assertEquals(KhyNotificationFilter.Verdict.ALLOW,
                KhyNotificationFilter.decide(unblocked, "com.khyos.khy_os_client",
                        "com.example.sms", "短信", "登录验证码", "您的验证码是 123456"));
    }

    @Test
    public void textIsSanitizedAndCappedAt2000() {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 2500; i++) sb.append('a');
        String capped = KhyNotificationFilter.sanitize(sb.toString());
        assertEquals(2000, capped.length());
        assertEquals("", KhyNotificationFilter.sanitize(null));
        assertEquals("ab", KhyNotificationFilter.sanitize(" a\u0000b "));
    }

    @Test
    public void buildItemCarriesPcAdminFieldsAndSource() throws Exception {
        JSONObject item = KhyNotificationFilter.buildItem(
                "0|com.example.chat|1|null|1000", "com.example.chat", "聊天",
                "标题", "正文", 1700000000000L, 7L);
        assertEquals("0|com.example.chat|1|null|1000", item.getString("id"));
        assertEquals("com.example.chat", item.getString("packageName"));
        assertEquals("com.example.chat", item.getString("package_name"));
        assertEquals("聊天", item.getString("appName"));
        assertEquals("标题", item.getString("title"));
        assertEquals("正文", item.getString("body"));
        assertEquals("正文", item.getString("text"));
        assertEquals(1700000000000L, item.getLong("timestamp"));
        assertEquals(7L, item.getLong("seq"));
        assertEquals("phone", item.getString("source"));
    }

    @Test
    public void pendingStoreCapsAt200DedupesAndAcks() throws Exception {
        File dir = Files.createTempDirectory("khy-notif-pending").toFile();
        File file = new File(dir, "pending.json");
        for (int i = 0; i < 220; i++) {
            JSONObject item = KhyNotificationFilter.buildItem(
                    "key-" + i, "com.example.chat", "聊天", "t" + i, "b" + i, 1000L + i, 0L);
            JSONObject stored = MirrorPendingStore.enqueue(file, item);
            assertTrue(stored != null);
        }
        assertEquals(200, MirrorPendingStore.count(file));
        assertEquals(220L, MirrorPendingStore.lastSeq(file));
        JSONArray rows = MirrorPendingStore.list(file);
        assertEquals(200, rows.length());
        assertEquals("key-20", rows.getJSONObject(0).getString("id"));
        assertEquals("key-219", rows.getJSONObject(199).getString("id"));
        assertFalse(new File(file.getAbsolutePath() + ".tmp").exists());

        // Same notification key updates in place instead of duplicating.
        JSONObject updated = MirrorPendingStore.enqueue(file, KhyNotificationFilter.buildItem(
                "key-219", "com.example.chat", "聊天", "t-new", "b-new", 2000L, 0L));
        assertEquals(221L, updated.getLong("seq"));
        assertEquals(200, MirrorPendingStore.count(file));

        int removed = MirrorPendingStore.ack(file, Arrays.asList("key-219"), 0L, false);
        assertEquals(1, removed);
        assertEquals(199, MirrorPendingStore.count(file));
        // Persisted queue reloads cleanly.
        MirrorPendingStore.clear(file);
        assertEquals(0, MirrorPendingStore.count(file));
        // Cleanup temp fixture.
        file.delete();
        dir.delete();
    }

    @Test
    public void pendingStoreAcksBySeqWhenNoIdsAndClearAll() throws Exception {
        File dir = Files.createTempDirectory("khy-notif-ack").toFile();
        File file = new File(dir, "pending.json");
        for (int i = 1; i <= 3; i++) {
            MirrorPendingStore.enqueue(file, KhyNotificationFilter.buildItem(
                    "seq-" + i, "com.example.chat", "聊天", "t", "b", 1000L, 0L));
        }
        assertEquals(2, MirrorPendingStore.ack(file, Collections.<String>emptyList(), 2L, false));
        assertEquals(1, MirrorPendingStore.count(file));
        assertEquals(1, MirrorPendingStore.ack(file, Collections.<String>emptyList(), 0L, true));
        assertEquals(0, MirrorPendingStore.count(file));
        file.delete();
        dir.delete();
    }

    @Test
    public void normalizeWhitelistCapsAt500() {
        List<String> raw = new ArrayList<>();
        for (int i = 0; i < 650; i++) raw.add("com.app" + i);
        assertEquals(500, MirrorConfig.normalizeWhitelist(raw).size());
    }
}
