package com.khyos.khy_os_client.bridge;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Invisible, app-internal Activity for explicit user-driven system actions.
 *
 * <p>This class deliberately has no launcher, exported entry, completion callback or automatic
 * startup path. The floating UI starts it with one of the ACTION_* constants below. SAF results
 * are staged on a single worker thread, published atomically, and broadcast inside this package.</p>
 */
public class OverlaySystemActionActivity extends Activity {
    public static final String ACTION_OPEN_DOCUMENT =
            "com.khyos.khy_os_client.OVERLAY_OPEN_DOCUMENT";
    public static final String ACTION_REQUEST_NOTIFICATIONS =
            "com.khyos.khy_os_client.OVERLAY_REQUEST_NOTIFICATIONS";
    public static final String ACTION_OPEN_OVERLAY_SETTINGS =
            "com.khyos.khy_os_client.OVERLAY_OPEN_OVERLAY_SETTINGS";
    public static final String ACTION_OPEN_ACCESSIBILITY_SETTINGS =
            "com.khyos.khy_os_client.OVERLAY_OPEN_ACCESSIBILITY_SETTINGS";
    public static final String ACTION_ATTACHMENTS_RESULT =
            "com.khyos.khy_os_client.OVERLAY_ATTACHMENTS";
    public static final String EXTRA_SUBMISSION_ID = "submissionId";
    public static final String EXTRA_RESULT_PATH = "resultPath";
    public static final String EXTRA_OPERATION = "operation";
    public static final String EXTRA_OK = "ok";

    private static final int REQUEST_OPEN_DOCUMENT = 0x4b485931;
    private static final int REQUEST_NOTIFICATIONS = 0x4b485932;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private boolean destroyed;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // A configuration recreation must not launch the picker a second time. Results still
        // arrive through onActivityResult and retain submissionId from the original Intent.
        if (savedInstanceState != null) return;
        Intent intent = getIntent();
        if (intent == null || intent.getAction() == null) {
            finish();
            return;
        }
        String action = intent.getAction();
        Log.i("OverlaySystemAction", "onCreate action=" + action);
        if (ACTION_OPEN_DOCUMENT.equals(action)) {
            String submissionId = intent.getStringExtra(EXTRA_SUBMISSION_ID);
            if (!validSubmissionId(submissionId)) {
                finish();
                return;
            }
            Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            picker.addCategory(Intent.CATEGORY_OPENABLE);
            picker.setType("*/*");
            // StepOS' multi-select sheet loses the result on confirm; single-select is reliable.
            // Users can add up to five attachments by repeating this picker.
            picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false);
            try {
                startActivityForResult(picker, REQUEST_OPEN_DOCUMENT);
            } catch (RuntimeException noPicker) {
                publishOperationResult(ACTION_OPEN_DOCUMENT, submissionId, false);
                finish();
            }
        } else if (ACTION_REQUEST_NOTIFICATIONS.equals(action)) {
            requestNotificationPermission();
        } else if (ACTION_OPEN_OVERLAY_SETTINGS.equals(action)) {
            openSettings(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName())));
        } else if (ACTION_OPEN_ACCESSIBILITY_SETTINGS.equals(action)) {
            openSettings(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
        } else {
            finish();
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_OPEN_DOCUMENT) {
            Log.i("OverlaySystemAction", "onActivityResult result=" + resultCode
                    + " data=" + (data == null ? "null" : data.getData())
                    + " extras=" + (data == null || data.getExtras() == null
                    ? "null" : data.getExtras().keySet()));
            String submissionId = getIntent() == null ? null
                    : getIntent().getStringExtra(EXTRA_SUBMISSION_ID);
            if (!validSubmissionId(submissionId)) {
                finish();
                return;
            }
            List<Uri> uris = selectedUris(data);
            final String batchId = submissionId;
            worker.execute(new Runnable() {
                @Override public void run() {
                    JSONObject manifest;
                    try {
                        manifest = new OverlayAttachmentStore(OverlaySystemActionActivity.this)
                                .importAttachments(batchId, uris);
                    } catch (Throwable error) {
                        manifest = failureManifest(batchId, safeMessage(error));
                    }
                    publishManifest(batchId, manifest);
                }
            });
        } else {
            finish();
        }
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions,
                                                       int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_NOTIFICATIONS) {
            boolean granted = grantResults != null && grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            publishOperationResult(ACTION_REQUEST_NOTIFICATIONS, null, granted);
            finish();
        }
    }

    @Override protected void onDestroy() {
        destroyed = true;
        worker.shutdown();
        super.onDestroy();
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            publishOperationResult(ACTION_REQUEST_NOTIFICATIONS, null, true);
            finish();
            return;
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            publishOperationResult(ACTION_REQUEST_NOTIFICATIONS, null, true);
            finish();
            return;
        }
        try {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},
                    REQUEST_NOTIFICATIONS);
        } catch (RuntimeException error) {
            publishOperationResult(ACTION_REQUEST_NOTIFICATIONS, null, false);
            finish();
        }
    }

    private void openSettings(Intent settingsIntent) {
        try {
            startActivity(settingsIntent);
        } catch (RuntimeException error) {
            publishOperationResult(getIntent().getAction(), null, false);
        } finally {
            finish();
        }
    }

    private static List<Uri> selectedUris(Intent data) {
        List<Uri> uris = new ArrayList<Uri>();
        if (data == null) return uris;
        ArrayList<Uri> content = data.getParcelableArrayListExtra("content_uris");
        if (content != null) {
            for (Uri uri : content) if (uri != null) uris.add(uri);
        }
        ArrayList<Uri> fileList = data.getParcelableArrayListExtra("fileList");
        if (uris.isEmpty() && fileList != null) {
            for (Uri uri : fileList) if (uri != null) uris.add(uri);
        }
        ArrayList<String> paths = data.getStringArrayListExtra("file_paths");
        if (uris.isEmpty() && paths != null) {
            for (String path : paths) {
                if (path != null && !path.isEmpty()) uris.add(Uri.fromFile(new File(path)));
            }
        }
        if (!uris.isEmpty()) return uris;
        Uri stream = data.getParcelableExtra(Intent.EXTRA_STREAM);
        if (stream != null && data.getClipData() == null) uris.add(stream);
        if (data.getClipData() != null) {
            int count = data.getClipData().getItemCount();
            for (int i = 0; i < count; i++) {
                Uri uri = data.getClipData().getItemAt(i).getUri();
                if (uri != null) uris.add(uri);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        return uris;
    }

    private void publishManifest(String submissionId, JSONObject manifest) {
        File result = null;
        try {
            File flutterDir = new File(getDataDir(), "app_flutter");
            File floating = new File(flutterDir, "floating");
            if (!floating.isDirectory() && !floating.mkdirs() && !floating.isDirectory()) {
                throw new IOException("Could not create Flutter floating directory");
            }
            result = new File(floating, "attachment_result.json");
            JSONObject outcome = new JSONObject(manifest.toString());
            if (outcome.has("files")) outcome.put("attachments", outcome.get("files"));
            writeAtomic(result, outcome.toString(2).getBytes(StandardCharsets.UTF_8));
            Log.i("OverlaySystemAction", "published " + result.getAbsolutePath()
                    + " attachments=" + outcome.optJSONArray("attachments").length());
        } catch (Throwable error) {
            Log.e("OverlaySystemAction", "publish failed", error);
            manifest = failureManifest(submissionId,
                    "Could not publish attachment result: " + safeMessage(error));
            result = null;
        }
        final JSONObject outcome = manifest;
        final File publishedResult = result;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (destroyed) return;
                if (publishedResult != null) {
                    Intent broadcast = new Intent(ACTION_ATTACHMENTS_RESULT);
                    broadcast.setPackage(getPackageName());
                    broadcast.putExtra(EXTRA_SUBMISSION_ID, submissionId);
                    broadcast.putExtra(EXTRA_RESULT_PATH, publishedResult.getAbsolutePath());
                    broadcast.putExtra(EXTRA_OPERATION, ACTION_OPEN_DOCUMENT);
                    broadcast.putExtra(EXTRA_OK, outcome.optBoolean("ok", false));
                    sendBroadcast(broadcast);
                } else {
                    // The JSON file is the durable hand-off. A broadcast failure must not leave
                    // the invisible Activity open or claim a successful publication.
                    Intent broadcast = new Intent(ACTION_ATTACHMENTS_RESULT);
                    broadcast.setPackage(getPackageName());
                    broadcast.putExtra(EXTRA_SUBMISSION_ID, submissionId);
                    broadcast.putExtra(EXTRA_OPERATION, ACTION_OPEN_DOCUMENT);
                    broadcast.putExtra(EXTRA_OK, false);
                    sendBroadcast(broadcast);
                }
                finish();
            }
        });
    }

    private void publishOperationResult(String operation, String submissionId, boolean ok) {
        // Permission/settings outcomes must not overwrite a durable attachment batch.
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (destroyed) return;
                Intent broadcast = new Intent(ACTION_ATTACHMENTS_RESULT);
                broadcast.setPackage(getPackageName());
                broadcast.putExtra(EXTRA_SUBMISSION_ID, submissionId);
                broadcast.putExtra(EXTRA_OPERATION, operation);
                broadcast.putExtra(EXTRA_OK, ok);
                sendBroadcast(broadcast);
            }
        });
    }

    private static void writeAtomic(File target, byte[] bytes) throws IOException {
        File tmp = new File(target.getParentFile(), target.getName() + ".tmp-"
                + Long.toHexString(System.nanoTime()));
        try (FileOutputStream output = new FileOutputStream(tmp)) {
            output.write(bytes);
            output.flush();
            output.getFD().sync();
        }
        try {
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException atomicUnsupported) {
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static JSONObject failureManifest(String submissionId, String message) {
        try {
            return new JSONObject().put("version", 1).put("submissionId", submissionId)
                    .put("root", submissionId).put("ok", false)
                    .put("files", new org.json.JSONArray())
                    .put("errors", new org.json.JSONArray().put(new JSONObject()
                            .put("index", -1).put("code", "batch_failed")
                            .put("message", message)));
        } catch (Throwable error) {
            return new JSONObject();
        }
    }

    private static boolean validSubmissionId(String id) {
        return id != null && id.matches("[A-Za-z0-9][A-Za-z0-9_-]{0,79}");
    }

    private static String safeMessage(Throwable error) {
        String message = error.getMessage();
        return message == null || message.length() > 240
                ? error.getClass().getSimpleName() : message;
    }
}
