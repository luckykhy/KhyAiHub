package com.khyos.khy_os_client

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.DisplayMetrics
import android.util.Log
import android.view.Choreographer
import android.view.Display
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** Transient, non-touchable visual feedback for accessibility-dispatched gestures. */
object GestureFeedbackOverlay {
    private const val TAG = "GestureFeedbackOverlay"
    private const val TAP_COLOR = 0xFFFFB36B.toInt()
    private const val SWIPE_COLOR = 0xFF74D7FF.toInt()
    private const val LONG_PRESS_COLOR = 0xFFFF7A59.toInt()
    private const val ATTACH_TIMEOUT_MS = 400L

    private val mainHandler = Handler(Looper.getMainLooper())
    private val windows = HashMap<Int, FeedbackWindow>()
    private val sessionCounter = AtomicLong(0L)
    private val latestSession = AtomicLong(0L)
    private var displayManager: DisplayManager? = null
    private var listenerRegistered = false

    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) {}
        override fun onDisplayRemoved(displayId: Int) {
            mainHandler.post { remove(displayId) }
        }
        override fun onDisplayChanged(displayId: Int) {
            mainHandler.post { removeIfDisplayGeometryChanged(displayId) }
        }
    }

    /**
     * Attaches feedback before the caller dispatches its real gesture.
     * Returns a session token, or null when feedback is unavailable; failure never
     * prevents the gesture itself from running.
     */
    fun show(
        service: AccessibilityService,
        displayId: Int,
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        durationMs: Int,
    ): Long? {
        if (displayId < 0) return null
        val session = sessionCounter.incrementAndGet()
        latestSession.set(session)
        val accepted = AtomicBoolean(true)
        val attached = AtomicBoolean(false)
        val latch = CountDownLatch(1)
        val work = Runnable {
            if (!accepted.get() || latestSession.get() != session) return@Runnable
            attached.set(attach(service, displayId, x1, y1, x2, y2, durationMs, session))
            latch.countDown()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            work.run()
        } else {
            try {
                if (!mainHandler.post(work)) return null
                if (!latch.await(ATTACH_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    accepted.set(false)
                    latestSession.compareAndSet(session, session + 1L)
                    return null
                }
            } catch (_: InterruptedException) {
                accepted.set(false)
                latestSession.compareAndSet(session, session + 1L)
                Thread.currentThread().interrupt()
                return null
            }
        }
        return if (attached.get() && accepted.get()) session else null
    }

    fun complete(displayId: Int, session: Long, success: Boolean) {
        mainHandler.post {
            val feedback = windows[displayId] ?: return@post
            if (feedback.session != session || latestSession.get() != session) return@post
            feedback.view.finish(success)
        }
    }

    fun clear() {
        latestSession.incrementAndGet()
        mainHandler.post {
            val copy = windows.values.toList()
            copy.forEach { removeWindow(it) }
            windows.clear()
            if (listenerRegistered) {
                try { displayManager?.unregisterDisplayListener(displayListener) }
                catch (_: Throwable) {}
            }
            listenerRegistered = false
            displayManager = null
        }
    }

    private fun attach(
        service: AccessibilityService,
        displayId: Int,
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        durationMs: Int,
        session: Long,
    ): Boolean {
        return try {
            attachOnMain(service, displayId, x1, y1, x2, y2, durationMs, session)
        } catch (error: Throwable) {
            Log.w(TAG, "feedback unavailable for display $displayId", error)
            false
        }
    }

    private fun attachOnMain(
        service: AccessibilityService,
        displayId: Int,
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        durationMs: Int,
        session: Long,
    ): Boolean {
        if (latestSession.get() != session) return false
        val context = contextForDisplay(service, displayId) ?: return false
        val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val metrics = DisplayMetrics()
        wm.defaultDisplay.getRealMetrics(metrics)
        if (metrics.widthPixels <= 0 || metrics.heightPixels <= 0) return false
        if (x1 !in 0 until metrics.widthPixels || y1 !in 0 until metrics.heightPixels ||
            x2 !in 0 until metrics.widthPixels || y2 !in 0 until metrics.heightPixels) return false

        remove(displayId)
        registerDisplayListener(context)

        val kind = when {
            x1 != x2 || y1 != y2 -> GestureFeedbackKind.SWIPE
            durationMs >= 500 -> GestureFeedbackKind.LONG_PRESS
            else -> GestureFeedbackKind.TAP
        }
        val view = GestureFeedbackView(context, x1, y1, x2, y2, kind, durationMs)
        val params = WindowManager.LayoutParams(
            metrics.widthPixels,
            metrics.heightPixels,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            if (Build.VERSION.SDK_INT >= 28) {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            }
        }
        val feedback = FeedbackWindow(session, displayId, wm, view, params,
            metrics.widthPixels, metrics.heightPixels, wm.defaultDisplay.rotation)
        windows[displayId] = feedback
        view.onFinished = { remove(displayId, session) }
        try {
            wm.addView(view, params)
            if (!acceptedAttachment(session)) {
                remove(displayId, session)
                return false
            }
            view.start()
            return true
        } catch (error: Throwable) {
            windows.remove(displayId)
            Log.w(TAG, "could not attach feedback for display $displayId", error)
            return false
        }
    }

    private fun acceptedAttachment(session: Long): Boolean = latestSession.get() == session

    private fun contextForDisplay(service: AccessibilityService, displayId: Int): Context? {
        if (Build.VERSION.SDK_INT < 30) {
            return if (displayId == Display.DEFAULT_DISPLAY) service else null
        }
        return try {
            val display = (service.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager)
                .getDisplay(displayId)
            if (display == null) null else service.createDisplayContext(display)
        } catch (_: Throwable) {
            null
        }
    }

    private fun registerDisplayListener(context: Context) {
        if (listenerRegistered) return
        try {
            val manager = context.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
            manager.registerDisplayListener(displayListener, mainHandler)
            displayManager = manager
            listenerRegistered = true
        } catch (_: Throwable) {
        }
    }

    private fun removeIfDisplayGeometryChanged(displayId: Int) {
        val feedback = windows[displayId] ?: return
        try {
            val wm = feedback.view.context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val metrics = DisplayMetrics()
            wm.defaultDisplay.getRealMetrics(metrics)
            if (metrics.widthPixels != feedback.width || metrics.heightPixels != feedback.height ||
                wm.defaultDisplay.rotation != feedback.rotation) {
                remove(displayId, feedback.session)
            }
        } catch (_: Throwable) {
        }
    }

    private fun remove(displayId: Int, expectedSession: Long? = null) {
        val feedback = windows[displayId] ?: return
        if (expectedSession != null && feedback.session != expectedSession) return
        windows.remove(displayId)
        removeWindow(feedback)
    }

    private fun removeWindow(feedback: FeedbackWindow) {
        feedback.view.stop()
        try { feedback.wm.removeViewImmediate(feedback.view) }
        catch (_: Throwable) {
            try { feedback.wm.removeView(feedback.view) }
            catch (_: Throwable) {}
        }
    }

    private class FeedbackWindow(
        val session: Long,
        val displayId: Int,
        val wm: WindowManager,
        val view: GestureFeedbackView,
        val params: WindowManager.LayoutParams,
        val width: Int,
        val height: Int,
        val rotation: Int,
    )

    private class GestureFeedbackView(
        context: Context,
        private val x1: Int,
        private val y1: Int,
        private val x2: Int,
        private val y2: Int,
        kind: GestureFeedbackKind,
        durationMs: Int,
    ) : View(context) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
        private val density = resources.displayMetrics.density
        private val color = when (kind) {
            GestureFeedbackKind.SWIPE -> SWIPE_COLOR
            GestureFeedbackKind.LONG_PRESS -> LONG_PRESS_COLOR
            GestureFeedbackKind.TAP -> TAP_COLOR
        }
        private val timeline = GestureFeedbackTimeline(kind, durationMs, SystemClock.uptimeMillis())
        private var frameCallback: Choreographer.FrameCallback? = null
        var onFinished: (() -> Unit)? = null

        init {
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
            isClickable = false
            isFocusable = false
        }

        fun start() {
            if (frameCallback != null) return
            val callback = object : Choreographer.FrameCallback {
                override fun doFrame(frameTimeNanos: Long) {
                    if (frameCallback == null) return
                    val frame = timeline.frame(SystemClock.uptimeMillis())
                    invalidate()
                    if (!frame.finished) {
                        Choreographer.getInstance().postFrameCallback(this)
                    } else {
                        frameCallback = null
                        onFinished?.invoke()
                    }
                }
            }
            frameCallback = callback
            Choreographer.getInstance().postFrameCallback(callback)
        }

        fun finish(success: Boolean) {
            val now = SystemClock.uptimeMillis()
            if (success) timeline.complete(now) else timeline.abort(now)
        }

        fun stop() {
            frameCallback?.let { Choreographer.getInstance().removeFrameCallback(it) }
            frameCallback = null
            onFinished = null
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val bounds = Rect(0, 0, width, height)
            val visible = if (x1 != x2 || y1 != y2) {
                bounds.intersects(minOf(x1, x2) - 1, minOf(y1, y2) - 1,
                    maxOf(x1, x2) + 1, maxOf(y1, y2) + 1)
            } else {
                x1 in 0..width && y1 in 0..height
            }
            if (!visible) return
            val frame = timeline.frame(SystemClock.uptimeMillis())
            if (frame.alpha <= 0f) return
            val stroke = 5f * density
            paint.strokeWidth = stroke
            paint.color = color
            paint.alpha = (220 * frame.alpha).toInt()
            fillPaint.color = color
            fillPaint.alpha = (70 * frame.alpha).toInt()

            if (x1 != x2 || y1 != y2) {
                val endX = x1 + (x2 - x1) * frame.headFraction
                val endY = y1 + (y2 - y1) * frame.headFraction
                canvas.drawLine(x1.toFloat(), y1.toFloat(), endX, endY, paint)
                canvas.drawCircle(x1.toFloat(), y1.toFloat(), 7f * density, fillPaint)
                canvas.drawCircle(endX, endY, 7f * density, fillPaint)
            } else {
                val radius = frame.radiusDp * density
                canvas.drawCircle(x1.toFloat(), y1.toFloat(), radius, paint)
                canvas.drawCircle(x1.toFloat(), y1.toFloat(), radius * 0.72f, fillPaint)
            }
        }
    }
}
