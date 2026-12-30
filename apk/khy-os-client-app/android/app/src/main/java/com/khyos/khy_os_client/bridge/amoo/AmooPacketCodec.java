package com.khyos.khy_os_client.bridge.amoo;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;

/** Pure IPv4/TCP/UDP/DNS codec used by the Amoo TUN relay. */
final class AmooPacketCodec {
    static final int TCP_ACK = 0x10;
    static final int TCP_SYN = 0x02;
    static final int TCP_FIN = 0x01;
    static final int TCP_RST = 0x04;

    static final String[] HIJACK_SUFFIXES = {".stepos.com", ".stepaos.com", ".zyql.com"};
    static final String FAKE_DNS = "10.24.0.1";
    static final String FAKE_NETWORK = "10.24.0.0";
    static final int FAKE_PREFIX = 24;
    static final int FAKE_IP_FIRST = 2;
    static final int FAKE_IP_LAST = 254;

    private AmooPacketCodec() {
    }

    static boolean isIpv4(byte[] packet) {
        return packet != null && packet.length >= 20
                && (packet[0] & 0xFF) >> 4 == 4;
    }

    static int ipHeaderLength(byte[] packet) {
        return (packet[0] & 0x0F) * 4;
    }

    static int protocol(byte[] packet) {
        return packet[9] & 0xFF;
    }

    static int totalLength(byte[] packet) {
        return u16(packet, 2);
    }

    static byte[] sourceIp(byte[] packet) {
        return Arrays.copyOfRange(packet, 12, 16);
    }

    static byte[] destinationIp(byte[] packet) {
        return Arrays.copyOfRange(packet, 16, 20);
    }

    static byte[] ipBytes(String value) {
        try {
            return InetAddress.getByName(value).getAddress();
        } catch (UnknownHostException e) {
            throw new IllegalArgumentException(e);
        }
    }

    static String ipString(byte[] value) {
        try {
            return InetAddress.getByAddress(value).getHostAddress();
        } catch (UnknownHostException e) {
            return "0.0.0.0";
        }
    }

    static boolean isFakeIp(byte[] value) {
        return value != null && value.length == 4
                && (value[0] & 0xFF) == 10
                && (value[1] & 0xFF) == 24
                && (value[2] & 0xFF) == 0
                && (value[3] & 0xFF) >= FAKE_IP_FIRST
                && (value[3] & 0xFF) <= FAKE_IP_LAST;
    }

    static String fakeIpForHost(String host) {
        String normalized = normalizeHost(host);
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256")
                    .digest(normalized.getBytes(StandardCharsets.UTF_8));
            int slot = FAKE_IP_FIRST + ((hash[0] & 0xFF) << 8 | hash[1] & 0xFF)
                    % (FAKE_IP_LAST - FAKE_IP_FIRST + 1);
            return "10.24.0." + slot;
        } catch (Exception e) {
            return "10.24.0.2";
        }
    }

    static boolean isHijackHost(String host) {
        String normalized = normalizeHost(host);
        for (String suffix : HIJACK_SUFFIXES) {
            if (normalized.endsWith(suffix) || normalized.equals(suffix.substring(1))) {
                return true;
            }
        }
        return false;
    }

    static String normalizeHost(String host) {
        String value = host == null ? "" : host.trim().toLowerCase(Locale.US);
        while (value.endsWith(".")) value = value.substring(0, value.length() - 1);
        return value;
    }

    static byte[] buildTcp(byte[] srcIp, byte[] dstIp, int srcPort, int dstPort,
                           long sequence, long acknowledgement, int flags,
                           byte[] payload) {
        byte[] packet = new byte[40 + (payload == null ? 0 : payload.length)];
        packet[0] = 0x45;
        writeU16(packet, 2, packet.length);
        packet[8] = 64;
        packet[9] = 6;
        System.arraycopy(srcIp, 0, packet, 12, 4);
        System.arraycopy(dstIp, 0, packet, 16, 4);
        writeU16(packet, 10, checksum(packet, 0, 20));
        writeU16(packet, 20, srcPort);
        writeU16(packet, 22, dstPort);
        writeU32(packet, 24, sequence);
        writeU32(packet, 28, acknowledgement);
        packet[32] = 0x50;
        packet[33] = (byte) flags;
        writeU16(packet, 34, 65535);
        if (payload != null && payload.length > 0) {
            System.arraycopy(payload, 0, packet, 40, payload.length);
        }
        int tcpLength = packet.length - 20;
        byte[] pseudo = new byte[12 + tcpLength];
        System.arraycopy(srcIp, 0, pseudo, 0, 4);
        System.arraycopy(dstIp, 0, pseudo, 4, 4);
        pseudo[9] = 6;
        writeU16(pseudo, 10, tcpLength);
        System.arraycopy(packet, 20, pseudo, 12, tcpLength);
        writeU16(packet, 36, checksum(pseudo, 0, pseudo.length));
        return packet;
    }

    static byte[] buildUdp(byte[] srcIp, byte[] dstIp, int srcPort, int dstPort,
                           byte[] payload) {
        int length = 8 + (payload == null ? 0 : payload.length);
        byte[] packet = new byte[20 + length];
        packet[0] = 0x45;
        writeU16(packet, 2, packet.length);
        packet[8] = 64;
        packet[9] = 17;
        System.arraycopy(srcIp, 0, packet, 12, 4);
        System.arraycopy(dstIp, 0, packet, 16, 4);
        writeU16(packet, 10, checksum(packet, 0, 20));
        writeU16(packet, 20, srcPort);
        writeU16(packet, 22, dstPort);
        writeU16(packet, 24, length);
        if (payload != null) System.arraycopy(payload, 0, packet, 28, payload.length);
        // IPv4 UDP checksum zero means "not present" and is accepted by clients.
        return packet;
    }

    static int checksum(byte[] bytes, int offset, int length) {
        int sum = 0;
        int end = offset + length;
        for (int i = offset; i + 1 < end; i += 2) {
            sum += ((bytes[i] & 0xFF) << 8) | (bytes[i + 1] & 0xFF);
        }
        if ((length & 1) != 0) sum += (bytes[end - 1] & 0xFF) << 8;
        while ((sum >>> 16) != 0) sum = (sum & 0xFFFF) + (sum >>> 16);
        return (~sum) & 0xFFFF;
    }

    static int u16(byte[] bytes, int offset) {
        return ((bytes[offset] & 0xFF) << 8) | (bytes[offset + 1] & 0xFF);
    }

    static long u32(byte[] bytes, int offset) {
        return ((long) (bytes[offset] & 0xFF) << 24)
                | ((bytes[offset + 1] & 0xFF) << 16)
                | ((bytes[offset + 2] & 0xFF) << 8)
                | (bytes[offset + 3] & 0xFF);
    }

    static void writeU16(byte[] bytes, int offset, int value) {
        bytes[offset] = (byte) (value >>> 8);
        bytes[offset + 1] = (byte) value;
    }

    static void writeU32(byte[] bytes, int offset, long value) {
        bytes[offset] = (byte) (value >>> 24);
        bytes[offset + 1] = (byte) (value >>> 16);
        bytes[offset + 2] = (byte) (value >>> 8);
        bytes[offset + 3] = (byte) value;
    }

    static String dnsQuestionName(byte[] query) {
        if (query == null || query.length < 17) return "";
        StringBuilder out = new StringBuilder();
        int offset = 12;
        while (offset < query.length) {
            int label = query[offset++] & 0xFF;
            if (label == 0) break;
            if ((label & 0xC0) != 0 || offset + label > query.length) return "";
            if (out.length() > 0) out.append('.');
            out.append(new String(query, offset, label, StandardCharsets.US_ASCII));
            offset += label;
        }
        return out.toString();
    }

    static int dnsQuestionEnd(byte[] query) {
        if (query == null || query.length < 17) return -1;
        int offset = 12;
        while (offset < query.length) {
            int label = query[offset++] & 0xFF;
            if (label == 0) return offset + 4 <= query.length ? offset + 4 : -1;
            if ((label & 0xC0) != 0 || offset + label > query.length) return -1;
            offset += label;
        }
        return -1;
    }

    static int dnsQuestionType(byte[] query) {
        int end = dnsQuestionEnd(query);
        return end >= 4 ? u16(query, end - 4) : 0;
    }

    static byte[] buildDnsAResponse(byte[] query, String ip) {
        int end = dnsQuestionEnd(query);
        if (end < 0) throw new IllegalArgumentException("invalid DNS query");
        byte[] answer = new byte[end + 16];
        System.arraycopy(query, 0, answer, 0, end);
        answer[2] = (byte) 0x81;
        answer[3] = (byte) 0x80;
        answer[6] = 0;
        answer[7] = 1;
        answer[end] = (byte) 0xC0;
        answer[end + 1] = 0x0C;
        answer[end + 2] = 0;
        answer[end + 3] = 1;
        answer[end + 4] = 0;
        answer[end + 5] = 1;
        answer[end + 6] = 0;
        answer[end + 7] = 0;
        answer[end + 8] = 0;
        answer[end + 9] = 60;
        answer[end + 10] = 0;
        answer[end + 11] = 4;
        System.arraycopy(ipBytes(ip), 0, answer, end + 12, 4);
        return answer;
    }

    static byte[] buildDnsEmptyResponse(byte[] query) {
        int end = dnsQuestionEnd(query);
        if (end < 0) throw new IllegalArgumentException("invalid DNS query");
        byte[] answer = Arrays.copyOf(query, end);
        answer[2] = (byte) 0x81;
        answer[3] = (byte) 0x80;
        answer[6] = 0;
        answer[7] = 0;
        return answer;
    }
}
