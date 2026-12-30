package com.khyos.khy_os_client.bridge;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;

/** Tails Dart's overlay receipt bus for the composer's in-flight event. */
final class OverlayReceiptTracker {
    static final class Receipt {
        public final String status;
        public final String message;
        Receipt(String status, String message) {
            this.status = status;
            this.message = message;
        }
    }

    private File file;
    private long offset;
    private long knownLength = -1;
    private final StringBuilder partial = new StringBuilder();

    Receipt poll(File receiptsFile, String eventId) {
        if (receiptsFile == null || eventId == null || eventId.length() == 0) return null;
        try {
            if (!receiptsFile.exists()) return null;
            long length = receiptsFile.length();
            if (!receiptsFile.equals(file) || length < offset) {
                file = receiptsFile;
                offset = 0;
                partial.setLength(0);
            }
            if (length == offset) return null;
            byte[] bytes;
            try (FileInputStream in = new FileInputStream(receiptsFile)) {
                long skip = offset;
                while (skip > 0) {
                    long n = in.skip(skip);
                    if (n <= 0) break;
                    skip -= n;
                }
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
                bytes = out.toByteArray();
            }
            offset = length;
            String text = new String(bytes, StandardCharsets.UTF_8);
            partial.append(text);
            int newline;
            while ((newline = partial.indexOf("\n")) >= 0) {
                String line = partial.substring(0, newline);
                partial.delete(0, newline + 1);
                if (line.trim().length() == 0) continue;
                try {
                    JSONObject receipt = new JSONObject(line);
                    if (!eventId.equals(receipt.optString("eventId", ""))) continue;
                    String status = receipt.optString("status", "");
                    String message = receipt.optString("message",
                            receipt.optString("reason", ""));
                    if (status.length() > 0) return new Receipt(status, message);
                } catch (Throwable ignored) {}
            }
        } catch (Throwable ignored) {}
        return null;
    }
}
