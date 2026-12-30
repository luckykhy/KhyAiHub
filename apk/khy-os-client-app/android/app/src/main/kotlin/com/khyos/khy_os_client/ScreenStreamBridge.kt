package com.khyos.khy_os_client

import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

/**
 * Native -> background Dart event channel for F-07 screen streaming.
 *
 * WHY a dedicated channel: the background engine's device channel already has
 * a single method-call handler owned by BridgeLink; adding a second handler on
 * the same channel name would overwrite it. The channel is attached once when
 * LinkEngineHolder boots the background engine; before that emit() is a no-op.
 */
object ScreenStreamBridge {
    const val CHANNEL = "com.khyos.khy_os_client/screen_stream"

    @Volatile
    private var channel: MethodChannel? = null
    private val main = Handler(Looper.getMainLooper())

    fun attachBackground(messenger: BinaryMessenger) {
        channel = MethodChannel(messenger, CHANNEL)
    }

    fun emit(event: Map<String, Any?>) {
        val ch = channel ?: return
        main.post {
            try {
                ch.invokeMethod("screenStreamEvent", event)
            } catch (_: Throwable) {
            }
        }
    }
}
