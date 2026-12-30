package com.khyos.khy_os_client.plugin

import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException

/** Persistent, per-plugin key/value storage for the production QuickJS loader. */
class FilePluginStore(private val root: File) : PluginHost.PluginStore {

    override fun get(scopedKey: String): String? = synchronized(lock) {
        val (pluginId, key) = split(scopedKey)
        val values = read(pluginId)
        if (!values.has(key)) null else values.optString(key)
    }

    override fun set(scopedKey: String, value: String): Boolean = synchronized(lock) {
        val (pluginId, key) = split(scopedKey)
        val values = read(pluginId)
        values.put(key, value)
        write(pluginId, values)
        true
    }

    override fun remove(scopedKey: String) = synchronized(lock) {
        val (pluginId, key) = split(scopedKey)
        val values = read(pluginId)
        values.remove(key)
        write(pluginId, values)
        Unit
    }

    override fun totalChars(pluginId: String): Int = synchronized(lock) {
        val values = read(pluginId)
        var total = 0
        for (key in values.keys()) total += values.optString(key).length
        total
    }

    private fun split(scopedKey: String): Pair<String, String> {
        val pluginId = scopedKey.substringBefore(PluginStoreScope.SEPARATOR, "")
        val key = scopedKey.substringAfter(PluginStoreScope.SEPARATOR, "")
        require(PluginStoreScope.isSafePluginId(pluginId)) { "非法插件 id: $pluginId" }
        require(PluginStoreScope.isSafeKey(key)) { "非法存储键: $key" }
        return pluginId to key
    }

    private fun file(pluginId: String): File {
        require(PluginStoreScope.isSafePluginId(pluginId)) { "非法插件 id: $pluginId" }
        return File(root, "$pluginId.json")
    }

    private fun read(pluginId: String): JSONObject {
        val file = file(pluginId)
        if (!file.exists()) return JSONObject()
        return try {
            JSONObject(file.readText(Charsets.UTF_8))
        } catch (_: FileNotFoundException) {
            JSONObject()
        } catch (_: org.json.JSONException) {
            throw IllegalStateException("插件 $pluginId 的存储文件已损坏，拒绝读取")
        }
    }

    private fun write(pluginId: String, values: JSONObject) {
        val file = file(pluginId)
        if (!root.isDirectory && !root.mkdirs()) throw IllegalStateException("无法创建插件存储目录")
        val temp = File(file.parentFile, "${file.name}.tmp")
        temp.writeText(values.toString(), Charsets.UTF_8)
        if (!temp.renameTo(file)) {
            temp.copyTo(file, overwrite = true)
            temp.delete()
        }
    }

    companion object {
        private val lock = Any()
    }
}
