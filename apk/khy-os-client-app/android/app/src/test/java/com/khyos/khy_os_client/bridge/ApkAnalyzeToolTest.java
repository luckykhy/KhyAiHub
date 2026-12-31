package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

public class ApkAnalyzeToolTest {
    @Test
    public void missingPathReturnsInvalidArguments() throws Exception {
        JSONObject result = ApkAnalyzeTool.handle(new JSONObject());
        assertFalse(result.optBoolean("ok"));
        assertEquals("invalid_arguments", result.getString("code"));
        assertTrue(result.getString("fix").contains("path"));
    }

    @Test
    public void invalidFormatReturnsInvalidArguments() throws Exception {
        JSONObject args = new JSONObject();
        args.put("path", "/sdcard/Download/app.apk");
        args.put("format", "xml");
        JSONObject result = ApkAnalyzeTool.handle(args);
        assertFalse(result.optBoolean("ok"));
        assertEquals("invalid_arguments", result.getString("code"));
    }

    @Test
    public void invalidMaxMdTypeReturnsInvalidArguments() throws Exception {
        JSONObject args = new JSONObject();
        args.put("path", "/sdcard/Download/app.apk");
        args.put("max_md", "big");
        JSONObject result = ApkAnalyzeTool.handle(args);
        assertFalse(result.optBoolean("ok"));
        assertEquals("invalid_arguments", result.getString("code"));
    }

    @Test
    public void missingFileReturnsNotFound() throws Exception {
        JSONObject args = new JSONObject();
        args.put("path", "/sdcard/Download/definitely-missing-apk-analyze-test.apk");
        JSONObject result = ApkAnalyzeTool.handle(args);
        assertFalse(result.optBoolean("ok"));
        assertEquals("not_found", result.getString("code"));
    }

    @Test
    public void nonZipReturnsApkUnreadable() throws Exception {
        File file = File.createTempFile("apk-analyze-non-zip", ".apk");
        try {
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write("not a zip".getBytes(StandardCharsets.UTF_8));
            }
            JSONObject args = new JSONObject();
            args.put("path", file.getAbsolutePath());
            JSONObject result = ApkAnalyzeTool.handle(args);
            assertFalse(result.optBoolean("ok"));
            assertEquals("apk_unreadable", result.getString("code"));
        } finally {
            file.delete();
        }
    }

    @Test
    public void jsonWriterEscapesStringsAndKeepsNumbers() throws Exception {
        Map<String, Object> data = new LinkedHashMap<String, Object>();
        data.put("text", "a\"b\\c\n");
        data.put("count", 3L);
        data.put("enabled", true);
        JSONObject json = new JSONObject(ApkAnalyzer.toJson(data));
        assertEquals("a\"b\\c\n", json.getString("text"));
        assertEquals(3L, json.getLong("count"));
        assertTrue(json.getBoolean("enabled"));
    }
}
