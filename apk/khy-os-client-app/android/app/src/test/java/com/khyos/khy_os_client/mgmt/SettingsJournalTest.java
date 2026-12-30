package com.khyos.khy_os_client.mgmt;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

import java.io.File;
import java.nio.file.Files;

/** Original-value journal: first-seen dedup, persistence, corrupt-file tolerance. */
public class SettingsJournalTest {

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

    @Test
    public void settingDedupPreservesFirstSeenOriginal() {
        MemoryStore store = new MemoryStore();
        SettingsJournal journal = new SettingsJournal(store);
        assertTrue(journal.recordSetting("global", "screen_off_timeout", "30"));
        assertFalse(journal.recordSetting("global", "screen_off_timeout", "300"));
        assertEquals(1, journal.settingsSnapshot().length());
        JSONObject e = journal.settingsSnapshot().optJSONObject(0);
        assertEquals("30", e.optString("previous"));
    }

    @Test
    public void appopDedupPreservesModeAndRaw() {
        MemoryStore store = new MemoryStore();
        SettingsJournal journal = new SettingsJournal(store);
        assertTrue(journal.recordAppop("com.example", "CAMERA", "allow", "CAMERA: allow"));
        assertFalse(journal.recordAppop("com.example", "CAMERA", "ignore", "CAMERA: ignore"));
        JSONObject e = journal.appopsSnapshot().optJSONObject(0);
        assertEquals("allow", e.optString("previous_mode"));
        assertEquals("allow", journal.appopsSnapshot().optJSONObject(0).optString("previous_mode"));
        journal.removeAppop("com.example", "CAMERA");
        assertEquals(0, journal.appopsSnapshot().length());
    }

    @Test
    public void fileStoreRoundTripsAndToleratesCorruptJournal() throws Exception {
        File dir = Files.createTempDirectory("khy-journal-test").toFile();
        File file = new File(dir, "journal.json");
        try {
            SettingsJournal journal = new SettingsJournal(
                    new SettingsJournal.FileStore(file));
            journal.recordSetting("secure", "enabled_accessibility_services", "null");
            SettingsJournal reloaded = new SettingsJournal(
                    new SettingsJournal.FileStore(file));
            assertEquals(1, reloaded.settingsSnapshot().length());
            assertEquals("secure", reloaded.settingsSnapshot().optJSONObject(0).optString("namespace"));

            java.nio.file.Files.write(file.toPath(), "{not valid json".getBytes("UTF-8"));
            SettingsJournal corrupt = new SettingsJournal(
                    new SettingsJournal.FileStore(file));
            assertEquals(0, corrupt.settingsSnapshot().length());
            assertTrue(corrupt.recordSetting("global", "x", "1"));
            assertEquals(1, corrupt.settingsSnapshot().length());
        } finally {
            // best effort cleanup of the temp test dir
            File[] children = dir.listFiles();
            if (children != null) {
                for (File c : children) c.delete();
            }
            dir.delete();
        }
    }
}
