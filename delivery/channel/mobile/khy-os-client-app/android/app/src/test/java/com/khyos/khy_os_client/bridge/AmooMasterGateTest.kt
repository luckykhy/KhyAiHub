package com.khyos.khy_os_client.bridge

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets

/** Master-gate coverage for the 8899 listener, native tool family and keepalive. */
class AmooMasterGateTest {
    private val server = AmooOpenAiServer.getInstance()

    @After
    fun resetStaticState() {
        server.stop()
        setPrivateField(Tools::class.java, null, "ctx", null)
        setPrivateField(AmooOpenAiServer::class.java, server, "appContext", null)
        setPrivateField(AmooOpenAiServer::class.java, server, "authStore", null)
    }

    @Test
    fun `disabled master gate prevents listener start before auth or bind`() {
        val context = GateContext(mapOf(DriverGate.keyFor("amoo") to true))

        assertFalse(server.start(context))

        val status = server.status()
        assertFalse(status.getBoolean("running"))
        assertFalse(status.getBoolean("healthy"))
        assertEquals("amoo_disabled", status.getString("listener_error"))
    }

    @Test
    fun `disabled master gate returns 403 before request auth or admission`() {
        val context = GateContext(mapOf(DriverGate.keyFor("amoo") to true))
        assertFalse(server.start(context))
        val handle = AmooOpenAiServer::class.java.getDeclaredMethod("handle", Socket::class.java)
        handle.isAccessible = true
        val loopback = InetAddress.getByName("127.0.0.1")

        ServerSocket(0, 1, loopback).use { listener ->
            Socket(loopback, listener.localPort).use { client ->
                client.soTimeout = 2_000
                listener.accept().use { accepted ->
                    handle.invoke(server, accepted)
                }
                val response = client.getInputStream().readBytes()
                        .toString(StandardCharsets.UTF_8)
                assertTrue(response.startsWith("HTTP/1.1 403"))
                val body = JSONObject(response.substringAfter("\r\n\r\n"))
                assertFalse(body.getBoolean("ok"))
                assertEquals("amoo_disabled", body.getString("code"))
            }
        }
    }

    @Test
    fun `disabled master gate rejects every native Amoo tool`() {
        Tools.init(GateContext(mapOf(DriverGate.keyFor("amoo") to true)))
        val tools = listOf(
            "loop_start", "loop_stop", "loop_status",
            "amoo_ask", "amoo_result", "amoo_memory", "amoo_stop",
        )

        for (tool in tools) {
            val result = Tools.dispatch(tool, JSONObject())
            assertFalse("$tool must be blocked", result.getBoolean("ok"))
            assertEquals("$tool must use the master-gate code",
                "driver_disabled", result.getString("code"))
        }
    }

    @Test
    fun `disabled master gate makes keepalive ineffective without erasing opt-in`() {
        val prefs = mapOf(
            DriverGate.keyFor("amoo") to true,
            AmooKeepaliveSupervisor.PREFS_KEEPALIVE_ENABLED to true,
        )
        val supervisor = AmooKeepaliveSupervisor(
            GateContext(prefs),
            AmooKeepaliveSupervisor.BackendProbe { true },
        )

        val status = supervisor.status()
        assertFalse(status.getBoolean("enabled"))
        assertFalse(status.getBoolean("driver_enabled"))
        assertTrue(prefs.getValue(AmooKeepaliveSupervisor.PREFS_KEEPALIVE_ENABLED))
    }

    @Test
    fun `enabled master gate leaves keepalive effective`() {
        val prefs = mapOf(AmooKeepaliveSupervisor.PREFS_KEEPALIVE_ENABLED to true)
        val supervisor = AmooKeepaliveSupervisor(
            GateContext(prefs),
            AmooKeepaliveSupervisor.BackendProbe { true },
        )

        val status = supervisor.status()
        assertTrue(status.getBoolean("enabled"))
        assertTrue(status.getBoolean("driver_enabled"))
    }

    private fun setPrivateField(type: Class<*>, target: Any?, name: String, value: Any?) {
        val field = type.getDeclaredField(name)
        field.isAccessible = true
        field.set(target, value)
    }

    private class GateContext(values: Map<String, Boolean>) : ContextWrapper(null) {
        private val prefs: SharedPreferences = MemoryPrefs(values)

        override fun getApplicationContext(): Context = this

        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private class MemoryPrefs(values: Map<String, Boolean>) : SharedPreferences {
        private val values = values.toMutableMap()
        override fun getAll(): MutableMap<String, *> = values.toMutableMap()
        override fun getString(key: String?, defValue: String?): String? = defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = defValue
        override fun getLong(key: String?, defValue: Long): Long = defValue
        override fun getFloat(key: String?, defValue: Float): Float = defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean =
            values[key] ?: defValue
        override fun contains(key: String?): Boolean = values.containsKey(key)
        override fun edit(): SharedPreferences.Editor = error("edit is not used by these gate tests")
        override fun registerOnSharedPreferenceChangeListener(
            listener: SharedPreferences.OnSharedPreferenceChangeListener?,
        ) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(
            listener: SharedPreferences.OnSharedPreferenceChangeListener?,
        ) = Unit
    }
}
