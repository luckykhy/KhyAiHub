package com.khyos.khy_os_client.bridge;

import android.content.Context;

import com.khyos.khy_os_client.MainActivity;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import io.flutter.plugin.common.BinaryMessenger;
import io.flutter.plugin.common.MethodCall;
import io.flutter.plugin.common.MethodChannel;

/** Dedicated Flutter boundary for safe keepalive status and controls. */
public final class AmooKeepaliveChannel {
    public static final String CHANNEL = "com.khyos.khy_os_client/amoo_keepalive";
    private final MethodChannel channel;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Context context;

    private AmooKeepaliveChannel(Context context, BinaryMessenger messenger) {
        this.context = context.getApplicationContext();
        channel = new MethodChannel(messenger, CHANNEL);
        channel.setMethodCallHandler(new MethodChannel.MethodCallHandler() {
            @Override public void onMethodCall(MethodCall call, MethodChannel.Result result) {
                if ("amooKeepaliveStatus".equals(call.method)) {
                    dispatch(result, false, null);
                } else if ("amooKeepaliveKick".equals(call.method)) {
                    dispatch(result, true, null);
                } else if ("setAmooKeepaliveEnabled".equals(call.method)) {
                    Boolean enabled = call.argument("enabled");
                    if (enabled == null) result.error("invalid_arguments", "enabled must be a boolean", null);
                    else dispatch(result, true, enabled);
                } else {
                    result.notImplemented();
                }
            }
        });
    }

    public static void register(MainActivity activity,
                                io.flutter.embedding.engine.FlutterEngine engine) {
        new AmooKeepaliveChannel(activity, engine.getDartExecutor().getBinaryMessenger());
    }

    static Map<String, Object> toFlutterMap(JSONObject status) {
        Map<String, Object> out = new HashMap<String, Object>();
        Iterator<String> keys = status.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            Object value = status.opt(key);
            if (value != null && value != JSONObject.NULL) out.put(key, value);
        }
        return out;
    }

    private void dispatch(final MethodChannel.Result result, final boolean kick,
                          final Boolean enabled) {
        worker.execute(new Runnable() {
            @Override public void run() {
                JSONObject status;
                try {
                    AmooKeepaliveSupervisor supervisor = BridgeService.keepaliveSupervisor();
                    if (enabled != null) supervisor.setEnabled(enabled);
                    if (kick) supervisor.kick();
                    status = supervisor.status();
                    if (kick) status.put("ok", true);
                    result.success(toFlutterMap(status));
                } catch (Throwable error) {
                    android.util.Log.e("AmooKeepaliveChannel", "keepalive_call_failed:"
                            + error.getClass().getSimpleName(), error);
                    result.error("amoo_keepalive_unavailable",
                            error.getClass().getSimpleName(), null);
                }
            }
        });
    }
}
