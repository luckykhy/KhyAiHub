package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;

/**
 * Locks the Android side of the F-01/F-02 enrollment contract to the Node
 * fixture generated with `crypto.sign('sha256', ...)`:
 *
 *   enroll|deviceId|ts|sha256hex(ticket)
 *
 * The same fixture is checked from Dart in `device_link_contract_test.dart`.
 */
public class DeviceIdentityEnrollPayloadTest {
    private JSONObject fixture() throws Exception {
        try (InputStream in = getClass().getResourceAsStream("/device_identity_enroll_fixture.json")) {
            assertNotNull("fixture resource missing", in);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
        }
    }

    @Test
    public void payloadMatchesNodeFixtureAndSignatureVerifies() throws Exception {
        JSONObject f = fixture();
        String ticket = f.getString("ticket");
        String ticketHash = DeviceIdentity.sha256Hex(ticket);
        assertEquals(f.getString("sha256HexTicket"), ticketHash);

        String payload = DeviceIdentity.enrollSigningPayload(
                f.getString("deviceId"), f.getLong("ts"), ticketHash);
        assertEquals(f.getString("payload"), payload);
        assertFalse(payload.contains(ticket));
        assertTrue(payload.startsWith("enroll|" + f.getString("deviceId") + "|" + f.getLong("ts") + "|"));

        byte[] pubDer = Base64.getDecoder().decode(f.getString("publicKeySpkiBase64"));
        PublicKey pub = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(pubDer));

        Signature verifier = Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(pub);
        verifier.update(payload.getBytes(StandardCharsets.UTF_8));
        byte[] sig = Base64.getDecoder().decode(f.getString("signatureBase64"));
        assertTrue("Node-produced signature must verify over the Java-computed payload", verifier.verify(sig));

        // device_id = sha256(spkiDer) first 8 bytes hex; same as DeviceIdentity.computeDeviceId.
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(pubDer);
        StringBuilder sb = new StringBuilder(16);
        for (int i = 0; i < 8; i++) sb.append(String.format("%02x", digest[i] & 0xff));
        assertEquals(f.getString("deviceId"), sb.toString());
        assertEquals(f.getString("deviceId"), DeviceIdentity.computeDeviceId(pub));
    }

    @Test
    public void tamperedPayloadDoesNotVerify() throws Exception {
        JSONObject f = fixture();
        byte[] pubDer = Base64.getDecoder().decode(f.getString("publicKeySpkiBase64"));
        PublicKey pub = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(pubDer));

        Signature verifier = Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(pub);
        verifier.update(("enroll|0000000000000000|" + f.getLong("ts") + "|" + f.getString("sha256HexTicket"))
                .getBytes(StandardCharsets.UTF_8));
        assertFalse(verifier.verify(Base64.getDecoder().decode(f.getString("signatureBase64"))));
    }

    @Test
    public void upperCaseHashNormalizesToTheSamePayload() {
        String hash = DeviceIdentity.sha256Hex("ticket-abc");
        assertEquals(
                DeviceIdentity.enrollSigningPayload("d8e32686bbefd39f", 42L, hash),
                DeviceIdentity.enrollSigningPayload("d8e32686bbefd39f", 42L, hash.toUpperCase()));
        assertEquals(64, hash.length());
    }
}
