package com.khyos.khy_os_client.bridge.amoo;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.VpnService;
import android.os.Build;
import android.os.ParcelFileDescriptor;

import com.khyos.khy_os_client.MainActivity;
import com.khyos.khy_os_client.R;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Amoo-only TUN. DNS answers for Amoo domains point at a private fake-IP pool;
 * only that /24 and the upstream DNS /32s are routed, so unrelated apps and
 * unrelated Amoo traffic stay on the normal network.
 *
 * <p>TCP is a deliberately small userspace relay ported from the staged VPN:
 * SYN/ACK, sequence trimming, data, FIN and RST. Payload goes to the loopback
 * TLS endpoint, never to a trust-all upstream socket.
 */
public final class AmooMitmVpnService extends VpnService {
    private static final String CHANNEL = "amoo-mitm";
    private static final int NOTIFICATION_ID = 0x414d4f4f;
    private static final String UPSTREAM_DNS = "223.5.5.5";
    private static final int IO_TIMEOUT_MS = 15_000;
    private static final AmooMitmMetrics METRICS = new AmooMitmMetrics();

    private final Map<Long, TcpConn> connections = new ConcurrentHashMap<>();
    private final Map<String, String> hostByFakeIp = new ConcurrentHashMap<>();
    private final Map<String, String> fakeIpByHost = new ConcurrentHashMap<>();
    private final Object tunWriteLock = new Object();
    private final Random random = new Random();
    private ExecutorService dnsExecutor;
    private ParcelFileDescriptor tunnel;
    private FileOutputStream tunOut;
    private Thread reader;
    private AmooTlsMitmServer tlsServer;
    private volatile boolean running;

    public static JSONObject metricsSnapshot() {
        return METRICS.snapshot();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && AmooMitmController.ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent == null || !intent.getBooleanExtra(AmooMitmController.EXTRA_CONSENT, false)) {
            AmooMitmController.onServiceFailed("explicit_consent_missing");
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) return START_NOT_STICKY;
        try {
            startForegroundNotification();
        } catch (Throwable e) {
            AmooMitmController.onServiceFailed(String.valueOf(e.getMessage()));
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            String backend = intent.getStringExtra(AmooMitmController.EXTRA_BACKEND);
            if (backend == null) backend = AmooTlsMitmServer.BACKEND_DEVICE;
            Builder builder = new Builder()
                    .setSession("Amoo MITM")
                    .setMtu(1500)
                    .addAddress("10.24.0.1", 24)
                    .addDnsServer(AmooPacketCodec.FAKE_DNS)
                    .addRoute(AmooPacketCodec.FAKE_NETWORK, AmooPacketCodec.FAKE_PREFIX);
            if (android.os.Build.VERSION.SDK_INT >= 21) {
                builder.allowFamily(android.system.OsConstants.AF_INET);
            }
            for (String dns : systemDnsServers()) {
                try {
                    builder.addRoute(dns, 32);
                } catch (Throwable ignored) {
                }
            }
            for (String packageName : AmooMitmController.SCOPE_PACKAGES) {
                try {
                    builder.addAllowedApplication(packageName);
                } catch (PackageManager.NameNotFoundException ignored) {
                    // Optional StepOS service package is not installed on this build.
                }
            }
            tunnel = builder.establish();
            if (tunnel == null) throw new IllegalStateException("VPN 未授权或已被占用");
            tunOut = new FileOutputStream(tunnel.getFileDescriptor());
            dnsExecutor = Executors.newSingleThreadExecutor();
            tlsServer = new AmooTlsMitmServer(backend, AmooCaStore.get(this),
                    AmooAuthStore.get(this), METRICS);
            tlsServer.start(AmooTlsMitmServer.DEFAULT_PORT);
            running = true;
            reader = new Thread(this::readLoop, "amoo-mitm-tun");
            reader.start();
            AmooMitmController.onServiceRunning();
            return START_NOT_STICKY;
        } catch (Throwable e) {
            running = false;
            AmooMitmController.onServiceFailed(String.valueOf(e.getMessage()));
            stopSelf();
            return START_NOT_STICKY;
        }
    }

    private void startForegroundNotification() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(new NotificationChannel(CHANNEL,
                        "Amoo MITM", NotificationManager.IMPORTANCE_LOW));
            }
        }
        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, AmooMitmVpnService.class)
                .setAction(AmooMitmController.ACTION_STOP);
        PendingIntent stopAction = PendingIntent.getService(this, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        Notification notification = builder
                .setContentTitle("Amoo MITM 运行中")
                .setContentText("仅覆盖 com.stepos.ailauncher；可随时停止")
                .setSmallIcon(android.R.drawable.stat_sys_warning)
                .setContentIntent(open)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "停止", stopAction)
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification,
                    android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private List<String> systemDnsServers() {
        List<String> out = new ArrayList<>();
        try {
            ConnectivityManager manager = getSystemService(ConnectivityManager.class);
            LinkProperties properties = manager == null ? null
                    : manager.getLinkProperties(manager.getActiveNetwork());
            if (properties != null) {
                for (InetAddress dns : properties.getDnsServers()) {
                    String host = dns.getHostAddress();
                    if (host != null && host.indexOf(':') < 0) out.add(host);
                }
            }
        } catch (Throwable ignored) {
        }
        if (out.isEmpty()) out.add(UPSTREAM_DNS);
        return out;
    }

    private void readLoop() {
        try (FileInputStream input = new FileInputStream(tunnel.getFileDescriptor())) {
            byte[] buffer = new byte[32767];
            while (running) {
                int count = input.read(buffer);
                if (count < 0) break;
                if (count == 0) continue;
                handlePacket(Arrays.copyOf(buffer, count));
            }
        } catch (Throwable e) {
            if (running) AmooMitmController.onServiceFailed(String.valueOf(e.getMessage()));
        }
    }

    private void handlePacket(byte[] packet) {
        if (!AmooPacketCodec.isIpv4(packet)) return;
        int header = AmooPacketCodec.ipHeaderLength(packet);
        int total = Math.min(packet.length, AmooPacketCodec.totalLength(packet));
        if (header < 20 || total < header) return;
        int protocol = AmooPacketCodec.protocol(packet);
        if (protocol == 17) {
            handleUdp(packet, header, total);
        } else if (protocol == 6) {
            handleTcp(packet, header, total);
        }
    }

    private void handleUdp(byte[] packet, int header, int total) {
        if (header + 8 > total) return;
        int srcPort = AmooPacketCodec.u16(packet, header);
        int dstPort = AmooPacketCodec.u16(packet, header + 2);
        if (dstPort != 53) {
            METRICS.udpDropped();
            return;
        }
        int length = AmooPacketCodec.u16(packet, header + 4);
        if (length < 8 || header + length > total) return;
        byte[] query = Arrays.copyOfRange(packet, header + 8, header + length);
        byte[] srcIp = AmooPacketCodec.sourceIp(packet);
        byte[] dstIp = AmooPacketCodec.destinationIp(packet);
        String host = AmooPacketCodec.dnsQuestionName(query);
        int qtype = AmooPacketCodec.dnsQuestionType(query);
        if (!host.isEmpty() && AmooPacketCodec.isHijackHost(host)) {
            byte[] response;
            if (qtype == 1) {
                METRICS.dnsHijacked();
                response = AmooPacketCodec.buildDnsAResponse(query, assignFakeIp(host));
            } else {
                // Return NOERROR/0 answers for AAAA and unknown Amoo qtypes so
                // resolvers immediately fall back to the fake-IP A record instead
                // of waiting for an upstream DNS timeout.
                response = AmooPacketCodec.buildDnsEmptyResponse(query);
            }
            writeTun(AmooPacketCodec.buildUdp(AmooPacketCodec.ipBytes(
                    qtype == 1 ? fakeIpByHost.get(AmooPacketCodec.normalizeHost(host))
                            : AmooPacketCodec.FAKE_DNS),
                    srcIp, 53, srcPort, response));
            return;
        }
        final ExecutorService executor = dnsExecutor;
        if (executor == null) return;
        executor.execute(() -> proxyDns(query, srcIp, srcPort, dstIp));
    }

    private synchronized String assignFakeIp(String host) {
        String normalized = AmooPacketCodec.normalizeHost(host);
        String existing = fakeIpByHost.get(normalized);
        if (existing != null) return existing;
        String candidate = AmooPacketCodec.fakeIpForHost(normalized);
        int last = Integer.parseInt(candidate.substring(candidate.lastIndexOf('.') + 1));
        int attempts = AmooPacketCodec.FAKE_IP_LAST - AmooPacketCodec.FAKE_IP_FIRST + 1;
        for (int i = 0; i < attempts && hostByFakeIp.containsKey(candidate); i++) {
            last = last >= AmooPacketCodec.FAKE_IP_LAST ? AmooPacketCodec.FAKE_IP_FIRST : last + 1;
            candidate = "10.24.0." + last;
        }
        hostByFakeIp.put(candidate, normalized);
        fakeIpByHost.put(normalized, candidate);
        return candidate;
    }

    private void proxyDns(byte[] query, byte[] clientIp, int clientPort, byte[] originalDns) {
        DatagramSocket socket = null;
        try {
            socket = new DatagramSocket();
            protect(socket);
            byte[] dns = AmooPacketCodec.isFakeIp(originalDns)
                    ? AmooPacketCodec.ipBytes(UPSTREAM_DNS) : originalDns;
            socket.connect(InetAddress.getByAddress(dns), 53);
            socket.setSoTimeout(8000);
            socket.send(new DatagramPacket(query, query.length));
            DatagramPacket response = new DatagramPacket(new byte[1500], 1500);
            socket.receive(response);
            byte[] payload = Arrays.copyOf(response.getData(), response.getLength());
            writeTun(AmooPacketCodec.buildUdp(dns, clientIp, 53, clientPort, payload));
        } catch (Throwable ignored) {
        } finally {
            if (socket != null) socket.close();
        }
    }

    private void handleTcp(byte[] packet, int ipHeader, int total) {
        if (ipHeader + 20 > total) return;
        int tcpHeader = (packet[ipHeader + 12] & 0xFF) >>> 4;
        tcpHeader *= 4;
        if (tcpHeader < 20 || ipHeader + tcpHeader > total) return;
        int srcPort = AmooPacketCodec.u16(packet, ipHeader);
        int dstPort = AmooPacketCodec.u16(packet, ipHeader + 2);
        byte[] srcIp = AmooPacketCodec.sourceIp(packet);
        byte[] dstIp = AmooPacketCodec.destinationIp(packet);
        if (dstPort != 443 || !AmooPacketCodec.isFakeIp(dstIp)) {
            METRICS.tcpUnhandled();
            return;
        }
        long key = connectionKey(srcIp, srcPort);
        int flags = packet[ipHeader + 13] & 0xFF;
        TcpConn connection = connections.get(key);
        if ((flags & TCP_RST) != 0) {
            if (connection != null) connection.close();
            return;
        }
        if ((flags & TCP_SYN) != 0) {
            METRICS.tcpOpened();
            if (connection != null) connection.close();
            String host = hostByFakeIp.get(AmooPacketCodec.ipString(dstIp));
            if (host == null) return;
            connection = new TcpConn(key, srcIp, srcPort, dstIp, host);
            connections.put(key, connection);
            connection.onSyn(packet, ipHeader);
            return;
        }
        if (connection == null) return;
        if ((flags & TCP_FIN) != 0) {
            connection.onFin();
            return;
        }
        if ((flags & TCP_ACK) != 0) {
            connection.onData(packet, ipHeader + tcpHeader, total,
                    AmooPacketCodec.u32(packet, ipHeader + 4));
        }
    }

    private static final int TCP_ACK = AmooPacketCodec.TCP_ACK;
    private static final int TCP_SYN = AmooPacketCodec.TCP_SYN;
    private static final int TCP_FIN = AmooPacketCodec.TCP_FIN;
    private static final int TCP_RST = AmooPacketCodec.TCP_RST;

    private static long connectionKey(byte[] ip, int port) {
        return ((long) (ip[2] & 0xFF) << 40) | ((long) (ip[3] & 0xFF) << 32)
                | (port & 0xFFFFFFFFL);
    }

    private void writeTun(byte[] packet) {
        synchronized (tunWriteLock) {
            FileOutputStream out = tunOut;
            if (out == null) return;
            try {
                out.write(packet);
                out.flush();
            } catch (IOException ignored) {
            }
        }
    }

    private final class TcpConn {
        final long key;
        final byte[] srcIp;
        final int srcPort;
        final byte[] dstIp;
        final String host;
        Socket up;
        OutputStream upOut;
        long clientSeq;
        long serverSeq;
        boolean upClosed;

        TcpConn(long key, byte[] srcIp, int srcPort, byte[] dstIp, String host) {
            this.key = key;
            this.srcIp = srcIp;
            this.srcPort = srcPort;
            this.dstIp = dstIp;
            this.host = host;
        }

        void onSyn(byte[] packet, int ipHeader) {
            clientSeq = AmooPacketCodec.u32(packet, ipHeader + 4) + 1;
            serverSeq = random.nextInt() & 0xFFFFFFFFL;
            try {
                up = new Socket();
                protect(up);
                up.setTcpNoDelay(true);
                up.connect(new InetSocketAddress("127.0.0.1",
                        AmooTlsMitmServer.DEFAULT_PORT), 8000);
                upOut = up.getOutputStream();
                String encoded = android.util.Base64.encodeToString(
                        host.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                        android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP);
                upOut.write(("KHY-AMOO-MITM/1 " + encoded + " 443\n")
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8));
                upOut.flush();
                Thread pump = new Thread(this::pumpUpstream, "amoo-mitm-up");
                pump.setDaemon(true);
                pump.start();
                send(TCP_SYN | TCP_ACK, serverSeq, clientSeq, null);
                serverSeq++;
            } catch (Throwable e) {
                send(TCP_RST | TCP_ACK, 0, 0, null);
                close();
            }
        }

        void onData(byte[] packet, int offset, int total, long sequence) {
            if (upOut == null || offset >= total) return;
            int length = total - offset;
            long end = sequence + length;
            if (end <= clientSeq) {
                send(TCP_ACK, serverSeq, clientSeq, null);
                return;
            }
            int skip = sequence < clientSeq ? (int) (clientSeq - sequence) : 0;
            if (skip >= length) return;
            byte[] payload = Arrays.copyOfRange(packet, offset + skip, total);
            try {
                upOut.write(payload);
                upOut.flush();
                clientSeq = end;
                send(TCP_ACK, serverSeq, clientSeq, null);
            } catch (Throwable e) {
                close();
            }
        }

        void onFin() {
            clientSeq++;
            send(TCP_ACK, serverSeq, clientSeq, null);
            try {
                if (up != null) up.shutdownOutput();
            } catch (Throwable ignored) {
            }
        }

        void pumpUpstream() {
            try (InputStream input = up.getInputStream()) {
                byte[] buffer = new byte[16384];
                int count;
                while (running && (count = input.read(buffer)) > 0) {
                    byte[] payload = Arrays.copyOf(buffer, count);
                    send(TCP_ACK, serverSeq, clientSeq, payload);
                    serverSeq += count;
                }
            } catch (Throwable ignored) {
            }
            if (!upClosed) {
                upClosed = true;
                send(TCP_FIN | TCP_ACK, serverSeq, clientSeq, null);
                serverSeq++;
            }
        }

        void send(int flags, long sequence, long acknowledgement, byte[] payload) {
            writeTun(AmooPacketCodec.buildTcp(dstIp, srcIp, 443, srcPort,
                    sequence, acknowledgement, flags, payload));
        }

        void close() {
            connections.remove(key);
            try {
                if (up != null) up.close();
            } catch (Throwable ignored) {
            }
        }
    }

    @Override
    protected void dump(java.io.FileDescriptor fd, java.io.PrintWriter writer, String[] args) {
        writer.println(AmooMitmController.status(this).toString());
    }

    @Override
    public void onRevoke() {
        AmooMitmController.onVpnRevoked();
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        if (reader != null) reader.interrupt();
        for (TcpConn connection : connections.values()) connection.close();
        connections.clear();
        if (tlsServer != null) tlsServer.stop();
        if (dnsExecutor != null) dnsExecutor.shutdownNow();
        if (tunnel != null) {
            try {
                tunnel.close();
            } catch (Throwable ignored) {
            }
        }
        tunnel = null;
        tunOut = null;
        AmooMitmController.onServiceStopped();
        super.onDestroy();
    }
}
