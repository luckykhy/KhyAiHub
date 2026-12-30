package com.khyos.khy_os_client.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PairingCodeParserTest {
    @Test
    fun `reads exact six digit code from pairing dialog`() {
        assertEquals("123456", PairingCodeParser.parse(listOf("使用配对码配对设备", "123456", "取消")))
    }

    @Test
    fun `reads spaced code and ignores unrelated numbers`() {
        assertEquals("654321", PairingCodeParser.parse(listOf("Wi-Fi pairing code", "端口 37157", "654 321")))
    }

    @Test
    fun `does not read a number outside a pairing dialog`() {
        assertNull(PairingCodeParser.parse(listOf("123456", "设置")))
    }

    @Test
    fun `reads code split across accessibility nodes`() {
        assertEquals(
            "123456",
            PairingCodeParser.parse(listOf("配对码", "1", "2", "3", "4", "5", "6")),
        )
    }

    @Test
    fun `reads spaced code split across accessibility nodes`() {
        assertEquals(
            "654321",
            PairingCodeParser.parse(listOf("Wi-Fi pairing code", "654", "321")),
        )
    }

    @Test
    fun `does not accept a seven digit number`() {
        assertNull(PairingCodeParser.parse(listOf("配对码", "1234567")))
    }
}
