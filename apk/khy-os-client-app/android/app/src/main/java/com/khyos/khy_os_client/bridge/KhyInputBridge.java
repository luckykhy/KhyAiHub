package com.khyos.khy_os_client.bridge;

import android.os.Handler;
import android.os.Looper;
import android.view.Display;

import com.khyos.khy_os_client.AccessibilityPrimitives;
import com.khyos.khy_os_client.KhyAccessibilityService;

import org.json.JSONObject;

import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import kotlin.Unit;
import kotlin.jvm.functions.Function1;

/** Target-safe, no-send text input built on the snapshot/fingerprint primitives. */
public final class KhyInputBridge {
    private KhyInputBridge() {}

    public static JSONObject dump(JSONObject args) {
        int displayId = args.optInt("displayId", Display.DEFAULT_DISPLAY);
        Map<String, Object> snapshot = AccessibilityPrimitives.INSTANCE.snapshot(
                KhyAccessibilityService.Companion.getInstance(), displayId);
        JSONObject result = json(snapshot);
        try {
            result.put("ok", Boolean.TRUE.equals(snapshot.get("success")));
        } catch (Throwable ignored) {}
        return result;
    }

    public static JSONObject setText(JSONObject args) throws Exception {
        int timeoutMs = Math.max(0, Math.min(args.optInt("timeoutMs", 1000), 3000));
        AccessibilityPrimitives.SetTextRequest request = new AccessibilityPrimitives.SetTextRequest(
                args.optLong("generation", 0L),
                args.optInt("windowId", -1),
                args.optString("packageName", ""),
                args.optString("nodeId", ""),
                args.optString("fingerprint", ""),
                args.has("text") && !args.isNull("text") ? args.optString("text", "") : null,
                timeoutMs,
                args.optInt("displayId", Display.DEFAULT_DISPLAY));
        CountDownLatch done = new CountDownLatch(1);
        JSONObject[] answer = new JSONObject[1];
        Function1<Map<String, ? extends Object>, Unit> callback = payload -> {
            answer[0] = json(payload);
            done.countDown();
            return Unit.INSTANCE;
        };
        try {
            AccessibilityPrimitives.INSTANCE.setTextAndReadback(
                    KhyAccessibilityService.Companion.getInstance(), request,
                    new Handler(Looper.getMainLooper()), callback);
            if (!done.await(timeoutMs + 500L, TimeUnit.MILLISECONDS)) {
                return new JSONObject().put("ok", false).put("success", false)
                        .put("code", "input_timeout").put("error", "输入回读超时；未按发送")
                        .put("accepted", false).put("verified", false)
                        .put("dispatchMayHaveOccurred", true);
            }
            return answer[0];
        } catch (Throwable bad) {
            return new JSONObject().put("ok", false).put("success", false)
                    .put("code", "input_internal").put("error", "输入接口异常；未按发送")
                    .put("accepted", false).put("verified", false)
                    .put("dispatchMayHaveOccurred", true);
        }
    }

    private static JSONObject json(Map<String, ?> map) {
        try {
            return new JSONObject(map);
        } catch (Throwable bad) {
            return new JSONObject();
        }
    }
}
