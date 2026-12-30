package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.List;

/**
 * Pure JVM checks for the F-04 media source policy. No Context / ContentResolver
 * is touched; staging I/O stays on-device.
 */
public class MediaSourceHelperPolicyTest {
    @Test
    public void mediaPermissionsFollowApiLevel() {
        List<String> api33 = MediaSourceHelper.requiredPermissions(33);
        assertEquals(
                Arrays.asList(
                        MediaSourceHelper.PERM_READ_MEDIA_IMAGES,
                        MediaSourceHelper.PERM_READ_MEDIA_VIDEO),
                api33);
        List<String> api34 = MediaSourceHelper.requiredPermissions(34);
        assertEquals(api33, api34);
        List<String> api30 = MediaSourceHelper.requiredPermissions(30);
        assertEquals(
                Arrays.asList(MediaSourceHelper.PERM_READ_EXTERNAL_STORAGE),
                api30);
        List<String> api28 = MediaSourceHelper.requiredPermissions(28);
        assertEquals(
                Arrays.asList(MediaSourceHelper.PERM_READ_EXTERNAL_STORAGE),
                api28);
    }

    @Test
    public void onlyImagesAndVideosAreAcceptedFromMediaSource() {
        assertTrue(MediaSourceHelper.isAllowedMediaMime("image/jpeg"));
        assertTrue(MediaSourceHelper.isAllowedMediaMime("IMAGE/PNG"));
        assertTrue(MediaSourceHelper.isAllowedMediaMime("video/mp4"));
        assertFalse(MediaSourceHelper.isAllowedMediaMime("application/pdf"));
        assertFalse(MediaSourceHelper.isAllowedMediaMime("audio/mpeg"));
        assertFalse(MediaSourceHelper.isAllowedMediaMime(null));
        assertFalse(MediaSourceHelper.isAllowedMediaMime(""));
    }

    @Test
    public void displayNamesAreSanitizedAndPathSafe() {
        assertEquals("photo.jpg", MediaSourceHelper.sanitizeDisplayName("photo.jpg"));
        assertEquals("photo.jpg", MediaSourceHelper.sanitizeDisplayName("../../DCIM/photo.jpg"));
        assertEquals("photo.jpg", MediaSourceHelper.sanitizeDisplayName("C:\\Users\\me\\photo.jpg"));
        assertEquals("c.mp4", MediaSourceHelper.sanitizeDisplayName("a/b\\c.mp4"));
        assertEquals("media.bin", MediaSourceHelper.sanitizeDisplayName(".."));
        assertEquals("media.bin", MediaSourceHelper.sanitizeDisplayName("."));
        assertEquals("media.bin", MediaSourceHelper.sanitizeDisplayName(""));
        assertEquals("media.bin", MediaSourceHelper.sanitizeDisplayName(null));
        assertEquals("_CON", MediaSourceHelper.sanitizeDisplayName("CON"));
        assertEquals("clean.txt", MediaSourceHelper.sanitizeDisplayName("clean.txt\u0000"));
        String longName = MediaSourceHelper.sanitizeDisplayName(
                "x".repeat(400) + ".jpeg");
        assertTrue(longName.length() <= 180);
        assertTrue(longName.endsWith(".jpeg"));
        assertEquals("000_photo.jpg", MediaSourceHelper.stagedName(0, "photo.jpg"));
        assertEquals("012_media.bin", MediaSourceHelper.stagedName(12, "../"));
    }

    @Test
    public void stageCapEnforcesPerRequestAndTotalBudget() {
        long max = MediaSourceHelper.MAX_STAGE_BYTES;
        assertTrue(MediaSourceHelper.shouldAllowStage(0, 1, max));
        assertTrue(MediaSourceHelper.shouldAllowStage(max - 5, 5, max));
        assertFalse(MediaSourceHelper.shouldAllowStage(max - 5, 6, max));
        assertFalse(MediaSourceHelper.shouldAllowStage(0, max + 1, max));
        assertFalse(MediaSourceHelper.shouldAllowStage(-1, 1, max));
        assertFalse(MediaSourceHelper.shouldAllowStage(0, -1, max));
        assertFalse(MediaSourceHelper.shouldAllowStage(0, 1, 0));
    }
}
