package com.khyos.khy_os_client.plugin

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FilePluginStoreTest {
    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun `values persist and stay inside their plugin namespace`() {
        val root = temp.newFolder()
        val store = FilePluginStore(root)
        store.set(PluginStoreScope.scopedKey("com.example.one", "state"), "alpha")
        store.set(PluginStoreScope.scopedKey("com.example.two", "state"), "beta")

        val reloaded = FilePluginStore(root)
        assertEquals("alpha", reloaded.get(PluginStoreScope.scopedKey("com.example.one", "state")))
        assertEquals("beta", reloaded.get(PluginStoreScope.scopedKey("com.example.two", "state")))
        assertNull(reloaded.get(PluginStoreScope.scopedKey("com.example.one", "missing")))
        assertEquals(5, reloaded.totalChars("com.example.one"))
    }

    @Test
    fun `remove only deletes the scoped key`() {
        val store = FilePluginStore(temp.newFolder())
        val one = PluginStoreScope.scopedKey("com.example.one", "state")
        val two = PluginStoreScope.scopedKey("com.example.one", "other")
        store.set(one, "alpha")
        store.set(two, "beta")
        store.remove(one)
        assertNull(store.get(one))
        assertEquals("beta", store.get(two))
    }

    @Test(expected = IllegalArgumentException::class)
    fun `forged namespace is rejected`() {
        FilePluginStore(temp.newFolder()).get("../escape::key")
    }

    @Test
    fun `corrupt json fails closed instead of returning empty state`() {
        val root = temp.newFolder()
        val file = java.io.File(root, "com.example.one.json")
        file.writeText("not json")
        val store = FilePluginStore(root)
        try {
            store.get(PluginStoreScope.scopedKey("com.example.one", "state"))
            throw AssertionError("corrupt store must not read as empty")
        } catch (expected: IllegalStateException) {
            assertTrue(expected.message.orEmpty().contains("损坏"))
        }
    }
}
