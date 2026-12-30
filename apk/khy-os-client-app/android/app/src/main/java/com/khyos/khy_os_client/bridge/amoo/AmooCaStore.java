package com.khyos.khy_os_client.bridge.amoo;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.io.ByteArrayInputStream;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.AlgorithmParameterSpec;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;

/**
 * Persistent Amoo MITM CA. The private key never leaves AndroidKeyStore; only the
 * public certificate is persisted in app-private preferences.
 *
 * <p>This is intentionally separate from NetTls: NetTls's CA is process-local by
 * design, while an Amoo CA that changes on every restart is unusable. The cert
 * encoding itself is shared in spirit through {@link AmooCertificateCodec}.
 */
public final class AmooCaStore {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String ALIAS = "khy.amoo.mitm.ca.v1";
    private static final String PREFS = "khy_amoo_mitm_ca";
    private static final String CERT = "ca_der_base64";
    private static final int MAX_CACHED_HOSTS = 64;

    private static volatile AmooCaStore instance;

    private final Context appContext;
    private final SharedPreferences prefs;
    private PrivateKey caPrivate;
    private X509Certificate caCert;
    private final Map<String, SSLContext> perHost = new LinkedHashMap<>();

    private AmooCaStore(Context context) {
        appContext = context.getApplicationContext();
        prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static AmooCaStore get(Context context) {
        AmooCaStore value = instance;
        if (value == null) {
            synchronized (AmooCaStore.class) {
                value = instance;
                if (value == null) {
                    value = new AmooCaStore(context);
                    instance = value;
                }
            }
        }
        return value;
    }

    /** Creates the CA on first use. Existing keys/certs are never silently rotated. */
    public synchronized void ensure() throws Exception {
        if (caPrivate != null && caCert != null) return;
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        keyStore.load(null, null);
        PrivateKey privateKey = (PrivateKey) keyStore.getKey(ALIAS, null);
        String encoded = prefs.getString(CERT, null);
        if (privateKey == null && encoded == null) {
            KeyPairGeneratorFacade generator = new KeyPairGeneratorFacade();
            KeyPair pair = generator.generate();
            X509Certificate cert = AmooCertificateCodec.createCa(pair,
                    System.currentTimeMillis());
            if (!prefs.edit().putString(CERT,
                    Base64.encodeToString(cert.getEncoded(), Base64.NO_WRAP)).commit()) {
                throw new IllegalStateException("无法保存 Amoo MITM CA 证书");
            }
            caPrivate = pair.getPrivate();
            caCert = cert;
            return;
        }
        if (privateKey == null) {
            throw new IllegalStateException("Amoo MITM CA 私钥不存在；请显式重置 CA 后重新安装证书");
        }
        if (encoded == null) {
            throw new IllegalStateException("Amoo MITM CA 证书缺失；请显式重置 CA 后重新安装证书");
        }
        X509Certificate cert = parse(Base64.decode(encoded, Base64.NO_WRAP));
        verifyOwnership(privateKey, cert);
        caPrivate = privateKey;
        caCert = cert;
    }

    public synchronized boolean exists() {
        if (caCert != null) return true;
        return prefs.contains(CERT);
    }

    public synchronized String fingerprint() throws Exception {
        if (!exists()) return "";
        ensure();
        return fingerprint(caCert);
    }

    public synchronized X509Certificate caCert() throws Exception {
        ensure();
        return caCert;
    }

    public synchronized byte[] caCertDer() throws Exception {
        ensure();
        return caCert.getEncoded();
    }

    public synchronized String caCertPem() throws Exception {
        String body = Base64.encodeToString(caCertDer(), Base64.NO_WRAP);
        return "-----BEGIN CERTIFICATE-----\n" + body + "\n-----END CERTIFICATE-----\n";
    }

    public synchronized SSLContext serverContext(String host) throws Exception {
        ensure();
        String normalized = host == null ? "" : host.trim().toLowerCase(Locale.US);
        while (normalized.endsWith(".")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        if (normalized.isEmpty()) throw new IllegalArgumentException("TLS 主机名为空");
        SSLContext cached = perHost.get(normalized);
        if (cached != null) return cached;
        KeyPair leafPair = AmooCertificateCodec.generateKeyPair();
        X509Certificate leaf = issueLeafWithKey(normalized, leafPair);
        KeyStore keyStore = KeyStore.getInstance("PKCS12");
        keyStore.load(null, null);
        keyStore.setKeyEntry("leaf", leafPair.getPrivate(), new char[0],
                new java.security.cert.Certificate[]{leaf});
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(
                KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(keyStore, new char[0]);
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(kmf.getKeyManagers(), null, null);
        perHost.put(normalized, context);
        while (perHost.size() > MAX_CACHED_HOSTS) {
            String oldest = perHost.keySet().iterator().next();
            perHost.remove(oldest);
        }
        return context;
    }

    private X509Certificate issueLeafWithKey(String host, KeyPair leafPair) throws Exception {
        // AmooCertificateCodec.issueLeaf intentionally owns key generation for its
        // pure-JVM tests. This package-private overload is filled in below by the
        // codec's key-aware signer.
        return AmooCertificateCodec.issueLeaf(caPrivate, caCert, leafPair, host,
                System.currentTimeMillis());
    }

    /** Explicit destructive action; never called by start/status/export. */
    public synchronized void reset() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        keyStore.load(null, null);
        keyStore.deleteEntry(ALIAS);
        prefs.edit().remove(CERT).commit();
        caPrivate = null;
        caCert = null;
        perHost.clear();
    }

    private static X509Certificate parse(byte[] der) throws Exception {
        return (X509Certificate) CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(der));
    }

    private static void verifyOwnership(PrivateKey privateKey, X509Certificate cert)
            throws Exception {
        byte[] challenge = new byte[32];
        new java.security.SecureRandom().nextBytes(challenge);
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(privateKey);
        signer.update(challenge);
        byte[] signature = signer.sign();
        signer.initVerify(cert.getPublicKey());
        signer.update(challenge);
        if (!signer.verify(signature)) {
            throw new IllegalStateException("Amoo MITM CA 私钥与证书不匹配");
        }
    }

    private static String fingerprint(X509Certificate cert) throws Exception {
        byte[] digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(cert.getEncoded());
        StringBuilder out = new StringBuilder();
        for (byte b : digest) {
            out.append(String.format(Locale.US, "%02X", b & 0xFF));
        }
        return out.toString();
    }

    private static final class KeyPairGeneratorFacade {
        KeyPair generate() throws Exception {
            KeyPairGenerator generator = KeyPairGenerator.getInstance(
                    KeyProperties.KEY_ALGORITHM_EC, KEYSTORE);
            AlgorithmParameterSpec spec = new KeyGenParameterSpec.Builder(
                    ALIAS,
                    KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                    .setKeySize(256)
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .setAlgorithmParameterSpec(new java.security.spec.ECGenParameterSpec(
                            "secp256r1"))
                    .setUserAuthenticationRequired(false)
                    .build();
            generator.initialize(spec, new java.security.SecureRandom());
            KeyPair pair = generator.generateKeyPair();
            return new KeyPair(pair.getPublic(), pair.getPrivate());
        }
    }
}
