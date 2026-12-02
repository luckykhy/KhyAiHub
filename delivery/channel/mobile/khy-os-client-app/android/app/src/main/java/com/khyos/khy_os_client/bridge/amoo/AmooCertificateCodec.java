package com.khyos.khy_os_client.bridge.amoo;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Minimal X.509 encoder for Amoo's on-device MITM CA.
 *
 * <p>The DER shape and P-256/SHA256withECDSA choices deliberately mirror
 * {@code NetTls}. NetTls keeps its CA only in memory because it is a debug tool;
 * Amoo needs the same certificate primitives but a stable, Keystore-backed CA.
 * Keeping the codec pure lets the certificate chain be tested on a plain JVM.
 */
final class AmooCertificateCodec {
    private static final String SIG_ALG = "SHA256withECDSA";
    private static final String CURVE = "secp256r1";
    private static final String OID_ECDSA_SHA256 = "1.2.840.10045.4.3.2";
    private static final String OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1";
    private static final String OID_PRIME256V1 = "1.2.840.10045.3.1.7";
    private static final String OID_CN = "2.5.4.3";
    private static final String OID_BASIC_CONSTRAINTS = "2.5.29.19";
    private static final String OID_SUBJECT_ALT_NAME = "2.5.29.17";
    private static final long CA_VALIDITY_MS = 3650L * 24L * 3600L * 1000L;
    private static final long LEAF_VALIDITY_MS = 7L * 24L * 3600L * 1000L;
    private static final String CA_NAME = "Khy Amoo MITM CA";

    private AmooCertificateCodec() {
    }

    static KeyPair generateKeyPair() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec(CURVE), new SecureRandom());
        return generator.generateKeyPair();
    }

    static X509Certificate createCa(KeyPair ca, long now) throws Exception {
        byte[] der = sign(ca, true, ca, CA_NAME, null, now, now + CA_VALIDITY_MS);
        X509Certificate cert = parse(der);
        cert.verify(ca.getPublic());
        return cert;
    }

    static X509Certificate issueLeaf(PrivateKey caPrivate, X509Certificate caCert,
                                     String host, long now) throws Exception {
        return issueLeaf(caPrivate, caCert, generateKeyPair(), host, now);
    }

    static X509Certificate issueLeaf(PrivateKey caPrivate, X509Certificate caCert,
                                     KeyPair leaf, String host, long now) throws Exception {
        byte[] der = sign(new KeyPair(leaf.getPublic(), caPrivate), false, leaf,
                normalizeHost(host), normalizeHost(host), now - 3600_000L,
                now + LEAF_VALIDITY_MS, caCert.getPublicKey());
        X509Certificate cert = parse(der);
        cert.verify(caCert.getPublicKey());
        return cert;
    }

    private static byte[] sign(KeyPair signer, boolean isCa, KeyPair subject,
                               String cn, String san, long notBefore, long notAfter)
            throws Exception {
        return sign(signer, isCa, subject, cn, san, notBefore, notAfter,
                isCa ? subject.getPublic() : signer.getPublic());
    }

    private static byte[] sign(KeyPair signer, boolean isCa, KeyPair subject,
                               String cn, String san, long notBefore, long notAfter,
                               PublicKey expectedSignerPublic) throws Exception {
        byte[] tbs = tbs(isCa, subject.getPublic().getEncoded(), cn, san,
                notBefore, notAfter, expectedSignerPublic);
        Signature signature = Signature.getInstance(SIG_ALG);
        signature.initSign(isCa ? subject.getPrivate() : signer.getPrivate(),
                new SecureRandom());
        signature.update(tbs);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(tbs);
        out.write(seq(oid(OID_ECDSA_SHA256), nil()));
        out.write(bitString(signature.sign()));
        return tlv(0x30, out.toByteArray());
    }

    private static byte[] tbs(boolean isCa, byte[] spki, String cn, String san,
                              long notBefore, long notAfter,
                              PublicKey signerPublic) throws Exception {
        ByteArrayOutputStream content = new ByteArrayOutputStream();
        content.write(tlv(0xA0, integer(BigInteger.valueOf(2))));
        content.write(integer(randomSerial()));
        content.write(seq(oid(OID_ECDSA_SHA256), nil()));
        content.write(isCa ? name(cn) : name(CA_NAME));
        content.write(seq(utcTime(notBefore), utcTime(notAfter)));
        content.write(name(cn));
        content.write(seq(seq(oid(OID_EC_PUBLIC_KEY), oid(OID_PRIME256V1)),
                bitString(rawEcPoint(spki))));
        ByteArrayOutputStream extensions = new ByteArrayOutputStream();
        if (isCa) {
            extensions.write(tlv(0x30, seq(oid(OID_BASIC_CONSTRAINTS),
                    tlv(0x04, seq(tlv(0x01, new byte[]{(byte) 0xFF}))))));
        } else {
            extensions.write(tlv(0x30, seq(oid(OID_BASIC_CONSTRAINTS),
                    tlv(0x04, seq()))));
            if (san != null && !san.isEmpty()) {
                extensions.write(tlv(0x30, seq(oid(OID_SUBJECT_ALT_NAME),
                        tlv(0x04, seq(tlv(0x82, san.getBytes(StandardCharsets.US_ASCII)))))));
            }
        }
        content.write(tlv(0xA3, extensions.toByteArray()));
        return tlv(0x30, content.toByteArray());
    }

    private static String normalizeHost(String host) {
        String value = host == null ? "" : host.trim().toLowerCase(Locale.US);
        while (value.endsWith(".")) value = value.substring(0, value.length() - 1);
        if (value.length() > 253) throw new IllegalArgumentException("host too long");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (!(Character.isLetterOrDigit(c) || c == '-' || c == '.' || c == '_')) {
                throw new IllegalArgumentException("invalid host");
            }
        }
        return value;
    }

    private static X509Certificate parse(byte[] der) throws Exception {
        return (X509Certificate) CertificateFactory.getInstance("X.509")
                .generateCertificate(new java.io.ByteArrayInputStream(der));
    }

    private static BigInteger randomSerial() {
        byte[] bytes = new byte[12];
        new SecureRandom().nextBytes(bytes);
        bytes[0] &= 0x3F;
        return new BigInteger(1, bytes);
    }

    private static byte[] rawEcPoint(byte[] spki) {
        int i = 0;
        if (spki[i++] != 0x30) throw new IllegalStateException("SPKI outer tag");
        i = skipLen(spki, i);
        i = skipTlv(spki, i);
        if (spki[i++] != 0x03) throw new IllegalStateException("SPKI bitstring tag");
        i = skipLen(spki, i);
        if (spki[i++] != 0x00) throw new IllegalStateException("SPKI unused bits");
        byte[] point = new byte[spki.length - i];
        System.arraycopy(spki, i, point, 0, point.length);
        return point;
    }

    private static int skipLen(byte[] bytes, int i) {
        int n = bytes[i++] & 0xFF;
        return n < 0x80 ? i : i + (n & 0x7F);
    }

    private static int skipTlv(byte[] bytes, int i) {
        i++;
        int n = bytes[i++] & 0xFF;
        int content = n < 0x80 ? n : readLongLen(bytes, i, n & 0x7F);
        i += n < 0x80 ? 0 : (n & 0x7F);
        return i + content;
    }

    private static int readLongLen(byte[] bytes, int i, int count) {
        int value = 0;
        for (int k = 0; k < count; k++) value = (value << 8) | (bytes[i + k] & 0xFF);
        return value;
    }

    private static byte[] name(String cn) throws Exception {
        return seq(set(seq(oid(OID_CN), utf8(cn))));
    }

    private static byte[] utcTime(long ms) throws Exception {
        SimpleDateFormat format = new SimpleDateFormat("yyMMddHHmmss", Locale.US);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return tlv(0x17, (format.format(new Date(ms)) + "Z")
                .getBytes(StandardCharsets.US_ASCII));
    }

    private static byte[] tlv(int tag, byte[] content) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(tag);
        int length = content.length;
        if (length < 128) {
            out.write(length);
        } else if (length < 256) {
            out.write(0x81);
            out.write(length);
        } else if (length < 65536) {
            out.write(0x82);
            out.write((length >> 8) & 0xFF);
            out.write(length & 0xFF);
        } else {
            out.write(0x83);
            out.write((length >> 16) & 0xFF);
            out.write((length >> 8) & 0xFF);
            out.write(length & 0xFF);
        }
        out.write(content);
        return out.toByteArray();
    }

    private static byte[] seq(byte[]... items) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] item : items) out.write(item);
        return tlv(0x30, out.toByteArray());
    }

    private static byte[] set(byte[]... items) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] item : items) out.write(item);
        return tlv(0x31, out.toByteArray());
    }

    private static byte[] integer(BigInteger value) throws Exception {
        return tlv(0x02, value.toByteArray());
    }

    private static byte[] nil() {
        return new byte[]{0x05, 0x00};
    }

    private static byte[] oid(String dotted) throws Exception {
        String[] parts = dotted.split("\\.");
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(Integer.parseInt(parts[0]) * 40 + Integer.parseInt(parts[1]));
        for (int i = 2; i < parts.length; i++) {
            int value = Integer.parseInt(parts[i]);
            if (value < 128) {
                out.write(value);
                continue;
            }
            ByteArrayOutputStream tmp = new ByteArrayOutputStream();
            tmp.write(value & 0x7F);
            value >>= 7;
            while (value > 0) {
                tmp.write((value & 0x7F) | 0x80);
                value >>= 7;
            }
            byte[] bytes = tmp.toByteArray();
            for (int j = bytes.length - 1; j >= 0; j--) out.write(bytes[j]);
        }
        return tlv(0x06, out.toByteArray());
    }

    private static byte[] utf8(String value) throws Exception {
        return tlv(0x0C, value.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] bitString(byte[] content) throws Exception {
        byte[] withUnused = new byte[content.length + 1];
        withUnused[0] = 0;
        System.arraycopy(content, 0, withUnused, 1, content.length);
        return tlv(0x03, withUnused);
    }
}
