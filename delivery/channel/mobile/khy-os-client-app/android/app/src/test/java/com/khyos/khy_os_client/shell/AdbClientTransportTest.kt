package com.khyos.khy_os_client.shell

import java.io.InputStream
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.KeyStore
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** Transport-level tests for keepalive and bounded ADB connection phases. */
class AdbClientTransportTest {

    @Test
    fun `plain ADB socket has TCP keepalive enabled`() {
        val key = AdbAuthKey.generate()
        val server = ServerSocket(0)
        val device = startDevice(server) { socket -> completePlainHandshake(socket, key) }

        AdbClient.connect("127.0.0.1", server.localPort, key, 2_000, tls = false).use { client ->
            assertTrue("plain ADB socket must enable SO_KEEPALIVE", socketOf(client).keepAlive)
        }
        device.await()
    }

    @Test
    fun `TLS ADB socket has TCP keepalive enabled`() {
        val key = AdbAuthKey.generate()
        val server = ServerSocket(0)
        val serverKey = AdbAuthKey.generate()
        val tlsContext = serverTlsContext(serverKey)
        val device = startDevice(server) { socket ->
            val input = socket.getInputStream()
            val output = socket.getOutputStream()
            assertEquals("CNXN", readPacket(input).first.command)
            output.write(AdbProtocol.encode(AdbProtocol.CMD_STLS, 0, 0))
            output.flush()
            assertEquals("STLS", readPacket(input).first.command)

            val ssl = tlsContext.socketFactory.createSocket(
                socket,
                "127.0.0.1",
                server.localPort,
                false,
            ) as SSLSocket
            ssl.useClientMode = false
            ssl.startHandshake()
            ssl.outputStream.write(
                AdbProtocol.encode(
                    AdbProtocol.CMD_CNXN,
                    AdbProtocol.VERSION_1_1,
                    AdbProtocol.MAX_PAYLOAD,
                    "device::ro.product.name=fake-tls\u0000".toByteArray(Charsets.UTF_8),
                ),
            )
            ssl.outputStream.flush()
            ssl.close()
        }

        AdbClient.connect("127.0.0.1", server.localPort, key, 3_000, tls = true).use { client ->
            val tlsSocket = client.javaClass.getDeclaredField("tlsSocket").apply {
                isAccessible = true
            }.get(client) as SSLSocket
            assertTrue("layered TLS socket must enable SO_KEEPALIVE", tlsSocket.keepAlive)
        }
        device.await()
    }

    @Test
    fun `handshake deadline is total rather than reset by every packet`() {
        val server = ServerSocket(0)
        val device = startDevice(server) { socket ->
            val input = socket.getInputStream()
            val output = socket.getOutputStream()
            assertEquals("CNXN", readPacket(input).first.command)
            val deadline = System.nanoTime() + 1_000_000_000L
            while (System.nanoTime() < deadline) {
                try {
                    output.write(
                        AdbProtocol.encode(
                            AdbProtocol.CMD_CNXN,
                            AdbProtocol.VERSION_1_1,
                            AdbProtocol.MAX_PAYLOAD,
                            "device::ro.product.name=dribble\u0000".toByteArray(Charsets.UTF_8),
                        ),
                    )
                    output.flush()
                } catch (_: Exception) {
                    break
                }
                Thread.sleep(40)
            }
        }

        val started = System.nanoTime()
        try {
            AdbClient.connect(
                "127.0.0.1",
                server.localPort,
                AdbAuthKey.generate(),
                250,
                tls = false,
            ).close()
            fail("a device that only dribbles CNXN packets must hit the total handshake deadline")
        } catch (_: SocketTimeoutException) {
            // Expected: per-read timeouts would never fire while packets keep arriving.
        }
        val elapsedMs = (System.nanoTime() - started) / 1_000_000
        assertTrue("handshake overran its total budget: ${elapsedMs}ms", elapsedMs < 1_500)
        device.await()
    }

    @Test
    fun `service OPEN waits for OKAY only within its deadline`() {
        assertOpenTimeout(useExec = false)
    }

    @Test
    fun `shell OPEN waits for OKAY only within its deadline`() {
        assertOpenTimeout(useExec = true)
    }

    private fun assertOpenTimeout(useExec: Boolean) {
        val key = AdbAuthKey.generate()
        val server = ServerSocket(0)
        val device = startDevice(server) { socket ->
            completePlainHandshake(socket, key)
            assertEquals("OPEN", readPacket(socket.getInputStream()).first.command)
            Thread.sleep(1_000)
        }

        AdbClient.connect("127.0.0.1", server.localPort, key, 2_000, tls = false).use { client ->
            try {
                if (useExec) {
                    client.exec("echo hi", 250)
                } else {
                    client.openStream("localabstract:agentbus", 250).close()
                }
                fail("OPEN without OKAY must time out")
            } catch (_: SocketTimeoutException) {
                // Expected.
            }
        }
        device.await()
    }

    private fun completePlainHandshake(socket: Socket, key: AdbAuthKey) {
        val input = socket.getInputStream()
        val output = socket.getOutputStream()
        assertEquals("CNXN", readPacket(input).first.command)
        val challenge = ByteArray(AdbAuthKey.TOKEN_BYTES) { (it * 5 + 2).toByte() }
        output.write(AdbProtocol.encode(AdbProtocol.CMD_AUTH, AdbProtocol.AUTH_TOKEN, 0, challenge))
        output.flush()
        val auth = readPacket(input)
        assertEquals("AUTH", auth.first.command)
        assertEquals(AdbProtocol.AUTH_SIGNATURE, auth.first.arg0)
        assertTrue("fake adbd must accept the client signature", key.verifyChallenge(challenge, auth.second))
    }

    private fun serverTlsContext(key: AdbAuthKey): SSLContext {
        val certificate = AdbTlsCertificate.selfSigned(key.privateKey, key.fingerprint)
        val keyStore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setKeyEntry("server", key.privateKey, CharArray(0), arrayOf(certificate))
        }
        val keyManagers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(keyStore, CharArray(0))
        }.keyManagers
        return SSLContext.getInstance("TLS").apply {
            init(keyManagers, null, null)
        }
    }

    private fun socketOf(client: AdbClient): Socket = client.javaClass.getDeclaredField("socket").apply {
        isAccessible = true
    }.get(client) as Socket

    private fun readPacket(input: InputStream): Pair<AdbProtocol.Header, ByteArray> {
        val headerBytes = ByteArray(AdbProtocol.HEADER_SIZE)
        var read = 0
        while (read < headerBytes.size) {
            val count = input.read(headerBytes, read, headerBytes.size - read)
            if (count < 0) throw IllegalStateException("closed while reading the header")
            read += count
        }
        val header = AdbProtocol.decodeHeader(headerBytes)
            ?: throw IllegalStateException("invalid ADB header")
        val payload = ByteArray(header.dataLength)
        read = 0
        while (read < payload.size) {
            val count = input.read(payload, read, payload.size - read)
            if (count < 0) throw IllegalStateException("closed while reading the payload")
            read += count
        }
        return header to payload
    }

    private fun startDevice(server: ServerSocket, body: (Socket) -> Unit): DeviceTask {
        val failure = AtomicReference<Throwable>()
        val thread = Thread({
            try {
                server.accept().use(body)
            } catch (error: Throwable) {
                failure.set(error)
            }
        }, "fake-adbd-transport-test").apply {
            isDaemon = true
            start()
        }
        return DeviceTask(server, thread, failure)
    }

    private class DeviceTask(
        private val server: ServerSocket,
        private val thread: Thread,
        private val failure: AtomicReference<Throwable>,
    ) {
        fun await() {
            thread.join(5_000)
            server.close()
            assertFalse("fake adbd did not finish", thread.isAlive)
            failure.get()?.let { throw it }
        }
    }
}
