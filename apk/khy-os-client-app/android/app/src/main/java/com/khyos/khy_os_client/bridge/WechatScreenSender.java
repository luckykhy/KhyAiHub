package com.khyos.khy_os_client.bridge;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.SystemClock;
import android.view.Display;
import android.accessibilityservice.AccessibilityService;

import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;
import com.khyos.khy_os_client.KhyAccessibilityService;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Screenshot/OCR fallback for WeChat builds that expose no accessibility nodes.
 * Clicks use the existing shell input channel; text uses clipboard paste. The
 * send click happens once and a failed postcondition is never retried.
 */
public final class WechatScreenSender {
    private static final String PACKAGE = "com.tencent.mm";
    private static final long TOTAL_TIMEOUT_MS = 8_000L;
    private static final long OCR_TIMEOUT_MS = 1_200L;
    private static volatile TextRecognizer recognizer;
    private static volatile String lastShot = "";

    private WechatScreenSender() {}

    public static boolean isWeChatRunning() {
        JSONObject result = ShellSidecarClient.exec("pidof com.tencent.mm", "/sdcard", 2);
        return result != null && !result.optString("out").trim().isEmpty();
    }

    public static JSONObject send(JSONObject args, long deadline) {
        lastShot = "";
        String contact = args.optString("contact", "").trim();
        String text = args.optString("text", "");
        boolean allowCreate = args.optBoolean("allow_create", false);
        boolean coldStart = args.optBoolean("_coldStart", false);
        String base = evidenceBase();
        Context context = Tools.ctxRef();
        if (context == null) return failure("foreground", "bridge_context_unavailable", "桥 Context 不可用", base, deadline, "", "");
        if (contact.isEmpty() || text.isEmpty()) return failure("validate", "invalid_arguments", "contact 与 text 必须非空", base, deadline, "", "");
        if (!sidecarReady()) return failure("input", "shell_unavailable", "shell sidecar 不可用，无法执行点击与粘贴", base, deadline, "", "");
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(PACKAGE);
        if (launch == null) return failure("foreground", "wechat_not_installed", "未找到微信启动 Intent", base, deadline, "", "");
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(launch);

        String foreground = "";
        long foregroundDeadline = Math.min(deadline, SystemClock.elapsedRealtime() + 1_500L);
        while (SystemClock.elapsedRealtime() < foregroundDeadline) {
            foreground = foregroundPackage();
            if (PACKAGE.equals(foreground)) break;
            sleepSome(80L, foregroundDeadline);
        }
        if (!PACKAGE.equals(foreground)) {
            return failure("foreground", "wechat_not_foreground", "当前窗口包名 " + safe(foreground) + "，不是微信", base, deadline, foreground, "");
        }

        if (isChatForeground() || isSearchForeground()) {
            ShellSidecarClient.exec("input keyevent 4", "/sdcard", 2);
            sleepSome(200L, deadline);
        }
        Frame home = capture(base, deadline, "home", false);
        if (home == null) return failure("search", "screenshot_failed", "无法读取微信首页截图", base, deadline, foreground, "");
        Point search = matchTemplate(home.bitmap, "wechat_search_template.png");
        if (search == null) {
            Point plus = matchTemplate(home.bitmap, "wechat_plus_template.png");
            if (plus != null && tap(plus.x, plus.y)) {
                sleepSome(180L, deadline);
                Frame menu = capture(base, deadline, "menu", false);
                if (menu == null) return failure("search", "screenshot_failed", "无法读取添加入口截图", base, deadline, foreground, "");
                Point add = findText(menu, "发起群聊");
                if (add == null) add = findText(menu, "添加朋友");
                if (add == null || !tap(add.cx(), add.cy())) return failure("search", "no_search_entry", "截图未识别到搜索或添加朋友入口", base, deadline, foreground, "");
                sleepSome(180L, deadline);
                Frame searchPage = capture(base, deadline, "search_page");
                if (searchPage == null) return failure("search", "screenshot_failed", "无法读取搜索页截图", base, deadline, foreground, "");
                Point searchBox = findText(searchPage, "搜索");
                if (searchBox == null || !tap(searchBox.cx(), searchBox.cy())) return failure("search", "no_search_box", "截图未识别到搜索输入框", base, deadline, foreground, "");
            } else {
                return failure("search", "no_search_entry", "截图未识别到微信搜索入口", base, deadline, foreground, "");
            }
        } else if (!tap(search.x, search.y)) {
            return failure("search", "search_click_failed", "搜索入口点击失败", base, deadline, foreground, "");
        }
        sleepSome(180L, deadline);
        Frame searchPage = capture(base, deadline, "search_page");
        if (searchPage == null) return failure("search", "screenshot_failed", "无法读取搜索页截图", base, deadline, foreground, "");
        Point searchBox = findText(searchPage, "搜索");
        if (searchBox == null) searchBox = new Point(searchPage.bitmap.getWidth() / 2, 210, 0, 0, 0, 0);
        if (!tap(searchBox.cx(), searchBox.cy())) return failure("search", "search_click_failed", "搜索框点击失败", base, deadline, foreground, "");
        if (!paste(contact, context)) return failure("contact", "contact_input_failed", "联系人名称粘贴失败", base, deadline, foreground, "");
        sleepSome(300L, deadline);

        Frame results = capture(base, deadline, "results");
        if (results == null) return failure("contact", "screenshot_failed", "无法读取搜索结果截图", base, deadline, foreground, "");
        Point session = findFuzzyTextBelow(results, contact, 0.12);
        if (session == null && coldStart) {
            sleepSome(450L, deadline);
            results = capture(base, deadline, "results_retry");
            if (results != null) session = findFuzzyTextBelow(results, contact, 0.12);
        }
        if (session == null && coldStart) {
            return failure("foreground", "wechat_not_ready", "微信冷启动后未加载出联系人结果", base, deadline, foreground, "");
        }
        if (session == null && allowCreate) {
            Point create = findTextBelow(results, "发起聊天", 0.12);
            if (create == null) return failure("contact", "no_create_entry", "截图未识别到发起聊天入口", base, deadline, foreground, "");
            if (!tap(create.cx(), create.cy())) return failure("contact", "create_click_failed", "发起聊天点击失败", base, deadline, foreground, "");
        } else if (session == null) {
            return failure("contact", "session_not_found", "截图结果中未识别到精确名称 " + safe(contact), base, deadline, foreground, "");
        }
        if (session != null && !tap(session.cx(), session.cy())) return failure("contact", "session_click_failed", "联系人结果点击失败", base, deadline, foreground, "");
        sleepSome(300L, deadline);
        if (coldStart && isSearchForeground()) {
            return failure("foreground", "wechat_not_ready", "微信冷启动后联系人结果尚未进入会话页", base, deadline, foreground, "");
        }

        Frame chat = capture(base, deadline, "chat");
        if (chat == null) {
            if (coldStart) return failure("foreground", "wechat_not_ready", "微信冷启动后会话页尚未就绪", base, deadline, foreground, "");
            return failure("input", "screenshot_failed", "无法读取会话页截图", base, deadline, foreground, "");
        }
        Point input = findText(chat, "输入消息");
        if (input == null) input = findText(chat, "输入文字");
        if (input == null) input = new Point(chat.bitmap.getWidth() / 2, chat.bitmap.getHeight() - 150, 0, 0, 0, 0);
        if (!tap(input.cx(), input.cy())) return failure("input", "no_input_box", "会话输入框点击失败", base, deadline, foreground, "");
        if (!paste(text, context)) return failure("input", "text_input_failed", "消息正文粘贴失败", base, deadline, foreground, "");
        sleepSome(180L, deadline);

        Frame ready = capture(base, deadline, "ready_send", true);
        if (ready == null) {
            if (coldStart) return failure("foreground", "wechat_not_ready", "微信冷启动后发送页尚未就绪", base, deadline, foreground, "");
            return failure("send", "screenshot_failed", "无法读取发送前截图", base, deadline, foreground, "");
        }
        Point send = findSendText(ready);
        if (send == null) send = findGreenButton(ready.bitmap);
        if (send == null) {
            if (coldStart) return failure("foreground", "wechat_not_ready", "微信冷启动后会话输入尚未就绪", base, deadline, foreground, "");
            return failure("send", "no_send_button", "截图未识别到发送按钮", base, deadline, foreground, "");
        }
        if (!tap(send.cx(), send.cy())) return failure("send", "send_click_failed", "发送按钮点击失败", base, deadline, foreground, "");

        long verifyDeadline = Math.min(deadline, SystemClock.elapsedRealtime() + 1_500L);
        boolean verified = false;
        Frame after = null;
        while (SystemClock.elapsedRealtime() < verifyDeadline) {
            after = capture(base, deadline, "after_send");
            if (after != null && containsText(after, text)) { verified = true; break; }
            sleepSome(150L, verifyDeadline);
        }
        if (!verified) return failure("verify", "send_not_confirmed", "发送后截图未识别到包含请求正文的消息", base, deadline, foreground, "");
        JSONObject result = new JSONObject();
        try {
            result.put("ok", true).put("stage", "done").put("code", "send_verified")
                    .put("contact", contact).put("verified", true).put("strategy", "screenshot_ocr_shell")
                    .put("dump", after.path + ".ocr.txt").put("shot", after.path);
        } catch (Throwable ignored) {}
        return result;
    }

    private static boolean sidecarReady() {
        JSONObject ping = ShellSidecarClient.exec("true", "/sdcard", 2);
        return ping != null && ping.optBoolean("ok", false);
    }

    private static String foregroundPackage() {
        JSONObject result = ShellSidecarClient.exec(
                "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'", "/sdcard", 2);
        if (result == null) return "";
        String out = result.optString("out");
        if (out.contains("com.tencent.mm")) return PACKAGE;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("u0 ([A-Za-z0-9_.]+)/").matcher(out);
        return m.find() ? m.group(1) : "";
    }

    private static boolean isChatForeground() {
        JSONObject result = ShellSidecarClient.exec(
                "dumpsys window | grep mCurrentFocus", "/sdcard", 2);
        return result != null && result.optString("out").contains("ChattingUI");
    }

    private static boolean isSearchForeground() {
        JSONObject result = ShellSidecarClient.exec(
                "dumpsys window | grep mCurrentFocus", "/sdcard", 2);
        return result != null && result.optString("out").contains("FTSMainUI");
    }

    private static boolean tap(int x, int y) {
        JSONObject result = ShellSidecarClient.exec("input tap " + x + " " + y, "/sdcard", 2);
        return result != null && result.optBoolean("ok", false);
    }

    private static boolean paste(String text, Context context) {
        ClipboardManager clipboard = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard == null) return false;
        ClipData previous = clipboard.getPrimaryClip();
        clipboard.setPrimaryClip(ClipData.newPlainText("khy-os", text));
        try {
            JSONObject result = ShellSidecarClient.exec("input keyevent 279", "/sdcard", 2);
            return result != null && result.optBoolean("ok", false);
        } finally {
            if (previous != null) clipboard.setPrimaryClip(previous);
            else clipboard.clearPrimaryClip();
        }
    }

    private static Frame capture(String base, long deadline, String label) {
        return capture(base, deadline, label, true);
    }

    private static Frame capture(String base, long deadline, String label, boolean runOcr) {
        if (SystemClock.elapsedRealtime() + 100L >= deadline) return null;
        String path = base + "_" + label + ".png";
        JSONObject result = ShellSidecarClient.exec("screencap -p " + path, "/sdcard", 3);
        if (result == null || !result.optBoolean("ok", false)) return null;
        Bitmap bitmap = android.graphics.BitmapFactory.decodeFile(path);
        if (bitmap == null) return null;
        Frame frame = new Frame(bitmap, path);
        lastShot = path;
        frame.items = runOcr ? ocr(frame.bitmap, deadline) : new ArrayList<>();
        writeOcr(frame);
        return frame;
    }

    private static List<OcrItem> ocr(Bitmap bitmap, long deadline) {
        if (SystemClock.elapsedRealtime() + 50L >= deadline) return new ArrayList<>();
        try {
            if (recognizer == null) {
                synchronized (WechatScreenSender.class) {
                    if (recognizer == null) recognizer = TextRecognition.getClient(
                            new ChineseTextRecognizerOptions.Builder().build());
                }
            }
            InputImage image = InputImage.fromBitmap(bitmap, 0);
            Text text = Tasks.await(recognizer.process(image),
                    Math.max(1L, Math.min(OCR_TIMEOUT_MS, deadline - SystemClock.elapsedRealtime())),
                    TimeUnit.MILLISECONDS);
            List<OcrItem> out = new ArrayList<>();
            for (Text.TextBlock block : text.getTextBlocks()) {
                for (Text.Line line : block.getLines()) {
                    for (Text.Element element : line.getElements()) {
                        Rect bounds = element.getBoundingBox();
                        if (bounds != null) out.add(new OcrItem(element.getText(), bounds));
                    }
                }
            }
            return out;
        } catch (Throwable bad) {
            return new ArrayList<>();
        }
    }

    private static Point findText(Frame frame, String query) {
        if (frame == null || frame.items == null) return null;
        for (OcrItem item : frame.items) {
            if (item.text.equals(query)) return new Point(item.bounds.centerX(), item.bounds.centerY(), 0, 0, 0, 0);
        }
        for (OcrItem item : frame.items) {
            if (item.text.contains(query)) return new Point(item.bounds.centerX(), item.bounds.centerY(), 0, 0, 0, 0);
        }
        return null;
    }

    private static Point findSendText(Frame frame) {
        if (frame == null || frame.items == null) return null;
        OcrItem best = null;
        for (OcrItem item : frame.items) {
            if (!item.text.contains("发送")) continue;
            if (item.bounds.left < frame.bitmap.getWidth() / 2) continue;
            if (item.bounds.top < frame.bitmap.getHeight() / 2) continue;
            if (best == null || item.bounds.top > best.bounds.top) best = item;
        }
        if (best == null) return null;
        return new Point(best.bounds.centerX(), best.bounds.centerY(), 0, 0, 0, 0);
    }

    private static boolean containsText(Frame frame, String text) {
        if (frame == null || frame.items == null) return false;
        List<OcrItem> ordered = new ArrayList<>(frame.items);
        ordered.sort((a, b) -> {
            int byTop = Integer.compare(a.bounds.top, b.bounds.top);
            return byTop != 0 ? byTop : Integer.compare(a.bounds.left, b.bounds.left);
        });
        StringBuilder joined = new StringBuilder();
        for (OcrItem item : ordered) joined.append(item.text);
        String all = normalizeOcr(joined.toString());
        String wanted = normalizeOcr(text);
        if (all.contains(wanted)) return true;
        // ML Kit often splits one bubble into several elements. Require every
        // whitespace-delimited token to be present after normalization.
        for (String token : text.split("\\s+")) {
            if (!normalizeOcr(token).isEmpty() && !all.contains(normalizeOcr(token))) return false;
        }
        return true;
    }

    private static String normalizeOcr(String value) {
        return value.toLowerCase(Locale.ROOT).replaceAll("\\s+", "");
    }

    private static Point findTextBelow(Frame frame, String query, double minTopRatio) {
        if (frame == null || frame.items == null) return null;
        int minTop = (int) (frame.bitmap.getHeight() * minTopRatio);
        int maxTop = (int) (frame.bitmap.getHeight() * 0.55);
        Point contains = null;
        for (OcrItem item : frame.items) {
            if (item.bounds.top < minTop || item.bounds.top > maxTop) continue;
            if (item.text.equals(query)) return new Point(item.bounds.centerX(), item.bounds.centerY(), 0, 0, 0, 0);
            if (contains == null && item.text.contains(query)) {
                contains = new Point(item.bounds.centerX(), item.bounds.centerY(), 0, 0, 0, 0);
            }
        }
        return contains;
    }

    private static Point findFuzzyTextBelow(Frame frame, String query, double minTopRatio) {
        if (frame == null || frame.items == null) return null;
        int minTop = (int) (frame.bitmap.getHeight() * minTopRatio);
        int maxTop = (int) (frame.bitmap.getHeight() * 0.55);
        OcrItem best = null;
        for (OcrItem item : frame.items) {
            if (item.bounds.top < minTop || item.bounds.top > maxTop) continue;
            double score = similarity(item.text.replaceAll("\\s+", ""), query.replaceAll("\\s+", ""));
            if (score >= 0.72 && (best == null || item.bounds.top < best.bounds.top)) best = item;
        }
        if (best == null) return null;
        return new Point(best.bounds.centerX(), best.bounds.centerY(), 0, 0, 0, 0);
    }

    private static double similarity(String a, String b) {
        if (a.equals(b)) return 1.0;
        if (a.contains(b) || b.contains(a)) return 0.9;
        int[] prev = new int[b.length() + 1];
        for (int j = 0; j <= b.length(); j++) prev[j] = j;
        for (int i = 1; i <= a.length(); i++) {
            int[] cur = new int[b.length() + 1];
            cur[0] = i;
            for (int j = 1; j <= b.length(); j++) {
                int cost = a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1;
                cur[j] = Math.min(cur[j - 1] + 1, Math.min(prev[j] + 1, prev[j - 1] + cost));
            }
            prev = cur;
        }
        int max = Math.max(a.length(), b.length());
        return max == 0 ? 1.0 : 1.0 - ((double) prev[b.length()] / max);
    }

    private static Point findGreenButton(Bitmap bitmap) {
        int left = bitmap.getWidth() * 3 / 4;
        int top = bitmap.getHeight() * 3 / 4;
        int minX = Integer.MAX_VALUE, minY = Integer.MAX_VALUE, maxX = 0, maxY = 0, count = 0;
        for (int y = top; y < bitmap.getHeight(); y += 2) {
            for (int x = left; x < bitmap.getWidth(); x += 2) {
                int c = bitmap.getPixel(x, y);
                int r = Color.red(c), g = Color.green(c), b = Color.blue(c);
                if (g > 110 && g > r * 1.25 && g > b * 1.15) {
                    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
                    minY = Math.min(minY, y); maxY = Math.max(maxY, y); count++;
                }
            }
        }
        if (count < 80) return null;
        return new Point((minX + maxX) / 2, (minY + maxY) / 2, 0, 0, 0, 0);
    }

    private static Point matchTemplate(Bitmap screenshot, String assetName) {
        try {
            Bitmap template;
            try (InputStream in = Tools.ctxRef().getAssets().open(assetName)) {
                template = android.graphics.BitmapFactory.decodeStream(in);
            }
            if (template == null) return null;
            int[] src = grayscale(screenshot);
            int[] tpl = grayscale(template);
            int sw = screenshot.getWidth(), sh = screenshot.getHeight();
            int tw = template.getWidth(), th = template.getHeight();
            int startX = Math.max(0, sw * 2 / 3), endX = sw - tw;
            int startY = Math.max(80, sh / 20), endY = Math.min(sh / 3, sh - th);
            double best = -1;
            int bestX = -1, bestY = -1;
            for (int y = startY; y <= endY; y += 3) {
                for (int x = startX; x <= endX; x += 3) {
                    double score = ncc(src, sw, x, y, tpl, tw, th);
                    if (score > best) { best = score; bestX = x; bestY = y; }
                }
            }
            template.recycle();
            if (best < 0.72) return null;
            return new Point(bestX + tw / 2, bestY + th / 2, 0, 0, 0, 0);
        } catch (Throwable bad) {
            return null;
        }
    }

    private static int[] grayscale(Bitmap bitmap) {
        int w = bitmap.getWidth(), h = bitmap.getHeight();
        int[] out = new int[w * h];
        for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
            int c = bitmap.getPixel(x, y);
            out[y * w + x] = (Color.red(c) + Color.green(c) + Color.blue(c)) / 3;
        }
        return out;
    }

    private static double ncc(int[] src, int sw, int x, int y, int[] tpl, int tw, int th) {
        long n = (long) tw * th, s1 = 0, s2 = 0;
        double mean1 = 0, mean2 = 0;
        for (int ty = 0; ty < th; ty++) for (int tx = 0; tx < tw; tx++) {
            mean1 += src[(y + ty) * sw + x + tx];
            mean2 += tpl[ty * tw + tx];
        }
        mean1 /= n; mean2 /= n;
        double var1 = 0, var2 = 0, cov = 0;
        for (int ty = 0; ty < th; ty++) for (int tx = 0; tx < tw; tx++) {
            double a = src[(y + ty) * sw + x + tx] - mean1;
            double b = tpl[ty * tw + tx] - mean2;
            var1 += a * a; var2 += b * b; cov += a * b;
        }
        if (var1 < 1 || var2 < 1) return 0;
        return cov / Math.sqrt(var1 * var2);
    }

    private static void writeOcr(Frame frame) {
        if (frame.items == null) return;
        StringBuilder out = new StringBuilder();
        for (OcrItem item : frame.items) out.append(item.bounds.toShortString()).append("  ").append(item.text).append('\n');
        try (FileOutputStream stream = new FileOutputStream(frame.path + ".ocr.txt")) {
            stream.write(out.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Throwable ignored) {}
    }

    private static JSONObject failure(String stage, String code, String hint, String base, long deadline,
                                      String foreground, String shot) {
        JSONObject result = new JSONObject();
        String dump = base + ".xml";
        try (FileOutputStream stream = new FileOutputStream(dump)) {
            stream.write(("<failure stage=\"" + stage + "\" code=\"" + code + "\" hint=\"" + safe(hint) + "\" />")
                    .getBytes(StandardCharsets.UTF_8));
        } catch (Throwable ignored) {}
        try {
            result.put("ok", false).put("stage", stage).put("code", code).put("hint", hint)
                    .put("strategy", "screenshot_ocr_shell").put("foregroundPackage", safe(foreground))
                    .put("dump", dump).put("shot", safe(shot).isEmpty() ? lastShot : shot);
        } catch (Throwable ignored) {}
        return result;
    }

    private static String evidenceBase() {
        String stamp = new SimpleDateFormat("yyyyMMdd_HHmmss_SSS", Locale.US).format(new Date());
        File dir = new File("/sdcard/khyos-evidence");
        if (!dir.exists()) dir.mkdirs();
        return new File(dir, "wechat_screen_" + stamp).getAbsolutePath();
    }

    private static void sleepSome(long ms, long deadline) {
        long remaining = deadline - SystemClock.elapsedRealtime();
        if (remaining <= 0L) return;
        try { Thread.sleep(Math.min(ms, remaining)); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    private static String safe(String value) { return value == null ? "" : value; }

    private static final class Frame {
        final Bitmap bitmap;
        final String path;
        List<OcrItem> items;
        Frame(Bitmap bitmap, String path) { this.bitmap = bitmap; this.path = path; }
    }

    private static final class OcrItem {
        final String text;
        final Rect bounds;
        OcrItem(String text, Rect bounds) { this.text = text; this.bounds = bounds; }
    }

    private static final class Point {
        final int x, y;
        Point(int x, int y, int a, int b, int c, int d) { this.x = x; this.y = y; }
        int cx() { return x; }
        int cy() { return y; }
    }
}
