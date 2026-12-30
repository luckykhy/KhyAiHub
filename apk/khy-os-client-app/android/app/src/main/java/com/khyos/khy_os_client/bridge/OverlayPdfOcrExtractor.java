package com.khyos.khy_os_client.bridge;

import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.os.ParcelFileDescriptor;

import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;

import java.io.File;
import java.io.IOException;
import java.util.concurrent.TimeUnit;

/** Android-native PDF text extraction: render pages and use the bundled Chinese OCR model. */
final class OverlayPdfOcrExtractor {
    static final int MAX_PDF_PAGES = 30;
    private static final int MAX_PDF_EDGE = 1600;
    private static final long OCR_PAGE_TIMEOUT_SECONDS = 30;

    private OverlayPdfOcrExtractor() {}

    static OverlayDocumentExtractor.Result extract(File source) {
        TextRecognizer recognizer = TextRecognition.getClient(
                new ChineseTextRecognizerOptions.Builder().build());
        try (ParcelFileDescriptor descriptor = ParcelFileDescriptor.open(source,
                ParcelFileDescriptor.MODE_READ_ONLY);
             PdfRenderer renderer = new PdfRenderer(descriptor)) {
            int count = renderer.getPageCount();
            if (count == 0) {
                return OverlayDocumentExtractor.Result.unsupported("PDF has no pages");
            }
            int pages = Math.min(count, MAX_PDF_PAGES);
            OverlayDocumentExtractor.BoundedText text =
                    new OverlayDocumentExtractor.BoundedText();
            for (int index = 0; index < pages && !text.truncated; index++) {
                try (PdfRenderer.Page page = renderer.openPage(index)) {
                    float scale = Math.min(2f, (float) MAX_PDF_EDGE
                            / Math.max(page.getWidth(), page.getHeight()));
                    int width = Math.max(1, (int) (page.getWidth() * scale));
                    int height = Math.max(1, (int) (page.getHeight() * scale));
                    Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                    try {
                        bitmap.eraseColor(Color.WHITE);
                        page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                        InputImage image = InputImage.fromBitmap(bitmap, 0);
                        String body = Tasks.await(recognizer.process(image),
                                OCR_PAGE_TIMEOUT_SECONDS, TimeUnit.SECONDS).getText();
                        text.lineBreak();
                        text.append(body);
                    } finally {
                        bitmap.recycle();
                    }
                }
            }
            String value = text.value.toString().trim();
            if (value.isEmpty()) {
                return OverlayDocumentExtractor.Result.unsupported(
                        "PDF OCR produced no text (it may be blank or unreadable)");
            }
            text.truncated = text.truncated || count > MAX_PDF_PAGES;
            return text.result(pages);
        } catch (IOException error) {
            return OverlayDocumentExtractor.Result.corrupt(
                    "Invalid or unreadable PDF: " + safeMessage(error));
        } catch (RuntimeException error) {
            return OverlayDocumentExtractor.Result.corrupt(
                    "PDF OCR failed: " + safeMessage(error));
        } catch (Exception error) {
            return OverlayDocumentExtractor.Result.corrupt(
                    "PDF OCR failed: " + safeMessage(error));
        } finally {
            recognizer.close();
        }
    }

    private static String safeMessage(Throwable error) {
        String message = error.getMessage();
        return message == null || message.length() > 240
                ? error.getClass().getSimpleName() : message;
    }
}
