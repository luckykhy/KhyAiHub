package com.khyos.khy_os_client

import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.WindowManager
import android.widget.TextView

/**
 * Floating stop button for a screen_api task. Clicking it cancels the active
 * session; ScreenActionExecutor hides it on cancel and never executes another
 * action after the cancellation boundary.
 */
internal object ScreenStopOverlay {
    private const val TAG = "ScreenStopOverlay"
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var view: TextView? = null
    @Volatile private var shown = false

    fun show(context: Context, onStop: () -> Unit) {
        val app = context.applicationContext
        main.post {
            try {
                if (shown && view != null) return@post
                if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(app)) {
                    Log.w(TAG, "overlay permission not granted; stop button unavailable")
                    return@post
                }
                val density = app.resources.displayMetrics.density
                val button = TextView(app).apply {
                    text = "停止"
                    contentDescription = "停止屏幕任务"
                    textSize = 14f
                    setTextColor(Color.WHITE)
                    gravity = Gravity.CENTER
                    setPadding(
                        (12 * density).toInt(),
                        (6 * density).toInt(),
                        (12 * density).toInt(),
                        (6 * density).toInt(),
                    )
                    background = GradientDrawable().apply {
                        cornerRadius = 22 * density
                        setColor(Color.parseColor("#D9485F"))
                    }
                    setOnClickListener { onStop() }
                }
                val type = if (Build.VERSION.SDK_INT >= 26) {
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                } else {
                    @Suppress("DEPRECATION")
                    WindowManager.LayoutParams.TYPE_PHONE
                }
                val params = WindowManager.LayoutParams(
                    (76 * density).toInt(),
                    (40 * density).toInt(),
                    type,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                        WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                    PixelFormat.TRANSLUCENT,
                ).apply {
                    gravity = Gravity.TOP or Gravity.END
                    x = (12 * density).toInt()
                    y = (96 * density).toInt()
                }
                val wm = app.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
                if (wm == null) return@post
                wm.addView(button, params)
                view = button
                shown = true
            } catch (t: Throwable) {
                Log.w(TAG, "show failed: " + t.javaClass.simpleName)
                view = null
                shown = false
            }
        }
    }

    fun hide() {
        main.post {
            try {
                val button = view
                view = null
                shown = false
                if (button != null) {
                    val wm = button.context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
                    wm?.removeView(button)
                }
            } catch (_: Throwable) {
                view = null
                shown = false
            }
        }
    }
}
