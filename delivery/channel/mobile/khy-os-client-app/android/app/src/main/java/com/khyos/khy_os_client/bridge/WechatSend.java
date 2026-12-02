package com.khyos.khy_os_client.bridge;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.SystemClock;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;

import com.khyos.khy_os_client.KhyAccessibilityService;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * One bounded, staged WeChat send operation. The model calls this tool instead
 * of composing ui_* steps. It never retries the send click and never turns an
 * unconfirmed postcondition into success.
 */
public final class WechatSend {
    private static final String PACKAGE = "com.tencent.mm";
    private static final long TOTAL_TIMEOUT_MS = 8_000L;
    private static final long FOREGROUND_TIMEOUT_MS = 1_500L;
    private static final long SCREENSHOT_TIMEOUT_MS = 650L;
    private static final AtomicBoolean RUNNING = new AtomicBoolean(false);
    private static final AtomicBoolean CHAIN_RUNNING = new AtomicBoolean(false);
    private static int activeDisplay = Display.DEFAULT_DISPLAY;

    private WechatSend() {}

    public static JSONObject send(JSONObject args) {
        if (!CHAIN_RUNNING.compareAndSet(false, true)) {
            JSONObject busy = new JSONObject();
            try { busy.put("ok", false).put("stage", "acquire").put("code", "wechat_send_busy")
                    .put("hint", "已有微信发送调用正在执行").put("dump", "").put("shot", ""); }
            catch (Throwable ignored) {}
            return busy;
        }
        try {
            boolean coldStart = !WechatScreenSender.isWeChatRunning();
            long deadline = SystemClock.elapsedRealtime() + TOTAL_TIMEOUT_MS;
            JSONObject result = sendA11y(args, Math.min(deadline, SystemClock.elapsedRealtime() + 2_000L));
            if (shouldTryScreen(result)) {
                JSONObject screenArgs;
                try { screenArgs = new JSONObject(args.toString()); } catch (Throwable bad) { return result; }
                try { screenArgs.put("_coldStart", coldStart); } catch (Throwable ignored) {}
                return WechatScreenSender.send(screenArgs, deadline);
            }
            return result;
        } finally {
            CHAIN_RUNNING.set(false);
        }
    }

    private static boolean shouldTryScreen(JSONObject result) {
        if (result == null || result.optBoolean("ok", false)) return false;
        String stage = result.optString("stage");
        String code = result.optString("code");
        if ("validate".equals(stage) || "acquire".equals(stage) || "internal".equals(stage)) return false;
        // Once the send button may have been clicked, switching strategies could
        // duplicate the message. Only pre-dispatch failures are eligible.
        return !("send".equals(stage) || "verify".equals(stage));
    }

    private static JSONObject sendA11y(JSONObject args, long deadline) {
        String contact = args.optString("contact", "").trim();
        String text = args.optString("text", "");
        boolean allowCreate = args.optBoolean("allow_create", false);
        String base = evidenceBase();
        String displayToken = "";
        if (!RUNNING.compareAndSet(false, true)) {
            return failure("acquire", "wechat_send_busy", "已有微信发送调用正在执行", base, deadline);
        }
        try {
            if (contact.isEmpty() || text.isEmpty()) {
                return failure("validate", "invalid_arguments", "contact 与 text 必须非空", base, deadline);
            }
            KhyAccessibilityService service = KhyAccessibilityService.Companion.getInstance();
            if (service == null || !KhyAccessibilityService.Companion.isReady()) {
                return failure("foreground", "a11y_unavailable", "无障碍服务未就绪", base, deadline);
            }
            Context context = Tools.ctxRef();
            if (context == null) {
                return failure("foreground", "bridge_context_unavailable", "桥 Context 不可用", base, deadline);
            }
            JSONObject capabilities = capabilities(context, service);
            Intent launch = context.getPackageManager().getLaunchIntentForPackage(PACKAGE);
            if (launch == null || launch.getComponent() == null) {
                return failure("display", "wechat_not_installed", "未找到微信启动组件", base, deadline,
                        capabilities, "");
            }
            JSONObject created = ShellDisplayClient.create(PACKAGE, 60_000L);
            if (!created.optBoolean("ok", false)) {
                return failure("display", "virtual_display_unavailable",
                        "虚拟显示创建失败：" + created.optString("code", "unknown")
                                + "；" + created.optString("message", ""), base, deadline,
                        capabilities, "");
            }
            displayToken = created.optString("token", "");
            activeDisplay = created.optInt("displayId", -1);
            if (displayToken.isEmpty() || activeDisplay < 0 || !created.optBoolean("ownFocus", false)) {
                if (!displayToken.isEmpty()) ShellDisplayClient.release(displayToken);
                return failure("display", "virtual_display_invalid", "虚拟显示租约缺少 token、displayId 或 ownFocus",
                        base, deadline, capabilities, "");
            }
            String component = launch.getComponent().getPackageName() + "/"
                    + launch.getComponent().getClassName();
            JSONObject launched = ShellDisplayClient.launch(displayToken, component);
            if (!launched.optBoolean("ok", false)) {
                ShellDisplayClient.release(displayToken);
                return failure("display", "wechat_launch_failed",
                        "微信后台启动失败：" + launched.optString("code", "unknown"), base, deadline,
                        capabilities, "");
            }
            String foreground = "";
            long foregroundDeadline = Math.min(deadline, SystemClock.elapsedRealtime() + FOREGROUND_TIMEOUT_MS);
            while (SystemClock.elapsedRealtime() < foregroundDeadline) {
                foreground = foregroundPackage(service);
                if (PACKAGE.equals(foreground)) break;
                sleepSome(100L, foregroundDeadline);
            }
            if (!PACKAGE.equals(foreground)) {
                return failure("foreground", "wechat_not_foreground",
                        "后台显示窗口包名 " + safe(foreground) + "，不是微信", base, deadline,
                        capabilities, foreground);
            }

            if (!openSearch(service, deadline)) {
                return failure("search", "no_search_entry", "微信首页搜索与添加朋友入口均未找到", base, deadline);
            }
            AccessibilityNodeInfo searchBox = findEditable(snapshot(service), true);
            if (searchBox == null) {
                return failure("search", "no_search_box", "搜索页未找到可编辑输入框", base, deadline);
            }
            if (!setText(searchBox, contact)) {
                return failure("contact", "contact_input_failed", "搜索框未接受联系人名称", base, deadline);
            }
            sleepSome(350L, deadline);
            List<NodeInfo> results = snapshot(service);
            NodeInfo session = findContactResult(results, contact);
            if (session == null && allowCreate) {
                NodeInfo create = findCreateEntry(results);
                if (create == null) {
                    return failure("contact", "no_create_entry", "搜索结果未出现发起聊天入口", base, deadline);
                }
                if (!click(service, create)) {
                    return failure("contact", "create_click_failed", "发起聊天入口点击失败", base, deadline);
                }
                sleepSome(350L, deadline);
            } else if (session == null) {
                return failure("contact", "session_not_found", "搜索结果中未出现精确名称 " + safe(contact), base, deadline);
            }
            if (session != null && !click(service, session)) {
                return failure("contact", "session_click_failed", "联系人结果点击失败", base, deadline);
            }
            sleepSome(350L, deadline);

            List<NodeInfo> chat = snapshot(service);
            NodeInfo input = findChatInput(chat);
            if (input == null) {
                return failure("input", "no_input_box", "会话页未找到可编辑输入框", base, deadline);
            }
            if (!setText(input.node, text)) {
                return failure("input", "text_input_failed", "会话输入框未接受文本", base, deadline);
            }
            String observed = textOf(input.node);
            if (!text.equals(observed)) {
                return failure("input", "input_not_verified", "输入框回读与请求文本不一致", base, deadline);
            }
            NodeInfo send = findSendButton(snapshot(service));
            if (send == null) {
                return failure("send", "no_send_button", "会话页未找到发送按钮", base, deadline);
            }
            if (!click(service, send)) {
                return failure("send", "send_click_failed", "发送按钮点击失败", base, deadline);
            }

            long verifyDeadline = Math.min(deadline, SystemClock.elapsedRealtime() + 1_500L);
            boolean verified = false;
            while (SystemClock.elapsedRealtime() < verifyDeadline) {
                if (containsBubbleText(snapshot(service), text)) {
                    verified = true;
                    break;
                }
                sleepSome(120L, verifyDeadline);
            }
            if (!verified) {
                return failure("verify", "send_not_confirmed", "发送后未回读到包含请求文本的消息气泡", base, deadline);
            }
            JSONObject result = new JSONObject();
            try {
                result.put("ok", true).put("stage", "done").put("code", "send_verified")
                        .put("contact", contact).put("verified", true)
                        .put("dump", writeDump(base, snapshot(service)))
                        .put("shot", writeShot(base, deadline));
            } catch (Throwable ignored) {}
            return result;
        } catch (Throwable bad) {
            return failure("internal", "wechat_send_internal", "微信发送工具内部异常", base, deadline);
        } finally {
            if (!displayToken.isEmpty()) ShellDisplayClient.release(displayToken);
            activeDisplay = Display.DEFAULT_DISPLAY;
            RUNNING.set(false);
        }
    }

    private static boolean openSearch(KhyAccessibilityService service, long deadline) {
        List<NodeInfo> nodes = snapshot(service);
        NodeInfo search = findSearchEntry(nodes);
        if (search != null && click(service, search)) {
            sleepSome(250L, deadline);
            return findEditable(snapshot(service), true) != null;
        }
        NodeInfo plus = findPlus(nodes);
        if (plus == null || !click(service, plus)) return false;
        sleepSome(250L, deadline);
        nodes = snapshot(service);
        NodeInfo add = findAddEntry(nodes);
        if (add == null || !click(service, add)) return false;
        sleepSome(250L, deadline);
        nodes = snapshot(service);
        search = findSearchEntry(nodes);
        if (search != null && click(service, search)) sleepSome(250L, deadline);
        return findEditable(snapshot(service), true) != null;
    }

    private static NodeInfo findSearchEntry(List<NodeInfo> nodes) {
        for (NodeInfo n : nodes) {
            String value = n.text + n.desc;
            if (n.editable && value.contains("搜索")) return n;
            if (n.clickable && ("搜索".equals(n.text) || "搜索".equals(n.desc))) return n;
        }
        return null;
    }

    private static NodeInfo findPlus(List<NodeInfo> nodes) {
        for (NodeInfo n : nodes) {
            if (!n.clickable) continue;
            if ("+".equals(n.text) || "＋".equals(n.text) || "+".equals(n.desc) || "＋".equals(n.desc)) return n;
            if (n.id.matches(".*(?:menu|add|plus).*")) return n;
        }
        return null;
    }

    private static NodeInfo findAddEntry(List<NodeInfo> nodes) {
        for (NodeInfo n : nodes) {
            if (n.text.contains("发起群聊") || n.desc.contains("发起群聊")) return n;
        }
        for (NodeInfo n : nodes) {
            if (n.text.contains("添加朋友") || n.desc.contains("添加朋友")) return n;
        }
        return null;
    }

    private static NodeInfo findContactResult(List<NodeInfo> nodes, String contact) {
        for (NodeInfo n : nodes) {
            if (!n.editable && contact.equals(n.text)) return n;
        }
        for (NodeInfo n : nodes) {
            if (!n.editable && contact.equals(n.desc)) return n;
        }
        return null;
    }

    private static NodeInfo findCreateEntry(List<NodeInfo> nodes) {
        for (NodeInfo n : nodes) {
            if (!n.editable && (n.text.contains("发起聊天") || n.desc.contains("发起聊天"))) return n;
        }
        return null;
    }

    private static AccessibilityNodeInfo findEditable(List<NodeInfo> nodes, boolean preferTop) {
        NodeInfo best = null;
        for (NodeInfo n : nodes) {
            if (!n.editable) continue;
            if (!preferTop) return n.node;
            if (best == null || n.top() < best.top()) best = n;
        }
        return best == null ? null : best.node;
    }

    private static NodeInfo findChatInput(List<NodeInfo> nodes) {
        int height = nodes.isEmpty() ? 0 : nodes.get(0).screenHeight;
        NodeInfo fallback = null;
        for (NodeInfo n : nodes) {
            if (!n.editable) continue;
            fallback = n;
            if (n.top() >= height * 0.60) return n;
        }
        return fallback;
    }

    private static NodeInfo findSendButton(List<NodeInfo> nodes) {
        int width = nodes.isEmpty() ? 0 : nodes.get(0).screenWidth;
        NodeInfo fallback = null;
        for (NodeInfo n : nodes) {
            if (n.editable) continue;
            boolean named = "发送".equals(n.text) || "发送".equals(n.desc);
            boolean id = n.id.matches(".*(?:send|btn_send|ayv).*");
            if (named || id) {
                if (n.left() >= width / 2) return n;
                fallback = n;
            }
        }
        return fallback;
    }

    private static boolean containsBubbleText(List<NodeInfo> nodes, String text) {
        for (NodeInfo n : nodes) {
            if (!n.editable && n.text.contains(text)) return true;
        }
        return false;
    }

    private static boolean setText(AccessibilityNodeInfo node, String text) {
        if (node == null) return false;
        try {
            android.os.Bundle args = new android.os.Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
            return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
        } catch (Throwable bad) {
            return false;
        }
    }

    private static boolean click(KhyAccessibilityService service, NodeInfo n) {
        if (n == null) return false;
        try {
            if (n.node.isClickable() && n.node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true;
        } catch (Throwable ignored) {}
        return service.tap(n.centerX(), n.centerY(), activeDisplay);
    }

    private static String foregroundPackage(KhyAccessibilityService service) {
        AccessibilityNodeInfo root = rootFor(service);
        if (root == null) return "";
        try { return root.getPackageName() == null ? "" : root.getPackageName().toString(); }
        catch (Throwable bad) { return ""; }
    }

    private static AccessibilityNodeInfo rootFor(KhyAccessibilityService service) {
        if (service == null || activeDisplay < 0) return null;
        try {
            if (Build.VERSION.SDK_INT >= 33) return service.getRootInActiveWindow(activeDisplay);
            if (Build.VERSION.SDK_INT >= 30) {
                java.util.List<android.view.accessibility.AccessibilityWindowInfo> windows =
                        service.getWindowsOnAllDisplays().get(activeDisplay);
                if (windows != null) {
                    for (android.view.accessibility.AccessibilityWindowInfo window : windows) {
                        if (window.isActive() && window.isFocused()) {
                            AccessibilityNodeInfo root = window.getRoot();
                            if (root != null) return root;
                        }
                    }
                }
            }
            return activeDisplay == Display.DEFAULT_DISPLAY ? service.getRootInActiveWindow() : null;
        } catch (Throwable bad) {
            return null;
        }
    }

    private static List<NodeInfo> snapshot(KhyAccessibilityService service) {
        List<NodeInfo> out = new ArrayList<>();
        AccessibilityNodeInfo root = rootFor(service);
        if (root == null) return out;
        Rect screen = new Rect();
        root.getBoundsInScreen(screen);
        walk(root, out, 0, 700, screen.width(), screen.height());
        return out;
    }

    private static void walk(AccessibilityNodeInfo node, List<NodeInfo> out, int depth, int max,
                             int screenWidth, int screenHeight) {
        if (node == null || depth > 80 || out.size() >= max) return;
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        out.add(new NodeInfo(node, textOf(node), descOf(node), idOf(node), node.isEditable(),
                node.isClickable(), bounds, screenWidth, screenHeight));
        for (int i = 0; i < node.getChildCount() && out.size() < max; i++) {
            walk(node.getChild(i), out, depth + 1, max, screenWidth, screenHeight);
        }
    }

    private static String textOf(AccessibilityNodeInfo node) {
        try { return node.getText() == null ? "" : node.getText().toString(); } catch (Throwable bad) { return ""; }
    }

    private static String descOf(AccessibilityNodeInfo node) {
        try { return node.getContentDescription() == null ? "" : node.getContentDescription().toString(); }
        catch (Throwable bad) { return ""; }
    }

    private static String idOf(AccessibilityNodeInfo node) {
        try { return node.getViewIdResourceName() == null ? "" : node.getViewIdResourceName(); }
        catch (Throwable bad) { return ""; }
    }

    private static JSONObject capabilities(Context context, KhyAccessibilityService service) {
        JSONObject result = new JSONObject();
        try {
            result.put("a11y", service != null && KhyAccessibilityService.Companion.isReady())
                    .put("display_mode", "virtual_display")
                    .put("wechat_installed", isInstalled(context))
                    .put("wechat_launch_intent", context.getPackageManager().getLaunchIntentForPackage(PACKAGE) != null)
                    .put("sdk", Build.VERSION.SDK_INT);
        } catch (Throwable ignored) {}
        return result;
    }

    private static boolean isInstalled(Context context) {
        try { context.getPackageManager().getPackageInfo(PACKAGE, 0); return true; }
        catch (Throwable bad) { return false; }
    }

    private static JSONObject failure(String stage, String code, String hint, String base, long deadline) {
        return failure(stage, code, hint, base, deadline, new JSONObject(), "");
    }

    private static JSONObject failure(String stage, String code, String hint, String base, long deadline,
                                      JSONObject capabilities, String foreground) {
        JSONObject result = new JSONObject();
        try {
            result.put("ok", false).put("stage", stage).put("code", code).put("hint", hint)
                    .put("capabilities", capabilities).put("foregroundPackage", safe(foreground))
                    .put("dump", writeDump(base, snapshot(KhyAccessibilityService.Companion.getInstance())))
                    .put("shot", writeShot(base, deadline));
        } catch (Throwable ignored) {}
        return result;
    }

    private static String evidenceBase() {
        String stamp = new SimpleDateFormat("yyyyMMdd_HHmmss_SSS", Locale.US).format(new Date());
        File dir = new File("/sdcard/khyos-evidence");
        if (!dir.exists()) dir.mkdirs();
        return new File(dir, "wechat_send_" + stamp).getAbsolutePath();
    }

    private static String writeDump(String base, List<NodeInfo> nodes) {
        if (nodes == null || nodes.isEmpty()) return "";
        try {
            StringBuilder xml = new StringBuilder("<?xml version='1.0' encoding='UTF-8'?><hierarchy>\n");
            for (NodeInfo n : nodes) {
                xml.append("  <node text=\"").append(escape(n.text)).append("\" desc=\"")
                        .append(escape(n.desc)).append("\" id=\"").append(escape(n.id))
                        .append("\" editable=\"").append(n.editable).append("\" clickable=\"")
                        .append(n.clickable).append("\" bounds=\"").append(n.bounds.toShortString())
                        .append("\" />\n");
            }
            xml.append("</hierarchy>");
            return write(base + ".xml", xml.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Throwable bad) {
            return "";
        }
    }

    private static String writeShot(String base, long deadline) {
        if (SystemClock.elapsedRealtime() + 50L >= deadline || Build.VERSION.SDK_INT < 30) return "";
        KhyAccessibilityService service = KhyAccessibilityService.Companion.getInstance();
        if (service == null) return "";
        CountDownLatch done = new CountDownLatch(1);
        final byte[][] bytes = new byte[1][];
        try {
            service.takeScreenshot(activeDisplay, Runnable::run,
                    new AccessibilityService.TakeScreenshotCallback() {
                        @Override public void onSuccess(AccessibilityService.ScreenshotResult result) {
                            try {
                                HardwareBuffer buffer = result.getHardwareBuffer();
                                Bitmap bitmap = Bitmap.wrapHardwareBuffer(buffer, result.getColorSpace());
                                if (bitmap != null) {
                                    Bitmap copy = bitmap.copy(Bitmap.Config.ARGB_8888, false);
                                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                                    copy.compress(Bitmap.CompressFormat.PNG, 100, out);
                                    bytes[0] = out.toByteArray();
                                    copy.recycle();
                                    bitmap.recycle();
                                }
                                buffer.close();
                            } catch (Throwable ignored) {
                            } finally {
                                done.countDown();
                            }
                        }
                        @Override public void onFailure(int errorCode) { done.countDown(); }
                    });
            long wait = Math.min(SCREENSHOT_TIMEOUT_MS, Math.max(0L, deadline - SystemClock.elapsedRealtime()));
            if (!done.await(wait, TimeUnit.MILLISECONDS) || bytes[0] == null) return "";
            return write(base + ".png", bytes[0]);
        } catch (Throwable bad) {
            return "";
        }
    }

    private static String write(String path, byte[] bytes) throws IOException {
        FileOutputStream out = new FileOutputStream(path);
        try { out.write(bytes); } finally { out.close(); }
        return path;
    }

    private static void sleepSome(long ms, long deadline) {
        long remaining = deadline - SystemClock.elapsedRealtime();
        if (remaining <= 0L) return;
        try { Thread.sleep(Math.min(ms, remaining)); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    private static String safe(String value) { return value == null ? "" : value; }

    private static String escape(String value) {
        if (value == null) return "";
        return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&apos;");
    }

    private static final class NodeInfo {
        final AccessibilityNodeInfo node;
        final String text;
        final String desc;
        final String id;
        final boolean editable;
        final boolean clickable;
        final Rect bounds;
        final int screenWidth;
        final int screenHeight;
        NodeInfo(AccessibilityNodeInfo node, String text, String desc, String id, boolean editable,
                 boolean clickable, Rect bounds, int screenWidth, int screenHeight) {
            this.node = node; this.text = text; this.desc = desc; this.id = id;
            this.editable = editable; this.clickable = clickable; this.bounds = bounds;
            this.screenWidth = screenWidth; this.screenHeight = screenHeight;
        }
        int top() { return bounds.top; }
        int left() { return bounds.left; }
        int centerX() { return bounds.centerX(); }
        int centerY() { return bounds.centerY(); }
    }
}
