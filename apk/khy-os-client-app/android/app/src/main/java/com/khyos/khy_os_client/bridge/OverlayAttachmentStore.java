package com.khyos.khy_os_client.bridge;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.provider.OpenableColumns;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * Synchronous SAF attachment staging for the floating panel.
 *
 * <p>Call {@link #importAttachments(String, List)} on a worker thread. The only Android data
 * retained is the staged file; {@code content://} URIs and transient grants are never written to
 * disk. Each submission has its own directory and is replaced atomically after a complete import.</p>
 *
 * <p>The manifest contains relative paths rooted at the submission directory. Consumers should
 * resolve paths through {@link #resolveStagedFile(String, String)}, which repeats canonical
 * containment checks instead of trusting a JSON path.</p>
 */
public final class OverlayAttachmentStore {
    public static final int MAX_ATTACHMENTS = 5;
    public static final int MAX_IMAGES = 4;
    public static final long MAX_IMAGE_SOURCE_BYTES = 8L * 1024 * 1024;
    public static final int MAX_IMAGE_EDGE = 1600;
    public static final int JPEG_QUALITY = 85;
    public static final long MAX_NORMALIZED_IMAGE_BYTES = 2L * 1024 * 1024;
    public static final long MAX_TOTAL_IMAGE_BYTES = 12L * 1024 * 1024;
    public static final long MAX_DOCUMENT_BYTES = 10L * 1024 * 1024;
    public static final long MAX_TOTAL_DOCUMENT_BYTES = 25L * 1024 * 1024;
    public static final long SOFT_STORAGE_CAP_BYTES = 100L * 1024 * 1024;
    public static final String MANIFEST_NAME = "manifest.json";
    private static final String FLOATING_DIR = "floating";
    private static final String ATTACHMENTS_DIR = "attachments";
    private static final Object IMPORT_LOCK = new Object();

    private final File attachmentsRoot;
    private final ContentResolver resolver;

    /** Production constructor. Uses the same app_flutter root as Dart's documents directory. */
    public OverlayAttachmentStore(Context context) {
        if (context == null) throw new IllegalArgumentException("context is required");
        File data = context.getDataDir();
        if (data == null) throw new IllegalStateException("App data directory is unavailable");
        this.attachmentsRoot = attachmentRoot(data);
        this.resolver = context.getContentResolver();
        ensureDirectory(attachmentsRoot);
    }

    /** JVM/test seam; callers must supply an app-owned directory. */
    OverlayAttachmentStore(File baseDir) {
        if (baseDir == null) throw new IllegalArgumentException("baseDir is required");
        this.attachmentsRoot = attachmentRoot(baseDir);
        this.resolver = null;
        ensureDirectory(attachmentsRoot);
    }

    /** Absolute app-owned root: {@code <data-dir>/app_flutter/floating/attachments}. */
    public static File attachmentRoot(File appDataDir) {
        if (appDataDir == null) throw new IllegalArgumentException("appDataDir is required");
        return new File(new File(new File(appDataDir, "app_flutter"), FLOATING_DIR), ATTACHMENTS_DIR);
    }

    /**
     * Imports at most five URIs. Always returns a JSONObject; per-file failures are collected in
     * {@code errors} and do not discard successfully staged siblings.
     *
     * <p>Manifest shape: {@code {version, submissionId, root, ok, files[], errors[]}}. A file row
     * contains {@code index,name,mime,size,sha256,path,absolutePath,kind}; document rows also carry
     * {@code textPath,textStatus,textTruncated,textPages,textError}.</p>
     */
    public JSONObject importAttachments(String submissionId, List<Uri> uris) {
        JSONObject manifest = baseManifest(submissionId);
        JSONArray files = new JSONArray();
        JSONArray errors = new JSONArray();
        try {
            manifest.put("files", files).put("errors", errors);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        if (!validSubmissionId(submissionId)) {
            try { manifest.put("ok", false); } catch (JSONException impossible) {}
            addError(manifest, errors, -1, null, "invalid_submission_id",
                    "submissionId must be 1-80 ASCII letters, digits, '_' or '-'");
            return manifest;
        }
        if (resolver == null) {
            try { manifest.put("ok", false); } catch (JSONException impossible) {}
            addError(manifest, errors, -1, null, "no_content_resolver",
                    "This store was constructed without an Android ContentResolver");
            return manifest;
        }
        List<Uri> selected = uris == null ? new ArrayList<Uri>() : uris;
        File finalDir = new File(attachmentsRoot, submissionId);
        File stagingDir = null;
        long totalImages = 0;
        long totalDocuments = 0;
        int imageCount = 0;
        synchronized (IMPORT_LOCK) {
            try {
                ensureDirectory(attachmentsRoot);
                stagingDir = new File(attachmentsRoot,
                        ".staging-" + submissionId + "-" + UUID.randomUUID());
                if (!stagingDir.mkdirs()) throw new IOException("Could not create staging directory");
                for (int index = 0; index < selected.size(); index++) {
                    Uri uri = selected.get(index);
                    if (index >= MAX_ATTACHMENTS) {
                        addError(manifest, errors, index, null, "too_many_attachments",
                                "At most " + MAX_ATTACHMENTS + " attachments are allowed");
                        continue;
                    }
                    try {
                        Source source = readSource(uri);
                        boolean image = isImage(source.mime, source.name);
                        if (image) {
                            if (imageCount >= MAX_IMAGES) {
                                addError(manifest, errors, index, source.name, "too_many_images",
                                        "At most " + MAX_IMAGES + " images are allowed");
                                continue;
                            }
                            if (!imageSourceAllowed(source.size)) {
                                addError(manifest, errors, index, source.name, "image_too_large",
                                        "Image source exceeds 8 MiB");
                                continue;
                            }
                            if (totalImages >= MAX_TOTAL_IMAGE_BYTES) {
                                addError(manifest, errors, index, source.name, "image_total_exceeded",
                                        "Normalized images exceed 12 MiB in total");
                                continue;
                            }
                            File raw = new File(stagingDir, "raw-" + index);
                            long copied = copyBounded(uri, raw, MAX_IMAGE_SOURCE_BYTES);
                            if (copied > MAX_IMAGE_SOURCE_BYTES) {
                                deleteRecursively(raw);
                                addError(manifest, errors, index, source.name, "image_too_large",
                                        "Image source exceeds 8 MiB");
                                continue;
                            }
                            File normalized = new File(stagingDir,
                                    safeFileName(index + "-" + source.name, "image.jpg"));
                            normalized = new File(normalized.getParentFile(),
                                    replaceExtension(normalized.getName(), ".jpg"));
                            byte[] normalizedBytes;
                            try {
                                normalizedBytes = normalizeImage(raw);
                            } finally {
                                deleteRecursively(raw);
                            }
                            if (normalizedBytes.length > MAX_NORMALIZED_IMAGE_BYTES) {
                                addError(manifest, errors, index, source.name, "normalized_image_too_large",
                                        "Normalized JPEG exceeds 2 MiB");
                                continue;
                            }
                            if (totalImages + normalizedBytes.length > MAX_TOTAL_IMAGE_BYTES) {
                                addError(manifest, errors, index, source.name, "image_total_exceeded",
                                        "Normalized images exceed 12 MiB in total");
                                continue;
                            }
                            writeFile(normalized, normalizedBytes);
                            String sha = sha256(normalized);
                            JSONObject row = fileRow(index, source.name, "image/jpeg",
                                    normalizedBytes.length, sha, normalized, "image");
                            row.put("sourceMime", source.mime).put("sourceSize", source.size);
                            files.put(row);
                            imageCount++;
                            totalImages += normalizedBytes.length;
                        } else {
                            if (source.size > MAX_DOCUMENT_BYTES) {
                                addError(manifest, errors, index, source.name, "document_too_large",
                                        "Document exceeds 10 MiB");
                                continue;
                            }
                            if (totalDocuments >= MAX_TOTAL_DOCUMENT_BYTES) {
                                addError(manifest, errors, index, source.name, "document_total_exceeded",
                                        "Documents exceed 25 MiB in total");
                                continue;
                            }
                            File staged = new File(stagingDir,
                                    safeFileName(index + "-" + source.name, "document.bin"));
                            long copied = copyBounded(uri, staged, MAX_DOCUMENT_BYTES);
                            if (copied > MAX_DOCUMENT_BYTES
                                    || copied + totalDocuments > MAX_TOTAL_DOCUMENT_BYTES) {
                                deleteRecursively(staged);
                                addError(manifest, errors, index, source.name,
                                        copied > MAX_DOCUMENT_BYTES ? "document_too_large"
                                                : "document_total_exceeded",
                                        copied > MAX_DOCUMENT_BYTES ? "Document exceeds 10 MiB"
                                                : "Documents exceed 25 MiB in total");
                                continue;
                            }
                            totalDocuments += copied;
                            String sha = sha256(staged);
                            JSONObject row = fileRow(index, source.name, source.mime, copied,
                                    sha, staged, "document");
                            row.put("sourceSize", source.size);
                            OverlayDocumentExtractor.Result text =
                                    OverlayDocumentExtractor.extractToSidecar(staged);
                            row.put("textStatus", text.status())
                                    .put("textTruncated", text.truncated())
                                    .put("textPages", text.pages());
                            if (text.ok()) {
                                row.put("textPath", new File(staged.getParentFile(),
                                        staged.getName() + ".txt").getAbsolutePath());
                                row.put("textChars", text.text().length());
                            } else {
                                row.put("textError", text.message());
                            }
                            files.put(row);
                        }
                    } catch (SecurityException error) {
                        addError(manifest, errors, index, null, "permission_denied",
                                "The selected file is no longer readable");
                    } catch (Exception error) {
                        addError(manifest, errors, index, null, "staging_failed",
                                error.getClass().getSimpleName() + ": " + safeMessage(error));
                    }
                }
                if (files.length() == 0) {
                    deleteRecursively(stagingDir);
                    stagingDir = null;
                    manifest.put("ok", false);
                    return manifest;
                }
                JSONObject completed = new JSONObject(manifest.toString());
                completed.put("ok", errors.length() == 0);
                rebaseManifestPaths(completed, stagingDir, finalDir);
                writeFile(new File(stagingDir, MANIFEST_NAME),
                        completed.toString(2).getBytes(StandardCharsets.UTF_8));
                replaceDirectory(stagingDir, finalDir);
                stagingDir = null;
                manifest = completed;
                cleanupOldBatches(attachmentsRoot, submissionId, SOFT_STORAGE_CAP_BYTES);
            } catch (Exception error) {
                if (stagingDir != null) deleteRecursively(stagingDir);
                try { manifest.put("ok", false); } catch (JSONException impossible) {}
                addError(manifest, errors, -1, null, "batch_failed", safeMessage(error));
            }
        }
        return manifest;
    }

    static void rebaseManifestPaths(JSONObject manifest, File from, File to)
            throws JSONException {
        JSONArray files = manifest.optJSONArray("files");
        if (files == null) return;
        String stagingPrefix = from.getAbsolutePath() + File.separator;
        String finalPrefix = to.getAbsolutePath() + File.separator;
        for (int i = 0; i < files.length(); i++) {
            JSONObject row = files.getJSONObject(i);
            for (String key : new String[]{"path", "absolutePath", "textPath"}) {
                String value = row.optString(key, "");
                if (value.startsWith(stagingPrefix)) {
                    row.put(key, finalPrefix + value.substring(stagingPrefix.length()));
                }
            }
        }
    }

    /** Resolves a manifest path while rejecting absolute paths, traversal and symlink escapes. */
    public File resolveStagedFile(String submissionId, String relativePath) throws IOException {
        if (!validSubmissionId(submissionId)) throw new IOException("Invalid submissionId");
        if (relativePath == null || relativePath.isEmpty() || relativePath.indexOf('\0') >= 0
                || relativePath.startsWith("/") || relativePath.startsWith("\\")
                || relativePath.matches("^[A-Za-z]:.*")) {
            throw new IOException("Invalid relative attachment path");
        }
        String normalized = relativePath.replace('\\', '/');
        for (String part : normalized.split("/", -1)) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                throw new IOException("Invalid relative attachment path");
            }
        }
        File batch = new File(attachmentsRoot, submissionId).getCanonicalFile();
        if (!isContained(attachmentsRoot.getCanonicalFile(), batch)) {
            throw new IOException("Attachment batch escapes its root");
        }
        File file = new File(batch, normalized).getCanonicalFile();
        if (!isContained(batch, file) || !file.isFile()) {
            throw new IOException("Attachment path escapes its batch or is missing");
        }
        return file;
    }

    /**
     * Produces a flat, filesystem-safe filename. Directory components, controls and non-ASCII
     * characters are replaced; leading dots and Windows reserved device names are neutralized.
     */
    public static String safeFileName(String suggested, String fallback) {
        String base = fallback == null ? "attachment" : fallback;
        if (suggested == null) suggested = "";
        StringBuilder clean = new StringBuilder();
        boolean lastUnderscore = false;
        for (int i = 0; i < suggested.length(); i++) {
            char c = suggested.charAt(i);
            boolean allowed = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_';
            if (allowed) {
                clean.append(c);
                lastUnderscore = false;
            } else if (!lastUnderscore) {
                clean.append('_');
                lastUnderscore = true;
            }
        }
        String result = clean.toString();
        while (result.startsWith(".") || result.startsWith("_")) result = result.substring(1);
        result = result.replaceAll("_+", "_");
        while (result.endsWith(".") || result.endsWith("_")) {
            result = result.substring(0, result.length() - 1);
        }
        int dot = result.lastIndexOf('.');
        String stem = dot > 0 ? result.substring(0, dot) : result;
        String extension = dot > 0 ? result.substring(dot) : "";
        if (stem.matches("(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])")) stem = "file_" + stem;
        int maxStem = Math.max(1, 120 - extension.length());
        if (stem.length() > maxStem) stem = stem.substring(0, maxStem);
        if (extension.length() > 32) extension = extension.substring(0, 32);
        result = (stem + extension).replaceAll("_+", "_");
        while (result.startsWith(".") || result.startsWith("_")) result = result.substring(1);
        while (result.endsWith(".") || result.endsWith("_")) result = result.substring(0, result.length() - 1);
        if (result.isEmpty()) return safeFileName(base, "attachment");
        return result;
    }

    private static String replaceExtension(String name, String extension) {
        int dot = name.lastIndexOf('.');
        return (dot > 0 ? name.substring(0, dot) : name) + extension;
    }

    /** Canonical containment; a sibling whose name merely shares a prefix is not contained. */
    public static boolean isContained(File root, File candidate) {
        if (root == null || candidate == null) return false;
        try {
            java.nio.file.Path rootPath = root.getCanonicalFile().toPath();
            java.nio.file.Path candidatePath = candidate.getCanonicalFile().toPath();
            return candidatePath.startsWith(rootPath) && !candidatePath.equals(rootPath);
        } catch (IOException error) {
            return false;
        }
    }

    /** Visible for focused policy tests. */
    static boolean imageSourceAllowed(long bytes) {
        return bytes >= 0 && bytes <= MAX_IMAGE_SOURCE_BYTES;
    }

    /** Visible for focused policy tests. */
    static boolean documentSourceAllowed(long bytes, long alreadyStaged) {
        return bytes >= 0 && bytes <= MAX_DOCUMENT_BYTES && alreadyStaged >= 0
                && bytes + alreadyStaged <= MAX_TOTAL_DOCUMENT_BYTES;
    }

    /** Visible for focused policy tests. */
    static boolean normalizedImageAllowed(long bytes, long alreadyStaged) {
        return bytes >= 0 && bytes <= MAX_NORMALIZED_IMAGE_BYTES && alreadyStaged >= 0
                && bytes + alreadyStaged <= MAX_TOTAL_IMAGE_BYTES;
    }

    static void cleanupOldBatches(File root, String keepSubmissionId, long softCap) {
        if (root == null || !root.isDirectory()) return;
        File[] children = root.listFiles();
        if (children == null) return;
        List<File> batches = new ArrayList<File>();
        long total = treeSize(new File(root, keepSubmissionId));
        if (total < 0) total = 0;
        for (File child : children) {
            if (!child.isDirectory() || child.getName().startsWith(".")) continue;
            if (child.getName().equals(keepSubmissionId)) continue;
            long size = treeSize(child);
            if (size >= 0) {
                batches.add(child);
                total += size;
            }
        }
        batches.sort(new Comparator<File>() {
            @Override public int compare(File left, File right) {
                int byTime = Long.compare(left.lastModified(), right.lastModified());
                return byTime != 0 ? byTime : left.getName().compareTo(right.getName());
            }
        });
        for (File batch : batches) {
            if (total <= softCap) break;
            long size = treeSize(batch);
            if (deleteRecursively(batch)) total -= Math.max(0, size);
        }
    }

    private static JSONObject baseManifest(String submissionId) {
        JSONObject manifest = new JSONObject();
        try {
            manifest.put("version", 1).put("submissionId", submissionId)
                    .put("root", submissionId).put("ok", false);
        } catch (Exception ignored) {}
        return manifest;
    }

    private static JSONObject fileRow(int index, String name, String mime, long size, String sha,
                                      File file, String kind) throws Exception {
        return new JSONObject().put("index", index).put("id", "att-" + sha + "-" + index)
                .put("name", name == null ? "" : name)
                .put("mimeType", mime).put("mime", mime).put("size", size).put("sha256", sha)
                .put("path", file.getAbsolutePath()).put("relativePath", file.getName())
                .put("absolutePath", file.getAbsolutePath())
                .put("kind", kind);
    }

    private static void addError(JSONObject manifest, JSONArray errors, int index, String name,
                                 String code, String message) {
        try {
            errors.put(new JSONObject().put("index", index).put("name", name == null ? "" : name)
                    .put("code", code).put("message", message));
        } catch (Exception ignored) {}
    }

    private Source readSource(Uri uri) throws Exception {
        if (uri == null) throw new IOException("Empty selection");
        String name = "attachment";
        long size = -1;
        Cursor cursor = null;
        try {
            cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME,
                    OpenableColumns.SIZE}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameColumn >= 0 && !cursor.isNull(nameColumn)) name = cursor.getString(nameColumn);
                int sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) size = cursor.getLong(sizeColumn);
            }
        } catch (RuntimeException metadataFailed) {
            // Some providers expose neither column. Copy bounds still enforce the real limit.
        } finally {
            if (cursor != null) cursor.close();
        }
        String mime = resolver.getType(uri);
        if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
        mime = mime.toLowerCase(Locale.ROOT);
        if (name == null || name.isEmpty()) name = uri.getLastPathSegment();
        if (name == null || name.isEmpty()) name = "attachment";
        return new Source(name, mime, size);
    }

    private long copyBounded(Uri uri, File target, long limit) throws IOException {
        long max = limit;
        InputStream input = resolver.openInputStream(uri);
        if (input == null) throw new IOException("Provider returned no input stream");
        long total = 0;
        try (InputStream in = input; OutputStream out = new FileOutputStream(target)) {
            byte[] buffer = new byte[32 * 1024];
            int count;
            while ((count = in.read(buffer)) >= 0) {
                total += count;
                if (total > max) {
                    // Read one additional byte so an unknown-size oversized file is not accepted.
                    return total;
                }
                out.write(buffer, 0, count);
            }
            out.flush();
            ((FileOutputStream) out).getFD().sync();
            return total;
        }
    }

    private static byte[] normalizeImage(File source) throws IOException {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(source.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            throw new IOException("Unsupported or corrupt image");
        }
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = 1;
        while (bounds.outWidth / options.inSampleSize > MAX_IMAGE_EDGE * 2
                || bounds.outHeight / options.inSampleSize > MAX_IMAGE_EDGE * 2) {
            options.inSampleSize *= 2;
        }
        options.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap bitmap = BitmapFactory.decodeFile(source.getAbsolutePath(), options);
        if (bitmap == null) throw new IOException("Image decode failed");
        try {
            Matrix orientation = new Matrix();
            int exifOrientation = readExifOrientation(source);
            if (exifOrientation == ExifInterface.ORIENTATION_ROTATE_90
                    || exifOrientation == ExifInterface.ORIENTATION_ROTATE_270) {
                orientation.postRotate(exifOrientation == ExifInterface.ORIENTATION_ROTATE_90
                        ? 90 : 270);
            } else if (exifOrientation == ExifInterface.ORIENTATION_FLIP_HORIZONTAL) {
                orientation.postScale(-1, 1);
            } else if (exifOrientation == ExifInterface.ORIENTATION_FLIP_VERTICAL) {
                orientation.postScale(1, -1);
            } else if (exifOrientation == ExifInterface.ORIENTATION_TRANSPOSE) {
                orientation.postRotate(90);
                orientation.postScale(-1, 1);
            } else if (exifOrientation == ExifInterface.ORIENTATION_TRANSVERSE) {
                orientation.postRotate(270);
                orientation.postScale(-1, 1);
            }
            Bitmap oriented = bitmap;
            if (!orientation.isIdentity()) {
                oriented = Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(),
                        orientation, true);
                if (oriented != bitmap) bitmap.recycle();
            }
            bitmap = oriented;
            float scale = Math.min(1f,
                    (float) Math.max(MAX_IMAGE_EDGE / (float) bitmap.getWidth(),
                            MAX_IMAGE_EDGE / (float) bitmap.getHeight()));
            if (scale < 1f) {
                Bitmap scaled = Bitmap.createScaledBitmap(bitmap,
                        Math.max(1, Math.round(bitmap.getWidth() * scale)),
                        Math.max(1, Math.round(bitmap.getHeight() * scale)), true);
                if (scaled != bitmap) bitmap.recycle();
                bitmap = scaled;
            }
            int quality = JPEG_QUALITY;
            for (int attempt = 0; attempt < 20; attempt++) {
                java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                boolean encoded = bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out);
                byte[] bytes = out.toByteArray();
                if (!encoded || bytes.length == 0) throw new IOException("JPEG encoding failed");
                if (bytes.length <= MAX_NORMALIZED_IMAGE_BYTES) return bytes;
                if (quality > 35) {
                    quality -= 5;
                } else {
                    Bitmap smaller = Bitmap.createScaledBitmap(bitmap,
                            Math.max(1, bitmap.getWidth() * 4 / 5),
                            Math.max(1, bitmap.getHeight() * 4 / 5), true);
                    if (smaller == bitmap) break;
                    bitmap.recycle();
                    bitmap = smaller;
                }
            }
            throw new IOException("Could not reduce normalized JPEG to 2 MiB");
        } finally {
            bitmap.recycle();
        }
    }

    private static int readExifOrientation(File source) {
        try (FileInputStream input = new FileInputStream(source)) {
            if (android.os.Build.VERSION.SDK_INT >= 24) {
                return new ExifInterface(input).getAttributeInt(ExifInterface.TAG_ORIENTATION,
                        ExifInterface.ORIENTATION_NORMAL);
            }
            return ExifInterface.ORIENTATION_NORMAL;
        } catch (IOException | RuntimeException error) {
            return ExifInterface.ORIENTATION_NORMAL;
        }
    }

    private static boolean isImage(String mime, String name) {
        if (mime.startsWith("image/")) return true;
        String lower = name.toLowerCase(Locale.ROOT);
        return lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                || lower.endsWith(".webp") || lower.endsWith(".heic") || lower.endsWith(".gif");
    }

    private static void ensureDirectory(File directory) {
        if (directory.isDirectory()) return;
        if (!directory.mkdirs() && !directory.isDirectory()) {
            throw new IllegalStateException("Could not create attachment directory");
        }
    }

    private static void writeFile(File target, byte[] bytes) throws IOException {
        File tmp = new File(target.getParentFile(), target.getName() + ".tmp-"
                + Long.toHexString(System.nanoTime()));
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(bytes);
            out.flush();
            out.getFD().sync();
        }
        try {
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException unsupported) {
            Files.move(tmp.toPath(), target.toPath());
        }
    }

    private static void replaceDirectory(File staging, File target) throws IOException {
        File backup = null;
        if (target.exists()) {
            backup = new File(target.getParentFile(), ".previous-" + target.getName() + "-"
                    + Long.toHexString(System.nanoTime()));
            moveDirectory(target, backup);
        }
        try {
            moveDirectory(staging, target);
        } catch (IOException error) {
            if (backup != null && backup.exists()) {
                try { moveDirectory(backup, target); }
                catch (IOException rollback) { error.addSuppressed(rollback); }
            }
            throw error;
        }
        if (backup != null) deleteRecursively(backup);
    }

    private static void moveDirectory(File source, File target) throws IOException {
        try {
            Files.move(source.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException atomicUnsupported) {
            Files.move(source.toPath(), target.toPath());
        }
    }

    private static long treeSize(File root) {
        if (root == null || !root.exists()) return 0;
        if (Files.isSymbolicLink(root.toPath())) return -1;
        if (root.isFile()) return root.length();
        File[] children = root.listFiles();
        if (children == null) return -1;
        long total = 0;
        for (File child : children) {
            long size = treeSize(child);
            if (size < 0) return -1;
            total += size;
        }
        return total;
    }

    private static boolean deleteRecursively(File file) {
        if (file == null || !file.exists()) return true;
        if (Files.isSymbolicLink(file.toPath())) return file.delete();
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) if (!deleteRecursively(child)) return false;
            }
        }
        return file.delete();
    }

    private static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[32 * 1024];
            int count;
            while ((count = input.read(buffer)) >= 0) digest.update(buffer, 0, count);
        }
        StringBuilder out = new StringBuilder(64);
        for (byte value : digest.digest()) out.append(String.format(Locale.US, "%02x", value & 0xff));
        return out.toString();
    }

    private static boolean validSubmissionId(String id) {
        return id != null && id.matches("[A-Za-z0-9][A-Za-z0-9_-]{0,79}");
    }

    private static String safeMessage(Throwable error) {
        String message = error.getMessage();
        return message == null || message.length() > 240
                ? error.getClass().getSimpleName() : message;
    }

    private static final class Source {
        final String name;
        final String mime;
        final long size;
        Source(String name, String mime, long size) {
            this.name = name;
            this.mime = mime;
            this.size = size;
        }
    }
}
