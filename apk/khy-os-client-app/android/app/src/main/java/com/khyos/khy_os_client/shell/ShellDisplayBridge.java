// khy-canary: Khy-20261201-VIRTUALDISPLAY
package com.khyos.khy_os_client.shell;

import android.content.Context;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.DisplayMetrics;
import android.view.Display;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * One private, owned-focus virtual display in the authenticated shell process.
 * There is no app-uid or physical-display fallback. All state is confined to
 * one HandlerThread; socket workers only submit bounded requests and wait.
 */
public final class ShellDisplayBridge {
    private static final String PACKAGE = "com.tencent.mm";
    private static final long MIN_TTL_MS = 60_000L;
    private static final long MAX_TTL_MS = 15 * 60_000L;
    private static final long DEFAULT_TTL_MS = 5 * 60_000L;
    private static final long REQUEST_TIMEOUT_MS = 25_000L;
    private static final int BASE_FLAGS = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC
            | DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION
            | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY;

    private static final HandlerThread THREAD = new HandlerThread("khy-virtual-display");
    private static final AtomicReference<String> INIT_ERROR = new AtomicReference<>();
    private static Handler handler;
    private static Context systemContext;
    private static Lease lease;

    static {
        // The sidecar must run under app_process (not dalvikvm): app_process
        // starts AndroidRuntime and registers Looper/MessageQueue natives.
        THREAD.start();
        handler = new Handler(THREAD.getLooper());
        try {
            // DisplayManager only needs a system Context and its resources. A
            // full ActivityThread constructor initializes unrelated app-process
            // machinery. ContextImpl only requires a non-null ActivityThread for
            // its ContentResolver, which DisplayManager never uses.
            Class<?> unsafeClass = Class.forName("sun.misc.Unsafe");
            Field unsafeField = unsafeClass.getDeclaredField("theUnsafe");
            unsafeField.setAccessible(true);
            Object unsafe = unsafeField.get(null);
            Class<?> activityThread = Class.forName("android.app.ActivityThread");
            Object thread = unsafeClass.getMethod("allocateInstance", Class.class)
                    .invoke(unsafe, activityThread);
            // createPackageContext() reads these ActivityThread caches. They are
            // normally initialized by the full constructor, which we avoid.
            Class<?> resourcesManager = Class.forName("android.app.ResourcesManager");
            setActivityThreadField(activityThread, thread, "mResourcesManager",
                    resourcesManager.getMethod("getInstance").invoke(null));
            Class<?> arrayMap = Class.forName("android.util.ArrayMap");
            Object packages = arrayMap.getDeclaredConstructor().newInstance();
            setActivityThreadField(activityThread, thread, "mPackages", packages);
            setActivityThreadField(activityThread, thread, "mResourcePackages",
                    arrayMap.getDeclaredConstructor().newInstance());
            Class<?> contextImpl = Class.forName("android.app.ContextImpl");
            java.lang.reflect.Method createSystemContext = contextImpl.getDeclaredMethod(
                    "createSystemContext", activityThread);
            createSystemContext.setAccessible(true);
            systemContext = (Context) createSystemContext.invoke(null, thread);
            if (systemContext == null) throw new IllegalStateException("no system context");
            // DisplayManagerService requires the Context package to match the
            // calling uid. This sidecar runs as shell, not as package "android".
            systemContext = systemContext.createPackageContext("com.android.shell", 0);
        } catch (Throwable bad) {
            bad.printStackTrace(System.err);
            Throwable cause = bad;
            StringBuilder detail = new StringBuilder();
            for (int depth = 0; cause != null && depth < 4; depth++, cause = cause.getCause()) {
                if (detail.length() > 0) detail.append('/');
                detail.append(cause.getClass().getSimpleName());
                String message = cause.getMessage();
                if (message != null && message.matches("[A-Za-z0-9 _.:/-]{1,80}")) {
                    detail.append(':').append(message);
                }
            }
            INIT_ERROR.set("system_context_unavailable:" + detail);
        }
        Runtime.getRuntime().addShutdownHook(new Thread(ShellDisplayBridge::releaseAll,
                "khy-display-cleanup"));
    }

    private ShellDisplayBridge() {}

    /** Run the cold display-context initialization before the sidecar listens. */
    public static void initialize() {
        if (INIT_ERROR.get() != null) throw new IllegalStateException(INIT_ERROR.get());
    }

    /** Fixed-operation entry point called reflectively by ShellSidecar. */
    public static String dispatch(String action, String json) {
        if (INIT_ERROR.get() != null) return failure(INIT_ERROR.get(), "系统显示上下文不可用").toString();
        if (action == null) return failure("bad_action", "显示操作不受支持").toString();
        AtomicReference<String> answer = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        boolean posted = handler.post(() -> {
            try {
                JSONObject request = new JSONObject(json == null ? "{}" : json);
                JSONObject result;
                switch (action) {
                    case "create": result = create(request); break;
                    case "launch": result = launch(request); break;
                    case "heartbeat": result = heartbeat(request); break;
                    case "release": result = release(request); break;
                    case "status": result = status(); break;
                    default: result = failure("bad_action", "显示操作不受支持");
                }
                answer.set(result.toString());
            } catch (Throwable bad) {
                answer.set(failure("display_internal", "虚拟显示操作失败").toString());
            } finally {
                done.countDown();
            }
        });
        if (!posted) return failure("display_unavailable", "虚拟显示后端不可用").toString();
        try {
            if (!done.await(REQUEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                return failure("display_timeout", "虚拟显示操作超时").toString();
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return failure("display_timeout", "虚拟显示操作被中断").toString();
        }
        return answer.get();
    }

    private static JSONObject create(JSONObject request) {
        pruneExpired();
        if (lease != null) return withLease(failure("lease_exists", "已有微信虚拟显示租约"));
        if (!PACKAGE.equals(request.optString("packageName", ""))) {
            return failure("package_forbidden", "只允许微信使用虚拟显示");
        }
        try {
            JSONObject geometry = defaultGeometry();
            DisplayManager dm = displayManager();
            int width = geometry.getInt("width");
            int height = geometry.getInt("height");
            int dpi = geometry.getInt("dpi");
            ImageReader reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
            VirtualDisplay display = null;
            try {
                int ownFocus = displayFlag("VIRTUAL_DISPLAY_FLAG_OWN_FOCUS", 1 << 5);
                if (ownFocus < 0) {
                    return failure("own_focus_unsupported", "系统不支持虚拟显示独立焦点");
                }
                int touch = displayFlag("VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH", 1 << 6);
                int trusted = displayFlag("VIRTUAL_DISPLAY_FLAG_TRUSTED", 1 << 7);
                int[] candidates = {BASE_FLAGS | ownFocus,
                        BASE_FLAGS | ownFocus | touch,
                        BASE_FLAGS | ownFocus | trusted,
                        BASE_FLAGS | ownFocus | touch | trusted};
                for (int flags : candidates) {
                    if ((flags & ownFocus) == 0) continue;
                    try {
                        display = createDisplay(dm, width, height, dpi, reader, flags);
                        if (display != null) break;
                    } catch (Throwable bad) {
                        System.err.println("KhyDisplay create flags=" + flags + " rejected: " + bad);
                        // OEM implementations reject different flag subsets.
                    }
                }
                if (display == null) {
                    return failure("own_focus_unsupported", "系统不支持虚拟显示独立焦点");
                }
                Lease created = new Lease(UUID.randomUUID().toString(), display, reader);
                lease = created;
                startDrain(created);
                long now = System.currentTimeMillis();
                created.expiresAt = now + clampTtl(request.optLong("ttlMs", DEFAULT_TTL_MS));
                scheduleExpiry(created);
                return withLease(success("created"))
                        .put("token", created.token).put("displayId", created.display.getDisplay().getDisplayId())
                        .put("width", width).put("height", height).put("dpi", dpi)
                        .put("ownFocus", true).put("expiresAt", created.expiresAt);
            } finally {
                if (display == null) reader.close();
            }
        } catch (Throwable bad) {
            return failure("create_failed", "无法创建微信虚拟显示");
        }
    }

    private static JSONObject launch(JSONObject request) {
        pruneExpired();
        if (lease == null) return failure("no_lease", "没有可启动的虚拟显示租约");
        if (!lease.token.equals(request.optString("token", ""))) {
            return failure("invalid_token", "虚拟显示租约无效");
        }
        String component = normalizeComponent(request.optString("component", ""));
        if (component == null) return failure("component_forbidden", "只允许启动微信入口");
        try {
            Process process = new ProcessBuilder("am", "start", "--display",
                    String.valueOf(lease.display.getDisplay().getDisplayId()), "-f", "0x18000000",
                    "-n", component).redirectErrorStream(true).start();
            String output;
            try {
                if (!process.waitFor(10, TimeUnit.SECONDS)) {
                    return failure("launch_timeout", "微信启动超时");
                }
                output = readBounded(process.getInputStream(), 16 * 1024);
            } finally {
                process.destroy();
            }
            if (process.exitValue() != 0) return failure("launch_failed", "微信启动失败");
            if (output.contains("Error:") || output.contains("Exception")) {
                return failure("launch_failed", "微信启动失败");
            }
            return withLease(success("launched"));
        } catch (Throwable bad) {
            return failure("launch_failed", "微信启动失败");
        }
    }

    private static JSONObject heartbeat(JSONObject request) {
        pruneExpired();
        if (lease == null) return failure("no_lease", "没有可续期的虚拟显示租约");
        if (!lease.token.equals(request.optString("token", ""))) {
            return failure("invalid_token", "虚拟显示租约无效");
        }
        lease.expiresAt = System.currentTimeMillis() + clampTtl(
                request.optLong("ttlMs", DEFAULT_TTL_MS));
        scheduleExpiry(lease);
        return withLease(success("alive"));
    }

    private static JSONObject release(JSONObject request) {
        String token = request.optString("token", "");
        if (token.isEmpty()) return failure("invalid_token", "虚拟显示租约无效");
        if (lease == null || !lease.token.equals(token)) {
            return success("released");
        }
        releaseAll();
        return success("released");
    }

    private static JSONObject status() {
        try {
            pruneExpired();
            JSONObject result = success("idle").put("active", lease != null);
            JSONArray leases = new JSONArray();
            if (lease != null) {
                result = withLease(result);
                leases.put(new JSONObject().put("packageName", PACKAGE)
                        .put("displayId", lease.display.getDisplay().getDisplayId())
                        .put("expiresAt", lease.expiresAt));
            }
            return result.put("leases", leases);
        } catch (Throwable bad) {
            return failure("status_failed", "无法读取虚拟显示租约");
        }
    }

    private static void pruneExpired() {
        if (lease != null && System.currentTimeMillis() >= lease.expiresAt) releaseAll();
    }

    private static void releaseAll() {
        if (handler != null && Thread.currentThread() != THREAD) {
            CountDownLatch done = new CountDownLatch(1);
            if (handler.post(() -> {
                try { releaseAll(); } finally { done.countDown(); }
            })) {
                try { done.await(5, TimeUnit.SECONDS); } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            return;
        }
        Lease old = lease;
        lease = null;
        if (old == null) return;
        handler.removeCallbacksAndMessages(null);
        try { old.display.release(); } catch (Throwable ignored) {}
        try { old.reader.close(); } catch (Throwable ignored) {}
    }

    private static void startDrain(Lease current) {
        handler.post(new Runnable() {
            @Override public void run() {
                if (lease != current) return;
                try (Image image = current.reader.acquireLatestImage()) {
                    // Closing every acquired image keeps the producer unfrozen.
                } catch (Throwable ignored) {
                    // The reader is closed during release or has no frame yet.
                }
                handler.postDelayed(this, 16);
            }
        });
    }

    private static void scheduleExpiry(Lease current) {
        handler.removeCallbacks(current.expiry);
        handler.postDelayed(current.expiry,
                Math.max(0L, current.expiresAt - System.currentTimeMillis()));
    }

    private static final class Lease {
        final String token;
        final VirtualDisplay display;
        final ImageReader reader;
        final Runnable expiry = () -> {
            if (lease == Lease.this && System.currentTimeMillis() >= Lease.this.expiresAt) releaseAll();
        };
        long expiresAt;
        Lease(String token, VirtualDisplay display, ImageReader reader) {
            this.token = token; this.display = display; this.reader = reader;
        }
    }

    private static DisplayManager displayManager() throws Exception {
        DisplayManager dm = (DisplayManager) systemContext.getSystemService(Context.DISPLAY_SERVICE);
        if (dm == null) {
            // Some system contexts reject the public service-name lookup.
            Method method = Context.class.getMethod("getSystemService", String.class);
            dm = (DisplayManager) method.invoke(systemContext, "display");
        }
        if (dm == null) {
            // Last resort used by shell-owned system contexts on some OEMs.
            java.lang.reflect.Constructor<DisplayManager> constructor =
                    DisplayManager.class.getDeclaredConstructor(Context.class);
            constructor.setAccessible(true);
            dm = constructor.newInstance(systemContext);
        }
        if (dm == null) throw new IllegalStateException("no display manager");
        return dm;
    }

    private static VirtualDisplay createDisplay(DisplayManager dm, int width, int height, int dpi,
            ImageReader reader, int flags) throws Exception {
        Method chosen = null;
        for (Method method : DisplayManager.class.getMethods()) {
            if (!"createVirtualDisplay".equals(method.getName())) continue;
            Class<?>[] types = method.getParameterTypes();
            if (types.length >= 6 && types.length <= 8
                    && types[1] == int.class && types[2] == int.class && types[3] == int.class
                    && types[4] == android.view.Surface.class && types[5] == int.class) {
                chosen = method;
                if (types.length == 8) break;
            }
        }
        if (chosen == null) throw new NoSuchMethodException("createVirtualDisplay");
        System.err.println("KhyDisplay create method=" + chosen + " flags=" + flags);
        Object[] args = new Object[chosen.getParameterCount()];
        args[0] = "khy-wechat"; args[1] = width; args[2] = height; args[3] = dpi;
        args[4] = reader.getSurface(); args[5] = flags;
        if (args.length >= 7) args[6] = null;
        if (args.length == 8) args[7] = handler;
        return (VirtualDisplay) chosen.invoke(dm, args);
    }

    private static void setActivityThreadField(Class<?> type, Object thread, String name, Object value)
            throws Exception {
        Field field = type.getDeclaredField(name);
        field.setAccessible(true);
        field.set(thread, value);
    }

    private static int displayFlag(String name, int fallback) {
        try {
            Field field = DisplayManager.class.getField(name);
            return field.getInt(null);
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    private static JSONObject defaultGeometry() throws Exception {
        DisplayManager dm = displayManager();
        Display display = dm.getDisplay(Display.DEFAULT_DISPLAY);
        if (display == null) throw new IllegalStateException("no default display");
        DisplayMetrics metrics = new DisplayMetrics();
        display.getRealMetrics(metrics);
        JSONObject result = new JSONObject();
        result.put("width", metrics.widthPixels).put("height", metrics.heightPixels)
                .put("dpi", metrics.densityDpi);
        return result;
    }

    private static String normalizeComponent(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty() || value.equals(PACKAGE)) value = PACKAGE + "/.";
        if (value.startsWith("./")) value = PACKAGE + "/" + value;
        if (value.startsWith(".LauncherUI")) value = PACKAGE + "/" + value;
        if (!value.startsWith(PACKAGE + "/")) return null;
        String activity = value.substring(PACKAGE.length() + 1);
        if (activity.startsWith(".")) activity = activity.substring(1);
        else if (activity.startsWith(PACKAGE + ".")) activity = activity.substring(PACKAGE.length() + 1);
        if (activity.isEmpty() || !activity.matches("[A-Za-z_$][A-Za-z0-9_$.]*")) return null;
        return PACKAGE + "/." + activity;
    }

    private static long clampTtl(long value) {
        return Math.max(MIN_TTL_MS, Math.min(value, MAX_TTL_MS));
    }

    private static String readBounded(InputStream input, int cap) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buffer = new byte[1024];
        int count;
        while ((count = input.read(buffer)) >= 0 && bytes.size() < cap) {
            bytes.write(buffer, 0, Math.min(count, cap - bytes.size()));
        }
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }

    private static JSONObject success(String code) {
        JSONObject result = new JSONObject();
        try { result.put("ok", true).put("code", code).put("message", "操作成功"); }
        catch (Throwable ignored) {}
        return result;
    }

    private static JSONObject failure(String code, String message) {
        JSONObject result = new JSONObject();
        try { result.put("ok", false).put("code", code).put("message", message); }
        catch (Throwable ignored) {}
        return result;
    }

    private static JSONObject withLease(JSONObject result) {
        try {
            if (lease != null) {
                result.put("token", lease.token).put("displayId", lease.display.getDisplay().getDisplayId())
                        .put("packageName", PACKAGE).put("ownFocus", true)
                        .put("expiresAt", lease.expiresAt);
            }
        } catch (Throwable ignored) {}
        return result;
    }
}
