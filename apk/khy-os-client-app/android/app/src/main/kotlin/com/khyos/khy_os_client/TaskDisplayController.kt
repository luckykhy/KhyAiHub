// khy-canary: Khy-20261201-VIRTUALDISPLAY
package com.khyos.khy_os_client

import android.content.ComponentName
import android.content.Context

import com.khyos.khy_os_client.bridge.ShellDisplayClient
import com.khyos.khy_os_client.shell.ElevationState
import org.json.JSONArray
import org.json.JSONObject

/** App-side policy and launcher resolution for the shell-owned virtual display. */
object TaskDisplayController {
    private const val WECHAT = "com.tencent.mm"

    fun acquire(context: Context, packageName: String, component: String?): Map<String, Any?> {
        if (!ElevationState.isEnabled(context)) return failure("elevation_disabled", "请先开启提权")
        if (packageName != WECHAT) return failure("package_forbidden", "只允许微信使用虚拟显示")
        val resolved = try {
            resolveComponent(context, component)
        } catch (t: Throwable) {
            return failure("component_unavailable", "无法解析微信启动入口")
        }
        val result = ShellDisplayClient.create(packageName, 300_000L)
        if (!result.optBoolean("ok", false)) return toMap(result)
        val launched = ShellDisplayClient.launch(result.optString("token"), resolved)
        if (launched.optBoolean("ok", false)) return toMap(launched)
        val failed = JSONObject(launched.toString())
        for (key in listOf("token", "displayId", "width", "height", "dpi", "ownFocus", "expiresAt")) {
            if (result.has(key)) failed.put(key, result.opt(key))
        }
        return toMap(failed)
    }

    fun release(context: Context, token: String): Map<String, Any?> {
        // Cleanup must remain possible after the user turns elevation off.
        return toMap(ShellDisplayClient.release(token))
    }

    fun status(context: Context): Map<String, Any?> {
        if (!ElevationState.isEnabled(context)) return failure("elevation_disabled", "请先开启提权")
        return toMap(ShellDisplayClient.status())
    }

    private fun resolveComponent(context: Context, component: String?): String {
        val supplied = component?.trim().orEmpty()
        if (supplied.isNotEmpty()) {
            val name = ComponentName.unflattenFromString(supplied)
                ?: ComponentName(WECHAT, supplied)
            if (name.packageName != WECHAT) throw IllegalArgumentException("not WeChat")
            val full = name.className
            if (!full.startsWith("$WECHAT.")) throw IllegalArgumentException("not WeChat")
            return "$WECHAT/.$full"
        }
        val intent = context.packageManager.getLaunchIntentForPackage(WECHAT)
            ?: throw IllegalStateException("WeChat has no launcher")
        val name = intent.component
            ?: throw IllegalStateException("WeChat launcher has no component")
        return "$WECHAT/.${name.className.removePrefix("$WECHAT.")}"
    }

    private fun failure(code: String, message: String): Map<String, Any?> =
        mapOf("ok" to false, "code" to code, "message" to message)

    private fun toMap(json: JSONObject): Map<String, Any?> = linkedMapOf<String, Any?>(
        "ok" to json.optBoolean("ok", false),
        "code" to json.optString("code"),
        "message" to json.optString("message"),
    ).apply {
        for (key in listOf("token", "displayId", "width", "height", "dpi", "ownFocus", "expiresAt", "active")) {
            if (json.has(key)) put(key, json.opt(key))
        }
        if (json.has("leases")) put("leases", toValue(json.opt("leases")))
    }

    private fun toValue(value: Any?): Any? = when (value) {
        null, JSONObject.NULL -> null
        is JSONObject -> toMap(value)
        is JSONArray -> (0 until value.length()).map { toValue(value.opt(it)) }
        else -> value
    }
}
