package com.khyos.khy_os_client

import java.security.MessageDigest

/**
 * Pure decisions behind [ClipboardWatcher]. Kept free of Android types so the
 * JVM unit test can pin normalization, digest and echo suppression without a
 * device, and so the rules mirror `normalizeClipboardText` in the PC contract.
 */
object ClipboardWatcherPolicy {
    /** Foreground poll period, mirrors contract LIMITS.CLIPBOARD_POLL_MS. */
    const val POLL_MS = 1000L

    /** Mirrors contract LIMITS.CLIPBOARD_MAX_TEXT. */
    const val MAX_TEXT_CHARS = 16384

    /** LRU depth for remote-applied digests (echo suppression). */
    const val ECHO_CAPACITY = 16

    /**
     * Same normalization on both ends: CRLF/CR become LF, then at most one
     * trailing LF is dropped. Keep in lockstep with device-link.js.
     */
    fun normalizeText(input: String?): String {
        val value = input ?: ""
        val lf = value.replace("\r\n", "\n").replace('\r', '\n')
        return if (lf.endsWith("\n")) lf.dropLast(1) else lf
    }

    fun digestNormalized(normalized: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val bytes = md.digest(normalized.toByteArray(Charsets.UTF_8))
        val hex = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xff
            hex.append("0123456789abcdef"[v ushr 4])
            hex.append("0123456789abcdef"[v and 0x0f])
        }
        return hex.toString()
    }

    fun digestText(input: String?): String = digestNormalized(normalizeText(input))

    fun isWithinLimit(normalized: String): Boolean = normalized.length <= MAX_TEXT_CHARS

    private fun isTextMime(mime: String?): Boolean {
        val value = (mime ?: "").trim().lowercase()
        return value.startsWith("text/")
    }

    /**
     * Clipboard sync supports text and URLs only. A clip with no text or with
     * non-text MIME types is rejected; a missing MIME list is accepted when a
     * text item exists because some OEM clipboard providers omit it.
     */
    fun isTextClip(text: String?, mimeTypes: List<String>?): Boolean {
        if (text == null) return false
        if (mimeTypes == null || mimeTypes.isEmpty()) return true
        return mimeTypes.any { isTextMime(it) }
    }

    /** Stable fingerprint for a non-text clip so the poll does not re-emit it. */
    fun nonTextFingerprint(text: String?, mimeTypes: List<String>?): String {
        val mimes = (mimeTypes ?: emptyList()).sorted().joinToString(",")
        return "nontext:$mimes:${text?.length ?: -1}"
    }

    class EchoLru(private val capacity: Int = ECHO_CAPACITY) {
        private val entries = LinkedHashMap<String, Boolean>()

        @Synchronized
        fun remember(digest: String) {
            if (digest.isEmpty()) return
            entries.remove(digest)
            entries[digest] = true
            while (entries.size > capacity) {
                val oldest = entries.keys.iterator().next()
                entries.remove(oldest)
            }
        }

        @Synchronized
        fun contains(digest: String): Boolean = digest.isNotEmpty() && entries.containsKey(digest)

        @Synchronized
        fun touch(digest: String) {
            if (entries.containsKey(digest)) remember(digest)
        }

        @Synchronized
        fun forget(digest: String) {
            entries.remove(digest)
        }

        @Synchronized
        fun clear() {
            entries.clear()
        }

        @Synchronized
        fun size(): Int = entries.size
    }
}
