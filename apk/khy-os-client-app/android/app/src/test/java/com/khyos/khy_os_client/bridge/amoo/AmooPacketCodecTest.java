package com.khyos.khy_os_client.bridge.amoo;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;

public class AmooPacketCodecTest {
    @Test
    public void tcpChecksumAndSequenceFieldsAreValid() {
        byte[] src = AmooPacketCodec.ipBytes("10.24.0.7");
        byte[] dst = AmooPacketCodec.ipBytes("10.24.0.1");
        byte[] payload = new byte[]{1, 2, 3, 4};
        byte[] packet = AmooPacketCodec.buildTcp(src, dst, 443, 12345,
                0x01020304L, 0x05060708L, AmooPacketCodec.TCP_ACK, payload);
        assertEquals(44, packet.length);
        assertEquals(0x01020304L, AmooPacketCodec.u32(packet, 24));
        assertEquals(0x05060708L, AmooPacketCodec.u32(packet, 28));
        assertEquals(0, AmooPacketCodec.checksum(tcpPseudoHeader(src, dst,
                Arrays.copyOfRange(packet, 20, packet.length)), 0, 12 + packet.length - 20));
        assertArrayEquals(payload, Arrays.copyOfRange(packet, 40, 44));
    }

    @Test
    public void dnsHijackResponsePreservesQuestionAndReturnsFakeIp() {
        byte[] query = dnsQuery("api.stepos.com");
        assertEquals("api.stepos.com", AmooPacketCodec.dnsQuestionName(query));
        assertEquals(1, AmooPacketCodec.dnsQuestionType(query));
        byte[] response = AmooPacketCodec.buildDnsAResponse(query, "10.24.0.2");
        assertEquals(1, response[6] << 8 | response[7] & 0xFF);
        int questionEnd = AmooPacketCodec.dnsQuestionEnd(query);
        assertArrayEquals(Arrays.copyOfRange(query, 12, questionEnd),
                Arrays.copyOfRange(response, 12, questionEnd));
        assertEquals(4, AmooPacketCodec.u16(response, response.length - 6));
        assertArrayEquals(AmooPacketCodec.ipBytes("10.24.0.2"),
                Arrays.copyOfRange(response, response.length - 4, response.length));
    }

    @Test
    public void aaaaQueryGetsEmptyNoErrorResponse() {
        byte[] query = dnsQuery("api.stepos.com", 28);
        byte[] response = AmooPacketCodec.buildDnsEmptyResponse(query);
        assertEquals(0, response[6] << 8 | response[7] & 0xFF);
        assertEquals(0x81, response[2] & 0xFF);
        assertEquals(0x80, response[3] & 0xFF);
        int questionEnd = AmooPacketCodec.dnsQuestionEnd(query);
        assertArrayEquals(Arrays.copyOfRange(query, 12, questionEnd),
                Arrays.copyOfRange(response, 12, questionEnd));
    }

    @Test
    public void fakeIpPoolAndSuffixScopeAreStable() {
        assertEquals(AmooPacketCodec.fakeIpForHost("API.STEPOS.COM"),
                AmooPacketCodec.fakeIpForHost("api.stepos.com"));
        assertTrue(AmooPacketCodec.isFakeIp(AmooPacketCodec.ipBytes("10.24.0.254")));
        assertFalse(AmooPacketCodec.isFakeIp(AmooPacketCodec.ipBytes("10.24.1.2")));
        assertTrue(AmooPacketCodec.isHijackHost("api.stepos.com"));
        assertTrue(AmooPacketCodec.isHijackHost("x.zyql.com"));
        assertFalse(AmooPacketCodec.isHijackHost("stepos.com.evil.test"));
    }

    private static byte[] tcpPseudoHeader(byte[] src, byte[] dst, byte[] tcp) {
        byte[] pseudo = new byte[12 + tcp.length];
        System.arraycopy(src, 0, pseudo, 0, 4);
        System.arraycopy(dst, 0, pseudo, 4, 4);
        pseudo[9] = 6;
        AmooPacketCodec.writeU16(pseudo, 10, tcp.length);
        System.arraycopy(tcp, 0, pseudo, 12, tcp.length);
        return pseudo;
    }

    private static byte[] dnsQuery(String host) {
        return dnsQuery(host, 1);
    }

    private static byte[] dnsQuery(String host, int type) {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        out.write(0x12);
        out.write(0x34);
        out.write(1);
        out.write(0);
        out.write(0);
        out.write(1);
        out.write(0);
        out.write(0);
        out.write(0);
        out.write(0);
        out.write(0);
        out.write(0);
        for (String label : host.split("\\.")) {
            out.write(label.length());
            try {
                out.write(label.getBytes("US-ASCII"));
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
        out.write(0);
        out.write(type >> 8);
        out.write(type & 0xFF);
        out.write(0);
        out.write(1);
        return out.toByteArray();
    }
}
