package com.khyos.khy_os_client

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM pins for the pure clipboard policy shared by the native watcher and the
 * Dart engine: normalization vectors (same fixture as the Flutter test), digest,
 * length cap, non-text classification and the LRU16 echo window.
 */
class ClipboardWatcherPolicyTest {

    private fun fixture(): JSONObject {
        val stream = javaClass.classLoader!!.getResourceAsStream("clipboard_normalize_vectors.json")
            ?: error("clipboard_normalize_vectors.json fixture is missing from test resources")
        return JSONObject(stream.readBytes().toString(Charsets.UTF_8))
    }

    @Test
    fun normalizeAndDigestMatchSharedVectors() {
        val vectors = fixture().getJSONArray("vectors")
        assertTrue("fixture must carry normalization vectors", vectors.length() >= 6)
        for (i in 0 until vectors.length()) {
            val row = vectors.getJSONObject(i)
            val input = row.getString("input")
            val normalized = row.getString("normalized")
            val digest = row.getString("digest")
            assertEquals("normalize ${row.optString("name")}", normalized, ClipboardWatcherPolicy.normalizeText(input))
            assertEquals("digest ${row.optString("name")}", digest, ClipboardWatcherPolicy.digestText(input))
            assertEquals(
                "normalized digest ${row.optString("name")}",
                digest,
                ClipboardWatcherPolicy.digestNormalized(normalized)
            )
        }
    }

    @Test
    fun limitsMirrorTheContractFixture() {
        val limits = fixture().getJSONObject("limits")
        assertEquals(limits.getInt("maxChars"), ClipboardWatcherPolicy.MAX_TEXT_CHARS)
        assertEquals(limits.getLong("pollMs"), ClipboardWatcherPolicy.POLL_MS)
        assertEquals(limits.getInt("echoCapacity"), ClipboardWatcherPolicy.ECHO_CAPACITY)
        assertTrue(ClipboardWatcherPolicy.isWithinLimit("a".repeat(16384)))
        assertFalse(ClipboardWatcherPolicy.isWithinLimit("a".repeat(16385)))
    }

    @Test
    fun onlyTextAndUrlClipsAreAccepted() {
        assertTrue(ClipboardWatcherPolicy.isTextClip("hello", listOf("text/plain")))
        assertTrue(ClipboardWatcherPolicy.isTextClip("https://example.com/a?b=c", listOf("text/plain")))
        assertTrue(ClipboardWatcherPolicy.isTextClip("https://example.com", listOf("text/uri-list")))
        assertTrue("some OEM providers omit MIME types", ClipboardWatcherPolicy.isTextClip("hello", emptyList()))
        assertFalse("image clip without text", ClipboardWatcherPolicy.isTextClip(null, listOf("image/png")))
        assertFalse("image MIME must be rejected even with stray text", ClipboardWatcherPolicy.isTextClip("not-text", listOf("image/png")))
        assertFalse("binary MIME must be rejected", ClipboardWatcherPolicy.isTextClip("x", listOf("application/octet-stream")))
    }

    @Test
    fun nonTextFingerprintChangesWhenTheNonTextClipChanges() {
        val a = ClipboardWatcherPolicy.nonTextFingerprint(null, listOf("image/png"))
        val b = ClipboardWatcherPolicy.nonTextFingerprint(null, listOf("image/jpeg"))
        assertTrue(a != b)
        assertEquals("nontext:image/png:-1", a)
    }

    @Test
    fun echoLruKeepsTheNewestSixteenDigests() {
        val lru = ClipboardWatcherPolicy.EchoLru()
        for (i in 0 until 16) lru.remember("digest-$i")
        assertEquals(16, lru.size())
        assertTrue(lru.contains("digest-0"))
        assertTrue(lru.contains("digest-15"))

        // Touching keeps an entry hot so the next insert evicts the real oldest.
        lru.touch("digest-0")
        lru.remember("digest-16")
        assertEquals(16, lru.size())
        assertTrue("touched digest survives", lru.contains("digest-0"))
        assertFalse("oldest untouched digest is evicted", lru.contains("digest-1"))
        assertTrue(lru.contains("digest-16"))
        lru.forget("digest-16")
        assertFalse(lru.contains("digest-16"))
        lru.clear()
        assertEquals(0, lru.size())
    }

    @Test
    fun normalizationIsIdempotentAndDoesNotLoop() {
        val once = ClipboardWatcherPolicy.normalizeText("a\r\nb\r\n")
        assertEquals("a\nb", once)
        assertEquals(once, ClipboardWatcherPolicy.normalizeText(once))
        assertEquals(
            ClipboardWatcherPolicy.digestText("a\r\nb\r\n"),
            ClipboardWatcherPolicy.digestText("a\nb")
        )
    }
}
