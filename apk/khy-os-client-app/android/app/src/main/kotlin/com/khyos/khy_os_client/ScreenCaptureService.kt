// khy-canary: Khy-20261101-023-STRGYYY5
package com.khyos.khy_os_client

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.os.IBinder
import android.util.Base64
import android.util.DisplayMetrics
import android.util.Log
import android.view.Surface
import android.view.WindowManager
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * ScreenCaptureService — Foreground service that holds MediaProjection handle.
 *
 * Flow:
 *   1) startForeground(id, notification)
 *   2) handleStartProjection(resultCode, data)
 *   3) captureFrame() — silent screenshot anytime
 *   4) stopProjection()
 */
class ScreenCaptureService : Service() {

    companion object {
        private const val TAG = "ScreenCapture"
        const val ACTION_START = "com.khyos.khy_os_client.action.START_PROJECTION"
        const val ACTION_STOP = "com.khyos.khy_os_client.action.STOP_PROJECTION"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_RESULT_DATA = "resultData"
        const val NOTIF_ID = 0x5C5C
        private const val CHANNEL_ID = "khy_screen_capture"
        private const val MAX_LONG_SIDE = 1280
        private const val JPEG_QUALITY = 80
        private const val FRAME_TIMEOUT_MS = 2000L

        @Volatile
        var instance: ScreenCaptureService? = null
            private set

        fun isReady(): Boolean = instance?.projection != null && instance?.imageReader != null
    }

    private var projection: MediaProjection? = null
    private var imageReader: ImageReader? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var width = 0
    private var height = 0
    private var density = 0

    // ── screen metrics ──
    //
    // WHY THESE FIELDS EXIST. This path used to return a JPEG and nothing
    // else, so a caller holding that image had no way to know which pixel of
    // the screen each image pixel corresponded to. Every consumer that needed
    // the answer therefore guessed, and the guess was invisible: a model
    // returning a normalised coordinate got converted with a ratio that was
    // merely close, and the tap landed near-but-not-on the target with nothing
    // in any log to explain it.
    //
    // So the projection reports its own geometry, and reports it MEASURED
    // rather than derived. `imgW`/`imgH` are read off the bitmap that was
    // actually compressed — not recomputed on the Dart side as
    // `round(w * scale)`, because `Bitmap.createScaledBitmap` rounds and a
    // one-pixel error is enough to miss a small target.
    //
    // `setupRotation` is the rotation the VirtualDisplay was created under.
    // `createVirtualDisplay` fixes the surface geometry at that moment, so a
    // later rotation leaves the image space and the gesture space disagreeing.
    // Reporting that as `stale` is deliberate: refusing to convert is
    // recoverable, converting anyway is a silent mis-tap.

    /** Surface rotation captured when the VirtualDisplay was created. */
    @Volatile private var setupRotation = -1

    /** Width of the JPEG actually returned by the last successful capture. */
    @Volatile private var imgW = 0

    /** Height of the JPEG actually returned by the last successful capture. */
    @Volatile private var imgH = 0

    // ── F-07 continuous stream state ─────────────────────────────────────
    private data class StreamConfig(
        val sessionId: String,
        val format: String,
        val width: Int,
        val height: Int,
        val fps: Int,
        val quality: Int,
        val bitrate: Int,
    )

    private val streamLock = Any()
    // Android 14+ allows only one createVirtualDisplay() per MediaProjection
    // instance; captureFrame() and the MJPEG stream therefore share the
    // service's persistent ImageReader. Serialize acquisition between them.
    private val frameLock = Any()
    @Volatile private var streamConfig: StreamConfig? = null
    @Volatile private var streamRunning = false
    private var streamThread: HandlerThread? = null
    private var streamHandler: Handler? = null
    private var streamImageReader: ImageReader? = null
    private var streamVirtualDisplay: VirtualDisplay? = null
    private var streamCodec: MediaCodec? = null
    private var streamInputSurface: Surface? = null
    private var streamDrainThread: Thread? = null
    private val streamSeq = AtomicInteger(0)
    @Volatile private var h264Config: ByteArray? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        val m = resources.displayMetrics
        width = m.widthPixels
        height = m.heightPixels
        density = m.densityDpi
        thread = HandlerThread("khy-screen-capture").also { it.start() }
        handler = Handler(thread!!.looper)
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_START) {
            val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0)
            val data = intent.getParcelableExtra<Intent>(EXTRA_RESULT_DATA)
            if (resultCode != 0 && data != null) {
                startForegroundWithNotification()
                setupProjection(resultCode, data)
                return START_STICKY
            }
        }
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        startForegroundWithNotification()
        return START_STICKY
    }

    private fun startForegroundWithNotification() {
        val channel = NotificationChannel(CHANNEL_ID, "屏幕捕获", NotificationManager.IMPORTANCE_LOW).apply {
            description = "khy-os 看屏模式：服务运行中"
        }
        val nm = getSystemService(NOTIFICATION_SERVICE) as? NotificationManager
        nm?.createNotificationChannel(channel)

        val open = packageManager.getLaunchIntentForPackage(packageName)
        val pi = open?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
        }

        val notif = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("khy-os 看屏模式")
            .setContentText("服务运行中（点击返回）")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()

        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            @Suppress("DEPRECATION")
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun createChannel() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "屏幕捕获", NotificationManager.IMPORTANCE_LOW).apply {
            description = "khy-os 看屏模式：服务运行中"
        }
        nm.createNotificationChannel(channel)
    }

    private fun setupProjection(resultCode: Int, data: Intent) {
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        projection = mpm.getMediaProjection(resultCode, data)
        projection?.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                handler?.post { teardownProjection() }
            }
        }, handler)
        handler?.post {
            try {
                imageReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
                virtualDisplay = projection?.createVirtualDisplay(
                    "khy-screen-capture",
                    width, height, density,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    imageReader?.surface, null, null
                )
                // The surface geometry is frozen here, so this is the moment
                // the image space becomes valid. Recording it (rather than the
                // rotation at onCreate) means a rotation that happened between
                // service start and projection start is not misreported as
                // staleness.
                setupRotation = currentRotation()
            } catch (e: Exception) {
                Log.e(TAG, "setupProjection failed: ${e.message}")
            }
        }
    }

    /**
     * The projection's geometry, for converting image coordinates to screen
     * coordinates.
     *
     * TWO SCREEN SIZES ARE REPORTED ON PURPOSE. `screen_w`/`screen_h` are the
     * values the VirtualDisplay was built from — what we asked for.
     * `disp_w`/`disp_h` are the display's real size, which is the space
     * `dispatchGesture` actually addresses. On most devices these are equal;
     * where they are not (display cutout accounting, multi-window), the
     * gesture space is the real one, and a caller that used the requested size
     * would be off by the difference. Reporting both lets the Dart side notice
     * the disagreement instead of inheriting it silently.
     *
     * Never throws, never blocks on the capture thread.
     */
    fun getScreenMetrics(): Map<String, Any> {
        val dm = resources.displayMetrics
        val rot = currentRotation()
        val real = displayRealSize()
        return mapOf(
            "screen_w" to dm.widthPixels,
            "screen_h" to dm.heightPixels,
            "disp_w" to real.first,
            "disp_h" to real.second,
            "img_w" to imgW,
            "img_h" to imgH,
            "rotation" to rot,
            "setup_rotation" to setupRotation,
            "stale" to (setupRotation >= 0 && rot != setupRotation),
            "density_dpi" to dm.densityDpi,
            "source" to if (projection != null) "projection" else "none"
        )
    }

    @Suppress("DEPRECATION")
    private fun defaultDisplay(): android.view.Display? =
        (getSystemService(Context.WINDOW_SERVICE) as? WindowManager)?.defaultDisplay

    private fun currentRotation(): Int = defaultDisplay()?.rotation ?: -1

    @Suppress("DEPRECATION")
    private fun displayRealSize(): Pair<Int, Int> {
        val d = defaultDisplay() ?: return 0 to 0
        val p = android.graphics.Point()
        d.getRealSize(p)
        return p.x to p.y
    }

    fun captureFrame(): String? {
        if (projection == null || imageReader == null) return null
        val result = AtomicReference<String?>(null)
        val latch = CountDownLatch(1)
        handler?.post {
            try {
                var image = imageReader?.acquireLatestImage()
                if (image == null) {
                    Thread.sleep(200)
                    image = imageReader?.acquireLatestImage()
                }
                if (image != null) {
                    try {
                        var bmp = imageToBitmap(image, width, height)
                        bmp = scaleIfTooBig(bmp, MAX_LONG_SIDE)
                        // Measured, not derived: this is the bitmap that is
                        // about to be compressed, so these are the dimensions
                        // the caller's image coordinates live in. Recomputing
                        // them on the other side of the channel would mean
                        // duplicating the rounding in scaleIfTooBig, and a
                        // one-pixel disagreement is enough to miss a target.
                        imgW = bmp.width
                        imgH = bmp.height
                        val out = ByteArrayOutputStream()
                        bmp.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
                        result.set("data:image/jpeg;base64,${Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)}")
                        bmp.recycle()
                    } finally {
                        image.close()
                    }
                }
            } catch (t: Throwable) {
                Log.e(TAG, "captureFrame error: ${t.message}")
            } finally {
                latch.countDown()
            }
        }
        latch.await(FRAME_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        return result.get()
    }

    fun isProjectionReady(): Boolean = projection != null && imageReader != null

    fun isStreaming(): Boolean = streamRunning

    /**
     * Start a continuous MJPEG or H.264 stream for F-07.
     * Called from the background isolate's device channel; returns immediately
     * with {ok:false, code, message} when projection permission is not held.
     */
    fun startStream(options: Map<String, Any?>): Map<String, Any?> {
        if (projection == null) {
            return mapOf(
                "ok" to false,
                "code" to "SCREEN_PERMISSION_DENIED",
                "message" to "手机端未开启屏幕捕获授权：请在手机 App 里开启看屏授权（MediaProjection）后再试",
            )
        }
        val sessionId = (options["session_id"] ?: options["sessionId"] ?: "").toString().trim()
        if (sessionId.isEmpty()) {
            return mapOf("ok" to false, "code" to "VALIDATION_ERROR", "message" to "screen:start 缺少 session_id")
        }
        val format = ((options["format"] ?: "mjpeg").toString().lowercase()).let { if (it == "h264") "h264" else "mjpeg" }
        val fps = clampInt((options["fps"] as? Number)?.toInt() ?: 10, 1, 15)
        val quality = clampInt((options["quality"] as? Number)?.toInt() ?: 70, 30, 90)
        val bitrate = clampInt((options["bitrate"] as? Number)?.toInt() ?: 1500000, 150000, 4000000)
        val maxLongSide = clampInt((options["max_long_side"] as? Number)?.toInt() ?: 1280, 480, 1280)
        val requestedW = (options["width"] as? Number)?.toInt() ?: 0
        val requestedH = (options["height"] as? Number)?.toInt() ?: 0
        val metrics = resources.displayMetrics
        var w = if (requestedW > 0) requestedW else metrics.widthPixels
        var h = if (requestedH > 0) requestedH else metrics.heightPixels
        if (w <= 0 || h <= 0) {
            return mapOf("ok" to false, "code" to "SCREEN_UNAVAILABLE", "message" to "无法读取屏幕尺寸：请重启 App 后重试")
        }
        val longSide = maxOf(w, h)
        if (longSide > maxLongSide) {
            val scale = maxLongSide.toDouble() / longSide
            w = maxOf(160, Math.round(w * scale).toInt())
            h = maxOf(160, Math.round(h * scale).toInt())
        }
        // MediaCodec requires even dimensions.
        w = w - (w % 2)
        h = h - (h % 2)
        val cfg = StreamConfig(sessionId, format, w, h, fps, quality, bitrate)

        synchronized(streamLock) {
            if (streamRunning) stopStreamLocked("replaced")
            streamConfig = cfg
            streamRunning = true
            streamSeq.set(0)
            h264Config = null
            try {
                if (format == "h264") startH264Locked(cfg) else startMjpegLocked(cfg)
            } catch (t: Throwable) {
                Log.e(TAG, "startStream failed: ${t.message}")
                stopStreamLocked("error")
                return mapOf(
                    "ok" to false,
                    "code" to "SCREEN_UNAVAILABLE",
                    "message" to "手机端屏幕串流启动失败（${format}）：${t.message ?: t.javaClass.simpleName}",
                )
            }
        }
        emitStreamState(cfg, "started", extra = mapOf("encoder" to if (format == "h264") "mediacodec-avc" else "jpeg"))
        return mapOf(
            "ok" to true,
            "session_id" to sessionId,
            "format" to format,
            "width" to w,
            "height" to h,
            "fps" to fps,
        )
    }

    fun stopStream(reason: String = "stopped"): Map<String, Any?> {
        synchronized(streamLock) {
            if (!streamRunning && streamConfig == null) {
                return mapOf("ok" to true, "stopped" to false)
            }
            stopStreamLocked(reason)
        }
        return mapOf("ok" to true, "stopped" to true)
    }

    private fun startMjpegLocked(cfg: StreamConfig) {
        if (imageReader == null || virtualDisplay == null) {
            throw IllegalStateException("屏幕捕获 VirtualDisplay 未就绪")
        }
        val loopThread = HandlerThread("khy-screen-stream-${cfg.sessionId}").also { it.start() }
        streamThread = loopThread
        val loopHandler = Handler(loopThread.looper)
        streamHandler = loopHandler
        val intervalMs = maxOf(16L, (1000L / cfg.fps).toLong())
        val maxSide = maxOf(cfg.width, cfg.height)
        val runnable = object : Runnable {
            override fun run() {
                val current = streamConfig
                if (!streamRunning || current == null || current.sessionId != cfg.sessionId) return
                val tickStart = SystemClock.elapsedRealtime()
                var bmp: Bitmap? = null
                try {
                    synchronized(frameLock) {
                        val image = imageReader?.acquireLatestImage()
                        if (image != null) {
                            try {
                                bmp = imageToBitmap(image, image.width, image.height)
                            } finally {
                                image.close()
                            }
                        }
                    }
                    val captured = bmp
                    if (captured != null) {
                        val scaled = if (maxOf(captured.width, captured.height) > maxSide) {
                            scaleIfTooBig(captured, maxSide)
                        } else {
                            captured
                        }
                        imgW = scaled.width
                        imgH = scaled.height
                        val out = ByteArrayOutputStream()
                        scaled.compress(Bitmap.CompressFormat.JPEG, cfg.quality, out)
                        val bytes = out.toByteArray()
                        scaled.recycle()
                        ScreenStreamBridge.emit(
                            mapOf(
                                "kind" to "frame",
                                "session_id" to cfg.sessionId,
                                "frame_kind" to 1,
                                "seq" to streamSeq.incrementAndGet(),
                                "ts" to System.currentTimeMillis(),
                                "bytes" to bytes,
                            ),
                        )
                    }
                } catch (t: Throwable) {
                    bmp?.let { if (!it.isRecycled) it.recycle() }
                    Log.e(TAG, "mjpeg stream frame error: ${t.message}")
                    if (streamRunning) {
                        val currentCfg = streamConfig
                        if (currentCfg != null && currentCfg.sessionId == cfg.sessionId) {
                            synchronized(streamLock) {
                                if (streamRunning) stopStreamLocked("error")
                            }
                        }
                        return
                    }
                }
                if (streamRunning) {
                    val elapsed = SystemClock.elapsedRealtime() - tickStart
                    loopHandler.postDelayed(this, maxOf(0L, intervalMs - elapsed))
                }
            }
        }
        loopHandler.post(runnable)
    }

    private fun startH264Locked(cfg: StreamConfig) {
        val format = MediaFormat.createVideoFormat("video/avc", cfg.width, cfg.height)
        format.setInteger(MediaFormat.KEY_BIT_RATE, cfg.bitrate)
        format.setInteger(MediaFormat.KEY_FRAME_RATE, cfg.fps)
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
        val codec = MediaCodec.createEncoderByType("video/avc")
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val surface = codec.createInputSurface()
        codec.start()
        streamCodec = codec
        streamInputSurface = surface
        val vd = projection?.createVirtualDisplay(
            "khy-screen-stream-h264",
            cfg.width,
            cfg.height,
            density,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            surface,
            null,
            null,
        )
        if (vd == null) throw IllegalStateException("H.264 VirtualDisplay 创建失败")
        streamVirtualDisplay = vd
        val drain = Thread({
            val info = MediaCodec.BufferInfo()
            while (streamRunning && streamConfig?.sessionId == cfg.sessionId) {
                val enc = streamCodec ?: break
                try {
                    val outIndex = enc.dequeueOutputBuffer(info, 10000)
                    if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
                    if (outIndex >= 0) {
                        val buf = enc.getOutputBuffer(outIndex)
                        if (buf != null && info.size > 0) {
                            val data = ByteArray(info.size)
                            buf.position(info.offset)
                            buf.get(data, 0, info.size)
                            if ((info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                                h264Config = data
                            } else {
                                val key = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
                                val config = h264Config
                                val payload = if (key && config != null && config.isNotEmpty()) {
                                    val combined = ByteArray(config.size + data.size)
                                    System.arraycopy(config, 0, combined, 0, config.size)
                                    System.arraycopy(data, 0, combined, config.size, data.size)
                                    combined
                                } else data
                                ScreenStreamBridge.emit(
                                    mapOf(
                                        "kind" to "frame",
                                        "session_id" to cfg.sessionId,
                                        "frame_kind" to if (key) 2 else 3,
                                        "seq" to streamSeq.incrementAndGet(),
                                        "ts" to System.currentTimeMillis(),
                                        "bytes" to payload,
                                    ),
                                )
                            }
                        }
                        enc.releaseOutputBuffer(outIndex, false)
                    }
                } catch (t: Throwable) {
                    if (streamRunning && streamConfig?.sessionId == cfg.sessionId) {
                        Log.e(TAG, "h264 drain error: ${t.message}")
                        synchronized(streamLock) {
                            if (streamRunning && streamConfig?.sessionId == cfg.sessionId) {
                                stopStreamLocked("error")
                            }
                        }
                    }
                    break
                }
            }
        }, "khy-h264-drain-${cfg.sessionId}")
        drain.isDaemon = true
        streamDrainThread = drain
        drain.start()
    }

    private fun stopStreamLocked(reason: String) {
        val cfg = streamConfig
        streamRunning = false
        streamHandler?.removeCallbacksAndMessages(null)
        streamConfig = null
        try { streamVirtualDisplay?.release() } catch (_: Throwable) {}
        streamVirtualDisplay = null
        try { streamImageReader?.close() } catch (_: Throwable) {}
        streamImageReader = null
        val codec = streamCodec
        streamCodec = null
        if (codec != null) {
            try { codec.stop() } catch (_: Throwable) {}
            try { codec.release() } catch (_: Throwable) {}
        }
        try { streamInputSurface?.release() } catch (_: Throwable) {}
        streamInputSurface = null
        try { streamDrainThread?.interrupt() } catch (_: Throwable) {}
        streamDrainThread = null
        streamHandler?.looper?.quitSafely()
        streamHandler = null
        streamThread?.quitSafely()
        streamThread = null
        h264Config = null
        if (cfg != null) {
            val terminal = if (reason == "error") "error" else "stopped"
            val extra = HashMap<String, Any?>()
            extra["message"] = reason
            if (terminal == "error") {
                extra["code"] = "SCREEN_UNAVAILABLE"
                extra["message"] = "手机端屏幕采集异常：$reason"
            }
            emitStreamState(cfg, terminal, extra = extra)
        }
    }

    private fun emitStreamState(cfg: StreamConfig, state: String, extra: Map<String, Any?> = emptyMap()) {
        val event = HashMap<String, Any?>()
        event["kind"] = "state"
        event["session_id"] = cfg.sessionId
        event["state"] = state
        event["format"] = cfg.format
        event["width"] = cfg.width
        event["height"] = cfg.height
        event["fps"] = cfg.fps
        event["rotation"] = currentRotation()
        event["timestamp"] = System.currentTimeMillis()
        for ((k, v) in extra) event[k] = v
        ScreenStreamBridge.emit(event)
    }

    private fun clampInt(value: Int, min: Int, max: Int): Int = if (value < min) min else if (value > max) max else value

    fun teardownProjection() {
        synchronized(streamLock) {
            if (streamRunning || streamConfig != null) stopStreamLocked("projection_stopped")
        }
        virtualDisplay?.release()
        virtualDisplay = null
        imageReader?.close()
        imageReader = null
        projection?.stop()
        projection = null
        // The image space dies with the projection. Leaving the old numbers
        // here would make the next captureFrame look like it had metrics when
        // the geometry it describes no longer exists.
        imgW = 0
        imgH = 0
        setupRotation = -1
    }

    override fun onDestroy() {
        handler?.post { teardownProjection() }
        thread?.quitSafely()
        instance = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun imageToBitmap(image: Image, w: Int, h: Int): Bitmap {
        val planes = image.planes
        val buffer = planes[0].buffer
        val pixelStride = planes[0].pixelStride
        val rowStride = planes[0].rowStride
        val rowPadding = rowStride - pixelStride * w
        val bitmap = Bitmap.createBitmap(w + rowPadding / pixelStride, h, Bitmap.Config.ARGB_8888)
        bitmap.copyPixelsFromBuffer(buffer)
        return if (rowPadding != 0) {
            val cropped = Bitmap.createBitmap(bitmap, 0, 0, w, h)
            bitmap.recycle()
            cropped
        } else {
            bitmap
        }
    }

    private fun scaleIfTooBig(bmp: Bitmap, maxLongSide: Int): Bitmap {
        val w = bmp.width
        val h = bmp.height
        if (maxOf(w, h) <= maxLongSide) return bmp
        val scale = maxLongSide.toDouble() / maxOf(w, h)
        val scaled = Bitmap.createScaledBitmap(bmp, Math.round(w * scale).toInt(), Math.round(h * scale).toInt(), true)
        if (scaled !== bmp) bmp.recycle()
        return scaled
    }
}
