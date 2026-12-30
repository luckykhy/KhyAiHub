package com.khyos.khy_os_client.shell;

import com.khyos.khy_os_client.bridge.AmooAgentBusClient;

import org.json.JSONObject;

/**
 * Android-dependent AgentBus helper loaded reflectively by ShellSidecar.
 * The actual abstract-socket connect is performed by a tiny native proxy launched
 * through /system/bin/sh, because app_process SELinux policy denies LocalSocket.
 */
public final class ShellAgentBusBridge {
    private static final String HELPER_PROPERTY = "khy.agentbus.helper";
    private static final String HELPER_TMP = "/data/local/tmp/amoo_socket_proxy";

    private ShellAgentBusBridge() {}

    public static String dispatch(String prompt, int timeoutSec) {
        Process process = null;
        AmooAgentBusClient client = null;
        try {
            String source = System.getProperty(HELPER_PROPERTY, "");
            if (source.isEmpty()) throw new IllegalStateException("agentbus_helper_not_configured");
            String command = "unzip -p " + shellQuote(source)
                    + " lib/arm64-v8a/libamoo_socket_proxy.so > " + HELPER_TMP
                    + " && chmod 700 " + HELPER_TMP
                    + " && exec " + HELPER_TMP;
            process = new ProcessBuilder("/system/bin/sh", "-c", command)
                    .redirectErrorStream(false)
                    .start();
            int timeoutMs = Math.max(10, Math.min(timeoutSec, 120)) * 1000;
            final Process child = process;
            client = AmooAgentBusClient.connectStreams(
                    child.getInputStream(), child.getOutputStream(), () -> child.destroy());
            AmooAgentBusClient.ChatResult result = client.chat(prompt, timeoutMs);
            return new JSONObject()
                    .put("ok", true)
                    .put("text", result.text)
                    .put("model", result.model)
                    .put("provider", result.provider)
                    .put("sessionKey", result.sessionKey)
                    .toString();
        } catch (Throwable t) {
            try {
                return new JSONObject()
                        .put("ok", false)
                        .put("code", "amoo_agentbus_failed")
                        .put("error", t.getClass().getSimpleName() + ":" + safeMessage(t))
                        .toString();
            } catch (Throwable ignored) {
                return "{\"ok\":false,\"code\":\"amoo_agentbus_failed\"}";
            }
        } finally {
            if (client != null) client.close();
            if (process != null) {
                try { process.destroy(); } catch (Throwable ignored) {}
            }
        }
    }

    private static String shellQuote(String value) {
        return "'" + value.replace("'", "'\\''") + "'";
    }

    private static String safeMessage(Throwable t) {
        String message = t.getMessage();
        if (message == null || message.length() > 240) return "";
        return message.replace('\n', ' ').replace('\r', ' ');
    }
}
