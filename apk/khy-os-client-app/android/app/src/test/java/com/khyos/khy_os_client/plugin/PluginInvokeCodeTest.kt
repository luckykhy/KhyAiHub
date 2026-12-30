package com.khyos.khy_os_client.plugin

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PluginInvokeCodeTest {
    @Test
    fun `action and arguments are json quoted`() {
        val action = "say\"hello\nnext"
        val args = """{"text":"quote\" and newline\n"}"""
        val code = PluginManager.pluginInvokeCode(action, args)
        assertTrue(code.contains("JSON.parse("))
        assertTrue(code.contains("globalThis.khyPlugin.invoke("))
        assertFalse(code.contains("globalThis.khyPlugin.invoke(\"say\"hello"))
        assertTrue(code.contains("say\\\"hello\\nnext"))
    }
}
