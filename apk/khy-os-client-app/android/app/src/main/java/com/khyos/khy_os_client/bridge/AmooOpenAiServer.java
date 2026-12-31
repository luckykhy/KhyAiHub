package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

import android.content.Context;

import com.khyos.khy_os_client.bridge.amoo.AmooAuthStore;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Arrays;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Loopback-only OpenAI-compatible facade for Amoo's native AgentBus model.
 * Separate from HttpBridge so chat latency and bearer auth do not weaken the
 * certificate+POP control plane on 8896.
 */
public final class AmooOpenAiServer {
    public static final int PORT = 8899;
    private static final int MAX_HEADER_BYTES = 64 * 1024;
    private static final int MAX_BODY_BYTES = 4 * 1024 * 1024;
    private static final int MAX_QUEUED_REQUESTS = 8;
    private static final long SOCKET_TIMEOUT_MS = 300_000L;
    private static final String[] MODELS = {
            "openclaw/default", "openclaw/main", "openclaw/proactive", "openclaw/task-bot"
    };

    private static final AmooOpenAiServer INSTANCE = new AmooOpenAiServer();

    private final Object lock = new Object();
    private Context appContext;
    private AmooAuthStore authStore;
    private ServerSocket serverSocket;
    private ExecutorService executor;
    private Thread acceptThread;
    private volatile boolean running;
    private volatile boolean healthy;
    private volatile String lastError = "";
    private volatile String listenerError = "";
    private volatile String requestError = "";
    private final AtomicInteger activeRequests = new AtomicInteger();
    private volatile long requestCount;
    private volatile long lastRequestAt;
    private volatile long lastSuccessAt;
    private volatile String lastModel = "";
    private volatile int lastToolCallCount;
    private volatile int lastRawToolCallCount;
    private volatile int lastAdaptedToolCallCount;
    private volatile String lastToolContract = "";
    private volatile JSONObject lastToolDropReasons = new JSONObject();
    private volatile String lastCompletionBasis = "";
    private volatile boolean agentBusProbeOk;
    private volatile long agentBusProbeAt;

    private AmooOpenAiServer() {}

    public static AmooOpenAiServer getInstance() {
        return INSTANCE;
    }

    public synchronized boolean start(Context context) {
        if (context != null) appContext = context.getApplicationContext();
        if (amooDisabled()) {
            stopLocked();
            running = false;
            healthy = false;
            lastError = "amoo_disabled";
            listenerError = "amoo_disabled";
            requestError = "";
            return false;
        }
        if (isHealthyLocked()) return true;
        stopLocked();
        ServerSocket bound = null;
        ExecutorService pool = null;
        try {
            if (appContext == null) throw new IllegalStateException("app_context_unavailable");
            AmooAuthStore store = AmooAuthStore.get(appContext);
            store.localToken(); // Fail closed before exposing the loopback port.
            authStore = store;
            bound = new ServerSocket();
            bound.setReuseAddress(true);
            bound.bind(new java.net.InetSocketAddress(InetAddress.getByName("127.0.0.1"), PORT), 50);
            pool = new ThreadPoolExecutor(4, 4, 0L, java.util.concurrent.TimeUnit.MILLISECONDS,
                    new ArrayBlockingQueue<Runnable>(MAX_QUEUED_REQUESTS), new ThreadFactoryImpl(),
                    new ThreadPoolExecutor.AbortPolicy());
            final ServerSocket acceptedSocket = bound;
            final ExecutorService acceptedPool = pool;
            Thread thread = new Thread(new Runnable() {
                @Override public void run() { acceptLoop(acceptedSocket, acceptedPool); }
            }, "amoo-openai-accept");
            thread.setDaemon(true);
            serverSocket = bound;
            executor = pool;
            acceptThread = thread;
            running = true;
            healthy = true;
            lastError = "";
            listenerError = "";
            requestError = "";
            thread.start();
            return true;
        } catch (Throwable t) {
            running = false;
            healthy = false;
            lastError = t.getClass().getSimpleName() + ":" + safeMessage(t);
            listenerError = "listener_start_failed";
            if (bound != null) {
                try { bound.close(); } catch (Throwable ignored) {}
            }
            if (pool != null) pool.shutdownNow();
            serverSocket = null;
            executor = null;
            acceptThread = null;
            return false;
        }
    }

    /** Authenticated loopback health check; never opens an AgentBus connection. */
    public boolean probeListener(Context context, long timeoutMs) {
        AmooAuthStore store;
        synchronized (this) { store = authStore; }
        if (!isHealthyLocked() || store == null || context == null) return false;
        HttpURLConnection connection = null;
        try {
            URL url = new URL("http://127.0.0.1:" + PORT + "/v1/models");
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout((int) Math.max(1, Math.min(timeoutMs, Integer.MAX_VALUE)));
            connection.setReadTimeout((int) Math.max(1, Math.min(timeoutMs, Integer.MAX_VALUE)));
            connection.setRequestProperty("Authorization", "Bearer " + store.localToken());
            connection.setUseCaches(false);
            int code = connection.getResponseCode();
            if (code == 200) {
                InputStream in = connection.getInputStream();
                byte[] buffer = new byte[256];
                while (in.read(buffer) >= 0) { /* drain short models response */ }
                in.close();
                listenerError = "";
                return true;
            }
            listenerError = "listener_http_" + code;
            return false;
        } catch (Throwable error) {
            listenerError = "listener_probe_failed";
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    public boolean ensureRunning(Context context) {
        return start(context);
    }

    public boolean ensureRunning() {
        return start(appContext);
    }

    private boolean isHealthyLocked() {
        return running && healthy
                && serverSocket != null && !serverSocket.isClosed() && serverSocket.isBound()
                && acceptThread != null && acceptThread.isAlive()
                && executor != null && !executor.isShutdown();
    }

    public synchronized void stop() {
        stopLocked();
    }

    private void stopLocked() {
        running = false;
        healthy = false;
        closeSocket();
        if (executor != null) {
            try { executor.shutdownNow(); } catch (Throwable ignored) {}
            executor = null;
        }
        acceptThread = null;
    }

    private void closeSocket() {
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Throwable ignored) {}
            serverSocket = null;
        }
    }

    private void acceptLoop(final ServerSocket bound, final ExecutorService pool) {
        while (running && serverSocket == bound && !bound.isClosed()) {
            try {
                final Socket socket = bound.accept();
                socket.setSoTimeout((int) SOCKET_TIMEOUT_MS);
                try {
                    pool.execute(new Runnable() {
                        @Override public void run() { handle(socket); }
                    });
                } catch (Throwable t) {
                    if (!pool.isShutdown()) {
                        try {
                            socket.setSoTimeout(250);
                            writeJson(socket, 503, new JSONObject().put("ok", false)
                                    .put("code", "amoo_listener_overloaded"));
                        } catch (Throwable ignored) {}
                    }
                    try { socket.close(); } catch (Throwable ignored) {}
                    if (pool.isShutdown()) {
                        markUnhealthy(bound, "executor_shutdown");
                        return;
                    }
                }
            } catch (Throwable t) {
                if (running && serverSocket == bound && !bound.isClosed()) {
                    markUnhealthy(bound, "accept_failed:" + t.getClass().getSimpleName());
                }
                return;
            }
        }
        if (running && serverSocket == bound) {
            markUnhealthy(bound, "accept_loop_stopped");
        }
    }

    private synchronized void markUnhealthy(ServerSocket bound, String reason) {
        if (serverSocket != bound) return;
        healthy = false;
        lastError = reason;
        listenerError = reason;
    }

    private boolean amooDisabled() {
        return appContext != null
                && DriverGate.INSTANCE.isDisabled(DriverGate.INSTANCE.prefs(appContext), "amoo");
    }

    private void handle(Socket socket) {
        if (amooDisabled()) {
            try {
                writeJson(socket, 403, new JSONObject()
                        .put("ok", false)
                        .put("code", "amoo_disabled"));
            } catch (Throwable ignored) {
            } finally {
                try { socket.close(); } catch (Throwable ignored) {}
            }
            return;
        }
        int active = activeRequests.incrementAndGet();
        requestCount++;
        lastRequestAt = System.currentTimeMillis();
        boolean stream = false;
        final AtomicBoolean clientDisconnected = new AtomicBoolean();
        try {
            Request request = readRequest(socket.getInputStream());
            String auth = request.headers.get("authorization");
            if (authStore == null || !authStore.validateLocalToken(auth)) {
                writeJson(socket, 401, new JSONObject().put("ok", false).put("code", "invalid_token"));
                return;
            }
            if ("GET".equals(request.method) && "/v1/models".equals(request.path)) {
                JSONArray data = new JSONArray();
                for (String model : MODELS) data.put(new JSONObject().put("id", model));
                writeJson(socket, 200, new JSONObject().put("object", "list").put("data", data));
                return;
            }
            if (!"POST".equals(request.method) || !"/v1/chat/completions".equals(request.path)) {
                writeJson(socket, 404, new JSONObject().put("ok", false).put("code", "not_found"));
                return;
            }
            JSONObject payload = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            String executionMode = payload.optString("amoo_execution_mode", "zcode_tool_bridge");
            if (!"native_agent".equals(executionMode) && !"zcode_tool_bridge".equals(executionMode)) {
                writeJson(socket, 400, new JSONObject()
                        .put("ok", false)
                        .put("code", "invalid_amoo_execution_mode"));
                return;
            }
            final boolean nativeAgent = "native_agent".equals(executionMode);
            String prompt = AmooAgentBusClient.buildPrompt(payload.optJSONArray("messages"));
            if (appContext == null) throw new IOException("app_context_unavailable");
            stream = payload.optBoolean("stream", false);
            String completionId = "chatcmpl-" + System.currentTimeMillis();
            long created = System.currentTimeMillis() / 1000L;
            if (stream) writeStreamHead(socket);
            final boolean[] streamedText = {false};
            final AtomicBoolean streamActive = new AtomicBoolean(stream);
            final AmooAgentBusClient[] activeClient = new AmooAgentBusClient[1];
            Thread heartbeat = null;
            if (stream) {
                heartbeat = new Thread(new Runnable() {
                    @Override public void run() {
                        while (streamActive.get()) {
                            try {
                                Thread.sleep(10_000L);
                                if (!streamActive.get()) return;
                                writeStreamComment(socket, "keepalive");
                            } catch (Throwable error) {
                                return;
                            }
                        }
                    }
                }, "amoo-openai-heartbeat");
                heartbeat.setDaemon(true);
                heartbeat.start();
            }
            AmooAgentBusClient client = null;
            AgentBusAdbTransport.Connection agentBusConnection = null;
            try {
                agentBusConnection = AgentBusAdbTransport.connect(appContext);
                client = AmooAgentBusClient.connectStreams(
                        agentBusConnection.input(), agentBusConnection.output(), agentBusConnection);
                agentBusConnection = null; // ownership transferred to client
                activeClient[0] = client;
                AmooAgentBusClient.ChatResult result = client.chatStream(prompt, SOCKET_TIMEOUT_MS,
                        stream ? new AmooAgentBusClient.StreamListener() {
                            @Override public void onDelta(String delta, String fullText) {
                                streamedText[0] = true;
                                try {
                                    writeStreamDelta(socket, completionId, created, delta);
                                } catch (IOException error) {
                                    clientDisconnected.set(true);
                                    try { socket.close(); } catch (Throwable ignored) {}
                                    AmooAgentBusClient connected = activeClient[0];
                                    if (connected != null) connected.close();
                                }
                            }
                        } : null, new AmooAgentBusClient.ClientFactory() {
                            @Override public AmooAgentBusClient connect() throws java.io.IOException {
                                AgentBusAdbTransport.Connection fresh = AgentBusAdbTransport.connect(appContext);
                                boolean ok = false;
                                try {
                                    AmooAgentBusClient connected = AmooAgentBusClient.connectStreams(
                                            fresh.input(), fresh.output(), fresh);
                                    ok = true;
                                    activeClient[0] = connected;
                                    return connected;
                                } finally {
                                    if (!ok) fresh.close();
                                }
                            }
                        });
                JSONArray openAiToolCalls;
                JSONObject dropped = new JSONObject();
                String contract;
                if (nativeAgent) {
                    openAiToolCalls = new JSONArray();
                    contract = "native_agent";
                } else {
                    AmooToolCallAdapter.AdaptationResult adaptation = AmooToolCallAdapter.adapt(
                            result.toolCalls, AmooArtifactStore.workspacePath(),
                            payload.optJSONArray("tools"), payload.optJSONArray("messages"));
                    openAiToolCalls = adaptation.calls;
                    contract = adaptation.contract;
                    dropped = adaptation.droppedByReason;
                }
                JSONArray artifacts = nativeAgent
                        || AmooToolCallAdapter.CONTRACT_ZCODE.equals(contract)
                        ? AmooArtifactStore.publish(appContext, result.toolCalls, result.runId, nativeAgent)
                        : new JSONArray();
                JSONArray nativeTools = toolNames(result.toolCalls);
                JSONArray toolReceipts = toolReceipts(result.toolCalls);
                JSONObject completionInfo = new JSONObject()
                        .put("basis", result.completionBasis)
                        .put("terminal", false)
                        .put("unresolved_tool_calls", result.unresolvedToolCalls)
                        .put("tool_failures", result.toolFailures)
                        .put("unverified_tool_calls", result.unverifiedToolCalls);
                JSONObject toolDiagnostics = new JSONObject()
                        .put("amoo_raw_tool_call_count", result.toolCalls.length())
                        .put("amoo_adapted_tool_call_count", openAiToolCalls.length())
                        .put("amoo_tool_contract", contract)
                        .put("amoo_tool_drop_reasons", dropped)
                        .put("amoo_tool_receipts", toolReceipts)
                        .put("amoo_completion_reason", result.completionBasis)
                        .put("amoo_terminal_observed", false);
                String displayText = result.text;
                if (nativeAgent && displayText.trim().isEmpty()
                        && (result.toolCalls.length() > 0 || artifacts.length() > 0)) {
                    displayText = "Amoo 原生执行已结束。"
                            + (artifacts.length() > 0 ? "已生成 " + artifacts.length() + " 个文件工件。" : "请查看原生工具执行结果。");
                }
                if (displayText.trim().isEmpty() && openAiToolCalls.length() == 0) {
                    throw new IOException("amoo_empty_response");
                }
                lastToolCallCount = result.toolCalls.length();
                lastRawToolCallCount = result.toolCalls.length();
                lastAdaptedToolCallCount = openAiToolCalls.length();
                lastToolContract = contract;
                lastToolDropReasons = dropped;
                lastCompletionBasis = result.completionBasis;
                lastSuccessAt = System.currentTimeMillis();
                lastModel = result.model;
                lastError = "";
                requestError = "";
                if (stream) {
                    streamActive.set(false);
                    if (openAiToolCalls.length() == 0 && !streamedText[0]) {
                        writeStreamDelta(socket, completionId, created, displayText);
                    }
                    writeStreamEnd(socket, completionId, created, result.model, artifacts,
                            openAiToolCalls, nativeTools, completionInfo, result.runId,
                            result.toolCalls.length(), toolDiagnostics);
                } else {
                    writeJson(socket, 200, completion(result, false, displayText, artifacts,
                            openAiToolCalls, nativeTools, completionInfo, toolDiagnostics));
                }
            } finally {
                streamActive.set(false);
                if (heartbeat != null) heartbeat.interrupt();
                if (client != null) client.close();
                if (agentBusConnection != null) {
                    try { agentBusConnection.close(); } catch (Throwable ignored) {}
                }
            }
        } catch (Throwable t) {
            boolean outcomeUnknown = t instanceof AmooAgentBusClient.AmooChatTimeoutException
                    || clientDisconnected.get();
            requestError = outcomeUnknown ? "remote_execution_unknown" : t.getClass().getSimpleName();
            lastError = outcomeUnknown
                    ? (clientDisconnected.get() ? "remote_execution_unknown" : "amoo_outcome_unknown")
                    : t.getClass().getSimpleName() + ":" + safeMessage(t);
            try {
                if (stream) {
                    if (clientDisconnected.get()) {
                        requestError = "remote_execution_unknown";
                        lastError = "remote_execution_unknown";
                    } else {
                        writeStreamError(socket, lastError, outcomeUnknown);
                    }
                } else {
                    writeJson(socket, 502, new JSONObject()
                            .put("ok", false)
                            .put("code", outcomeUnknown ? "amoo_outcome_unknown" : "amoo_native_unavailable")
                            .put("error", lastError));
                }
            } catch (Throwable ignored) {}
        } finally {
            activeRequests.decrementAndGet();
            try { socket.close(); } catch (Throwable ignored) {}
        }
    }

    private static JSONArray toolNames(JSONArray calls) {
        JSONArray names = new JSONArray();
        if (calls == null) return names;
        for (int i = 0; i < calls.length(); i++) {
            JSONObject call = calls.optJSONObject(i);
            if (call != null) names.put(call.optString("name", ""));
        }
        return names;
    }

    private static JSONArray toolReceipts(JSONArray calls) {
        JSONArray receipts = new JSONArray();
        if (calls == null) return receipts;
        Set<String> known = new HashSet<String>(Arrays.asList(Tools.NAMES));
        for (int i = 0; i < calls.length(); i++) {
            JSONObject call = calls.optJSONObject(i);
            if (call == null) continue;
            String name = call.optString("name", "");
            String status = AmooAgentBusClient.toolStatus(call);
            Object rawResult = call.opt("result");
            String summary = rawResult == null ? call.optString("status", "") : rawResult.toString();
            if (summary.length() > 500) summary = summary.substring(0, 500);
            try {
                receipts.put(new JSONObject()
                        .put("id", call.optString("id", "call_" + i))
                        .put("name", name)
                        .put("status", status)
                        .put("native_only", !known.contains(name))
                        .put("summary", summary));
            } catch (org.json.JSONException ignored) {
            }
        }
        return receipts;
    }

    private static JSONObject completion(AmooAgentBusClient.ChatResult result, boolean stream,
                                          String displayText, JSONArray artifacts, JSONArray toolCalls,
                                          JSONArray nativeTools, JSONObject completionInfo,
                                          JSONObject toolDiagnostics) {
        try {
            String content = toolCalls.length() > 0 ? "" : displayText;
            JSONObject message = new JSONObject()
                    .put("role", "assistant")
                    .put("content", content);
            if (toolCalls.length() > 0) message.put("tool_calls", toolCalls);
            JSONArray choices = new JSONArray().put(new JSONObject()
                    .put("index", 0)
                    .put("message", message)
                    .put("finish_reason", toolCalls.length() > 0 ? "tool_calls" : "stop"));
            return new JSONObject()
                    .put("id", "chatcmpl-" + System.currentTimeMillis())
                    .put("object", stream ? "chat.completion.chunk" : "chat.completion")
                    .put("created", System.currentTimeMillis() / 1000L)
                    .put("model", result.model)
                    .put("choices", choices)
                    .put("amoo_contract_version", 2)
                    .put("amoo_run_id", result.runId)
                    .put("amoo_artifacts", artifacts)
                    .put("amoo_tools", nativeTools)
                    .put("amoo_completion", completionInfo)
                    .put("amoo_tool_call_count", result.toolCalls.length())
                    .put("amoo_tool_names", nativeTools)
                    .put("amoo_raw_tool_call_count", toolDiagnostics.optInt("amoo_raw_tool_call_count"))
                    .put("amoo_adapted_tool_call_count", toolDiagnostics.optInt("amoo_adapted_tool_call_count"))
                    .put("amoo_tool_contract", toolDiagnostics.optString("amoo_tool_contract"))
                    .put("amoo_tool_drop_reasons", toolDiagnostics.optJSONObject("amoo_tool_drop_reasons"))
                    .put("amoo_tool_receipts", toolDiagnostics.optJSONArray("amoo_tool_receipts"))
                    .put("amoo_completion_reason", toolDiagnostics.optString("amoo_completion_reason"))
                    .put("amoo_terminal_observed", toolDiagnostics.optBoolean("amoo_terminal_observed"))
                    .put("usage", new JSONObject().put("prompt_tokens", 0).put("completion_tokens", 0).put("total_tokens", 0));
        } catch (Throwable t) {
            return new JSONObject();
        }
    }

    private static void writeStreamHead(Socket socket) throws IOException {
        OutputStream out = socket.getOutputStream();
        String head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
        synchronized (out) {
            out.write(head.getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
    }

    private static void writeStreamDelta(Socket socket, String id, long created, String delta)
            throws IOException {
        if (delta == null || delta.isEmpty()) return;
        try {
            JSONObject chunk = new JSONObject()
                    .put("id", id)
                    .put("object", "chat.completion.chunk")
                    .put("created", created)
                    .put("model", "amoo-native")
                    .put("choices", new JSONArray().put(new JSONObject()
                            .put("index", 0)
                            .put("delta", new JSONObject().put("content", delta))
                            .put("finish_reason", JSONObject.NULL)));
            writeStreamEvent(socket, chunk.toString());
        } catch (org.json.JSONException error) {
            throw new IOException("stream_encode_failed", error);
        }
    }

    private static void writeStreamEnd(Socket socket, String id, long created, String model,
                                       JSONArray artifacts, JSONArray toolCalls,
                                       JSONArray nativeTools, JSONObject completionInfo,
                                       String runId, int toolCallCount,
                                       JSONObject toolDiagnostics) throws IOException {
        try {
            JSONObject delta = new JSONObject();
            String finishReason = "stop";
            if (toolCalls.length() > 0) {
                delta.put("tool_calls", toolCalls);
                finishReason = "tool_calls";
            }
            JSONObject done = new JSONObject()
                    .put("id", id)
                    .put("object", "chat.completion.chunk")
                    .put("created", created)
                    .put("model", model)
                    .put("choices", new JSONArray().put(new JSONObject()
                            .put("index", 0)
                            .put("delta", delta)
                            .put("finish_reason", finishReason)))
                    .put("amoo_contract_version", 2)
                    .put("amoo_run_id", runId)
                    .put("amoo_artifacts", artifacts)
                    .put("amoo_tools", nativeTools)
                    .put("amoo_completion", completionInfo)
                    .put("amoo_tool_call_count", toolCallCount)
                    .put("amoo_tool_names", nativeTools)
                    .put("amoo_raw_tool_call_count", toolDiagnostics.optInt("amoo_raw_tool_call_count"))
                    .put("amoo_adapted_tool_call_count", toolDiagnostics.optInt("amoo_adapted_tool_call_count"))
                    .put("amoo_tool_contract", toolDiagnostics.optString("amoo_tool_contract"))
                    .put("amoo_tool_drop_reasons", toolDiagnostics.optJSONObject("amoo_tool_drop_reasons"))
                    .put("amoo_tool_receipts", toolDiagnostics.optJSONArray("amoo_tool_receipts"))
                    .put("amoo_completion_reason", toolDiagnostics.optString("amoo_completion_reason"))
                    .put("amoo_terminal_observed", toolDiagnostics.optBoolean("amoo_terminal_observed"));
            writeStreamEvent(socket, done.toString());
            writeStreamEvent(socket, "[DONE]");
        } catch (org.json.JSONException error) {
            throw new IOException("stream_encode_failed", error);
        }
    }

    private static void writeStreamError(Socket socket, String error, boolean unknown) throws IOException {
        try {
            writeStreamEvent(socket, new JSONObject()
                    .put("error", new JSONObject()
                            .put("message", error)
                            .put("type", unknown ? "amoo_outcome_unknown" : "amoo_native_unavailable"))
                    .toString());
            writeStreamEvent(socket, "[DONE]");
        } catch (org.json.JSONException encodeError) {
            throw new IOException("stream_encode_failed", encodeError);
        }
    }

    private static void writeStreamComment(Socket socket, String comment) throws IOException {
        OutputStream out = socket.getOutputStream();
        synchronized (out) {
            out.write((": " + comment + "\n\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
    }

    private static void writeStreamEvent(Socket socket, String data) throws IOException {
        OutputStream out = socket.getOutputStream();
        synchronized (out) {
            out.write(("data: " + data + "\n\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
    }

    private static void writeJson(Socket socket, int status, JSONObject value) throws IOException {
        byte[] body = value.toString().getBytes(StandardCharsets.UTF_8);
        String reason = status == 200 ? "OK" : status == 401 ? "Unauthorized" : status == 404 ? "Not Found" : "ERR";
        String head = "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
        OutputStream out = socket.getOutputStream();
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private static Request readRequest(InputStream in) throws IOException {
        String requestLine = readLine(in);
        if (requestLine == null || requestLine.isEmpty()) throw new EOFException("empty_request");
        String[] parts = requestLine.split(" ");
        if (parts.length < 2) throw new IOException("bad_request_line");
        Request request = new Request();
        request.method = parts[0].toUpperCase(Locale.US);
        request.path = parts[1];
        Map<String, String> headers = new HashMap<String, String>();
        int total = 0;
        String line;
        while ((line = readLine(in)) != null && !line.isEmpty()) {
            total += line.length();
            if (total > MAX_HEADER_BYTES) throw new IOException("headers_too_large");
            int colon = line.indexOf(':');
            if (colon > 0) headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US),
                    line.substring(colon + 1).trim());
        }
        request.headers = headers;
        int length = 0;
        try { length = Integer.parseInt(headers.get("content-length") == null ? "0" : headers.get("content-length")); }
        catch (Throwable t) { throw new IOException("bad_content_length"); }
        if (length < 0 || length > MAX_BODY_BYTES) throw new IOException("body_too_large");
        request.body = new byte[length];
        int off = 0;
        while (off < length) {
            int n = in.read(request.body, off, length - off);
            if (n < 0) throw new EOFException("short_body");
            off += n;
        }
        return request;
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') out.write(c);
            if (out.size() > 8192) throw new IOException("line_too_long");
        }
        if (c == -1 && out.size() == 0) return null;
        return out.toString("UTF-8");
    }

    private static String safeMessage(Throwable t) {
        StringBuilder out = new StringBuilder();
        Throwable current = t;
        for (int depth = 0; current != null && depth < 4; depth++) {
            if (out.length() > 0) out.append(" <- ");
            String message = current.getMessage();
            out.append(current.getClass().getSimpleName()).append(':')
                    .append(message == null ? "" : message.replace('\n', ' ').replace('\r', ' '));
            current = current.getCause();
        }
        String message = out.toString();
        return message.length() > 600 ? message.substring(0, 600) : message;
    }

    public synchronized JSONObject status() {
        JSONObject out = new JSONObject();
        try {
            out.put("running", running)
                    .put("healthy", isHealthyLocked())
                    .put("port", PORT)
                    .put("backend", "apk-adbd-service-stream")
                    .put("agentbus_transport", "localabstract:agentbus")
                    .put("agentbus_probe_ok", agentBusProbeOk)
                    .put("agentbus_probe_at", agentBusProbeAt)
                    .put("listener_error", listenerError)
                    .put("request_error", requestError)
                    .put("active_requests", activeRequests.get())
                    .put("queued_requests", executor instanceof ThreadPoolExecutor
                            ? ((ThreadPoolExecutor) executor).getQueue().size() : 0)
                    .put("agentbus_forward_error", com.khyos.khy_os_client.shell.ElevationBootstrap.lastAgentBusForwardError())
                    .put("last_error", lastError)
                    .put("request_count", requestCount)
                    .put("last_request_at", lastRequestAt)
                    .put("last_success_at", lastSuccessAt)
                    .put("last_model", lastModel)
                    .put("last_tool_call_count", lastToolCallCount)
                    .put("last_raw_tool_call_count", lastRawToolCallCount)
                    .put("last_adapted_tool_call_count", lastAdaptedToolCallCount)
                    .put("last_tool_contract", lastToolContract)
                    .put("last_tool_drop_reasons", lastToolDropReasons)
                    .put("last_completion_basis", lastCompletionBasis);
        } catch (Throwable ignored) {}
        return out;
    }

    private static final class Request {
        String method;
        String path;
        Map<String, String> headers;
        byte[] body;
    }

    private static final class ThreadFactoryImpl implements java.util.concurrent.ThreadFactory {
        @Override public Thread newThread(Runnable runnable) {
            Thread thread = new Thread(runnable, "amoo-openai-worker");
            thread.setDaemon(true);
            return thread;
        }
    }
}
