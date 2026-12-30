package com.khyos.khy_os_client.plugin

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import com.khyos.khy_os_client.engine.KhyJs
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/** Production disk loader and lifecycle owner for installed QuickJS plugins. */
object PluginManager {
    private data class Loaded(val manifest: PluginManifest, val handle: Long)

    private val loaded = ConcurrentHashMap<String, Loaded>()
    private lateinit var root: File
    private lateinit var host: PluginHost

    @Synchronized
    fun initialize(context: Context) {
        if (::root.isInitialized) return
        val app = context.applicationContext
        root = File(app.filesDir, "plugins")
        if (!root.isDirectory) root.mkdirs()
        val main = Handler(Looper.getMainLooper())
        host = PluginHost(
            manifestOf = { id -> loaded[id]?.manifest ?: readManifest(id) },
            deviceInfo = {
                mapOf(
                    "manufacturer" to android.os.Build.MANUFACTURER,
                    "model" to android.os.Build.MODEL,
                    "sdk" to android.os.Build.VERSION.SDK_INT,
                    "abis" to android.os.Build.SUPPORTED_ABIS.toList(),
                )
            },
            store = FilePluginStore(File(app.filesDir, "plugin-store")),
            toaster = { text -> main.post { Toast.makeText(app, text, Toast.LENGTH_SHORT).show() } },
            netTransport = HttpPluginNetTransport(),
        )
        KhyJs.setHost(host)
    }

    @Synchronized
    fun install(path: String): Map<String, Any> {
        val dir = File(path).canonicalFile
        requireInsideRoot(dir)
        val manifest = PluginManifest.parse(File(dir, "plugin.json").readText(Charsets.UTF_8))
        require(dir.name == manifest.id) { "插件目录名与 manifest.id 不一致" }
        val entry = File(dir, manifest.entry).canonicalFile
        require(entry.toPath().startsWith(dir.toPath())) { "插件入口逃出插件目录" }
        require(entry.isFile) { "插件入口不存在：${manifest.entry}" }
        require(entry.length() <= MAX_ENTRY_BYTES) { "插件入口超过 1MB 上限" }
        loaded.remove(manifest.id)?.let { KhyJs.unload(it.handle) }
        val handle = KhyJs.load(manifest)
        if (handle == 0L) throw IllegalStateException("QuickJS 运行时创建失败")
        try {
            val result = KhyJs.run(handle, entry.readText(Charsets.UTF_8))
            if (!result.ok) throw IllegalStateException("插件入口执行失败：${result.error}")
            val exported = KhyJs.run(
                handle,
                "typeof globalThis.khyPlugin !== 'undefined' && " +
                    "typeof globalThis.khyPlugin.invoke === 'function'",
            )
            if (!exported.ok || exported.value != "true") {
                throw IllegalStateException("插件入口必须导出 globalThis.khyPlugin.invoke(action, args)")
            }
            loaded[manifest.id] = Loaded(manifest, handle)
            return mapOf(
                "ok" to true,
                "id" to manifest.id,
                "name" to manifest.name,
                "version" to manifest.version,
                "capabilities" to manifest.permissions.map { it.wireName }.sorted(),
            )
        } catch (error: Throwable) {
            KhyJs.unload(handle)
            throw error
        }
    }

    @Synchronized
    fun unload(pluginId: String): Map<String, Any> {
        val current = loaded.remove(pluginId)
        if (current != null) KhyJs.unload(current.handle)
        return mapOf("ok" to true, "id" to pluginId, "loaded" to false)
    }

    fun list(): List<Map<String, Any>> {
        val dirs = root.listFiles { file -> file.isDirectory } ?: emptyArray()
        return dirs.mapNotNull { dir ->
            try {
                val manifest = PluginManifest.parse(File(dir, "plugin.json").readText(Charsets.UTF_8))
                mapOf(
                    "id" to manifest.id,
                    "name" to manifest.name,
                    "version" to manifest.version,
                    "description" to manifest.description,
                    "capabilities" to manifest.permissions.map { it.wireName }.sorted(),
                    "loaded" to loaded.containsKey(manifest.id),
                )
            } catch (_: Throwable) {
                null
            }
        }.sortedBy { it["id"].toString() }
    }

    fun invoke(pluginId: String, action: String, argsJson: String): Map<String, Any> {
        require(ACTION_RE.matches(action)) { "action 只能包含字母数字与 . _ -，最长 64 位" }
        require(argsJson.length <= MAX_ARGS_CHARS) { "插件参数超过 64KB 上限" }
        JSONObject(argsJson)
        val current = loaded[pluginId] ?: run {
            val dir = File(root, pluginId)
            if (!dir.isDirectory) throw IllegalStateException("插件未安装：$pluginId")
            install(dir.absolutePath)
            loaded.getValue(pluginId)
        }
        val code = pluginInvokeCode(action, argsJson)
        val result = KhyJs.run(current.handle, code)
        if (!result.ok) return mapOf("ok" to false, "error" to (result.error ?: "插件调用失败"))
        val value = result.value ?: "null"
        if (value.length > MAX_RESULT_CHARS) {
            return mapOf("ok" to false, "error" to "插件返回值超过 256KB 上限")
        }
        return mapOf("ok" to true, "id" to pluginId, "action" to action, "value" to value)
    }

    private fun readManifest(pluginId: String): PluginManifest? {
        if (!PluginStoreScope.isSafePluginId(pluginId)) return null
        val file = File(root, "$pluginId/plugin.json")
        if (!file.isFile) return null
        return try {
            PluginManifest.parse(file.readText(Charsets.UTF_8))
        } catch (_: Throwable) {
            null
        }
    }

    private fun requireInsideRoot(dir: File) {
        val base = root.canonicalFile
        require(dir.toPath().startsWith(base.toPath())) { "插件目录不在 App 私有插件根内" }
    }

    internal fun pluginInvokeCode(action: String, argsJson: String): String = """
        (function () {
          if (!globalThis.khyPlugin || typeof globalThis.khyPlugin.invoke !== 'function') {
            throw new Error('plugin does not export khyPlugin.invoke');
          }
          var args = JSON.parse(${JSONObject.quote(argsJson)});
          var value = globalThis.khyPlugin.invoke(${JSONObject.quote(action)}, args);
          return JSON.stringify(value === undefined ? null : value);
        })()
    """.trimIndent()

    private const val MAX_ENTRY_BYTES = 1024 * 1024L
    private const val MAX_ARGS_CHARS = 64 * 1024
    private const val MAX_RESULT_CHARS = 256 * 1024
    private val ACTION_RE = Regex("^[A-Za-z0-9_.-]{1,64}$")
}
