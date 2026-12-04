package com.khyos.khy_os_client.bridge;

import android.net.LocalSocket;
import android.net.LocalSocketAddress;

import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * Amoo native AgentBus protocol-v3 client.
 *
 * <p>Transport is the phone's abstract {@code @agentbus} socket. Whether an ordinary
 * app UID may connect is device/SELinux dependent; callers must surface connection
 * failures explicitly rather than silently falling back to another privilege model.
 */
public final class AmooAgentBusClient implements Closeable {
    public static final String SOCKET_NAME = "agentbus";
    public static final int PROTOCOL_VERSION = 3;
    private static final int MAX_FRAME_BYTES = 16 * 1024 * 1024;
    private static final long DEFAULT_TIMEOUT_MS = 45_000L;
    private static final int DEFAULT_QUIESCENT_SNAPSHOTS = 3;
    private static final long DEFAULT_QUIET_MS = 5_000L;
    private static final SecureRandom RANDOM = new SecureRandom();

    public interface Transport extends Closeable {
        InputStream input() throws IOException;
        OutputStream output() throws IOException;
    }

    public interface StreamListener {
        void onDelta(String delta, String fullText);
    }

    /** Accepted work whose terminal state could not be established. Never replay it. */
    public static final class AmooChatTimeoutException extends IOException {
        public AmooChatTimeoutException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    private static final class LocalSocketTransport implements Transport {
        private final LocalSocket socket;
        LocalSocketTransport(LocalSocket socket) { this.socket = socket; }
        @Override public InputStream input() throws IOException { return socket.getInputStream(); }
        @Override public OutputStream output() throws IOException { return socket.getOutputStream(); }
        @Override public void close() throws IOException { socket.close(); }
    }

    private static final class StreamTransport implements Transport {
        private final InputStream input;
        private final OutputStream output;
        private final Closeable closeable;
        StreamTransport(InputStream input, OutputStream output, Closeable closeable) {
            this.input = input;
            this.output = output;
            this.closeable = closeable;
        }
        @Override public InputStream input() { return input; }
        @Override public OutputStream output() { return output; }
        @Override public void close() throws IOException { closeable.close(); }
    }

    private final Transport transport;
    private final InputStream input;
    private final OutputStream output;
    private final Map<String, Pending> pending = new ConcurrentHashMap<String, Pending>();
    private final Map<String, StreamListener> streamListeners = new ConcurrentHashMap<String, StreamListener>();
    private final Thread reader;
    private volatile boolean closed;

    private AmooAgentBusClient(Transport transport) throws IOException {
        this.transport = transport;
        this.input = transport.input();
        this.output = transport.output();
        this.reader = new Thread(new Runnable() {
            @Override public void run() { readLoop(); }
        }, "amoo-agentbus-reader");
        this.reader.setDaemon(true);
        this.reader.start();
    }

    public static AmooAgentBusClient connect() throws IOException {
        LocalSocket socket = new LocalSocket();
        try {
            socket.connect(new LocalSocketAddress(SOCKET_NAME, LocalSocketAddress.Namespace.ABSTRACT));
            socket.setSoTimeout(10_000);
            AmooAgentBusClient client = new AmooAgentBusClient(new LocalSocketTransport(socket));
            handshake(client);
            return client;
        } catch (Throwable t) {
            try { socket.close(); } catch (Throwable ignored) {}
            if (t instanceof IOException) throw (IOException) t;
            throw new IOException("agentbus_connect_failed:" + t.getClass().getSimpleName(), t);
        }
    }

    /** Connect over a shell-launched native proxy's stdin/stdout. */
    public static AmooAgentBusClient connectStreams(InputStream input, OutputStream output,
                                                    Closeable closeable) throws IOException {
        AmooAgentBusClient client = new AmooAgentBusClient(
                new StreamTransport(input, output, closeable));
        try {
            handshake(client);
            return client;
        } catch (Throwable t) {
            client.close();
            if (t instanceof IOException) throw (IOException) t;
            throw new IOException("agentbus_stream_connect_failed:" + t.getClass().getSimpleName(), t);
        }
    }

    private static void handshake(AmooAgentBusClient client) throws IOException {
        try {
            JSONObject response = client.request("connect", new JSONObject()
                    .put("minProtocol", PROTOCOL_VERSION)
                    .put("maxProtocol", PROTOCOL_VERSION)
                    .put("role", "channel")
                    .put("client", new JSONObject()
                            .put("id", "stepx-desktop-" + randomHex(8))
                            .put("displayName", "StepX Desktop")
                            .put("version", "1.0.0")
                            .put("platform", "android")), 10_000L);
            if (!response.optBoolean("ok", false)
                    || response.optJSONObject("payload") == null
                    || response.optJSONObject("payload").optInt("protocol", 0) != PROTOCOL_VERSION) {
                throw new IOException("agentbus_protocol_mismatch");
            }
        } catch (org.json.JSONException e) {
            throw new IOException("agentbus_handshake_encode_failed", e);
        }
    }

    public JSONObject request(String method, JSONObject params, long timeoutMs) throws IOException {
        if (closed) throw new IOException("agentbus_closed");
        String id = method + "-" + randomHex(8);
        Pending entry = new Pending();
        pending.put(id, entry);
        try {
            JSONObject request = new JSONObject()
                    .put("type", "req")
                    .put("id", id)
                    .put("method", method)
                    .put("params", params == null ? new JSONObject() : params);
            writeFrame(request);
            JSONObject response = entry.await(timeoutMs);
            if (!response.optBoolean("ok", false)) {
                JSONObject error = response.optJSONObject("error");
                String code = error == null ? "agentbus_error" : error.optString("code", "agentbus_error");
                String message = error == null ? "agentbus request failed" : error.optString("message", code);
                throw new IOException(code + ":" + message);
            }
            return response;
        } catch (IOException e) {
            pending.remove(id);
            throw e;
        } catch (Throwable t) {
            pending.remove(id);
            throw new IOException("agentbus_request_failed:" + t.getClass().getSimpleName(), t);
        }
    }

    public ChatResult chat(String prompt, long timeoutMs) throws IOException, org.json.JSONException {
        return chatStream(prompt, timeoutMs, null);
    }

    /** Reconnect source used only for read-only history reconciliation. */
    public interface ClientFactory { AmooAgentBusClient connect() throws IOException; }
    interface ChatEnvironment {
        long nanoTime();
        void sleep(long ms) throws InterruptedException;
    }

    public ChatResult chatStream(String prompt, long timeoutMs, final StreamListener listener)
            throws IOException, org.json.JSONException {
        return chatStream(prompt, timeoutMs, listener, null, new ChatEnvironment() {
            @Override public long nanoTime() { return System.nanoTime(); }
            @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(ms); }
        });
    }

    /** Creates a fresh history-only transport after an ambiguous send. */
    public ChatResult chatStream(String prompt, long timeoutMs, final StreamListener listener,
                                 final ClientFactory reconnect) throws IOException, org.json.JSONException {
        return chatStream(prompt, timeoutMs, listener, reconnect, new ChatEnvironment() {
            @Override public long nanoTime() { return System.nanoTime(); }
            @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(ms); }
        });
    }

    ChatResult chatStream(String prompt, long timeoutMs, final StreamListener listener,
                          final ClientFactory reconnect, final ChatEnvironment environment)
            throws IOException, org.json.JSONException {
        return chatStream(prompt, timeoutMs, listener, reconnect, environment,
                DEFAULT_QUIESCENT_SNAPSHOTS, DEFAULT_QUIET_MS);
    }

    ChatResult chatStream(String prompt, long timeoutMs, final StreamListener listener,
                          final ClientFactory reconnect, final ChatEnvironment environment,
                          final int quiescentSnapshots, final long quietMs)
            throws IOException, org.json.JSONException {
        // Identity is allocated once per logical chat, never per transport.
        String activeSession = "agent:main:desktop-" + randomHex(16);
        final String runId = "stepx-" + randomHex(16);
        AmooAgentBusClient activeClient = this;
        AmooAgentBusClient replacement = null;
        try {
            // Reset once. A timeout here is ambiguous too; history must decide.
            JSONObject created;
            try {
                created = activeClient.request("sessions.reset", new JSONObject()
                        .put("key", activeSession).put("reason", "new"), 15_000L);
            } catch (IOException error) {
                if (reconnect == null) throw error;
                replacement = reconnect.connect();
                activeClient = replacement;
                // No reset replay. Recover only through read-only history below.
                created = null;
            }
            if (created != null) {
                JSONObject createdPayload = created.optJSONObject("payload");
                if (createdPayload != null && !createdPayload.optString("key", "").isEmpty()) {
                    activeSession = createdPayload.optString("key", activeSession);
                }
            }
            final String activeSessionKey = activeSession;
            final ChatProgress progress = new ChatProgress(listener, environment);
            if (listener != null) activeClient.streamListeners.put(activeSessionKey, progress);
            long sentAt = System.currentTimeMillis();
            try {
                activeClient.request("chat.send", new JSONObject()
                        .put("sessionId", activeSessionKey)
                        .put("text", prompt)
                        .put("stepclaw", new JSONObject()
                                .put("session_id", activeSessionKey)
                                .put("msg_id", runId)
                                .put("channelMessageId", runId)
                                .put("trace_id", "tr-" + runId))
                        .put("attachments", new JSONArray())
                        .put("idempotencyKey", runId), 30_000L);
            } catch (IOException error) {
                // Accepted/unknown is not a failed send. Never call chat.send again.
                if (reconnect == null) throw error;
                replacement = reconnect.connect();
                activeClient = replacement;
                if (listener != null) activeClient.streamListeners.put(activeSessionKey, progress);
            }

            JSONArray toolCalls = new JSONArray();
            Map<String, JSONObject> seenCalls = new LinkedHashMap<String, JSONObject>();
            long idleDeadline = environment.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
            String lastFingerprint = "";
            long quietStartedAt = environment.nanoTime();
            long lastActivity = progress.activity[0];
            int stableSnapshots = 0;
            while (environment.nanoTime() < idleDeadline && !activeClient.closed) {
                try {
                    environment.sleep(750L);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IOException("agentbus_interrupted", error);
                }
                long activity = progress.activity[0];
                if (activity != lastActivity) {
                    lastActivity = activity;
                    quietStartedAt = environment.nanoTime();
                    stableSnapshots = 0;
                    idleDeadline = environment.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
                }
                if (environment.nanoTime() >= idleDeadline) break;
                JSONObject history;
                try {
                    history = activeClient.request("chat.history", new JSONObject()
                            .put("sessionId", activeSessionKey).put("limit", 50), 30_000L);
                } catch (IOException error) {
                    if (reconnect == null) throw error;
                    if (replacement != null) replacement.close();
                    replacement = reconnect.connect();
                    activeClient = replacement;
                    if (listener != null) activeClient.streamListeners.put(activeSessionKey, progress);
                    history = activeClient.request("chat.history", new JSONObject()
                            .put("sessionId", activeSessionKey).put("limit", 50), 30_000L);
                }
                JSONObject payload = history.optJSONObject("payload");
                JSONArray messages = payload == null ? null : payload.optJSONArray("messages");
                if (messages == null) continue;
                String answerText = "";
                String answerModel = "amoo-native";
                String answerProvider = "default";
                for (int i = 0; i < messages.length(); i++) {
                    JSONObject row = messages.optJSONObject(i);
                    if (row == null || !messageMatchesRun(row, runId, sentAt)) continue;
                    if ("assistant".equals(row.optString("role", ""))) {
                        mergeToolCalls(row, seenCalls, toolCalls);
                        String error = row.optString("errorMessage", "");
                        if (error != null && !error.isEmpty()) {
                            throw new IOException("amoo_chat_error:" + error);
                        }
                        String text = messageText(row).trim();
                        if (!text.isEmpty()) {
                            answerText = text;
                            answerModel = row.optString("responseModel", row.optString("model", "amoo-native"));
                            answerProvider = row.optString("provider", "default");
                        }
                    } else if ("tool".equals(row.optString("role", ""))) {
                        mergeToolResult(row, seenCalls);
                    }
                }
                String fingerprint = historyFingerprint(messages, runId, sentAt);
                if (!fingerprint.equals(lastFingerprint)) {
                    lastFingerprint = fingerprint;
                    quietStartedAt = environment.nanoTime();
                    stableSnapshots = 1;
                    idleDeadline = environment.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
                } else {
                    stableSnapshots++;
                }
                int unresolved = countToolStatus(toolCalls, "pending");
                int failures = countToolStatus(toolCalls, "failed");
                int unverified = countToolStatus(toolCalls, "result_known_unverified");
                boolean running = hasRunningStatus(messages, runId, sentAt);
                if (!running && unresolved == 0
                        && (!answerText.isEmpty() || toolCalls.length() > 0)
                        && stableSnapshots >= quiescentSnapshots
                        && environment.nanoTime() - quietStartedAt >= TimeUnit.MILLISECONDS.toNanos(quietMs)) {
                    Log.i("AmooAgentBusClient", "history_quiescent rows=" + messages.length()
                            + " tool_calls=" + toolCalls.length()
                            + " unresolved=" + unresolved
                            + " failures=" + failures
                            + " unverified=" + unverified);
                    return new ChatResult(answerText, answerModel, answerProvider,
                            activeSessionKey, toolCalls, runId, unresolved, failures, unverified,
                            "history_quiescent_v1");
                }
            }
            throw new AmooChatTimeoutException("amoo_chat_idle_timeout",
                    new IOException("quiescent terminal state not observed"));
        } finally {
            if (listener != null) activeClient.streamListeners.remove(activeSession);
            if (replacement != null) replacement.close();
        }
    }

    private static final class ChatProgress implements StreamListener {
        private final StreamListener listener;
        private final ChatEnvironment environment;
        private final long[] activity;
        ChatProgress(StreamListener listener, ChatEnvironment environment) {
            this.listener = listener;
            this.environment = environment;
            this.activity = new long[]{environment.nanoTime()};
        }
        @Override public void onDelta(String delta, String fullText) {
            activity[0] = environment.nanoTime();
            if (listener != null) listener.onDelta(delta, fullText);
        }
    }

    private static boolean isTimeout(IOException error) {
        String message = String.valueOf(error.getMessage());
        return message.contains("agentbus_timeout") || message.contains("timeout");
    }

    private static boolean messageMatchesRun(JSONObject row, String runId, long sentAt) {
        if (row == null) return false;
        String rowRun = row.optString("runId", "");
        if (!rowRun.isEmpty()) return runId.equals(rowRun);
        return row.optLong("timestamp", 0L) >= sentAt;
    }

    private static void mergeToolCalls(JSONObject row, Map<String, JSONObject> seen, JSONArray out) {
        JSONArray calls = row.optJSONArray("toolCalls");
        if (calls == null) return;
        for (int i = 0; i < calls.length(); i++) {
            JSONObject call = calls.optJSONObject(i);
            if (call == null) continue;
            String id = toolCallId(call, i);
            JSONObject existing = seen.get(id);
            if (existing == null) {
                JSONObject copy = new JSONObject();
                mergeJsonObject(copy, call);
                if (!copy.has("id") || copy.optString("id", "").isEmpty()) {
                    try { copy.put("id", id); } catch (org.json.JSONException ignored) {}
                }
                seen.put(id, copy);
                out.put(copy);
                Object rawResult = call.opt("result");
                Log.i("AmooAgentBusClient", "tool_observed name=" + call.optString("name", "")
                        + " status=" + call.optString("status", "")
                        + " result_type=" + (rawResult == null ? "none" : rawResult.getClass().getSimpleName()));
            } else {
                mergeJsonObject(existing, call);
            }
        }
    }

    private static void mergeToolResult(JSONObject row, Map<String, JSONObject> seen) {
        String id = row.optString("toolCallId", row.optString("tool_call_id",
                row.optString("callId", "")));
        if (id.isEmpty()) return;
        JSONObject call = seen.get(id);
        if (call == null) return;
        Object result = row.opt("result");
        if (result == null) result = row.opt("content");
        if (result == null) return;
        try {
            if (result instanceof JSONObject) {
                JSONObject merged = call.optJSONObject("result");
                if (merged == null) {
                    merged = new JSONObject();
                    call.put("result", merged);
                }
                mergeJsonObject(merged, (JSONObject) result);
            } else {
                call.put("result", new JSONObject().put("value", result));
            }
            String status = row.optString("status", "");
            if (!status.isEmpty()) call.put("status", status);
            String error = row.optString("errorMessage", row.optString("error", ""));
            if (!error.isEmpty()) call.put("errorMessage", error);
        } catch (org.json.JSONException ignored) {
            // A malformed result remains pending and blocks false completion.
        }
    }

    private static String toolCallId(JSONObject call, int index) {
        String id = call.optString("id", "");
        if (id.isEmpty()) id = call.optString("toolCallId", call.optString("callId", ""));
        if (id.isEmpty()) id = call.optString("name", "") + ":" + index;
        return id;
    }

    private static void mergeJsonObject(JSONObject target, JSONObject source) {
        java.util.Iterator<String> keys = source.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            Object value = source.opt(key);
            if (value instanceof JSONObject && target.opt(key) instanceof JSONObject) {
                mergeJsonObject(target.optJSONObject(key), (JSONObject) value);
            } else {
                try { target.put(key, value); } catch (org.json.JSONException ignored) {}
            }
        }
    }

    private static String historyFingerprint(JSONArray messages, String runId, long sentAt) {
        JSONArray normalized = new JSONArray();
        for (int i = 0; i < messages.length(); i++) {
            JSONObject row = messages.optJSONObject(i);
            if (!messageMatchesRun(row, runId, sentAt)) continue;
            try {
                JSONObject item = new JSONObject()
                        .put("role", row.optString("role", ""))
                        .put("text", messageText(row))
                        .put("error", row.optString("errorMessage", ""))
                        .put("status", row.optString("status", ""));
                if ("assistant".equals(row.optString("role", ""))) {
                    JSONArray calls = row.optJSONArray("toolCalls");
                    if (calls != null) {
                        JSONArray callSummary = new JSONArray();
                        for (int j = 0; j < calls.length(); j++) {
                            JSONObject call = calls.optJSONObject(j);
                            if (call == null) continue;
                            callSummary.put(new JSONObject()
                                    .put("id", toolCallId(call, j))
                                    .put("name", call.optString("name", ""))
                                    .put("arguments", call.opt("arguments"))
                                    .put("result", call.opt("result"))
                                    .put("status", call.optString("status", "")));
                        }
                        item.put("calls", callSummary);
                    }
                } else if ("tool".equals(row.optString("role", ""))) {
                    item.put("toolCallId", row.optString("toolCallId",
                            row.optString("tool_call_id", row.optString("callId", ""))))
                            .put("result", row.opt("result"))
                            .put("content", row.opt("content"));
                }
                normalized.put(item);
            } catch (org.json.JSONException ignored) {}
        }
        return sha256(normalized.toString());
    }

    private static boolean hasRunningStatus(JSONArray messages, String runId, long sentAt) {
        for (int i = 0; i < messages.length(); i++) {
            JSONObject row = messages.optJSONObject(i);
            if (!messageMatchesRun(row, runId, sentAt)) continue;
            String status = row.optString("status", "").toLowerCase(Locale.US);
            if ("running".equals(status) || "pending".equals(status)
                    || "in_progress".equals(status) || "queued".equals(status)) return true;
            JSONArray calls = row.optJSONArray("toolCalls");
            if (calls == null) continue;
            for (int j = 0; j < calls.length(); j++) {
                JSONObject call = calls.optJSONObject(j);
                if (call == null) continue;
                String callStatus = call.optString("status", "").toLowerCase(Locale.US);
                if ("running".equals(callStatus) || "pending".equals(callStatus)
                        || "in_progress".equals(callStatus) || "queued".equals(callStatus)) return true;
            }
        }
        return false;
    }

    private static String toolStatus(JSONObject call) {
        if (call == null) return "pending";
        JSONObject result = call.optJSONObject("result");
        String status = call.optString("status", "").toLowerCase(Locale.US);
        String error = call.optString("errorMessage", call.optString("error", ""));
        if (!error.isEmpty() || "failed".equals(status) || "error".equals(status)) return "failed";
        if (result != null) {
            if (result.optBoolean("success", true) == false
                    || result.optBoolean("ok", true) == false
                    || !result.optString("errorMessage", "").isEmpty()
                    || !result.optString("error", "").isEmpty()) return "failed";
            if (result.optBoolean("verified", true) == false) return "result_known_unverified";
            return "succeeded";
        }
        if ("succeeded".equals(status) || "success".equals(status)
                || "completed".equals(status) || "done".equals(status)) return "succeeded";
        if ("unverified".equals(status) || "unknown".equals(status)) return "result_known_unverified";
        return "pending";
    }

    private static int countToolStatus(JSONArray calls, String status) {
        int count = 0;
        for (int i = 0; i < calls.length(); i++) {
            if (status.equals(toolStatus(calls.optJSONObject(i)))) count++;
        }
        return count;
    }

    private static String sha256(String value) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder(digest.length * 2);
            for (byte item : digest) out.append(String.format(Locale.US, "%02x", item & 0xff));
            return out.toString();
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    public static String buildPrompt(JSONArray messages) {
        StringBuilder out = new StringBuilder(
                "System: 创建或修改文件时必须使用 write 工具，并在 arguments 中提供 path 与 content；不要用 exec 写文件。若对话中已有工具执行结果，不要重复同一工具调用，继续下一步或给出最终回复。\n\n");
        if (messages == null) return "你好";
        for (int i = 0; i < messages.length(); i++) {
            JSONObject message = messages.optJSONObject(i);
            if (message == null) continue;
            String role = "assistant".equals(message.optString("role", "")) ? "Assistant"
                    : "system".equals(message.optString("role", "")) ? "System"
                    : "tool".equals(message.optString("role", "")) ? "Tool result" : "User";
            String text = messageText(message).trim();
            JSONArray calls = message.optJSONArray("tool_calls");
            if ("Assistant".equals(role) && calls != null && calls.length() > 0) {
                StringBuilder summary = new StringBuilder("Assistant tool call: ");
                for (int j = 0; j < calls.length(); j++) {
                    JSONObject call = calls.optJSONObject(j);
                    JSONObject function = call == null ? null : call.optJSONObject("function");
                    if (function == null) continue;
                    if (summary.length() > 0) summary.append(", ");
                    summary.append(function.optString("name", "")).append("(")
                            .append(toolCallSummary(function)).append(")");
                }
                if (text.isEmpty()) text = summary.toString();
            }
            if (text.isEmpty()) continue;
            if (out.length() > 0) out.append("\n\n");
            out.append(role).append(": ").append(text);
        }
        return out.length() == 0 ? "你好" : out.toString();
    }

    private static String toolCallSummary(JSONObject function) {
        try {
            JSONObject args = new JSONObject(function.optString("arguments", "{}"));
            String path = args.optString("file_path", args.optString("path", ""));
            if (!path.isEmpty()) return path;
            String command = args.optString("command", "");
            return command.length() > 160 ? command.substring(0, 160) : command;
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static String messageText(JSONObject message) {
        if (message == null) return "";
        Object content = message.opt("content");
        if (content instanceof String) return (String) content;
        if (content instanceof JSONArray) {
            StringBuilder out = new StringBuilder();
            JSONArray parts = (JSONArray) content;
            for (int i = 0; i < parts.length(); i++) {
                Object part = parts.opt(i);
                if (part instanceof String) out.append((String) part);
                else if (part instanceof JSONObject) out.append(((JSONObject) part).optString("text", ""));
            }
            return out.toString();
        }
        return message.optString("text", "");
    }

    private void dispatchEvent(JSONObject message) {
        try {
            if (!"req".equals(message.optString("type", ""))
                    || !"node.event".equals(message.optString("method", ""))) return;
            JSONObject params = message.optJSONObject("params");
            if (params == null || !"session.message".equals(params.optString("event", ""))) return;
            JSONObject payload = params.optJSONObject("payload");
            if (payload == null || !"assistant".equals(payload.optString("role", ""))) return;
            String sessionId = payload.optString("sessionId", payload.optString("sessionKey", ""));
            StreamListener listener = streamListeners.get(sessionId);
            if (listener == null) return;
            listener.onDelta(payload.optString("delta", ""), payload.optString("text", ""));
        } catch (Throwable ignored) {
            // Streaming is best-effort; history polling remains the source of truth.
        }
    }

    private void writeFrame(JSONObject value) throws IOException {
        byte[] body = value.toString().getBytes(StandardCharsets.UTF_8);
        if (body.length > MAX_FRAME_BYTES) throw new IOException("agentbus_frame_too_large");
        byte[] header = new byte[] {
                (byte) (body.length >>> 24), (byte) (body.length >>> 16),
                (byte) (body.length >>> 8), (byte) body.length
        };
        synchronized (output) {
            output.write(header);
            output.write(body);
            output.flush();
        }
    }

    private void readLoop() {
        try {
            while (!closed) {
                int length = readInt();
                if (length <= 0 || length > MAX_FRAME_BYTES) throw new IOException("agentbus_bad_frame");
                byte[] body = readFully(length);
                JSONObject message = new JSONObject(new String(body, StandardCharsets.UTF_8));
                String id = message.optString("id", "");
                Pending entry = id.isEmpty() ? null : pending.remove(id);
                if (entry == null) {
                    dispatchEvent(message);
                    continue;
                }
                entry.complete(message);
            }
        } catch (Throwable t) {
            failAll(new IOException("agentbus_read_failed:" + t.getClass().getSimpleName(), t));
        }
    }

    private int readInt() throws IOException {
        byte[] header = readFully(4);
        return ((header[0] & 0xff) << 24) | ((header[1] & 0xff) << 16)
                | ((header[2] & 0xff) << 8) | (header[3] & 0xff);
    }

    private byte[] readFully(int length) throws IOException {
        byte[] out = new byte[length];
        int off = 0;
        while (off < length) {
            int n = input.read(out, off, length - off);
            if (n < 0) throw new IOException("agentbus_eof");
            off += n;
        }
        return out;
    }

    private void failAll(IOException error) {
        closed = true;
        for (Pending entry : pending.values()) entry.fail(error);
        pending.clear();
        try { transport.close(); } catch (Throwable ignored) {}
    }

    @Override public void close() {
        if (!closed) {
            closed = true;
            failAll(new IOException("agentbus_closed"));
        } else {
            try { transport.close(); } catch (Throwable ignored) {}
        }
    }

    private static String randomHex(int bytes) {
        byte[] raw = new byte[bytes];
        RANDOM.nextBytes(raw);
        StringBuilder out = new StringBuilder(raw.length * 2);
        for (byte b : raw) out.append(String.format(Locale.US, "%02x", b & 0xff));
        return out.toString();
    }

    private static final class Pending {
        private final Object lock = new Object();
        private JSONObject response;
        private IOException error;
        private boolean done;

        JSONObject await(long timeoutMs) throws IOException {
            long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
            synchronized (lock) {
                while (!done) {
                    long left = deadline - System.nanoTime();
                    if (left <= 0) throw new IOException("agentbus_timeout");
                    try {
                        TimeUnit.NANOSECONDS.timedWait(lock, left);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new IOException("agentbus_interrupted", e);
                    }
                }
                if (error != null) throw error;
                return response;
            }
        }

        void complete(JSONObject value) {
            synchronized (lock) {
                response = value;
                done = true;
                lock.notifyAll();
            }
        }

        void fail(IOException value) {
            synchronized (lock) {
                if (done) return;
                error = value;
                done = true;
                lock.notifyAll();
            }
        }
    }

    public static final class ChatResult {
        public final String text;
        public final String model;
        public final String provider;
        public final String sessionKey;
        public final JSONArray toolCalls;
        public final String runId;
        public final int unresolvedToolCalls;
        public final int toolFailures;
        public final int unverifiedToolCalls;
        public final String completionBasis;

        ChatResult(String text, String model, String provider, String sessionKey, JSONArray toolCalls,
                   String runId, int unresolvedToolCalls, int toolFailures, int unverifiedToolCalls,
                   String completionBasis) {
            this.text = text;
            this.model = model;
            this.provider = provider;
            this.sessionKey = sessionKey;
            this.toolCalls = toolCalls == null ? new JSONArray() : toolCalls;
            this.runId = runId;
            this.unresolvedToolCalls = unresolvedToolCalls;
            this.toolFailures = toolFailures;
            this.unverifiedToolCalls = unverifiedToolCalls;
            this.completionBasis = completionBasis;
        }
    }
}
