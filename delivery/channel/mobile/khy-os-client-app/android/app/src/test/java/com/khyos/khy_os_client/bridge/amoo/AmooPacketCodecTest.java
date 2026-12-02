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
        assertEquals(0, AmooPacketCodec.checksum(packet, 20, 24));
        assertArrayEquals(payload, Arrays.copyOfRange(packet, 40, 44));
    }

    @Test
    public void dnsHijackResponsePreservesQuestionAndReturnsFakeIp() {
        byte[] query = dnsQuery("api.stepos.com");
        assertEquals("api.stepos.com", AmooPacketCodec.dnsQuestionName(query));
        byte[] response = AmooPacketCodec.buildDnsAResponse(query, "10.24.0.2");
        assertEquals(1, response[6] << 8 | response[7] & 0xFF);
        assertEquals(4, response[response.length - 4] & 0xFF);
        assertArrayEquals(AmooPacketCodec.ipBytes("10.24.0.2"),
                Arrays.copyOfRange(response, response.length - 4, response.length));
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

    private static byte[] dnsQuery(String host) {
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
        for (String label : host.split("\\.")) {
            out.write(label.length());
            try {
                out.write(label.getBytes("US-ASCII"));
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
        out.write(0);
        out.write(0);
        out.write(1);
        out.write(0);
        out.write(1);
        return out.toByteArray();
    }
}
