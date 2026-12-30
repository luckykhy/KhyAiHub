package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;

/** Pure JVM coverage for the attachment store's path, naming and admission invariants. */
public class OverlayAttachmentStoreTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    @Test public void filenamesCannotEscapeTheirDirectoryOrKeepControlCharacters() {
        String name = OverlayAttachmentStore.safeFileName(
                "../../报告\\..\\evil\u0000\n.jpg", "fallback.jpg");
        assertTrue(name.matches("[A-Za-z0-9._-]+"));
        assertFalse(name.contains("/"));
        assertFalse(name.contains("\\"));
        assertFalse(name.startsWith("."));
        assertTrue(name.endsWith(".jpg"));
        assertEquals("report.jpg", OverlayAttachmentStore.safeFileName("report.jpg", "x"));
    }

    @Test public void windowsReservedNamesAndVeryLongNamesAreNeutralized() {
        assertTrue(OverlayAttachmentStore.safeFileName("CON", "x").startsWith("_")
                || !OverlayAttachmentStore.safeFileName("CON", "x")
                        .equalsIgnoreCase("CON"));
        String longName = OverlayAttachmentStore.safeFileName(
                new String(new char[500]).replace('\0', 'a') + ".pdf", "x");
        assertTrue(longName.length() <= 120);
        assertTrue(longName.endsWith(".pdf"));
        assertEquals("attachment", OverlayAttachmentStore.safeFileName("../../", "../"));
    }

    @Test public void canonicalContainmentRejectsTraversalAndPrefixSiblings() throws Exception {
        File root = temporary.newFolder("attachments");
        File batch = new File(root, "submission-1");
        assertTrue(batch.mkdir());
        File inside = new File(batch, "a.txt");
        assertTrue(inside.createNewFile());
        assertTrue(OverlayAttachmentStore.isContained(root, inside));
        assertFalse(OverlayAttachmentStore.isContained(root, root));
        assertFalse(OverlayAttachmentStore.isContained(root,
                new File(root, "../attachments-evil/a.txt")));
        assertTrue(OverlayAttachmentStore.isContained(root, new File(root, "missing/../a.txt")));
    }

    @Test public void manifestPathResolutionRejectsAbsoluteAndTraversalPaths() throws Exception {
        File base = temporary.newFolder("base");
        OverlayAttachmentStore store = new OverlayAttachmentStore(base);
        File batch = new File(OverlayAttachmentStore.attachmentRoot(base), "s1");
        assertTrue(batch.mkdirs());
        File file = new File(batch, "a.txt");
        Files.write(file.toPath(), "hello".getBytes(StandardCharsets.UTF_8));
        assertEquals(file.getCanonicalFile(), store.resolveStagedFile("s1", "a.txt"));
        for (String bad : new String[]{"../a.txt", "/sdcard/a.txt", "a/../../b", "", "a\\..\\b"}) {
            try {
                store.resolveStagedFile("s1", bad);
                fail("Should reject path: " + bad);
            } catch (java.io.IOException expected) {
                // Expected.
            }
        }
    }

    @Test public void sizeLimitsAreInclusiveAndDoNotOverflow() {
        assertTrue(OverlayAttachmentStore.imageSourceAllowed(0));
        assertTrue(OverlayAttachmentStore.imageSourceAllowed(8 * 1024 * 1024));
        assertFalse(OverlayAttachmentStore.imageSourceAllowed(8 * 1024 * 1024 + 1));
        assertFalse(OverlayAttachmentStore.imageSourceAllowed(-1));
        assertTrue(OverlayAttachmentStore.documentSourceAllowed(10 * 1024 * 1024, 0));
        assertTrue(OverlayAttachmentStore.documentSourceAllowed(1, 25 * 1024 * 1024 - 1));
        assertFalse(OverlayAttachmentStore.documentSourceAllowed(2, 25 * 1024 * 1024 - 1));
        assertFalse(OverlayAttachmentStore.documentSourceAllowed(10 * 1024 * 1024 + 1, 0));
        assertTrue(OverlayAttachmentStore.normalizedImageAllowed(2 * 1024 * 1024, 0));
        assertTrue(OverlayAttachmentStore.normalizedImageAllowed(1, 12 * 1024 * 1024 - 1));
        assertFalse(OverlayAttachmentStore.normalizedImageAllowed(1, 12 * 1024 * 1024));
        assertFalse(OverlayAttachmentStore.normalizedImageAllowed(2 * 1024 * 1024 + 1, 0));
        assertFalse(OverlayAttachmentStore.documentSourceAllowed(Long.MAX_VALUE, 1));
    }

    @Test public void invalidSubmissionIdFailsBeforeAnyAndroidCall() throws Exception {
        File base = temporary.newFolder("base");
        OverlayAttachmentStore store = new OverlayAttachmentStore(base);
        org.json.JSONObject manifest = store.importAttachments("../escape", Arrays.asList());
        assertFalse(manifest.getBoolean("ok"));
        assertEquals("invalid_submission_id",
                manifest.getJSONArray("errors").getJSONObject(0).getString("code"));
        assertEquals(0, OverlayAttachmentStore.attachmentRoot(base).list().length);
    }

    @Test public void manifestPathsAreRebasedAfterAtomicDirectoryReplacement() throws Exception {
        File root = temporary.newFolder("attachments");
        File staging = new File(root, ".staging-batch");
        File batch = new File(root, "batch");
        org.json.JSONObject row = new org.json.JSONObject()
                .put("path", new File(staging, "a.txt").getAbsolutePath())
                .put("absolutePath", new File(staging, "a.txt").getAbsolutePath())
                .put("textPath", new File(staging, "a.txt.txt").getAbsolutePath());
        org.json.JSONObject manifest = new org.json.JSONObject()
                .put("files", new org.json.JSONArray().put(row));
        OverlayAttachmentStore.rebaseManifestPaths(manifest, staging, batch);
        assertEquals(new File(batch, "a.txt").getAbsolutePath(), row.getString("path"));
        assertEquals(new File(batch, "a.txt").getAbsolutePath(), row.getString("absolutePath"));
        assertEquals(new File(batch, "a.txt.txt").getAbsolutePath(), row.getString("textPath"));
    }

    @Test public void softCapEvictsOldestBatchButNeverTheCurrentSubmission() throws Exception {
        File root = temporary.newFolder("root");
        File current = new File(root, "current");
        File old = new File(root, "old");
        File newer = new File(root, "newer");
        assertTrue(current.mkdir());
        assertTrue(old.mkdir());
        assertTrue(newer.mkdir());
        sparseFile(new File(current, "current.bin"), 2 * 1024 * 1024);
        sparseFile(new File(old, "old.bin"), 60 * 1024 * 1024);
        sparseFile(new File(newer, "newer.bin"), 45 * 1024 * 1024);
        assertTrue(old.setLastModified(1000));
        assertTrue(newer.setLastModified(2000));
        OverlayAttachmentStore.cleanupOldBatches(root, "current", 100 * 1024 * 1024);
        assertTrue(current.isDirectory());
        assertFalse(old.exists());
        assertTrue(newer.isDirectory());
        assertEquals(2, root.list().length);
    }

    private static void sparseFile(File file, long length) throws Exception {
        try (RandomAccessFile output = new RandomAccessFile(file, "rw")) {
            output.setLength(length);
        }
    }
}
