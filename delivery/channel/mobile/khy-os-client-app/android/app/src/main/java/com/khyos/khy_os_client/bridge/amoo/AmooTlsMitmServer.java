package com.khyos.khy_os_client.bridge.amoo;

import android.util.Base64;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.HttpsURLConnection;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.X509Certificate;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * Loopback TLS endpoint used by the TUN. It terminates TLS with the persistent
 * Amoo CA, then forwards one HTTP exchange either directly (normal JVM/Android
 * certificate validation) or to the authenticated PC relay.
 */
public final class AmooTlsMitmServer {
    public static final String BACKEND_DEVICE = "device";
    public static final String BACKEND_PC_RELAY = "pc_relay";
    public static final int DEFAULT_PORT = 8444;

    private static final String PREFACE_PREFIX = "KHY-AMOO-MITM/1 ";
    private static final int MAX_HEADER = 64 * 1024;
    private static final int MAX_REQUEST_BODY = 8 * 1024 * 1024;
    private static final int MAX_RESPONSE_BODY = 16 * 1024 * 1024;
    private static final int IO_TIMEOUT_MS = 20_000;

    private final String backend;
    private final AmooCaStore caStore;
    private final AmooAuthStore authStore;
    private final AmooMitmMetrics metrics;
    private final Set<Socket> openSockets = ConcurrentHashMap.newKeySet();
    private ServerSocket server;
    private ExecutorService pool;
    private Thread acceptThread;
    private volatile boolean running;

    public AmooTlsMitmServer(String backend, AmooCaStore caStore,
                            AmooAuthStore authStore, AmooMitmMetrics metrics) {
        this.backend = BACKEND_PC_RELAY.equals(backend) ? BACKEND_PC_RELAY : BACKEND_DEVICE;
        this.caStore = caStore;
        this.authStore = authStore;
        this.metrics = metrics;
    }

    public synchronized void start(int port) throws IOException {
        if (running) return;
        ServerSocket socket = new ServerSocket();
        socket.setReuseAddress(true);
        socket.bind(new InetSocketAddress("127.0.0.1", port), 32);
        server = socket;
        pool = Executors.newFixedThreadPool(8);
        running = true;
        acceptThread = new Thread(this::acceptLoop, "amoo-mitm-accept");
        acceptThread.start();
    }

    public synchronized void stop() {
        running = false;
        ServerSocket socket = server;
        server = null;
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
        for (Socket open : openSockets) {
            try {
                open.close();
            } catch (IOException ignored) {
            }
        }
        openSockets.clear();
        if (pool != null) {
            pool.shutdownNow();
            pool = null;
        }
        acceptThread = null;
    }

    public boolean running() {
        return running;
    }

    private void acceptLoop() {
        while (running) {
            ServerSocket current;
            synchronized (this) {
                current = server;
            }
            if (current == null) return;
            try {
                Socket client = current.accept();
                openSockets.add(client);
                ExecutorService executor;
                synchronized (this) {
                    executor = pool;
                }
                if (executor == null) {
                    openSockets.remove(client);
                    closeQuietly(client);
                    return;
                }
                try {
                    executor.execute(() -> handle(client));
                } catch (RuntimeException e) {
                    openSockets.remove(client);
                    closeQuietly(client);
                }
            } catch (IOException e) {
                if (running) continue;
                return;
            }
        }
    }

    private void handle(Socket client) {
        metrics.connectionOpened();
        long started = System.currentTimeMillis();
        long requestBytes = 0;
        long responseBytes = 0;
        int status = 0;
        try {
            client.setSoTimeout(IO_TIMEOUT_MS);
            Preface preface = readPreface(client);
            SSLSocketFactory factory = caStore.serverContext(preface.host)
                    .getSocketFactory();
            SSLSocket tls = (SSLSocket) factory.createSocket(client, preface.host,
                    preface.port, true);
            openSockets.add(tls);
            try {
                tls.setUseClientMode(false);
                tls.setNeedClientAuth(false);
                tls.startHandshake();
                Request request = readRequest(tls);
                requestBytes = request.body.length;
                captureCloudToken(request, preface.host);
                status = validateRequest(request, preface);
                if (status == 200) {
                    Exchange exchange = forward(request, preface);
                    status = exchange.status;
                    responseBytes = exchange.body.length;
                    writeResponse(tls, exchange);
                } else {
                    writeSimple(tls, status, "{\"ok\":false,\"error\":\"invalid_mitm_request\"}");
                }
                metrics.requestFinished(requestBytes, responseBytes, status,
                        System.currentTimeMillis() - started);
            } finally {
                openSockets.remove(tls);
                closeQuietly(tls);
            }
        } catch (Throwable e) {
            metrics.requestFailed(System.currentTimeMillis() - started);
            try {
                writeSimple(client, 502, "{\"ok\":false,\"error\":\"mitm_failed\"}");
            } catch (Throwable ignored) {
            }
        } finally {
            openSockets.remove(client);
            closeQuietly(client);
        }
    }

    private Preface readPreface(Socket socket) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int value;
        while ((value = socket.getInputStream().read()) >= 0) {
            if (value == '\n') break;
            line.write(value);
            if (line.size() > 4096) throw new IOException("preface too large");
        }
        String text = new String(line.toByteArray(), StandardCharsets.UTF_8).trim();
        if (!text.startsWith(PREFACE_PREFIX)) throw new IOException("bad preface");
        String[] parts = text.substring(PREFACE_PREFIX.length()).split(" ");
        if (parts.length != 2) throw new IOException("bad preface");
        String host = new String(Base64.decode(parts[0], Base64.URL_SAFE | Base64.NO_WRAP),
                StandardCharsets.UTF_8);
        int port = Integer.parseInt(parts[1]);
        if (host.isEmpty() || port != 443) throw new IOException("bad target");
        return new Preface(host, port);
    }

    private Request readRequest(SSLSocket socket) throws IOException {
        byte[] head = readHead(socket.getInputStream());
        String text = new String(head, StandardCharsets.UTF_8);
        int lineEnd = text.indexOf("\r\n");
        if (lineEnd < 0) throw new IOException("bad request line");
        String[] requestLine = text.substring(0, lineEnd).split(" ");
        if (requestLine.length != 3) throw new IOException("bad request line");
        Map<String, String> headers = parseHeaders(text.substring(lineEnd + 2));
        String transferEncoding = headers.get("transfer-encoding");
        if (transferEncoding != null && !"identity".equalsIgnoreCase(transferEncoding)) {
            throw new UnsupportedOperationException("chunked request unsupported");
        }
        int length = parseNonNegativeInt(headers.get("content-length"), 0);
        if (length > MAX_REQUEST_BODY) throw new IOException("request too large");
        byte[] body = readExactly(socket.getInputStream(), length);
        return new Request(requestLine[0], requestLine[1], headers, body);
    }

    private void captureCloudToken(Request request, String host) {
        try {
            String authorization = request.headers.get("authorization");
            if (authorization == null) return;
            String prefix = "Bearer ";
            if (!authorization.regionMatches(true, 0, prefix, 0, prefix.length())) return;
            String token = authorization.substring(prefix.length()).trim();
            if (!token.isEmpty()) authStore.captureCloudToken(token, host);
        } catch (Throwable ignored) {
            // Capture is best-effort and must never break the proxied request.
        }
    }

    private int validateRequest(Request request, Preface preface) {
        if (!AmooPacketCodec.isHijackHost(preface.host)) return 403;
        String hostHeader = request.headers.get("host");
        if (hostHeader != null && !hostHeader.stripPort().equalsIgnoreCase(preface.host)) {
            return 421;
        }
        String path = request.path;
        return path.startsWith("/") && !path.startsWith("//")
                && path.indexOf('\r') < 0 && path.indexOf('\n') < 0 ? 200 : 400;
    }

    private Exchange forward(Request request, Preface preface) throws Exception {
        if (BACKEND_PC_RELAY.equals(backend)) return forwardPc(request, preface);
        return forwardDevice(request, preface);
    }

    private Exchange forwardDevice(Request request, Preface preface) throws Exception {
        URL url = new URL("https://" + preface.host + ":" + preface.port + request.path);
        HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
        try {
            connection.setConnectTimeout(IO_TIMEOUT_MS);
            connection.setReadTimeout(IO_TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod(request.method);
            copyRequestHeaders(connection, request.headers, false);
            connection.setRequestProperty("Host", preface.host);
            if (request.body.length > 0) {
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(request.body.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(request.body);
                }
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream()
                    : connection.getInputStream();
            byte[] body = stream == null ? new byte[0] : readBounded(stream, MAX_RESPONSE_BODY);
            Map<String, java.util.List<String>> headers = connection.getHeaderFields();
            return new Exchange(status, connection.getResponseMessage(), headers, body);
        } finally {
            connection.disconnect();
        }
    }

    private Exchange forwardPc(Request request, Preface preface) throws Exception {
        URL url = new URL("http://127.0.0.1:8443" + request.path);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        try {
            connection.setConnectTimeout(IO_TIMEOUT_MS);
            connection.setReadTimeout(IO_TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod(request.method);
            copyRequestHeaders(connection, request.headers, true);
            connection.setRequestProperty("Host", preface.host);
            String relayToken = authStore.relayToken();
            if (relayToken == null || relayToken.isEmpty()) {
                throw new IllegalStateException("relay token missing");
            }
            connection.setRequestProperty("Authorization", "Bearer " + relayToken);
            String originalAuth = request.headers.get("authorization");
            if (originalAuth != null && !originalAuth.isEmpty()) {
                connection.setRequestProperty("X-Khy-Amoo-Original-Authorization", originalAuth);
            }
            connection.setRequestProperty("X-Khy-Amoo-MITM", "1");
            connection.setRequestProperty("X-Khy-Amoo-Host", preface.host);
            connection.setRequestProperty("X-Khy-Amoo-Port", Integer.toString(preface.port));
            if (request.body.length > 0) {
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(request.body.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(request.body);
                }
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream()
                    : connection.getInputStream();
            byte[] body = stream == null ? new byte[0] : readBounded(stream, MAX_RESPONSE_BODY);
            return new Exchange(status, connection.getResponseMessage(),
                    connection.getHeaderFields(), body);
        } finally {
            connection.disconnect();
        }
    }

    private static void copyRequestHeaders(HttpURLConnection connection,
                                           Map<String, String> source, boolean pcRelay) {
        for (Map.Entry<String, String> entry : source.entrySet()) {
            String key = entry.getKey();
            if (isHopByHop(key) || "host".equals(key) || "content-length".equals(key)
                    || "authorization".equals(key) && pcRelay) continue;
            connection.setRequestProperty(key, entry.getValue());
        }
        connection.setRequestProperty("Accept-Encoding", "identity");
    }

    private static String stripPort(String hostPort) {
        String value = hostPort == null ? "" : hostPort.trim();
        if (value.startsWith("[")) {
            int end = value.indexOf(']');
            return end > 0 ? value.substring(1, end) : value;
        }
        int colon = value.lastIndexOf(':');
        return colon > 0 && value.indexOf(':') == colon ? value.substring(0, colon) : value;
    }

    private static boolean isHopByHop(String name) {
        return "connection".equals(name) || "proxy-connection".equals(name)
                || "keep-alive".equals(name) || "transfer-encoding".equals(name)
                || "te".equals(name) || "trailer".equals(name) || "upgrade".equals(name);
    }

    private static void writeResponse(Socket socket, Exchange exchange) throws IOException {
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        String reason = exchange.reason == null || exchange.reason.isEmpty()
                ? "Status" : exchange.reason;
        head.write(("HTTP/1.1 " + exchange.status + " " + reason + "\r\n")
                .getBytes(StandardCharsets.UTF_8));
        if (exchange.headers != null) {
            for (Map.Entry<String, java.util.List<String>> entry : exchange.headers.entrySet()) {
                String key = entry.getKey();
                if (key == null || key.isEmpty() || isHopByHop(key.toLowerCase(Locale.US))
                        || "content-length".equalsIgnoreCase(key)) continue;
                for (String value : entry.getValue()) {
                    if (value != null) {
                        head.write((key + ": " + value + "\r\n")
                                .getBytes(StandardCharsets.UTF_8));
                    }
                }
            }
        }
        head.write(("Content-Length: " + exchange.body.length + "\r\n")
                .getBytes(StandardCharsets.UTF_8));
        head.write("Connection: close\r\n\r\n".getBytes(StandardCharsets.UTF_8));
        OutputStream out = socket.getOutputStream();
        out.write(head.toByteArray());
        out.write(exchange.body);
        out.flush();
    }

    private static void writeSimple(Socket socket, int status, String body) throws IOException {
        byte[] payload = body.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + status + " Status\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + payload.length + "\r\nConnection: close\r\n\r\n";
        socket.getOutputStream().write(head.getBytes(StandardCharsets.UTF_8));
        socket.getOutputStream().write(payload);
        socket.getOutputStream().flush();
    }

    private static Map<String, String> parseHeaders(String block) {
        Map<String, String> headers = new LinkedHashMap<>();
        for (String line : block.split("\r\n")) {
            if (line.isEmpty()) continue;
            int colon = line.indexOf(':');
            if (colon > 0) {
                headers.put(line.substring(0, colon).trim().toLowerCase(Locale.US),
                        line.substring(colon + 1).trim());
            }
        }
        return headers;
    }

    private static byte[] readHead(InputStream input) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int state = 0;
        int total = 0;
        while (true) {
            int value = input.read();
            if (value < 0) throw new EOFException("header eof");
            out.write(value);
            if (++total > MAX_HEADER) throw new IOException("header too large");
            if (value == '\r') {
                state = state == 2 ? 3 : 1;
            } else if (value == '\n') {
                if (state == 1) state = 2;
                else if (state == 3) return out.toByteArray();
                else state = 0;
            } else {
                state = 0;
            }
        }
    }

    private static byte[] readExactly(InputStream input, int length) throws IOException {
        if (length == 0) return new byte[0];
        byte[] out = new byte[length];
        int offset = 0;
        while (offset < length) {
            int count = input.read(out, offset, length - offset);
            if (count < 0) throw new EOFException("body eof");
            offset += count;
        }
        return out;
    }

    private static byte[] readBounded(InputStream input, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = input.read(buffer)) > 0) {
            if (out.size() + count > max) throw new IOException("response too large");
            out.write(buffer, 0, count);
        }
        return out.toByteArray();
    }

    private static int parseNonNegativeInt(String value, int fallback) {
        try {
            int parsed = Integer.parseInt(value == null ? "" : value.trim());
            return parsed < 0 ? fallback : parsed;
        } catch (Exception e) {
            return fallback;
        }
    }

    private static void closeQuietly(Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (IOException ignored) {
        }
    }

    private static final class Preface {
        final String host;
        final int port;

        Preface(String host, int port) {
            this.host = host;
            this.port = port;
        }
    }

    private static final class Request {
        final String method;
        final String path;
        final Map<String, String> headers;
        final byte[] body;

        Request(String method, String path, Map<String, String> headers, byte[] body) {
            this.method = method;
            this.path = path;
            this.headers = headers;
            this.body = body;
        }
    }

    private static final class Exchange {
        final int status;
        final String reason;
        final Map<String, java.util.List<String>> headers;
        final byte[] body;

        Exchange(int status, String reason, Map<String, java.util.List<String>> headers,
                 byte[] body) {
            this.status = status;
            this.reason = reason;
            this.headers = headers;
            this.body = body;
        }
    }
}
