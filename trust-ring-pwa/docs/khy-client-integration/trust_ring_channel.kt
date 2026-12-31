// Drop into apk/khy-os-client-app/android/app/src/main/kotlin/com/khyos/khy_os_client/TrustRingChannel.kt.
// Register it from MainActivity.configureFlutterEngine(flutterEngine).
package com.khyos.khy_os_client

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

/**
 * Trust Ring native bridge for the Khy-OS Flutter client.
 *
 * Uses QUERY_ALL_PACKAGES (already declared in AndroidManifest.xml) to list launchable apps
 * and launch the selected package. No extra dangerous permission is required.
 */
class TrustRingChannel(private val context: Context) : MethodChannel.MethodCallHandler {
    companion object {
        const val CHANNEL = "khy/trust_ring"

        fun register(context: Context, engine: FlutterEngine) {
            MethodChannel(engine.dartExecutor.binaryMessenger, CHANNEL)
                .setMethodCallHandler(TrustRingChannel(context.applicationContext))
        }
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "listApps" -> result.success(listApps())
            "launchApp" -> result.success(launchApp(call.argument<String>("packageName").orEmpty()))
            "deviceInfo" -> result.success(deviceInfo())
            "openExternalUrl" -> result.success(openExternalUrl(call.argument<String>("url").orEmpty()))
            else -> result.notImplemented()
        }
    }

    private fun listApps(): List<Map<String, String>> {
        val pm = context.packageManager
        val self = context.packageName
        val apps = ArrayList<Map<String, String>>()
        try {
            for (info in pm.getInstalledApplications(PackageManager.GET_META_DATA)) {
                if (info.packageName == self) continue
                if (pm.getLaunchIntentForPackage(info.packageName) == null) continue
                val label = pm.getApplicationLabel(info)?.toString()?.trim().orEmpty()
                if (label.isEmpty()) continue
                apps.add(mapOf("name" to label, "packageName" to info.packageName))
            }
        } catch (_: Throwable) {
            return emptyList()
        }
        apps.sortBy { it["name"]?.lowercase() ?: "" }
        return if (apps.size > 300) apps.subList(0, 300) else apps
    }

    private fun launchApp(packageName: String): Boolean {
        val pkg = packageName.trim()
        if (pkg.isEmpty()) return false
        return try {
            val intent = context.packageManager.getLaunchIntentForPackage(pkg) ?: return false
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun openExternalUrl(url: String): Boolean {
        val target = url.trim()
        if (!target.startsWith("http://") && !target.startsWith("https://")) return false
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(target))
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun deviceInfo(): Map<String, Any> {
        val manufacturer = Build.MANUFACTURER.trim()
        val model = Build.MODEL.trim()
        val name = listOf(manufacturer, model).filter { it.isNotEmpty() }.joinToString(" ").ifEmpty { "Android 手机" }
        return mapOf(
            "name" to name,
            "model" to model,
            "manufacturer" to manufacturer,
            "os" to "android",
            "osVersion" to Build.VERSION.RELEASE,
            "sdkInt" to Build.VERSION.SDK_INT,
        )
    }
}
