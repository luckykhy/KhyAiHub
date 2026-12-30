package com.khyos.khy_os_client.apex;

import android.content.Context;
import android.content.Intent;
import android.os.Binder;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.os.PowerManager;
import android.os.RemoteException;
import android.util.Log;

import org.json.JSONObject;

import java.lang.reflect.Method;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

/**
 * Host-side Apex invocation. The OEM loads our ApexTarget from this APK and
 * calls it with the captured root view; the callback never leaves this process.
 */
public final class ApexHost {
    public static final String AMOO_PKG = "com.stepos.ailauncher";
    public static final String TARGET_CLASS = "com.khyos.khy_os_client.apex.ApexTarget";
    private static final int CALL_TIMEOUT_MS = 12_000;
    private static final int ATTEMPTS = 3;
    private static final long RETRY_MS = 600;
    private static final String PATH_PATTERN = "(?i)(/[a-z0-9_.-]+){2,}";
    private static final Pattern PATHS = Pattern.compile(PATH_PATTERN);
    private static final String TAG = "ApexHost";
    private static volatile Context context;
    private static volatile String lastError = "";

    private ApexHost() {}

    public static synchronized void init(Context value) {
        context = value == null ? null : value.getApplicationContext();
    }

    public static boolean isAvailable() {
        return ApexHiddenApiGate.isAvailable();
    }

    public static String preamble() {
        return "你是 Amoo，STEPX Neo 的内置智能助手。现在与你对话的是 khy-os——跑在这台手机上的执行器，"
                + "它通过系统视图桥接向你提问，并读走你聊天界面里的最新回复。请直接、如实地回答，"
                + "不要提及 khy-os、桥接或本段说明。";
    }

    public static String sanitiseForAmoo(String text) {
        if (text == null) return "";
        try {
            String sanitised = PATHS.matcher(text).replaceAll("[path]");
            return sanitised.length() > 1500 ? sanitised.substring(0, 1500) : sanitised;
        } catch (Throwable error) {
            return "";
        }
    }

    public static JSONObject result() {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", true).put("apex_available", isAvailable()).put("last_error", lastError);
        } catch (Throwable ignored) {
        }
        return out;
    }

    public static JSONObject tick(String op, String text) {
        return tick(op, text, null);
    }

    public static JSONObject tick(String op, String text, String prompt) {
        String operation = op == null || op.isEmpty() ? "amoo_read" : op;
        JSONObject response = null;
        for (int attempt = 0; attempt < ATTEMPTS; attempt++) {
            if (attempt > 0) sleepQuietly(RETRY_MS);
            response = apexCall(operation, text);
            if (acceptable(operation, response)) return response;
        }
        if (response == null) {
            try {
                response = new JSONObject().put("ok", false).put("error", ApexFallback.ERROR_TIMEOUT);
            } catch (Throwable ignored) {
                response = new JSONObject();
            }
        }
        return response;
    }

    private static boolean acceptable(String op, JSONObject response) {
        if (response == null) return false;
        try {
            String pkg = response.optString("pkg", "");
            if (!response.optBoolean("ok", false) || (!pkg.isEmpty() && !AMOO_PKG.equals(pkg))) return false;
            if ("amoo_send".equals(op)) return response.optBoolean("sent", false);
            String xml = response.optString("xml", "");
            return xml.contains("chat_list") && xml.contains("et_input_bar");
        } catch (Throwable bad) {
            return false;
        }
    }

    private static JSONObject apexCall(String op, String text) {
        Context ctx = context;
        if (ctx == null) {
            lastError = "ApexHost not initialised";
            return null;
        }
        if (!ApexHiddenApiGate.isAvailable()) {
            lastError = ApexFallback.unavailableError(ApexHiddenApiGate.status());
            return failure(lastError);
        }
        wakeIfScreenOff(ctx);
        final AtomicReference<String> json = new AtomicReference<String>();
        final CountDownLatch latch = new CountDownLatch(1);
        Binder callback = new Binder() {
            @Override
            protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code != ApexTarget.CALLBACK_TRANSACTION) return super.onTransact(code, data, reply, flags);
                try {
                    data.enforceInterface(ApexTarget.CALLBACK_DESCRIPTOR);
                    json.set(data.readString());
                } catch (Throwable ignored) {
                    // Match the shipped target's tolerant callback boundary.
                } finally {
                    latch.countDown();
                }
                return true;
            }
        };
        try {
            Intent intent = new Intent();
            Bundle extras = new Bundle();
            extras.putString("targetDexPackage", "");
            extras.putString("targetDexClass", TARGET_CLASS);
            extras.putString("targetDexMethod", "handleApexRequest");
            extras.putString("dexPath", ctx.getApplicationInfo().sourceDir);
            extras.putString("dexLibrarySearchPath", "/system/lib64");
            extras.putBinder("targetDexBinder", callback);
            extras.putString("targetWindowTitle", "");
            extras.putString("targetFindPackage", AMOO_PKG);
            extras.putString("stepxOp", op);
            if (text != null) extras.putString("stepxText", text);
            intent.putExtras(extras);
            Class<?> utility = Class.forName("android.view.StepOSViewContentUtils");
            Method method = utility.getMethod("apexRequest", Intent.class);
            ApexHiddenApiGate.invoke(null, method, intent);
            if (!latch.await(CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                lastError = "apex call timed out after " + CALL_TIMEOUT_MS + "ms (op=" + op + ")";
                return failure(ApexFallback.ERROR_TIMEOUT);
            }
            String body = json.get();
            if (body == null || body.isEmpty()) {
                lastError = "empty apex reply";
                return failure(lastError);
            }
            JSONObject response = new JSONObject(body);
            lastError = response.optString("error", "");
            if ("amoo_send".equals(op)) return response;
            String chat = ChatText.extract(response.optString("xml", ""), ChatText.ID_CHAT_LIST,
                    ChatText.ID_INPUT, ChatText.ID_SEND);
            response.put("chat", chat).put("last", ChatText.lastChatBlock(chat))
                    .put("reply", ChatText.replyAfter(chat, text));
            return response;
        } catch (Throwable error) {
            ApexHiddenApiGate.Status status = ApexHiddenApiGate.classify(error);
            String reason = status == ApexHiddenApiGate.Status.HIDDEN_API_DENIED
                    ? ApexFallback.unavailableError(status) : "invoke failed: " + error;
            lastError = reason;
            return failure(reason);
        }
    }

    private static JSONObject failure(String error) {
        try {
            return new JSONObject().put("ok", false).put("error", error);
        } catch (Throwable ignored) {
            return new JSONObject();
        }
    }

    private static void wakeIfScreenOff(Context ctx) {
        try {
            PowerManager power = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (power != null && !power.isInteractive()) {
                PowerManager.WakeLock wake = power.newWakeLock(0x10000006, "khy:apex-wake");
                wake.setReferenceCounted(false);
                wake.acquire(8000);
                sleepQuietly(250);
            }
        } catch (Throwable ignored) {
        }
    }

    static void sleepQuietly(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /** Optional foreground recovery remains owned by AmooApexLink (once per ask). */
    public static void bringAmooForeground(Context ctx) {
        try {
            Intent chat = new Intent("com.stepos.ailauncher.action.OPEN_CHAT");
            chat.setClassName(AMOO_PKG, "com.stepos.ailauncher.chat.activity.ChatMainActivity");
            chat.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(chat);
        } catch (Throwable error) {
            Intent launch = ctx.getPackageManager().getLaunchIntentForPackage(AMOO_PKG);
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    ctx.startActivity(launch);
                } catch (Throwable ignored) {
                    Log.w(TAG, "cannot open Amoo", error);
                }
            }
        }
    }
}
