package com.khyos.khy_os_client.bridge;

import android.graphics.Bitmap;
import android.graphics.Rect;

import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.concurrent.TimeUnit;

/** Bundled Chinese/Latin OCR for screenshot understanding; no network permission. */
public final class ScreenOcr {
    private ScreenOcr() {}

    public static JSONObject recognize(Bitmap source, int screenWidth, int screenHeight) throws Exception {
        TextRecognizer recognizer = TextRecognition.getClient(
                new ChineseTextRecognizerOptions.Builder().build());
        try {
            Text text = Tasks.await(recognizer.process(InputImage.fromBitmap(source, 0)),
                    8, TimeUnit.SECONDS);
            JSONArray blocks = new JSONArray();
            float scaleX = screenWidth <= 0 ? 1f : (float) screenWidth / source.getWidth();
            float scaleY = screenHeight <= 0 ? 1f : (float) screenHeight / source.getHeight();
            for (Text.TextBlock block : text.getTextBlocks()) {
                Rect blockBounds = block.getBoundingBox();
                for (Text.Line line : block.getLines()) {
                    String value = line.getText().trim();
                    if (value.isEmpty()) continue;
                    Rect bounds = line.getBoundingBox() != null
                            ? line.getBoundingBox() : blockBounds;
                    if (bounds == null) continue;
                    int left = Math.round(bounds.left * scaleX);
                    int top = Math.round(bounds.top * scaleY);
                    int right = Math.round(bounds.right * scaleX);
                    int bottom = Math.round(bounds.bottom * scaleY);
                    JSONObject row = new JSONObject()
                            .put("text", value)
                            .put("bounds", new JSONObject()
                                    .put("x", left)
                                    .put("y", top)
                                    .put("w", Math.max(0, right - left))
                                    .put("h", Math.max(0, bottom - top)))
                            .put("centerX", (left + right) / 2)
                            .put("centerY", (top + bottom) / 2);
                    blocks.put(row);
                }
            }
            return new JSONObject()
                    .put("ok", true)
                    .put("text", text.getText())
                    .put("blocks", blocks)
                    .put("image_w", source.getWidth())
                    .put("image_h", source.getHeight())
                    .put("screen_w", screenWidth)
                    .put("screen_h", screenHeight);
        } finally {
            recognizer.close();
        }
    }
}
