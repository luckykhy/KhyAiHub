package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.*;

import org.json.JSONObject;
import org.junit.Test;

public class AmooArtifactStoreTest {
    @Test
    public void safeRelativePathRejectsEscapesAndManifest() {
        assertEquals("game.html", AmooArtifactStore.safeRelativePath("game.html"));
        assertEquals("", AmooArtifactStore.safeRelativePath("../secret"));
        assertEquals("", AmooArtifactStore.safeRelativePath("/sdcard/secret"));
        assertEquals("", AmooArtifactStore.safeRelativePath("D:\\secret"));
        assertEquals("", AmooArtifactStore.safeRelativePath("manifest.json"));
        assertEquals("", AmooArtifactStore.safeRelativePath("a/../../b"));
    }

    @Test
    public void writeArgumentsAcceptEncodedJsonString() throws Exception {
        JSONObject call = new JSONObject().put("name", "write")
                .put("arguments", "{\"path\":\"game.html\",\"content\":\"<html></html>\"}");
        JSONObject args = AmooArtifactStore.arguments(call);
        assertNotNull(args);
        assertEquals("game.html", args.optString("path"));
        assertEquals("<html></html>", args.optString("content"));
    }

    @Test
    public void nativePublishRequiresSuccessfulResult() throws Exception {
        JSONObject pending = new JSONObject().put("name", "write");
        assertFalse(AmooArtifactStore.hasSuccessfulResult(pending));

        JSONObject success = new JSONObject().put("name", "write")
                .put("result", new JSONObject().put("success", true));
        assertTrue(AmooArtifactStore.hasSuccessfulResult(success));

        JSONObject statusSuccess = new JSONObject().put("name", "write").put("status", "success");
        assertTrue(AmooArtifactStore.hasSuccessfulResult(statusSuccess));

        JSONObject failed = new JSONObject().put("name", "write")
                .put("result", new JSONObject().put("success", false));
        assertFalse(AmooArtifactStore.hasSuccessfulResult(failed));

        JSONObject error = new JSONObject().put("name", "write")
                .put("result", new JSONObject().put("success", true).put("error", "disk full"));
        assertFalse(AmooArtifactStore.hasSuccessfulResult(error));
    }
}
