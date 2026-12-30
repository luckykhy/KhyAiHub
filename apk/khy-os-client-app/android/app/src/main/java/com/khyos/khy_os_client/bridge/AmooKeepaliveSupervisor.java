package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;

import com.khyos.khy_os_client.bridge.amoo.AmooAuthStore;

import org.json.JSONObject;

import java.io.Closeable;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/** Single-worker listener/backend recovery, owned by BridgeService. */
public final class AmooKeepaliveSupervisor {
    public static final String PREFS_KEEPALIVE_ENABLED = "amoo_keepalive_enabled";
    public interface BackendProbe { boolean probe() throws Exception; }

    private final Context context;
    private final AmooRecoveryPolicy policy = new AmooRecoveryPolicy();
    private final Object lock = new Object();
    private final BackendProbe backendProbe;
    private ExecutorService worker;
    private ConnectivityManager.NetworkCallback networkCallback;
    private volatile boolean started;
    private volatile boolean stopping;
    private volatile long lastProbeAtMs;
    private volatile long lastSuccessAtMs;
    private volatile long reconnectCount;
    private volatile int activeRequests;
    private volatile boolean thawAlarm;
    private volatile String notificationState = "unknown";

    public AmooKeepaliveSupervisor(Context context) {
        this(context, new BackendProbe() {
            @Override public boolean probe() throws Exception {
                Closeable connection = null;
                try {
                    connection = AgentBusAdbTransport.connect(context.getApplicationContext());
                    AmooAgentBusClient client = AmooAgentBusClient.connectStreams(
                            ((AgentBusAdbTransport.Connection) connection).input(),
                            ((AgentBusAdbTransport.Connection) connection).output(),
                            (Closeable) connection);
                    connection = null; // client now owns it
                    try {
                        client.request("sessions.list", new JSONObject().put("limit", 1), 10_000L);
                        return true;
                    } finally {
                        client.close();
                    }
                } finally {
                    if (connection != null) {
                        try { connection.close(); } catch (Exception ignored) {}
                    }
                }
            }
        });
    }

    AmooKeepaliveSupervisor(Context context, BackendProbe backendProbe) {
        this.context = context.getApplicationContext();
        this.backendProbe = backendProbe;
    }

    public void start() {
        synchronized (lock) {
            if (started) return;
            started = true;
            stopping = false;
            refreshDriverGate();
            worker = Executors.newSingleThreadExecutor(new ThreadFactory() {
                @Override public Thread newThread(Runnable runnable) {
                    Thread thread = new Thread(runnable, "amoo-keepalive");
                    thread.setDaemon(true);
                    return thread;
                }
            });
            registerNetworkCallback();
            worker.execute(new Runnable() {
                @Override public void run() { loop(); }
            });
        }
    }

    public void kick() {
        refreshDriverGate();
        synchronized (lock) {
            if (started && worker != null) {
                lock.notifyAll();
            }
        }
    }

    public void stop() {
        synchronized (lock) {
            if (!started) return;
            stopping = true;
            started = false;
            unregisterNetworkCallback();
            lock.notifyAll();
            if (worker != null) worker.shutdownNow();
            worker = null;
        }
    }

    public void setEnabled(boolean enabled) {
        DriverGate.INSTANCE.prefs(context).edit().putBoolean(PREFS_KEEPALIVE_ENABLED, enabled).apply();
        synchronized (lock) {
            policy.setEnabled(enabled && driverEnabled());
        }
        kick();
    }

    public JSONObject status() {
        synchronized (policy) {
            JSONObject out = new JSONObject();
            try {
                out.put("enabled", policy.isEnabled() && driverEnabled())
                        .put("state", policy.state().name())
                        .put("driver_enabled", driverEnabled())
                        .put("listener_healthy", policy.listenerHealthy())
                        .put("backend_healthy", policy.backendHealthy())
                        .put("last_probe_at_ms", lastProbeAtMs)
                        .put("last_success_at_ms", lastSuccessAtMs)
                        .put("consecutive_failures", policy.consecutiveFailures())
                        .put("reconnect_count", reconnectCount)
                        .put("next_retry_at_ms", policy.nextRetryAtMs())
                        .put("active_requests", AmooOpenAiServer.getInstance().status().optInt("active_requests", 0))
                        .put("network_generation", policy.networkGeneration())
                        .put("thaw_alarm", thawAlarm)
                        .put("wake_lock", BridgeService.wakeLockHeld())
                        .put("error_code", policy.errorCode());
                if ("true".equals(notificationState) || "false".equals(notificationState)) {
                    out.put("notification_enabled", "true".equals(notificationState));
                }
            } catch (Throwable ignored) {}
            return out;
        }
    }

    void requestStarted() { activeRequests++; }
    void requestFinished() { activeRequests = Math.max(0, activeRequests - 1); }
    void listenerStarted(long nowMs) { policy.listenerStarted(nowMs); kick(); }
    void publishLifecycle(boolean thaw, String notification) {
        thawAlarm = thaw;
        notificationState = notification == null ? "unknown" : notification;
    }

    private boolean driverEnabled() {
        return context != null && !DriverGate.INSTANCE.isDisabled(DriverGate.INSTANCE.prefs(context), "amoo");
    }

    private void refreshDriverGate() {
        boolean effective = driverEnabled() && DriverGate.INSTANCE.prefs(context)
                .getBoolean(PREFS_KEEPALIVE_ENABLED, true);
        synchronized (policy) {
            if (policy.isEnabled() != effective) policy.setEnabled(effective);
        }
    }

    private void registerNetworkCallback() {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) { invalidateNetwork(); }
                @Override public void onLost(Network network) { invalidateNetwork(); }
            };
            if (Build.VERSION.SDK_INT >= 26) {
                cm.registerDefaultNetworkCallback(networkCallback);
            } else {
                cm.registerNetworkCallback(new NetworkRequest.Builder()
                        .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), networkCallback);
            }
        } catch (Throwable ignored) {
            networkCallback = null;
        }
    }

    private void invalidateNetwork() {
        policy.invalidateNetwork();
        // Immediate kick, but the worker's short wait also coalesces callback bursts.
        kick();
    }

    private void unregisterNetworkCallback() {
        if (networkCallback == null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) cm.unregisterNetworkCallback(networkCallback);
        } catch (Throwable ignored) {}
        networkCallback = null;
    }

    private void loop() {
        while (started && !stopping) {
            long flight = -1;
            try {
                refreshDriverGate();
                synchronized (lock) {
                    long wait = Math.max(0, policy.nextRetryAtMs() - System.currentTimeMillis());
                    if (wait > 0) lock.wait(Math.min(wait, 1000L));
                }
                if (!started || stopping) return;
                long now = System.currentTimeMillis();
                synchronized (policy) {
                    if (!policy.tryStart(now)) continue;
                    flight = policy.networkGeneration();
                }
                boolean listenerOk = false;
                boolean backendOk = false;
                String error = "";
                if (!AmooOpenAiServer.getInstance().ensureRunning(context)) {
                    error = "listener_start_failed";
                } else {
                    listenerOk = AmooOpenAiServer.getInstance().probeListener(context, 1500L);
                    if (listenerOk) {
                        policy.listenerStarted(System.currentTimeMillis());
                        try {
                            backendOk = backendProbe.probe();
                            if (!backendOk) error = "backend_probe_failed";
                        } catch (Throwable failure) {
                            error = safeError(failure);
                        }
                    } else {
                        error = "listener_probe_failed";
                    }
                }
                lastProbeAtMs = System.currentTimeMillis();
                if (listenerOk && backendOk) {
                    lastSuccessAtMs = lastProbeAtMs;
                    if (policy.state() != AmooRecoveryPolicy.State.HEALTHY) reconnectCount++;
                }
                policy.finish(flight, lastProbeAtMs, listenerOk, backendOk, error);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            } catch (Throwable failure) {
                // Last-resort failure completion keeps the worker alive.
                try {
                    if (flight >= 0) policy.finish(flight, System.currentTimeMillis(), false, false, safeError(failure));
                } catch (Throwable ignored) {}
            }
        }
    }

    static String safeError(Throwable failure) {
        if (failure == null) return "probe_failed";
        String message = String.valueOf(failure.getMessage());
        if (message.contains("timeout")) return "probe_timeout";
        if (message.contains("eof") || message.contains("read_failed")) return "backend_eof";
        if (message.contains("token") || message.contains("401")) return "listener_auth_failed";
        return "probe_failed";
    }
}
