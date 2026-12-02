package com.khyos.khy_os_client.bridge.amoo;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Locale;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Per-install Amoo credentials.
 *
 * <p>The random bearer tokens are encrypted with an app-private Android Keystore
 * AES key before being written to SharedPreferences. Plaintext exists only in
 * process memory and is never logged or returned by diagnostics.</p>
 */
public final class AmooAuthStore {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "khyos.amoo.auth.v1";
    private static final String PREFS = "khyos_amoo_auth_v1";
    private static final String PREF_LOCAL = "local_token_v1";
    private static final String PREF_RELAY = "relay_token_v1";
    private static final String PREF_CLOUD = "cloud_token_v1";
    private static final String LOCAL_AAD = "khyos.amoo.local-token.v1";
    private static final String RELAY_AAD = "khyos.amoo.relay-token.v1";
    private static final String CLOUD_AAD = "khyos.amoo.cloud-token.v1";
    private static final String LOCAL_PREFIX = "sk-amoo-local-";
    private static final String RELAY_PREFIX = "sk-amoo-relay-";
    private static final int TOKEN_BYTES = 32;
    private static final int GCM_IV_BYTES = 12;
    private static final int GCM_TAG_BITS = 128;
    private static final int FINGERPRINT_HEX_CHARS = 32;

    private static final Object LOCK = new Object();
    private static AmooAuthStore instance;

    private final SharedPreferences prefs;
    private String cachedLocalToken;
    private String cachedRelayToken;
    private String cachedCloudToken;
    private String cachedCloudHost;

    private AmooAuthStore(Context context) {
        prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static AmooAuthStore get(Context context) {
        synchronized (LOCK) {
            if (instance == null) {
                instance = new AmooAuthStore(context);
            }
            return instance;
        }
    }

    /** Local OpenAI-compatible bearer used by the in-process Amoo facade. */
    public String localToken() {
        synchronized (LOCK) {
            if (cachedLocalToken != null) return cachedLocalToken;
            String token = readToken(PREF_LOCAL, LOCAL_AAD);
            if (token == null) {
                token = createToken(LOCAL_PREFIX);
                writeToken(PREF_LOCAL, LOCAL_AAD, token);
            }
            cachedLocalToken = token;
            return token;
        }
    }

    /** Bearer reserved for the authenticated local relay/MITM boundary. */
    public String relayToken() {
        synchronized (LOCK) {
            if (cachedRelayToken != null) return cachedRelayToken;
            String token = readToken(PREF_RELAY, RELAY_AAD);
            if (token == null) {
                token = createToken(RELAY_PREFIX);
                writeToken(PREF_RELAY, RELAY_AAD, token);
            }
            cachedRelayToken = token;
            return token;
        }
    }

    /** Captures an on-device observed cloud bearer with its exact source host. */
    public void captureCloudToken(String token, String host) {
        synchronized (LOCK) {
            String value = token == null ? "" : token.trim();
            String source = host == null ? "" : host.trim();
            if (value.isEmpty() || source.isEmpty()
                    || value.indexOf('\n') >= 0 || value.indexOf('\r') >= 0
                    || source.indexOf('\n') >= 0 || source.indexOf('\r') >= 0) {
                throw new IllegalArgumentException("invalid_cloud_credential");
            }
            writeSecret(PREF_CLOUD, CLOUD_AAD, source + "\n" + value);
            cachedCloudHost = source;
            cachedCloudToken = value;
        }
    }

    /** Returns the captured cloud bearer, or null when none is stored. */
    public String cloudToken() {
        synchronized (LOCK) {
            if (cachedCloudToken != null) return cachedCloudToken;
            loadCloudToken();
            return cachedCloudToken;
        }
    }

    /** Returns the host associated with [cloudToken], or null. */
    public String cloudTokenHost() {
        synchronized (LOCK) {
            if (cachedCloudToken == null) loadCloudToken();
            return cachedCloudHost;
        }
    }

    public void clearCloudToken() {
        synchronized (LOCK) {
            prefs.edit().remove(PREF_CLOUD).apply();
            cachedCloudToken = null;
            cachedCloudHost = null;
        }
    }

    private void loadCloudToken() {
        String record = readSecret(PREF_CLOUD, CLOUD_AAD);
        if (record == null) {
            cachedCloudToken = null;
            cachedCloudHost = null;
            return;
        }
        int split = record.indexOf('\n');
        if (split <= 0 || split >= record.length() - 1) {
            prefs.edit().remove(PREF_CLOUD).apply();
            cachedCloudToken = null;
            cachedCloudHost = null;
            return;
        }
        cachedCloudHost = record.substring(0, split);
        cachedCloudToken = record.substring(split + 1);
    }

    public boolean validateLocalToken(String candidate) {
        return constantTimeEquals(localToken(), stripBearer(candidate));
    }

    public boolean validateRelayToken(String candidate) {
        return constantTimeEquals(relayToken(), stripBearer(candidate));
    }

    public String rotateLocalToken() {
        synchronized (LOCK) {
            String token = createToken(LOCAL_PREFIX);
            writeToken(PREF_LOCAL, LOCAL_AAD, token);
            cachedLocalToken = token;
            return token;
        }
    }

    public String rotateRelayToken() {
        synchronized (LOCK) {
            String token = createToken(RELAY_PREFIX);
            writeToken(PREF_RELAY, RELAY_AAD, token);
            cachedRelayToken = token;
            return token;
        }
    }

    /** Non-secret stable identifier safe to put in diagnostics. */
    public String localTokenFingerprint() {
        return fingerprint(localToken());
    }

    private String readToken(String prefKey, String aad) {
        String token = readSecret(prefKey, aad);
        if (token == null) return null;
        if (!token.startsWith(LOCAL_PREFIX) && !token.startsWith(RELAY_PREFIX)) {
            prefs.edit().remove(prefKey).apply();
            return null;
        }
        return token;
    }

    private String readSecret(String prefKey, String aad) {
        String encoded = prefs.getString(prefKey, null);
        if (encoded == null || encoded.isEmpty()) return null;
        try {
            byte[] blob = Base64.decode(encoded, Base64.NO_WRAP);
            if (blob.length <= GCM_IV_BYTES) throw new GeneralSecurityException("short_token_blob");
            byte[] iv = new byte[GCM_IV_BYTES];
            System.arraycopy(blob, 0, iv, 0, iv.length);
            byte[] ciphertext = new byte[blob.length - iv.length];
            System.arraycopy(blob, iv.length, ciphertext, 0, ciphertext.length);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), new GCMParameterSpec(GCM_TAG_BITS, iv));
            cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
            byte[] plaintext = cipher.doFinal(ciphertext);
            return new String(plaintext, StandardCharsets.UTF_8);
        } catch (GeneralSecurityException | RuntimeException error) {
            // A restored preference blob without its Keystore key, or a corrupted
            // blob, cannot be recovered. Rotate rather than leaving the provider
            // permanently unusable. The old token is already invalid anyway.
            prefs.edit().remove(prefKey).apply();
            return null;
        }
    }

    private void writeToken(String prefKey, String aad, String token) {
        writeSecret(prefKey, aad, token);
    }

    private void writeSecret(String prefKey, String aad, String secret) {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
            byte[] ciphertext = cipher.doFinal(secret.getBytes(StandardCharsets.UTF_8));
            byte[] iv = cipher.getIV();
            if (iv == null || iv.length != GCM_IV_BYTES) {
                throw new GeneralSecurityException("unexpected_gcm_iv");
            }
            byte[] blob = new byte[iv.length + ciphertext.length];
            System.arraycopy(iv, 0, blob, 0, iv.length);
            System.arraycopy(ciphertext, 0, blob, iv.length, ciphertext.length);
            String encoded = Base64.encodeToString(blob, Base64.NO_WRAP);
            if (!prefs.edit().putString(prefKey, encoded).commit()) {
                throw new GeneralSecurityException("token_persist_failed");
            }
        } catch (GeneralSecurityException | RuntimeException error) {
            throw new IllegalStateException("amoo_auth_unavailable", error);
        }
    }

    private static SecretKey getOrCreateKey() throws GeneralSecurityException {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        try {
            keyStore.load(null);
        } catch (IOException error) {
            throw new GeneralSecurityException("keystore_load_failed", error);
        }
        Key key = keyStore.getKey(KEY_ALIAS, null);
        if (key instanceof SecretKey) return (SecretKey) key;

        KeyGenerator generator = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    private static String createToken(String prefix) {
        byte[] random = new byte[TOKEN_BYTES];
        new SecureRandom().nextBytes(random);
        return prefix + Base64.encodeToString(
                random, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    static String stripBearer(String candidate) {
        if (candidate == null) return "";
        String value = candidate.trim();
        if (value.length() >= 7 && value.regionMatches(true, 0, "Bearer ", 0, 7)) {
            return value.substring(7);
        }
        return value;
    }

    static boolean constantTimeEquals(String expected, String actual) {
        if (expected == null || actual == null) return false;
        byte[] left = expected.getBytes(StandardCharsets.UTF_8);
        byte[] right = actual.getBytes(StandardCharsets.UTF_8);
        return MessageDigest.isEqual(left, right);
    }

    static String fingerprint(String token) {
        if (token == null || token.isEmpty()) return "";
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(token.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder(FINGERPRINT_HEX_CHARS);
            for (int i = 0; i < FINGERPRINT_HEX_CHARS / 2; i++) {
                out.append(String.format(Locale.US, "%02x", digest[i] & 0xff));
            }
            return out.toString();
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException("sha256_unavailable", error);
        }
    }
}
