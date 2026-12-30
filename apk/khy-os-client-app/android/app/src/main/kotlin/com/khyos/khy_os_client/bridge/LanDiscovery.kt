package com.khyos.khy_os_client.bridge

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.nio.charset.StandardCharsets
import java.util.Locale

/**
 * LAN discovery listener for F-02: the phone side of the UDP 8794 broadcast.
 *
 * <p>WHY a native listener instead of Dart: receiving LAN broadcast on many
 * Android ROMs requires a held [WifiManager.MulticastLock], and the socket
 * must be bound before the first packet arrives. The Dart UI owns the policy
 * (which device the user picked) and parses announcements again through
 * `PairingPayloadParser`; this object only keeps the socket alive, drops
 * announcements that violate the security rules, dedupes and expires them by
 * TTL, and publishes the result on the shared `link_events` event channel.
 *
 * <p>Discovery is address-only: an announcement must never contain a token or
 * an enrollment ticket. Pairing still requires scanning the one-time ticket
 * (or the legacy manual/ADB flow) and pinning the certificate fingerprint.
 *
 * <p>The port mirrors `constants/serviceDefaults.js` DISCOVERY_PORT = 8794 —
 * fixed, no env switch.
 */
object LanDiscovery {
    private const val TAG = "LanDiscovery"

    /** Shared native → Dart event channel (`discoveryUpdate`, ...). */
    const val EVENT_CHANNEL = "com.khyos.khy_os_client/link_events"

    /** Mirrors serviceDefaults.DISCOVERY_PORT (fixed, no env). */
    const val DISCOVERY_PORT = 8794

    /** Mirrors contract LIMITS.DISCOVERY_PROTOCOL. */
    const val DISCOVERY_PROTOCOL = 1

    /** Mirrors contract LIMITS.DISCOVERY_TTL_MS. */
    const val TTL_MS = 6000L

    /** Mirrors contract LIMITS.DISCOVERY_INTERVAL_MS. */
    const val INTERVAL_MS = 1000L

    private const val MIN_TTL_MS = 1000L
    private const val MAX_TTL_MS = 60_000L
    private const val MAX_PACKET_BYTES = 16 * 1024
    private const val MAX_RAW_CHARS = 8 * 1024
    private const val MAX_DEVICES = 32

    private val HEX64 = Regex("^[0-9a-f]{64}$")
    private val INET4 = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")
    private val DEVICE_ID = Regex("^[A-Za-z0-9._:\\-]{1,128}$")

    private val SENSITIVE_KEYS = setOf(
        "token",
        "authtoken",
        "access_token",
        "refresh_token",
        "bearer",
        "enrollticket",
        "enroll_ticket",
        "ticket",
    )

    private val API_URL_KEYS = listOf("apiBaseUrl", "apiUrl", "backend", "api", "url")
    private val LINK_URL_KEYS = listOf(
        "deviceLinkUrl",
        "device_link_url",
        "wssUrl",
        "wss_url",
        "linkUrl",
        "link_url",
        "linkEndpoint",
        "link_endpoint",
        "deviceLinkEndpoint",
        "endpoint",
    )
    private val FINGERPRINT_KEYS = listOf(
        "certFingerprint",
        "cert_fingerprint",
        "certificateFingerprint",
        "fingerprint",
        "certPin",
        "cert_pin",
        "pin",
    )
    private val PUBLIC_KEY_KEYS = listOf(
        "publicKey",
        "public_key",
        "publicKeySpki",
        "public_key_spki",
        "spki",
    )
    private val DEVICE_ID_KEYS = listOf("deviceId", "device_id", "executorDeviceId")

    private data class Entry(
        val key: String,
        val raw: String,
        val deviceId: String,
        val lastSeenMs: Long,
    )

    private val lock = Any()
    private val entries = LinkedHashMap<String, Entry>()
    private val eventChannels = mutableListOf<EventChannel>()
    private val main = Handler(Looper.getMainLooper())

    @Volatile
    private var running = false
    private var socket: DatagramSocket? = null
    private var worker: Thread? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var sink: EventChannel.EventSink? = null
    private var ttlMs: Long = TTL_MS
    private var certPin: String = ""

    private fun normalizeFingerprint(raw: String?): String =
        (raw ?: "").replace(":", "").replace(Regex("\\s+"), "").lowercase(Locale.US)

    /** Register the shared event channel on one Flutter engine's messenger. */
    @JvmStatic
    fun attachEvents(messenger: BinaryMessenger) {
        LinkEvents.register(messenger, Runnable { pushCurrent() })
    }

    /**
     * Start listening. Idempotent: a second call returns the current snapshot.
     * Fails soft with `{ok:false,code,message}` when the socket cannot bind.
     */
    @JvmStatic
    fun start(context: Context, port: Int, pin: String, ttl: Long): Map<String, Any?> {
        val safePort = if (port in 1..65535) port else DISCOVERY_PORT
        val safeTtl = if (ttl in MIN_TTL_MS..MAX_TTL_MS) ttl else TTL_MS
        val app = context.applicationContext
        val result = synchronized(lock) { startLocked(app, safePort, pin, safeTtl) }
        if (result["alreadyRunning"] != true && result["ok"] == true) {
            emitSnapshot(emptyList(), System.currentTimeMillis())
        }
        return result
    }

    private fun startLocked(app: Context, safePort: Int, pin: String, safeTtl: Long): Map<String, Any?> {
        if (running && socket != null) {
            val now = System.currentTimeMillis()
            pruneLocked(now)
            return mapOf(
                "ok" to true,
                "alreadyRunning" to true,
                "running" to true,
                "port" to safePort,
                "devices" to snapshotDevicesLocked(now),
            )
        }
        certPin = normalizeFingerprint(pin)
        ttlMs = safeTtl
        val opened = try {
            DatagramSocket(null).apply {
                reuseAddress = true
                broadcast = true
                soTimeout = 400
                bind(InetSocketAddress(safePort))
            }
        } catch (t: Throwable) {
            return mapOf(
                "ok" to false,
                "code" to "bind_failed",
                "message" to "局域网发现端口 $safePort 绑定失败：${t.message ?: t.javaClass.simpleName}；可改用扫码或手输地址",
            )
        }
        entries.clear()
        socket = opened
        running = true
        acquireMulticastLock(app)
        val loop = Thread({ receiveLoop(opened) }, "khy-lan-discovery")
        loop.isDaemon = true
        worker = loop
        loop.start()
        return mapOf(
            "ok" to true,
            "alreadyRunning" to false,
            "running" to true,
            "port" to safePort,
            "devices" to emptyList<Map<String, Any?>>(),
        )
    }

    /** Stop listening, release the multicast lock and clear discovered entries. */
    @JvmStatic
    fun stop(): Map<String, Any?> {
        var s: DatagramSocket? = null
        var w: Thread? = null
        var ml: WifiManager.MulticastLock? = null
        val active = synchronized(lock) {
            if (!running && socket == null && entries.isEmpty()) {
                false
            } else {
                running = false
                s = socket
                socket = null
                w = worker
                worker = null
                ml = multicastLock
                multicastLock = null
                entries.clear()
                true
            }
        }
        if (!active) {
            return mapOf("ok" to true, "running" to false, "devices" to emptyList<Map<String, Any?>>())
        }
        try {
            s?.close()
        } catch (_: Throwable) {
        }
        val loopThread = w
        try {
            if (loopThread != null && loopThread !== Thread.currentThread()) loopThread.join(400)
        } catch (_: Throwable) {
        }
        try {
            ml?.release()
        } catch (_: Throwable) {
        }
        emitSnapshot(emptyList(), System.currentTimeMillis())
        return mapOf("ok" to true, "running" to false, "devices" to emptyList<Map<String, Any?>>())
    }

    private fun acquireMulticastLock(app: Context) {
        try {
            val wifi = app.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val ml = wifi?.createMulticastLock("khy:lan-discovery")
            if (ml != null) {
                ml.setReferenceCounted(false)
                ml.acquire()
                multicastLock = ml
            }
        } catch (t: Throwable) {
            // Missing permission must not kill the listener; some devices still
            // receive broadcasts without the lock.
            Log.w(TAG, "MulticastLock 获取失败（继续监听）: ${t.message ?: t.javaClass.simpleName}")
        }
    }

    private fun receiveLoop(s: DatagramSocket) {
        val buffer = ByteArray(MAX_PACKET_BYTES)
        while (running && !s.isClosed) {
            val packet = DatagramPacket(buffer, buffer.size)
            try {
                s.receive(packet)
            } catch (_: SocketTimeoutException) {
                expireNow()
                continue
            } catch (_: Throwable) {
                if (!running || s.isClosed) break
                continue
            }
            try {
                handlePacket(packet)
            } catch (t: Throwable) {
                Log.w(TAG, "发现广播处理失败: ${t.message ?: t.javaClass.simpleName}")
            }
            expireNow()
        }
    }

    private fun handlePacket(packet: DatagramPacket) {
        val from = packet.address ?: return
        if (!isPrivateAddress(from)) return
        val len = packet.length
        if (len <= 0 || len > MAX_PACKET_BYTES) return
        val raw = String(packet.data, 0, len, StandardCharsets.UTF_8).trim()
        if (raw.isEmpty() || raw.length > MAX_RAW_CHARS) return
        val obj = try {
            JSONObject(raw)
        } catch (_: Throwable) {
            return
        }
        if (containsSensitiveKey(obj)) {
            Log.w(TAG, "已拒收含 token/票据字段的发现广播")
            return
        }
        if (isProbeRequest(obj)) return
        val nested = obj.optJSONObject("deviceLink")
            ?: obj.optJSONObject("device_link")
            ?: obj.optJSONObject("link")

        val protocol = intField(obj, "protocol", intField(nested, "protocol", -1))
        if (protocol != DISCOVERY_PROTOCOL) return

        val apiBaseUrl = pickString(obj, nested, API_URL_KEYS) ?: return
        val apiUri = safeUri(apiBaseUrl) ?: return
        if (apiUri.scheme?.lowercase(Locale.US) !in setOf("http", "https")) return
        if (!isPrivateHost(apiUri.host)) return

        val rawLink = pickString(obj, nested, LINK_URL_KEYS)
        val linkNestedKeys = listOf("url", "endpoint", "wssUrl", "wss_url", "deviceLinkUrl", "device_link_url")
        val linkFromNested = pickString(nested, null, linkNestedKeys)
        val linkText = if (rawLink != null) rawLink else linkFromNested
        val wssPort = intField(
            obj,
            "wssPort",
            intField(
                obj,
                "wss_port",
                intField(nested, "wssPort", intField(nested, "wss_port", 0)),
            ),
        )
        val apiHost = apiUri.host ?: return
        val linkUri = when {
            !linkText.isNullOrEmpty() -> safeUri(linkText) ?: return
            wssPort in 1..65535 -> {
                val hostPart = if (apiHost.contains(":")) "[$apiHost]" else apiHost
                safeUri("wss://$hostPart:$wssPort") ?: return
            }
            else -> return
        }
        if (linkUri.scheme?.lowercase(Locale.US) != "wss") return
        if (!isPrivateHost(linkUri.host)) return
        val linkPort = linkUri.port
        if (linkPort !in 1..65535 && wssPort !in 1..65535) return
        if (linkPort in 1..65535 && wssPort in 1..65535 && linkPort != wssPort) return

        val fingerprint = normalizeFingerprint(pickString(obj, nested, FINGERPRINT_KEYS) ?: return)
        if (!HEX64.matches(fingerprint)) return
        if (certPin.isNotEmpty() && fingerprint != certPin) {
            Log.w(TAG, "已拒收证书指纹不一致的发现广播")
            return
        }

        val publicKey = pickString(obj, nested, PUBLIC_KEY_KEYS) ?: return
        if (!isValidPublicKey(publicKey)) return

        val deviceIdRaw = (pickString(obj, nested, DEVICE_ID_KEYS) ?: "").trim()
        if (deviceIdRaw.isNotEmpty() && !DEVICE_ID.matches(deviceIdRaw)) return

        val key = if (deviceIdRaw.isNotEmpty()) {
            "id:" + deviceIdRaw.lowercase(Locale.US)
        } else {
            "key:" + publicKey
        }
        val now = System.currentTimeMillis()
        val snap = synchronized(lock) {
            if (!running) {
                null
            } else {
                pruneLocked(now)
                if (!entries.containsKey(key) && entries.size >= MAX_DEVICES) {
                    removeOldestLocked()
                }
                entries[key] = Entry(key, raw, deviceIdRaw, now)
                snapshotDevicesLocked(now)
            }
        }
        if (snap == null) return
        // Emit every accepted announcement (not only on change): Dart's local
        // store uses lastSeenMs for its TTL, so a 1 Hz heartbeat keeps a live
        // PC visible without relying on the native expiry event alone.
        emitSnapshot(snap, now)
    }

    private fun expireNow() {
        val now = System.currentTimeMillis()
        val result = synchronized(lock) {
            val changed = pruneLocked(now)
            Pair(changed, snapshotDevicesLocked(now))
        }
        if (result.first) {
            emitSnapshot(result.second, now)
        } else {
            // No local state change: Dart prunes with its own timer.
        }
    }

    private fun pruneLocked(now: Long): Boolean {
        var changed = false
        val iterator = entries.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next().value
            if (now - entry.lastSeenMs > ttlMs) {
                iterator.remove()
                changed = true
            }
        }
        return changed
    }

    private fun removeOldestLocked() {
        var oldestKey: String? = null
        var oldestSeen = Long.MAX_VALUE
        for (entry in entries.values) {
            if (entry.lastSeenMs < oldestSeen) {
                oldestSeen = entry.lastSeenMs
                oldestKey = entry.key
            }
        }
        if (oldestKey != null) entries.remove(oldestKey)
    }

    private fun snapshotDevicesLocked(now: Long): List<Map<String, Any?>> {
        val out = ArrayList<Map<String, Any?>>(entries.size)
        for (entry in entries.values) {
            if (now - entry.lastSeenMs > ttlMs) continue
            out.add(
                linkedMapOf(
                    "key" to entry.key,
                    "raw" to entry.raw,
                    "deviceId" to entry.deviceId,
                    "lastSeenMs" to entry.lastSeenMs,
                ),
            )
        }
        return out
    }

    private fun emitSnapshot(devices: List<Map<String, Any?>>, now: Long) {
        val payload = linkedMapOf<String, Any?>(
            "type" to "discoveryUpdate",
            "devices" to devices,
            "updatedAt" to now,
        )
        LinkEvents.emit(payload)
    }

    private fun pushCurrent() {
        val now = System.currentTimeMillis()
        val snap = synchronized(lock) {
            pruneLocked(now)
            snapshotDevicesLocked(now)
        }
        emitSnapshot(snap, now)
    }

    private fun pickString(obj: JSONObject?, nested: JSONObject?, keys: List<String>): String? {
        for (key in keys) {
            val outer = obj?.opt(key)
            if (outer is String && outer.trim().isNotEmpty() && outer.trim() != "null") return outer.trim()
        }
        if (nested != null) {
            for (key in keys) {
                val inner = nested.opt(key)
                if (inner is String && inner.trim().isNotEmpty() && inner.trim() != "null") return inner.trim()
            }
        }
        return null
    }

    private fun intField(obj: JSONObject?, key: String, fallback: Int): Int {
        val value = obj?.opt(key) ?: return fallback
        if (value is Number) return value.toInt()
        if (value is String) return value.trim().toIntOrNull() ?: fallback
        return fallback
    }

    private fun safeUri(text: String?): URI? {
        val value = text?.trim() ?: return null
        if (value.isEmpty() || value.length > 2048) return null
        return try {
            URI(value)
        } catch (_: Throwable) {
            null
        }
    }

    private fun isProbeRequest(obj: JSONObject): Boolean {
        val type = obj.optString("type", "").lowercase(Locale.US)
        if (type.isNotEmpty()) {
            if (type.contains("probe") || type.contains("query")) return true
        }
        val action = obj.optString("action", "").lowercase(Locale.US)
        return action == "probe"
    }

    private fun isValidPublicKey(text: String): Boolean {
        return try {
            val der = Base64.decode(text, Base64.DEFAULT)
            der.size in 40..4096
        } catch (_: Throwable) {
            false
        }
    }

    /** True when the JSON object (at any depth) carries a credential field. */
    @JvmStatic
    fun containsSensitiveKey(obj: JSONObject?): Boolean {
        if (obj == null) return false
        val keys = obj.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (SENSITIVE_KEYS.contains(key.lowercase(Locale.US))) return true
            when (val value = obj.opt(key)) {
                is JSONObject -> if (containsSensitiveKey(value)) return true
                is JSONArray -> {
                    for (i in 0 until value.length()) {
                        val item = value.opt(i)
                        if (item is JSONObject && containsSensitiveKey(item)) return true
                    }
                }
            }
        }
        return false
    }

    /** Private/LAN IPv4 or IPv6 check for the packet source and advertised hosts. */
    @JvmStatic
    fun isPrivateAddress(address: InetAddress?): Boolean {
        if (address == null) return false
        if (address.isLoopbackAddress || address.isAnyLocalAddress || address.isMulticastAddress) return false
        val bytes = address.address
        if (address is Inet4Address && bytes.size == 4) {
            val a = bytes[0].toInt() and 0xff
            val b = bytes[1].toInt() and 0xff
            return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254)
        }
        if (address is Inet6Address && bytes.size == 16) {
            val first = bytes[0].toInt() and 0xff
            val second = bytes[1].toInt() and 0xff
            return (first and 0xfe) == 0xfc || (first == 0xfe && (second and 0xc0) == 0x80)
        }
        return false
    }

    /** Private address or LAN-local hostname (`.local` / single-label). */
    @JvmStatic
    fun isPrivateHost(host: String?): Boolean {
        val raw = host?.trim()?.removePrefix("[")?.removeSuffix("]")?.lowercase(Locale.US) ?: return false
        if (raw.isEmpty() || raw == "localhost") return false
        if (raw.contains(':')) {
            return try {
                isPrivateAddress(InetAddress.getByName(raw))
            } catch (_: Throwable) {
                false
            }
        }
        if (INET4.matches(raw)) {
            val parts = raw.split('.')
            if (parts.any { (it.toIntOrNull() ?: return false) !in 0..255 }) return false
            val a = parts[0].toInt()
            val b = parts[1].toInt()
            return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254)
        }
        return raw.endsWith(".local") || !raw.contains('.')
    }
}
