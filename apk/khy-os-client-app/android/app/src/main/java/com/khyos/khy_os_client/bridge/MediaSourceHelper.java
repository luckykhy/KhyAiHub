package com.khyos.khy_os_client.bridge;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.LinkedHashMap;

/**
 * MediaStore / SAF source helper for F-04 file transfer.
 *
 * <p>Android 13+ replaces READ_EXTERNAL_STORAGE with READ_MEDIA_IMAGES /
 * READ_MEDIA_VIDEO. The picker path uses ACTION_OPEN_DOCUMENT (no broad
 * storage permission needed), while the permission policy below tells the UI
 * which optional runtime permission to request when browsing MediaStore
 * directly. Staged copies live in app-private storage so the Dart transfer
 * stream only reads regular files with sanitized names.
 */
public final class MediaSourceHelper {
    public static final String PERM_READ_MEDIA_IMAGES = "android.permission.READ_MEDIA_IMAGES";
    public static final String PERM_READ_MEDIA_VIDEO = "android.permission.READ_MEDIA_VIDEO";
    public static final String PERM_READ_EXTERNAL_STORAGE = "android.permission.READ_EXTERNAL_STORAGE";
    public static final long MAX_STAGE_BYTES = 512L * 1024L * 1024L;
    private static final int MAX_NAME_CHARS = 180;

    private MediaSourceHelper() {}

    /** Optional media permissions for the given API level (33+ split media). */
    public static List<String> requiredPermissions(int sdkInt) {
        if (sdkInt >= 33) {
            return Collections.unmodifiableList(Arrays.asList(
                    PERM_READ_MEDIA_IMAGES,
                    PERM_READ_MEDIA_VIDEO));
        }
        return Collections.unmodifiableList(Collections.singletonList(PERM_READ_EXTERNAL_STORAGE));
    }

    public static boolean isAllowedMediaMime(String mime) {
        if (mime == null) return false;
        String lower = mime.trim().toLowerCase(Locale.US);
        return lower.startsWith("image/") || lower.startsWith("video/");
    }

    /** Strips path segments, control chars and Windows/POSIX separators. */
    public static String sanitizeDisplayName(String raw) {
        String name = raw == null ? "" : raw.trim();
        int sep = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (sep >= 0) name = name.substring(sep + 1);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            if (c < 0x20 || c == 0x7f) continue;
            if (c == '/' || c == '\\' || c == '<' || c == '>' || c == ':' || c == '"' || c == '|'
                    || c == '?' || c == '*') {
                sb.append('_');
            } else {
                sb.append(c);
            }
        }
        String cleaned = sb.toString().trim();
        while (cleaned.endsWith(".") || cleaned.endsWith(" ")) {
            cleaned = cleaned.substring(0, cleaned.length() - 1).trim();
        }
        if (cleaned.isEmpty() || cleaned.equals(".") || cleaned.equals("..")) {
            cleaned = "media.bin";
        }
        String upper = cleaned.toUpperCase(Locale.US);
        for (String reserved : new String[] {"CON", "PRN", "AUX", "NUL", "COM1", "LPT1"}) {
            if (upper.equals(reserved)) {
                cleaned = "_" + cleaned;
                break;
            }
        }
        if (cleaned.length() > MAX_NAME_CHARS) {
            int extDot = cleaned.lastIndexOf('.');
            String ext = (extDot > 0 && cleaned.length() - extDot <= 24)
                    ? cleaned.substring(extDot)
                    : "";
            int stemMax = Math.max(16, MAX_NAME_CHARS - ext.length());
            cleaned = cleaned.substring(0, Math.min(stemMax, cleaned.length())) + ext;
        }
        return cleaned;
    }

    public static boolean shouldAllowStage(long currentBytes, long incomingBytes, long maxBytes) {
        if (currentBytes < 0 || incomingBytes < 0 || maxBytes <= 0) return false;
        if (incomingBytes > maxBytes) return false;
        return currentBytes <= maxBytes - incomingBytes;
    }

    public static String stagedName(int index, String displayName) {
        return String.format(Locale.US, "%03d_%s", index, sanitizeDisplayName(displayName));
    }

    public static File resolveStagedPath(File stageDir, String name) throws IOException {
        File canonicalDir = stageDir.getCanonicalFile();
        File candidate = new File(canonicalDir, sanitizeDisplayName(name)).getCanonicalFile();
        String dirPrefix = canonicalDir.getPath() + File.separator;
        if (!candidate.getPath().startsWith(dirPrefix)) {
            throw new IOException("staged path escapes stage directory");
        }
        return candidate;
    }

    /**
     * Copies picked content:// URIs into [stageDir] as sanitized regular files.
     * Enforces [maxTotalBytes] and reports per-file name/size/mime/path.
     */
    public static List<Map<String, Object>> stagePickedUris(
            Context context,
            List<Uri> uris,
            File stageDir,
            long maxTotalBytes) throws IOException {
        List<Map<String, Object>> staged = new ArrayList<>();
        if (!stageDir.exists() && !stageDir.mkdirs()) {
            throw new IOException("unable to create media stage dir");
        }
        ContentResolver resolver = context.getContentResolver();
        long total = 0;
        int index = 0;
        for (Uri uri : uris) {
            String displayName = null;
            long size = -1L;
            try (Cursor cursor = resolver.query(uri, null, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (nameIdx >= 0) displayName = cursor.getString(nameIdx);
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx);
                }
            } catch (Throwable ignored) {
                // Query is best-effort; fall back to sanitized generic name.
            }
            String mime = resolver.getType(uri);
            if (mime == null) mime = "application/octet-stream";
            String name = stagedName(index++, displayName == null ? "media.bin" : displayName);
            File target = resolveStagedPath(stageDir, name);
            long written = 0;
            try (InputStream in = resolver.openInputStream(uri);
                 FileOutputStream out = new FileOutputStream(target)) {
                if (in == null) throw new IOException("unable to open picked URI");
                byte[] buffer = new byte[65536];
                int read;
                while ((read = in.read(buffer)) > 0) {
                    if (!shouldAllowStage(total + written, read, maxTotalBytes)) {
                        throw new IOException("staged media exceeds transfer size cap");
                    }
                    out.write(buffer, 0, read);
                    written += read;
                }
            } catch (IOException error) {
                try {
                    if (target.exists()) target.delete();
                } catch (Throwable ignored) {}
                throw error;
            }
            total += written;
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("path", target.getAbsolutePath());
            item.put("name", target.getName());
            item.put("size", written);
            item.put("mime", mime);
            staged.add(item);
        }
        return staged;
    }
}
