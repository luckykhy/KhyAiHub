package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import java.io.File;
import java.io.FileWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class OverlayReceiptTrackerTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    @Test public void onlyCurrentEventIsReturnedAndDartReasonIsSupported() throws Exception {
        File file = temporary.newFile("receipts.jsonl");
        write(file, "{\"eventId\":\"other\",\"status\":\"accepted\",\"reason\":\"x\"}\n"
                + "{\"eventId\":\"current\",\"status\":\"rejected\",\"reason\":\"bad attachment\"}\n");
        OverlayReceiptTracker tracker = new OverlayReceiptTracker();
        OverlayReceiptTracker.Receipt receipt = tracker.poll(file, "current");
        assertEquals("rejected", receipt.status);
        assertEquals("bad attachment", receipt.message);
        assertNull(tracker.poll(file, "current"));
        assertNull(tracker.poll(file, "current-missing"));
    }

    @Test public void truncatedLineWaitsForCompletionAndTruncationRestartsTail() throws Exception {
        File file = temporary.newFile("receipts.jsonl");
        OverlayReceiptTracker tracker = new OverlayReceiptTracker();
        write(file, "{\"eventId\":\"e\",\"status\":\"accepted\"");
        assertNull(tracker.poll(file, "e"));
        Files.write(file.toPath(), "}\n".getBytes(StandardCharsets.UTF_8),
                java.nio.file.StandardOpenOption.APPEND);
        assertEquals("accepted", tracker.poll(file, "e").status);
        write(file, "");
        assertNull(tracker.poll(file, "e"));
        write(file, "{\"eventId\":\"e\",\"status\":\"failed\",\"reason\":\"lost\"}\n");
        assertEquals("failed", tracker.poll(file, "e").status);
    }

    private static void write(File file, String value) throws Exception {
        try (FileWriter writer = new FileWriter(file, false)) {
            writer.write(value);
        }
    }
}
