package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;

public class ImageGenToolTest {
    private static final String PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nKsAAAAASUVORK5CYII=";

    @After
    public void resetConfig() {
        ImageGenTool.configure("", "");
    }

    @Test
    public void specUsesClosedDefaultsAndRejectsBadArguments() throws Exception {
        ImageGenSpec.Result defaults = ImageGenSpec.parse(new JSONObject().put("prompt", "cat"));
        assertTrue(defaults.isOk());
        assertEquals("1024x1024", defaults.params.size);
        assertEquals(1, defaults.params.n);
        assertEquals(ImageGenSpec.DEFAULT_SAVE_DIR, defaults.params.saveDir);

        assertEquals("invalid_arguments", ImageGenSpec.parse(new JSONObject()).errorCode);
        assertEquals("invalid_arguments", ImageGenSpec.parse(new JSONObject().put("prompt", "cat").put("n", 5)).errorCode);
        assertEquals("invalid_arguments", ImageGenSpec.parse(new JSONObject().put("prompt", "cat").put("size", "wide")).errorCode);
        assertEquals("invalid_arguments", ImageGenSpec.parse(new JSONObject().put("prompt", "cat").put("save_dir", "relative/path")).errorCode);
    }

    @Test
    public void missingConfigReturnsImageEndpointUnavailable() throws Exception {
        ImageGenTool.configure("", "");
        JSONObject result = ImageGenTool.handle(new JSONObject().put("prompt", "cat"));
        assertFalse(result.getBoolean("ok"));
        assertEquals("image_endpoint_unavailable", result.getString("code"));
        assertTrue(result.getString("message").contains("apiBaseUrl"));
        assertTrue(result.getString("message").contains("accessToken"));
    }

    @Test
    public void endpointFiveXxReturnsImageEndpointUnavailable() throws Exception {
        ImageGenTool.configure("http://127.0.0.1:1", "token");
        JSONObject result = ImageGenTool.handle(
                new JSONObject().put("prompt", "cat"),
                (url, token, body) -> new ImageGenTool.Response(503, "{\"code\":\"NO_BACKEND\"}"));
        assertFalse(result.getBoolean("ok"));
        assertEquals("image_endpoint_unavailable", result.getString("code"));
    }

    @Test
    public void successfulGenerationWritesVerifiedArtifact() throws Exception {
        File dir = Files.createTempDirectory("image-gen-test").toFile();
        ImageGenTool.configure("http://127.0.0.1:1", "token");
        JSONObject result = ImageGenTool.handle(
                new JSONObject().put("prompt", "cat").put("save_dir", dir.getAbsolutePath()),
                (url, token, body) -> new ImageGenTool.Response(200,
                        "{\"success\":true,\"images\":[{\"base64\":\"" + PNG + "\",\"mime\":\"image/png\"}]}"));
        assertTrue(result.getBoolean("ok"));
        JSONObject artifact = result.getJSONArray("artifacts").getJSONObject(0);
        File file = new File(artifact.getString("path"));
        assertTrue(file.isFile());
        byte[] bytes = Files.readAllBytes(file.toPath());
        assertEquals(bytes.length, artifact.getInt("bytes"));
        assertEquals(sha256(bytes), artifact.getString("sha256"));
        assertEquals("image/png", artifact.getString("mime"));
    }

    @Test
    public void repeatedPromptWritesDistinctVerifiedPaths() throws Exception {
        File dir = Files.createTempDirectory("image-gen-repeat").toFile();
        ImageGenTool.configure("http://127.0.0.1:1", "token");
        JSONObject args = new JSONObject().put("prompt", "same cat").put("save_dir", dir.getAbsolutePath());
        JSONObject first = ImageGenTool.handle(args,
                (url, token, body) -> new ImageGenTool.Response(200,
                        "{\"success\":true,\"images\":[{\"base64\":\"" + PNG + "\",\"mime\":\"image/png\"}]}"));
        JSONObject second = ImageGenTool.handle(args,
                (url, token, body) -> new ImageGenTool.Response(200,
                        "{\"success\":true,\"images\":[{\"base64\":\"" + PNG + "\",\"mime\":\"image/png\"}]}"));
        assertTrue(first.getBoolean("ok"));
        assertTrue(second.getBoolean("ok"));
        String firstPath = first.getJSONArray("artifacts").getJSONObject(0).getString("path");
        String secondPath = second.getJSONArray("artifacts").getJSONObject(0).getString("path");
        assertTrue(!firstPath.equals(secondPath));
    }

    @Test
    public void unwritableSaveDirectoryReturnsPermissionDenied() throws Exception {
        File root = Files.createTempDirectory("image-gen-denied").toFile();
        File notDirectory = new File(root, "file");
        Files.write(notDirectory.toPath(), "x".getBytes(StandardCharsets.UTF_8));
        ImageGenTool.configure("http://127.0.0.1:1", "token");
        JSONObject result = ImageGenTool.handle(
                new JSONObject().put("prompt", "cat").put("save_dir", notDirectory.getAbsolutePath()),
                (url, token, body) -> new ImageGenTool.Response(200,
                        "{\"success\":true,\"images\":[{\"base64\":\"" + PNG + "\"}]}"));
        assertFalse(result.getBoolean("ok"));
        assertEquals("permission_denied", result.getString("code"));
    }

    @Test
    public void generationFailureReturnsImageGenFailed() throws Exception {
        ImageGenTool.configure("http://127.0.0.1:1", "token");
        JSONObject result = ImageGenTool.handle(
                new JSONObject().put("prompt", "cat"),
                (url, token, body) -> new ImageGenTool.Response(200, "{\"success\":false,\"error\":\"bad prompt\"}"));
        assertFalse(result.getBoolean("ok"));
        assertEquals("image_gen_failed", result.getString("code"));
    }

    private static String sha256(byte[] bytes) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder out = new StringBuilder();
        for (byte value : digest) out.append(String.format("%02x", value & 0xff));
        return out.toString();
    }
}
