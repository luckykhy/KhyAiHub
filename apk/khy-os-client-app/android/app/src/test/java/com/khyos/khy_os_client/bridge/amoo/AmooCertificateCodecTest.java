package com.khyos.khy_os_client.bridge.amoo;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.security.KeyPair;
import java.security.cert.X509Certificate;
import java.util.Collection;
import java.util.List;

public class AmooCertificateCodecTest {
    @Test
    public void caAndLeafFormAValidChainWithDnsSan() throws Exception {
        long now = System.currentTimeMillis();
        KeyPair ca = AmooCertificateCodec.generateKeyPair();
        X509Certificate caCert = AmooCertificateCodec.createCa(ca, now);
        assertTrue(caCert.getBasicConstraints() >= 0);
        caCert.verify(ca.getPublic());

        X509Certificate leaf = AmooCertificateCodec.issueLeaf(ca.getPrivate(), caCert,
                "Api.StepOS.com", now);
        leaf.verify(ca.getPublic());
        assertEquals(-1, leaf.getBasicConstraints());
        Collection<List<?>> sans = leaf.getSubjectAlternativeNames();
        assertTrue(sans != null && !sans.isEmpty());
        boolean found = false;
        for (List<?> san : sans) {
            if (Integer.valueOf(2).equals(san.get(0))
                    && "api.stepos.com".equals(san.get(1))) found = true;
        }
        assertTrue(String.valueOf(sans), found);
    }

    @Test(expected = Exception.class)
    public void leafSignedByWrongCaFailsVerification() throws Exception {
        long now = System.currentTimeMillis();
        KeyPair ca = AmooCertificateCodec.generateKeyPair();
        X509Certificate caCert = AmooCertificateCodec.createCa(ca, now);
        KeyPair wrong = AmooCertificateCodec.generateKeyPair();
        AmooCertificateCodec.issueLeaf(wrong.getPrivate(), caCert, "api.stepos.com", now);
    }
}
