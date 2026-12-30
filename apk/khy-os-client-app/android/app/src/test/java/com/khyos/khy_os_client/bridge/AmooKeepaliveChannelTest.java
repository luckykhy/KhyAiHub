package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

import java.nio.ByteBuffer;
import java.util.Map;

import io.flutter.plugin.common.StandardMessageCodec;
import io.flutter.plugin.common.StandardMethodCodec;

public class AmooKeepaliveChannelTest {
    @Test
    public void statusIsConvertedToFlutterCodecValues() throws Exception {
        JSONObject status = new JSONObject()
                .put("enabled", true)
                .put("state", "HEALTHY")
                .put("listener_healthy", true)
                .put("backend_healthy", true)
                .put("last_probe_at_ms", 1234L)
                .put("consecutive_failures", 0)
                .put("error_code", "")
                .put("optional", JSONObject.NULL);

        Map<String, Object> map = AmooKeepaliveChannel.toFlutterMap(status);
        assertEquals(Boolean.TRUE, map.get("enabled"));
        assertEquals("HEALTHY", map.get("state"));
        assertEquals(Boolean.TRUE, map.get("listener_healthy"));
        assertEquals(Boolean.TRUE, map.get("backend_healthy"));
        assertEquals(Long.valueOf(1234L), map.get("last_probe_at_ms"));
        assertEquals(Integer.valueOf(0), map.get("consecutive_failures"));
        assertTrue(!map.containsKey("optional"));

        ByteBuffer encoded = new StandardMethodCodec(new StandardMessageCodec())
                .encodeSuccessEnvelope(map);
        assertTrue(encoded.position() > 0);
    }
}
