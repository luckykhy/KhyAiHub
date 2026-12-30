package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.*;

import org.json.JSONObject;
import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

public class AmooAgentBusClientTest {
    @Test
    public void buildsPromptWithSystemAndConversationRoles() throws Exception {
        org.json.JSONArray messages = new org.json.JSONArray()
                .put(new JSONObject().put("role", "system").put("content", "Be concise."))
                .put(new JSONObject().put("role", "user").put("content", "Hello"))
                .put(new JSONObject().put("role", "assistant").put("content", "Hi"))
                .put(new JSONObject().put("role", "user").put("content", new org.json.JSONArray()
                        .put(new JSONObject().put("type", "text").put("text", "Bye"))));
        String prompt = AmooAgentBusClient.buildPrompt(messages);
        assertTrue(prompt.contains("System: Be concise."));
        assertTrue(prompt.contains("User: Hello"));
        assertTrue(prompt.contains("Assistant: Hi"));
        assertTrue(prompt.contains("User: Bye"));
    }

    @Test
    public void emptyMessagesGetSafeDefaultPrompt() {
        assertTrue(AmooAgentBusClient.buildPrompt(new org.json.JSONArray()).startsWith("System:"));
        assertEquals("你好", AmooAgentBusClient.buildPrompt(null));
    }

    @Test
    public void eofAfterAcceptedSendReconcilesWithoutResendOrReset() throws Exception {
        final List<String> firstMethods = new ArrayList<String>();
        final FakeBus first = new FakeBus(firstMethods, true);
        final List<String> secondMethods = new ArrayList<String>();
        final FakeBus second = new FakeBus(secondMethods, false);
        final AmooAgentBusClient original = AmooAgentBusClient.connectStreams(
                first.input, first.output, first);
        final AmooAgentBusClient[] replacement = new AmooAgentBusClient[1];
        AmooAgentBusClient.ChatResult result = original.chatStream("hello", 5000, null,
                new AmooAgentBusClient.ClientFactory() {
                    @Override public AmooAgentBusClient connect() throws IOException {
                        replacement[0] = AmooAgentBusClient.connectStreams(
                                second.input, second.output, second);
                        return replacement[0];
                    }
                }, new AmooAgentBusClient.ChatEnvironment() {
                    @Override public long nanoTime() { return System.nanoTime(); }
                    @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(ms); }
                }, 1, 0);
        original.close();
        if (replacement[0] != null) replacement[0].close();
        assertEquals("done", result.text);
        assertEquals(1, count(firstMethods, "sessions.reset"));
        assertEquals(1, count(firstMethods, "chat.send"));
        assertEquals(0, count(secondMethods, "sessions.reset"));
        assertEquals(0, count(secondMethods, "chat.send"));
        assertTrue(count(secondMethods, "chat.history") >= 1);
        JSONObject send = null;
        for (JSONObject request : first.requests) {
            if ("chat.send".equals(request.optString("method"))) send = request.optJSONObject("params");
        }
        assertNotNull(send);
        JSONObject historyParams = null;
        for (JSONObject request : second.requests) {
            if ("chat.history".equals(request.optString("method"))) {
                historyParams = request.optJSONObject("params");
            }
        }
        assertNotNull(historyParams);
        assertEquals(send.getString("sessionId"), historyParams.getString("sessionId"));
        assertTrue(send.getJSONObject("stepclaw").getString("msg_id").startsWith("stepx-"));
    }

    @Test
    public void successfulChatAllocatesIdentityOnce() throws Exception {
        final FakeBus bus = new FakeBus(new ArrayList<String>(), false);
        AmooAgentBusClient client = AmooAgentBusClient.connectStreams(bus.input, bus.output, bus);
        try {
            AmooAgentBusClient.ChatResult result = client.chatStream("hello", 5000, null, null,
                    new AmooAgentBusClient.ChatEnvironment() {
                        @Override public long nanoTime() { return System.nanoTime(); }
                        @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(ms); }
                    }, 1, 0);
            assertEquals("done", result.text);
            assertEquals(1, count(bus.methods, "sessions.reset"));
            assertEquals(1, count(bus.methods, "chat.send"));
            assertTrue(count(bus.methods, "chat.history") >= 1);
        } finally {
            client.close();
        }
    }

    @Test
    public void historyChangesResetIdleDeadlineInsteadOfFixedTotalTimeout() throws Exception {
        final FakeBus bus = new FakeBus(new ArrayList<String>(), false);
        bus.progressMode = true;
        final AmooAgentBusClient client = AmooAgentBusClient.connectStreams(bus.input, bus.output, bus);
        try {
            AmooAgentBusClient.ChatResult result = client.chatStream("hello", 800, null, null,
                    new AmooAgentBusClient.ChatEnvironment() {
                        @Override public long nanoTime() { return TimeUnit.MILLISECONDS.toNanos(clock[0]); }
                        @Override public void sleep(long ms) { clock[0] += ms; }
                    }, 1, 0);
            assertEquals("done", result.text);
            assertTrue(clock[0] > 800);
        } finally {
            client.close();
        }
    }

    @Test
    public void planTextBeforeToolDoesNotCompleteEarly() throws Exception {
        final FakeBus bus = new FakeBus(new ArrayList<String>(), false);
        bus.planThenToolMode = true;
        final AmooAgentBusClient client = AmooAgentBusClient.connectStreams(bus.input, bus.output, bus);
        try {
            AmooAgentBusClient.ChatResult result = client.chatStream("make a game", 5000, null, null,
                    new AmooAgentBusClient.ChatEnvironment() {
                        @Override public long nanoTime() { return TimeUnit.MILLISECONDS.toNanos(clock[0]); }
                        @Override public void sleep(long ms) { clock[0] += ms; }
                    }, 3, 1000);
            assertEquals("已完成", result.text);
            assertEquals(1, result.toolCalls.length());
            assertEquals(0, result.unresolvedToolCalls);
            assertTrue(bus.historyCount >= 4);
        } finally {
            client.close();
        }
    }

    @Test
    public void pendingToolBlocksCompletionAndTimesOutUnknown() throws Exception {
        final FakeBus bus = new FakeBus(new ArrayList<String>(), false);
        bus.pendingToolMode = true;
        final AmooAgentBusClient client = AmooAgentBusClient.connectStreams(bus.input, bus.output, bus);
        try {
            client.chatStream("make a game", 800, null, null,
                    new AmooAgentBusClient.ChatEnvironment() {
                        @Override public long nanoTime() { return TimeUnit.MILLISECONDS.toNanos(clock[0]); }
                        @Override public void sleep(long ms) { clock[0] += ms; }
                    }, 1, 0);
            fail("pending tool must not complete");
        } catch (AmooAgentBusClient.AmooChatTimeoutException expected) {
            assertTrue(expected.getMessage().contains("amoo_chat_idle_timeout"));
        } finally {
            client.close();
        }
    }

    @Test
    public void toolResultRowResolvesPendingCall() throws Exception {
        final FakeBus bus = new FakeBus(new ArrayList<String>(), false);
        bus.toolResultRowMode = true;
        final AmooAgentBusClient client = AmooAgentBusClient.connectStreams(bus.input, bus.output, bus);
        try {
            AmooAgentBusClient.ChatResult result = client.chatStream("make a game", 5000, null, null,
                    new AmooAgentBusClient.ChatEnvironment() {
                        @Override public long nanoTime() { return System.nanoTime(); }
                        @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(ms); }
                    }, 1, 0);
            assertEquals(1, result.toolCalls.length());
            assertEquals(0, result.unresolvedToolCalls);
            assertTrue(result.toolCalls.getJSONObject(0).optJSONObject("result").optBoolean("success", false));
        } finally {
            client.close();
        }
    }

    @Test
    public void explicitChatErrorFailsImmediately() throws Exception {
        final FakeBus bus = new FakeBus(new ArrayList<String>(), false);
        bus.errorMode = true;
        final AmooAgentBusClient client = AmooAgentBusClient.connectStreams(bus.input, bus.output, bus);
        try {
            client.chatStream("hello", 5000, null, null,
                    new AmooAgentBusClient.ChatEnvironment() {
                        @Override public long nanoTime() { return System.nanoTime(); }
                        @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(ms); }
                    }, 1, 0);
            fail("explicit error must fail");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("amoo_chat_error:boom"));
        } finally {
            client.close();
        }
    }

    private final long[] clock = new long[1];

    private static int count(List<String> methods, String name) {
        int count = 0;
        for (String method : methods) if (name.equals(method)) count++;
        return count;
    }

    private static final class FakeBus implements Closeable {
        final FrameInput input = new FrameInput();
        final OutputStream output = new OutputStream() {
            private final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            @Override public void write(int value) { bytes.write(value); }
            @Override public void write(byte[] buffer, int off, int length) { bytes.write(buffer, off, length); }
            @Override public void flush() throws IOException {
                byte[] frame = bytes.toByteArray();
                bytes.reset();
                if (frame.length < 4) return;
                int length = ((frame[0] & 255) << 24) | ((frame[1] & 255) << 16)
                        | ((frame[2] & 255) << 8) | (frame[3] & 255);
                if (frame.length != length + 4) return;
                final JSONObject request;
                try {
                    request = new JSONObject(new String(frame, 4, length, StandardCharsets.UTF_8));
                } catch (org.json.JSONException error) {
                    throw new IOException("fake_json", error);
                }
                try {
                    handle(request);
                } catch (org.json.JSONException error) {
                    throw new IOException("fake_json", error);
                }
            }
        };
        final List<String> methods;
        final List<JSONObject> requests = new ArrayList<JSONObject>();
        final boolean eofAfterSend;
        String runId = "";
        boolean progressMode;
        boolean planThenToolMode;
        boolean pendingToolMode;
        boolean toolResultRowMode;
        boolean errorMode;
        int historyCount;

        FakeBus(List<String> methods, boolean eofAfterSend) {
            this.methods = methods;
            this.eofAfterSend = eofAfterSend;
        }

        void handle(JSONObject request) throws IOException, org.json.JSONException {
            String method = request.getString("method");
            methods.add(method);
            requests.add(request);
            JSONObject params = request.getJSONObject("params");
            if ("connect".equals(method)) {
                reply(request, new JSONObject().put("protocol", 3));
            } else if ("sessions.reset".equals(method)) {
                reply(request, new JSONObject().put("key", params.getString("key")));
            } else if ("chat.send".equals(method)) {
                runId = params.getJSONObject("stepclaw").getString("msg_id");
                if (eofAfterSend) {
                    input.eof();
                    return;
                }
                reply(request, new JSONObject().put("accepted", true));
            } else if ("chat.history".equals(method)) {
                historyCount++;
                JSONObject row = new JSONObject().put("role", "assistant").put("runId", runId)
                        .put("timestamp", System.currentTimeMillis()).put("content", "done");
                if (progressMode && historyCount == 1) {
                    row.put("content", "").put("toolCalls", new org.json.JSONArray()
                            .put(new JSONObject().put("id", "tool-1").put("name", "read")));
                } else if (progressMode) {
                    row.put("toolCalls", new org.json.JSONArray()
                            .put(new JSONObject().put("id", "tool-1").put("name", "read")
                                    .put("result", new JSONObject().put("success", true))));
                }
                if (planThenToolMode) {
                    row.put("content", historyCount == 1 ? "我来做..." : "已完成");
                    if (historyCount >= 2) {
                        JSONObject call = new JSONObject().put("id", "write-1").put("name", "write")
                                .put("arguments", new JSONObject().put("path", "game.html")
                                        .put("content", "<html></html>"));
                        if (historyCount >= 3) call.put("result", new JSONObject().put("success", true));
                        row.put("toolCalls", new org.json.JSONArray().put(call));
                    }
                }
                if (pendingToolMode) {
                    row.put("content", "我来做...").put("toolCalls", new org.json.JSONArray()
                            .put(new JSONObject().put("id", "write-1").put("name", "write")
                                    .put("arguments", new JSONObject().put("path", "game.html")
                                            .put("content", "<html></html>"))));
                }
                if (toolResultRowMode) {
                    row.put("content", "已完成").put("toolCalls", new org.json.JSONArray()
                            .put(new JSONObject().put("id", "write-1").put("name", "write")
                                    .put("arguments", new JSONObject().put("path", "game.html")
                                            .put("content", "<html></html>"))));
                    JSONObject toolRow = new JSONObject().put("role", "tool").put("runId", runId)
                            .put("timestamp", System.currentTimeMillis()).put("toolCallId", "write-1")
                            .put("result", new JSONObject().put("success", true));
                    reply(request, new JSONObject().put("messages", new org.json.JSONArray()
                            .put(row).put(toolRow)));
                    return;
                }
                if (errorMode) row.put("errorMessage", "boom");
                reply(request, new JSONObject().put("messages", new org.json.JSONArray().put(row)));
            }
        }

        void reply(JSONObject request, JSONObject payload) throws IOException {
            try {
            JSONObject response = new JSONObject().put("type", "resp").put("id", request.getString("id"))
                    .put("ok", true).put("payload", payload);
            byte[] body = response.toString().getBytes(StandardCharsets.UTF_8);
            ByteArrayOutputStream frame = new ByteArrayOutputStream();
            frame.write((byte) (body.length >>> 24));
            frame.write((byte) (body.length >>> 16));
            frame.write((byte) (body.length >>> 8));
            frame.write((byte) body.length);
            frame.write(body);
            input.offer(frame.toByteArray());
            } catch (org.json.JSONException error) {
                throw new IOException("fake_json", error);
            }
        }

        @Override public void close() { input.eof(); }
    }

    private static final class FrameInput extends InputStream {
        private final java.util.concurrent.BlockingQueue<byte[]> frames =
                new java.util.concurrent.LinkedBlockingQueue<byte[]>();
        private byte[] current = new byte[0];
        private int offset;
        private volatile boolean eof;

        void offer(byte[] frame) { frames.offer(frame); }
        void eof() { eof = true; frames.offer(new byte[0]); }

        @Override public int read() throws IOException {
            if (offset >= current.length) {
                if (eof && frames.isEmpty()) return -1;
                try { current = frames.take(); } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IOException("interrupted", error);
                }
                offset = 0;
                if (current.length == 0) return -1;
            }
            return current[offset++] & 255;
        }

        @Override public int read(byte[] buffer, int off, int length) throws IOException {
            if (length == 0) return 0;
            int value = read();
            if (value < 0) return -1;
            buffer[off] = (byte) value;
            return 1;
        }
    }
}
