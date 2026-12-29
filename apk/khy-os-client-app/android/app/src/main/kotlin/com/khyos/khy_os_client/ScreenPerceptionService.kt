package com.khyos.khy_os_client

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Path
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.DisplayMetrics
import android.view.Display
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.khyos.khy_os_client.bridge.ScreenOcr
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Screen perception base for the screen-as-API tool.
 *
 * WHY this is a base class: the app already ships exactly one enabled
 * accessibility service (KhyAccessibilityService, declared in the manifest and
 * consented to by the user). Asking for a second accessibility grant would be a
 * worse security trade than inheriting the perception contract from the service
 * the user already consented to. KhyAccessibilityService extends this class, so
 * the active object at runtime is a ScreenPerceptionService that is an
 * AccessibilityService.
 */
open class ScreenPerceptionService : AccessibilityService() {

    internal data class PerceptionNode(
        val ref: String,
        val path: String,
        val parentRef: String?,
        val text: String,
        val contentDescription: String,
        val className: String,
        val viewIdResourceName: String,
        val clickable: Boolean,
        val enabled: Boolean,
        val editable: Boolean,
        val password: Boolean,
        val scrollable: Boolean,
        val focused: Boolean,
        val visibleToUser: Boolean,
        val boundsDevice: Rect,
        val identityFingerprint: String,
        val packageName: String,
        val windowId: Int,
    )

    internal data class OcrLine(
        val ref: String,
        val text: String,
        val left: Int,
        val top: Int,
        val right: Int,
        val bottom: Int,
        val centerX: Int,
        val centerY: Int,
    )

    internal data class SnapshotRecord(
        val displayId: Int,
        val capturedAtMs: Long,
        val foregroundPackage: String,
        val windowId: Int,
        val screenWidth: Int,
        val screenHeight: Int,
        val imageWidth: Int,
        val imageHeight: Int,
        val scaleX: Double,
        val scaleY: Double,
        val treeQuality: String,
        val nodes: Map<String, PerceptionNode>,
        val ocrLines: List<OcrLine> = emptyList(),
    )

    internal data class UiSignature(
        val foregroundPackage: String,
        val windowId: Int,
        val keyTextsHash: String,
        val keyTextCount: Int,
    )

    internal data class NodeResolution(
        val node: AccessibilityNodeInfo?,
        val failure: String?,
        val message: String?,
    )

    internal data class GestureOutcome(
        val accepted: Boolean,
        val completed: Boolean,
        val dispatchMayHaveOccurred: Boolean,
        val code: String,
    )

    companion object {
        private const val MAX_NODES = 800
        private const val MAX_DEPTH = 32
        private const val TREE_BUDGET_MS = 500L
        private const val SCREENSHOT_WAIT_MS = 1100L
        private const val OCR_WAIT_MS = 900L
        private const val GESTURE_WAIT_MS = 900L

        @Volatile
        private var activeService: ScreenPerceptionService? = null

        internal fun active(): ScreenPerceptionService? = activeService

        fun isReady(): Boolean = activeService != null

        private fun attach(service: ScreenPerceptionService) {
            activeService = service
        }

        private fun detach(service: ScreenPerceptionService) {
            if (activeService === service) activeService = null
        }
    }

    @Volatile
    internal var lastSnapshot: SnapshotRecord? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        attach(this)
    }

    override fun onUnbind(intent: Intent?): Boolean {
        detach(this)
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        lastSnapshot = null
        detach(this)
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

    override fun onInterrupt() {}

    internal fun screenMetricsFor(displayId: Int): DisplayMetrics? {
        if (displayId < 0) return null
        if (Build.VERSION.SDK_INT < 30) {
            return if (displayId == Display.DEFAULT_DISPLAY) resources.displayMetrics else null
        }
        val manager = getSystemService(DisplayManager::class.java) ?: return null
        val display = manager.getDisplay(displayId) ?: return null
        val context = try { createDisplayContext(display) } catch (_: Throwable) { return null }
        val metrics = DisplayMetrics()
        return try {
            val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            windowManager?.defaultDisplay?.getRealMetrics(metrics)
            if (metrics.widthPixels > 0 && metrics.heightPixels > 0) metrics else null
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Capture a snapshot from the active accessibility service. Tree collection
     * and screenshot capture run concurrently; both coordinate spaces are mapped
     * to the encoded screenshot image space before leaving this class.
     */
    fun captureSnapshot(options: JSONObject = JSONObject()): JSONObject {
        val displayId = options.optInt("displayId", Display.DEFAULT_DISPLAY)
        val maxSide = clamp(options.optInt("maxSide", 1280), 480, 2560)
        val quality = clamp(options.optInt("quality", 65), 20, 95)
        val capturedAt = System.currentTimeMillis()
        val metrics = screenMetricsFor(displayId)
        if (metrics == null) {
            return failureSnapshot("display_metrics_unavailable", "无法读取当前屏幕尺寸", displayId, capturedAt)
        }
        val screenW = metrics.widthPixels
        val screenH = metrics.heightPixels
        if (screenW <= 0 || screenH <= 0) {
            return failureSnapshot("display_metrics_unavailable", "当前屏幕尺寸无效", displayId, capturedAt)
        }

        val shotRef = AtomicReference<RawShot?>()
        val treeRef = AtomicReference<TreeCapture?>()
        val shotLatch = CountDownLatch(1)
        val treeLatch = CountDownLatch(1)
        val shotThread = Thread({
            try {
                shotRef.set(captureRawScreenshot(displayId))
            } catch (t: Throwable) {
                shotRef.set(RawShot(null, "takeScreenshot", "截图异常：" + t.javaClass.simpleName))
            } finally {
                shotLatch.countDown()
            }
        }, "khy-screen-snapshot-shot").apply { isDaemon = true; start() }
        val treeThread = Thread({
            try {
                treeRef.set(collectNodeTree(displayId))
            } catch (t: Throwable) {
                treeRef.set(TreeCapture(null, "", -1, emptyList(), emptyList(), 0, 0, "树采集异常：" + t.javaClass.simpleName))
            } finally {
                treeLatch.countDown()
            }
        }, "khy-screen-snapshot-tree").apply { isDaemon = true; start() }
        val shotDone = shotLatch.await(SCREENSHOT_WAIT_MS, TimeUnit.MILLISECONDS)
        val treeDone = treeLatch.await(TREE_BUDGET_MS + 250L, TimeUnit.MILLISECONDS)
        if (!shotDone) shotThread.interrupt()
        if (!treeDone) treeThread.interrupt()
        val rawShot = if (shotDone) shotRef.get() else RawShot(null, "takeScreenshot", "截图超时")
        val tree = if (treeDone) treeRef.get() else TreeCapture(null, "", -1, emptyList(), emptyList(), 0, 0, "树采集超时")

        val bitmap = rawShot?.bitmap
        val imageSize = bitmap?.let { fitImageSize(it.width, it.height, maxSide) }
        val encodedBitmap: Bitmap? = if (bitmap != null && imageSize != null) {
            if (bitmap.width == imageSize.first && bitmap.height == imageSize.second) {
                bitmap
            } else {
                val scaled = Bitmap.createScaledBitmap(bitmap, imageSize.first, imageSize.second, true)
                bitmap.recycle()
                scaled
            }
        } else {
            bitmap
        }
        val imageW = encodedBitmap?.width ?: 0
        val imageH = encodedBitmap?.height ?: 0
        val scaleX = if (imageW > 0) imageW.toDouble() / screenW.toDouble() else 1.0
        val scaleY = if (imageH > 0) imageH.toDouble() / screenH.toDouble() else 1.0

        var screenshotB64: String? = null
        var screenshotBytes = 0
        if (encodedBitmap != null) {
            try {
                val out = ByteArrayOutputStream()
                encodedBitmap.compress(Bitmap.CompressFormat.JPEG, quality, out)
                val bytes = out.toByteArray()
                screenshotBytes = bytes.size
                screenshotB64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
            } catch (_: Throwable) {
                screenshotB64 = null
            }
        }

        val fgPackage = tree?.foregroundPackage.orEmpty()
        val nodeList = tree?.nodes ?: emptyList()
        val rootChildCount = tree?.rootChildCount ?: 0
        val clickableCount = tree?.clickableCount ?: 0
        val treeQuality = if (nodeList.isEmpty() || rootChildCount == 0 || clickableCount < 3) "partial" else "full"
        val truncated = tree?.truncated == true
        val windowId = tree?.windowId ?: -1

        var ocrLines: List<OcrLine> = emptyList()
        var ocrUsed = false
        var ocrPending = false
        var ocrError: String? = null
        if (encodedBitmap != null && treeQuality == "partial") {
            val ocrResult = AtomicReference<List<OcrLine>?>()
            val ocrErrorRef = AtomicReference<String?>()
            val ocrLatch = CountDownLatch(1)
            val bitmapForOcr = encodedBitmap
            val ocrThread = Thread({
                try {
                    ocrResult.set(recognizeOcrLines(bitmapForOcr))
                } catch (t: Throwable) {
                    ocrErrorRef.set("OCR 失败：" + t.javaClass.simpleName)
                } finally {
                    try { bitmapForOcr.recycle() } catch (_: Throwable) {}
                    ocrLatch.countDown()
                }
            }, "khy-screen-snapshot-ocr").apply { isDaemon = true; start() }
            if (ocrLatch.await(OCR_WAIT_MS, TimeUnit.MILLISECONDS)) {
                ocrLines = ocrResult.get() ?: emptyList()
                ocrUsed = ocrLines.isNotEmpty()
                ocrError = ocrErrorRef.get()
            } else {
                ocrPending = true
            }
        } else {
            encodedBitmap?.recycle()
        }

        val nodeMap = LinkedHashMap<String, PerceptionNode>()
        val nodesJson = JSONArray()
        for (node in nodeList) {
            nodeMap[node.ref] = node
            nodesJson.put(nodeToJson(node, scaleX, scaleY, imageW, imageH))
        }
        val regionsJson = computeRegions(nodeList, scaleX, scaleY, 12)
        val ocrJson = JSONArray()
        for (line in ocrLines) {
            ocrJson.put(JSONObject()
                .put("ref", line.ref)
                .put("text", line.text)
                .put("bounds", JSONObject()
                    .put("left", line.left)
                    .put("top", line.top)
                    .put("right", line.right)
                    .put("bottom", line.bottom)
                    .put("x", line.left)
                    .put("y", line.top)
                    .put("w", maxOf(0, line.right - line.left))
                    .put("h", maxOf(0, line.bottom - line.top)))
                .put("center", JSONObject().put("x", line.centerX).put("y", line.centerY))
                .put("centerX", line.centerX)
                .put("centerY", line.centerY))
        }

        val record = SnapshotRecord(
            displayId = displayId,
            capturedAtMs = capturedAt,
            foregroundPackage = fgPackage,
            windowId = windowId,
            screenWidth = screenW,
            screenHeight = screenH,
            imageWidth = imageW,
            imageHeight = imageH,
            scaleX = scaleX,
            scaleY = scaleY,
            treeQuality = treeQuality,
            nodes = nodeMap,
            ocrLines = ocrLines,
        )
        lastSnapshot = record

        val out = JSONObject()
        out.put("ok", true)
        out.put("success", true)
        out.put("code", "ok")
        out.put("message", "快照完成")
        out.put("screenshotBase64", screenshotB64 ?: "")
        out.put("screenshotMime", "image/jpeg")
        out.put("screenshotBytes", screenshotBytes)
        out.put("screenshotSource", rawShot?.source ?: "unavailable")
        out.put("screenshotAvailable", screenshotB64 != null)
        out.put("treeNodes", nodesJson)
        out.put("regions", regionsJson)
        out.put("regionsAvailable", regionsJson.length() > 0)
        out.put("ocrLines", ocrJson)
        out.put("ocrUsed", ocrUsed)
        out.put("ocrPending", ocrPending)
        if (ocrError != null) out.put("ocrError", ocrError)
        out.put("treeQuality", treeQuality)
        out.put("screenWidth", screenW)
        out.put("screenHeight", screenH)
        out.put("imageWidth", imageW)
        out.put("imageHeight", imageH)
        out.put("scale", scaleX)
        out.put("scaleY", scaleY)
        out.put("displayId", displayId)
        out.put("timestamp", capturedAt)
        out.put("foregroundPackage", fgPackage)
        out.put("windowId", windowId)
        out.put("rootChildCount", rootChildCount)
        out.put("clickableCount", clickableCount)
        out.put("truncated", truncated)
        if (rawShot?.error != null) out.put("screenshotError", rawShot.error)
        if (tree?.error != null) out.put("treeError", tree.error)
        return out
    }

    private fun failureSnapshot(code: String, message: String, displayId: Int, ts: Long): JSONObject {
        return JSONObject()
            .put("ok", false)
            .put("success", false)
            .put("code", code)
            .put("message", message)
            .put("screenshotBase64", "")
            .put("screenshotMime", "image/jpeg")
            .put("screenshotAvailable", false)
            .put("treeNodes", JSONArray())
            .put("regions", JSONArray())
            .put("regionsAvailable", false)
            .put("ocrLines", JSONArray())
            .put("ocrUsed", false)
            .put("treeQuality", "partial")
            .put("screenWidth", 0)
            .put("screenHeight", 0)
            .put("imageWidth", 0)
            .put("imageHeight", 0)
            .put("scale", 1.0)
            .put("scaleY", 1.0)
            .put("displayId", displayId)
            .put("timestamp", ts)
            .put("foregroundPackage", "")
    }

    private data class RawShot(val bitmap: Bitmap?, val source: String, val error: String?)

    private data class TreeCapture(
        val root: AccessibilityWindowInfo?,
        val foregroundPackage: String,
        val windowId: Int,
        val nodes: List<PerceptionNode>,
        val rawBounds: List<Rect> = emptyList(),
        val rootChildCount: Int,
        val clickableCount: Int,
        val error: String?,
        val truncated: Boolean = false,
    )

    private fun captureRawScreenshot(displayId: Int): RawShot {
        if (Build.VERSION.SDK_INT < 30) {
            val capture = ScreenCaptureService.instance
            if (capture == null || !capture.isProjectionReady()) {
                return RawShot(null, "media_projection", "Android 10 截图降级需要先一次性授权屏幕捕获（MediaProjection）")
            }
            val dataUrl = capture.captureFrame()
                ?: return RawShot(null, "media_projection", "MediaProjection 截图失败或超时")
            return try {
                val comma = dataUrl.indexOf(',')
                val payload = if (comma >= 0) dataUrl.substring(comma + 1) else dataUrl
                val bytes = Base64.decode(payload, Base64.DEFAULT)
                val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                if (bmp == null) RawShot(null, "media_projection", "MediaProjection 截图无法解码")
                else RawShot(bmp, "media_projection", null)
            } catch (t: Throwable) {
                RawShot(null, "media_projection", "MediaProjection 截图异常：" + t.javaClass.simpleName)
            }
        }
        if (displayId < 0) return RawShot(null, "takeScreenshot", "显示器标识无效")
        val latch = CountDownLatch(1)
        val result = AtomicReference<RawShot?>(null)
        try {
            takeScreenshot(
                displayId,
                java.util.concurrent.Executor { it.run() },
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onSuccess(shot: AccessibilityService.ScreenshotResult) {
                        try {
                            val hb = shot.hardwareBuffer
                            val wrapped = Bitmap.wrapHardwareBuffer(hb, shot.colorSpace)
                            hb.close()
                            if (wrapped == null) {
                                result.set(RawShot(null, "takeScreenshot", "takeScreenshot 包装失败"))
                            } else {
                                val copy = wrapped.copy(Bitmap.Config.ARGB_8888, false)
                                wrapped.recycle()
                                result.set(
                                    if (copy == null) RawShot(null, "takeScreenshot", "takeScreenshot 复制失败")
                                    else RawShot(copy, "takeScreenshot", null)
                                )
                            }
                        } catch (t: Throwable) {
                            result.set(RawShot(null, "takeScreenshot", "takeScreenshot 处理失败：" + t.javaClass.simpleName))
                        } finally {
                            latch.countDown()
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        result.set(RawShot(null, "takeScreenshot", "takeScreenshot 失败 errorCode=$errorCode"))
                        latch.countDown()
                    }
                },
            )
        } catch (t: Throwable) {
            return RawShot(null, "takeScreenshot", "takeScreenshot 调用失败：" + t.javaClass.simpleName)
        }
        if (!latch.await(SCREENSHOT_WAIT_MS, TimeUnit.MILLISECONDS)) {
            return RawShot(null, "takeScreenshot", "takeScreenshot 超时")
        }
        return result.get() ?: RawShot(null, "takeScreenshot", "takeScreenshot 无结果")
    }

    private fun collectNodeTree(displayId: Int): TreeCapture {
        val deadline = SystemClock.elapsedRealtime() + TREE_BUDGET_MS
        val root = try { rootInActiveWindow } catch (_: Throwable) { null }
        val fallbackWindow = if (root == null) activeWindow(displayId) else null
        val activeRoot = root ?: fallbackWindow?.root
        val pkg = activeRoot?.packageName?.toString().orEmpty()
        val windowId = try { activeRoot?.windowId ?: -1 } catch (_: Throwable) { -1 }
        if (activeRoot == null) {
            return TreeCapture(null, pkg, windowId, emptyList(), rootChildCount = 0, clickableCount = 0, error = "root_unavailable")
        }
        val nodes = ArrayList<PerceptionNode>(MAX_NODES)
        var clickableCount = 0
        var truncated = false
        val rootChildCount = try { activeRoot.childCount } catch (_: Throwable) { 0 }
        data class Frame(val node: AccessibilityNodeInfo, val ref: String, val parentRef: String?, val depth: Int, val nextChild: Int = -1, val visited: Boolean = false)
        val stack = ArrayDeque<Frame>()
        stack.addLast(Frame(activeRoot, "r", null, 0))
        while (stack.isNotEmpty()) {
            if (SystemClock.elapsedRealtime() >= deadline || nodes.size >= MAX_NODES) {
                truncated = true
                break
            }
            val frame = stack.removeLast()
            if (!frame.visited) {
                val rect = Rect()
                try { frame.node.getBoundsInScreen(rect) } catch (_: Throwable) {}
                val text = try { frame.node.text?.toString().orEmpty() } catch (_: Throwable) { "" }
                val desc = try { frame.node.contentDescription?.toString().orEmpty() } catch (_: Throwable) { "" }
                val cls = try { frame.node.className?.toString().orEmpty() } catch (_: Throwable) { "" }
                val clickable = try { frame.node.isClickable } catch (_: Throwable) { false }
                val enabled = try { frame.node.isEnabled } catch (_: Throwable) { false }
                val editable = try { frame.node.isEditable } catch (_: Throwable) { false }
                val password = try { frame.node.isPassword } catch (_: Throwable) { false }
                val scrollable = try { frame.node.isScrollable } catch (_: Throwable) { false }
                val focused = try { frame.node.isFocused } catch (_: Throwable) { false }
                val visible = try { frame.node.isVisibleToUser } catch (_: Throwable) { true }
                val childCount = try { frame.node.childCount } catch (_: Throwable) { 0 }
                // Keep off-screen RecyclerView rows out of the planner snapshot:
                // their refs cannot be clicked and their zero-area bounds would
                // otherwise look like clickable targets at the top-left corner.
                if (visible && !rect.isEmpty) {
                    if (clickable) clickableCount++
                    nodes.add(
                        PerceptionNode(
                            ref = frame.ref,
                            path = frame.ref,
                            parentRef = frame.parentRef,
                            text = text,
                            contentDescription = desc,
                            className = cls,
                            viewIdResourceName = try { frame.node.viewIdResourceName.orEmpty() } catch (_: Throwable) { "" },
                            clickable = clickable,
                            enabled = enabled,
                            editable = editable,
                            password = password,
                            scrollable = scrollable,
                            focused = focused,
                            visibleToUser = visible,
                            boundsDevice = rect,
                            identityFingerprint = identityDigest(frame.node, rect),
                            packageName = try { frame.node.packageName?.toString().orEmpty() } catch (_: Throwable) { pkg },
                            windowId = try { frame.node.windowId } catch (_: Throwable) { windowId },
                        )
                    )
                }
                if (childCount > 0 && frame.depth < MAX_DEPTH) {
                    // Push children in reverse so the pre-order ref path is deterministic.
                    val children = ArrayList<Pair<Int, Frame>>(minOf(childCount, MAX_NODES - nodes.size))
                    for (index in childCount - 1 downTo 0) {
                        if (nodes.size + children.size >= MAX_NODES) {
                            truncated = true
                            break
                        }
                        val child = try { frame.node.getChild(index) } catch (_: Throwable) { null } ?: continue
                        children.add(Pair(index, Frame(child, "${frame.ref}.$index", frame.ref, frame.depth + 1)))
                    }
                    for (pair in children) stack.addLast(pair.second)
                } else if (childCount > 0) {
                    truncated = true
                }
            }
        }
        return TreeCapture(null, pkg, windowId, nodes, rootChildCount = rootChildCount, clickableCount = clickableCount, error = null, truncated = truncated)
    }

    private fun activeWindow(displayId: Int): AccessibilityWindowInfo? {
        return try {
            val list = windows ?: return null
            list.filter { info ->
                (Build.VERSION.SDK_INT < 30 || info.displayId == displayId)
            }.firstOrNull { it.isActive && it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
                ?: list.firstOrNull { it.isActive && it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
        } catch (_: Throwable) {
            null
        }
    }

    private fun activeWindowPackage(displayId: Int): String {
        val info = activeWindow(displayId) ?: return ""
        return try { info.root?.packageName?.toString().orEmpty() } catch (_: Throwable) { "" }
    }

    /**
     * Offline ML Kit Chinese/Latin OCR lines in the screenshot image space.
     * Only called when node-tree quality is partial.
     */
    private fun recognizeOcrLines(bitmap: Bitmap): List<OcrLine> {
        val result = ScreenOcr.recognize(bitmap, bitmap.width, bitmap.height)
        val blocks = result.optJSONArray("blocks") ?: return emptyList()
        val out = ArrayList<OcrLine>(blocks.length())
        for (i in 0 until blocks.length()) {
            val row = blocks.optJSONObject(i) ?: continue
            val text = row.optString("text", "").trim()
            if (text.isEmpty()) continue
            val bounds = row.optJSONObject("bounds") ?: continue
            val x = bounds.optInt("x", 0)
            val y = bounds.optInt("y", 0)
            val w = bounds.optInt("w", 0)
            val h = bounds.optInt("h", 0)
            val left = x.coerceIn(0, bitmap.width)
            val top = y.coerceIn(0, bitmap.height)
            val right = (x + w).coerceIn(left, bitmap.width)
            val bottom = (y + h).coerceIn(top, bitmap.height)
            out.add(
                OcrLine(
                    ref = "ocr:$i",
                    text = text,
                    left = left,
                    top = top,
                    right = right,
                    bottom = bottom,
                    centerX = row.optInt("centerX", (left + right) / 2).coerceIn(0, bitmap.width),
                    centerY = row.optInt("centerY", (top + bottom) / 2).coerceIn(0, bitmap.height),
                )
            )
        }
        return out
    }

    private fun fitImageSize(rawW: Int, rawH: Int, maxSide: Int): Pair<Int, Int> {
        if (rawW <= 0 || rawH <= 0) return Pair(0, 0)
        val longest = maxOf(rawW, rawH)
        if (maxSide <= 0 || longest <= maxSide) return Pair(rawW, rawH)
        val ratio = maxSide.toDouble() / longest.toDouble()
        return Pair(maxOf(1, Math.round(rawW * ratio).toInt()), maxOf(1, Math.round(rawH * ratio).toInt()))
    }

    private fun computeRegions(
        nodes: List<PerceptionNode>,
        scaleX: Double,
        scaleY: Double,
        maxRegions: Int,
    ): JSONArray {
        val out = JSONArray()
        if (nodes.isEmpty() || maxRegions <= 0) return out
        data class Box(val left: Int, val top: Int, val right: Int, val bottom: Int) {
            val w get() = (right - left).coerceAtLeast(0)
            val h get() = (bottom - top).coerceAtLeast(0)
            val area get() = w * h
        }
        data class Pick(
            val node: PerceptionNode,
            val box: Box,
            val label: String,
            val role: String,
            val clickable: Boolean,
        )
        val candidates = ArrayList<Pick>()
        for (node in nodes) {
            if (node.password || !node.visibleToUser) continue
            val left = Math.round(node.boundsDevice.left * scaleX).toInt()
            val top = Math.round(node.boundsDevice.top * scaleY).toInt()
            val right = Math.round(node.boundsDevice.right * scaleX).toInt()
            val bottom = Math.round(node.boundsDevice.bottom * scaleY).toInt()
            if (right <= left || bottom <= top) continue
            val label = listOf(node.text, node.contentDescription, node.className)
                .firstOrNull { it.isNotBlank() }
                ?.take(48)
                ?: "区域"
            val role = node.className.substringAfterLast('.', node.className).take(48)
            candidates.add(Pick(node, Box(left, top, right, bottom), label, role, node.clickable))
        }
        candidates.sortByDescending { it.box.area }
        val picked = ArrayList<Pick>()
        for (candidate in candidates) {
            if (picked.size >= maxRegions) break
            val overlaps = picked.any { existing ->
                val ix = maxOf(candidate.box.left, existing.box.left)
                val iy = maxOf(candidate.box.top, existing.box.top)
                val ix2 = minOf(candidate.box.right, existing.box.right)
                val iy2 = minOf(candidate.box.bottom, existing.box.bottom)
                val iw = (ix2 - ix).coerceAtLeast(0)
                val ih = (iy2 - iy).coerceAtLeast(0)
                val inter = iw * ih
                inter > 0 && inter.toDouble() / candidate.box.area > 0.5
            }
            if (overlaps) continue
            picked.add(candidate)
        }
        // No usable anchors: fall back to a coarse screen grid so the API still
        // returns a page layout without OCR or a usable accessibility tree.
        if (picked.isEmpty()) {
            val w = 1080
            val h = 2340
            for (row in 0 until 3) {
                for (col in 0 until 3) {
                    val x = col * w / 3
                    val y = row * h / 3
                    out.put(JSONObject()
                        .put("id", "grid:${row * 3 + col + 1}")
                        .put("label", listOf("左上", "中上", "右上", "左中", "正中", "右中", "左下", "中下", "右下")[row * 3 + col])
                        .put("role", "page_grid")
                        .put("bounds", JSONObject().put("x", x).put("y", y).put("w", w / 3).put("h", h / 3))
                        .put("nodeRefs", JSONArray())
                        .put("clickableRefs", JSONArray())
                        .put("packageName", nodes.firstOrNull()?.packageName ?: ""))
                }
            }
            return out
        }
        picked.forEachIndexed { index, pick ->
            out.put(JSONObject()
                .put("id", "region:${index + 1}")
                .put("label", pick.label)
                .put("role", pick.role)
                .put("clickable", pick.clickable)
                .put("bounds", JSONObject()
                    .put("x", pick.box.left)
                    .put("y", pick.box.top)
                    .put("w", pick.box.w)
                    .put("h", pick.box.h))
                .put("nodeRefs", JSONArray().put(pick.node.ref))
                .put("clickableRefs", JSONArray().let {
                    if (pick.clickable) it.put(pick.node.ref) else it
                })
                .put("packageName", pick.node.packageName))
        }
        return out
    }

    private fun nodeToJson(node: PerceptionNode, scaleX: Double, scaleY: Double, imageW: Int, imageH: Int): JSONObject {
        val maxX = maxOf(0, imageW)
        val maxY = maxOf(0, imageH)
        val left = Math.round(node.boundsDevice.left * scaleX).toInt().coerceIn(0, maxX)
        val top = Math.round(node.boundsDevice.top * scaleY).toInt().coerceIn(0, maxY)
        val right = Math.round(node.boundsDevice.right * scaleX).toInt().coerceIn(left, maxX)
        val bottom = Math.round(node.boundsDevice.bottom * scaleY).toInt().coerceIn(top, maxY)
        return JSONObject()
            .put("ref", node.ref)
            .put("parentRef", node.parentRef ?: JSONObject.NULL)
            .put("text", node.text)
            .put("contentDescription", node.contentDescription)
            .put("className", node.className)
            .put("viewIdResourceName", node.viewIdResourceName)
            .put("clickable", node.clickable)
            .put("enabled", node.enabled)
            .put("editable", node.editable)
            .put("password", node.password)
            .put("scrollable", node.scrollable)
            .put("focused", node.focused)
            .put("visibleToUser", node.visibleToUser)
            .put("boundsInScreen", JSONObject()
                .put("left", left)
                .put("top", top)
                .put("right", right)
                .put("bottom", bottom)
                .put("x", left)
                .put("y", top)
                .put("w", maxOf(0, right - left))
                .put("h", maxOf(0, bottom - top)))
            .put("packageName", node.packageName)
            .put("windowId", node.windowId)
    }

    private fun identityDigest(node: AccessibilityNodeInfo, rect: Rect): String {
        val md = MessageDigest.getInstance("SHA-256")
        fun put(value: String) {
            val bytes = value.toByteArray(Charsets.UTF_8)
            md.update(bytes)
            md.update(byteArrayOf(0))
        }
        put(try { node.viewIdResourceName.orEmpty() } catch (_: Throwable) { "" })
        put(try { node.className?.toString().orEmpty() } catch (_: Throwable) { "" })
        put("${rect.left},${rect.top},${rect.right},${rect.bottom}")
        put(try { node.packageName?.toString().orEmpty() } catch (_: Throwable) { "" })
        put(try { node.windowId.toString() } catch (_: Throwable) { "-1" })
        put(try { node.isEnabled.toString() } catch (_: Throwable) { "" })
        put(try { node.isClickable.toString() } catch (_: Throwable) { "" })
        put(try { node.isEditable.toString() } catch (_: Throwable) { "" })
        put(try { node.isPassword.toString() } catch (_: Throwable) { "" })
        put(try { node.isScrollable.toString() } catch (_: Throwable) { "" })
        return md.digest().joinToString("") { b -> "%02x".format(b) }
    }

    /**
     * Validate that the node referenced by the last snapshot still exists,
     * belongs to the same window/package, has the same identity and is enabled.
     */
    internal fun resolveNodeForAction(ref: String, snapshot: SnapshotRecord): NodeResolution {
        val remembered = snapshot.nodes[ref]
            ?: return NodeResolution(null, "stale_target", "节点引用不存在于最近一次快照")
        if (!remembered.enabled) {
            return NodeResolution(null, "stale_target", "目标节点已禁用：$ref")
        }
        val root = try { rootInActiveWindow } catch (_: Throwable) { null }
            ?: return NodeResolution(null, "stale_target", "当前无法读取窗口根节点")
        val current = try { resolvePath(root, remembered.path) } catch (_: Throwable) { null }
            ?: return NodeResolution(null, "stale_target", "目标节点已不在界面树中：$ref")
        val currentPackage = try { current.packageName?.toString().orEmpty() } catch (_: Throwable) { "" }
        val currentWindow = try { current.windowId } catch (_: Throwable) { -1 }
        if ((remembered.packageName.isNotBlank() && currentPackage != remembered.packageName) ||
            (remembered.windowId >= 0 && currentWindow != remembered.windowId)
        ) {
            return NodeResolution(null, "stale_target", "界面窗口或应用已变化：$ref")
        }
        val rect = Rect()
        try { current.getBoundsInScreen(rect) } catch (_: Throwable) {}
        val identity = identityDigest(current, rect)
        if (identity != remembered.identityFingerprint) {
            return NodeResolution(null, "stale_target", "目标节点身份已变化：$ref")
        }
        if (!try { current.isEnabled } catch (_: Throwable) { false }) {
            return NodeResolution(null, "stale_target", "目标节点已禁用：$ref")
        }
        return NodeResolution(current, null, null)
    }

    private fun resolvePath(root: AccessibilityNodeInfo, path: String): AccessibilityNodeInfo? {
        if (path == "r") return root
        if (!path.startsWith("r.")) return null
        var current: AccessibilityNodeInfo = root
        for (part in path.removePrefix("r.").split('.')) {
            val index = part.toIntOrNull() ?: return null
            if (index < 0) return null
            current = current.getChild(index) ?: return null
        }
        return current
    }

    internal fun clickableTargetFor(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var current: AccessibilityNodeInfo? = node
        var hops = 0
        while (current != null && hops < 8) {
            val clickable = try { current.isClickable && current.isVisibleToUser } catch (_: Throwable) { false }
            if (clickable) return current
            current = try { current.parent } catch (_: Throwable) { null }
            hops++
        }
        return null
    }

    internal fun boundsOf(node: AccessibilityNodeInfo): Rect {
        val rect = Rect()
        try { node.getBoundsInScreen(rect) } catch (_: Throwable) {}
        return rect
    }

    internal fun tapWithGesture(x: Int, y: Int, displayId: Int): GestureOutcome {
        if (displayId < 0) {
            return GestureOutcome(false, false, false, "invalid_display")
        }
        val metrics = screenMetricsFor(displayId)
            ?: return GestureOutcome(false, false, false, "display_metrics_unavailable")
        if (x < 0 || y < 0 || x >= metrics.widthPixels || y >= metrics.heightPixels) {
            return GestureOutcome(false, false, false, "geometry_out_of_bounds")
        }
        val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        return dispatchGesturePath(path, displayId, 50L)
    }

    internal fun swipeWithGesture(
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        durationMs: Int,
        displayId: Int,
    ): GestureOutcome {
        if (displayId < 0) {
            return GestureOutcome(false, false, false, "invalid_display")
        }
        val metrics = screenMetricsFor(displayId)
            ?: return GestureOutcome(false, false, false, "display_metrics_unavailable")
        for (point in listOf(x1 to y1, x2 to y2)) {
            if (point.first < 0 || point.second < 0 ||
                point.first >= metrics.widthPixels || point.second >= metrics.heightPixels
            ) {
                return GestureOutcome(false, false, false, "geometry_out_of_bounds")
            }
        }
        val path = Path().apply {
            moveTo(x1.toFloat(), y1.toFloat())
            lineTo(x2.toFloat(), y2.toFloat())
        }
        return dispatchGesturePath(path, displayId, durationMs.coerceIn(80, 2000).toLong())
    }

    private fun dispatchGesturePath(path: Path, displayId: Int, durationMs: Long): GestureOutcome {
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, durationMs))
            .build()
        val latch = CountDownLatch(1)
        val completed = AtomicReference<Boolean?>(null)
        val cancelled = AtomicReference<Boolean?>(null)
        val handler = Handler(Looper.getMainLooper())
        val callback = object : AccessibilityService.GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription) {
                completed.set(true)
                latch.countDown()
            }

            override fun onCancelled(gestureDescription: GestureDescription) {
                cancelled.set(true)
                latch.countDown()
            }
        }
        val accepted = try {
            dispatchGesture(gesture, callback, handler)
        } catch (_: Throwable) {
            false
        }
        if (!accepted) return GestureOutcome(false, false, false, "gesture_rejected")
        if (!latch.await(GESTURE_WAIT_MS, TimeUnit.MILLISECONDS)) {
            return GestureOutcome(true, false, true, "gesture_timeout")
        }
        if (cancelled.get() == true) return GestureOutcome(true, false, true, "gesture_cancelled")
        return GestureOutcome(
            accepted = true,
            completed = completed.get() == true,
            dispatchMayHaveOccurred = true,
            code = if (completed.get() == true) "ok" else "gesture_unknown",
        )
    }

    /**
     * Cheap UI fingerprint for before/after comparison. It never returns raw
     * text or screenshot bytes, so it is safe to place in logs and ledgers.
     */
    internal fun currentSignature(displayId: Int = Display.DEFAULT_DISPLAY): UiSignature {
        val root = try { rootInActiveWindow } catch (_: Throwable) { null }
            ?: activeWindow(displayId)?.root
        val pkg = try { root?.packageName?.toString().orEmpty() } catch (_: Throwable) { "" }
        val windowId = try { root?.windowId ?: -1 } catch (_: Throwable) { -1 }
        if (root == null) return UiSignature(pkg, windowId, "", 0)
        val texts = ArrayList<String>(64)
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        stack.addLast(root)
        var visited = 0
        while (stack.isNotEmpty() && visited < 160 && texts.size < 64) {
            val node = stack.removeLast()
            visited++
            val text = try { node.text?.toString().orEmpty() } catch (_: Throwable) { "" }
            val desc = try { node.contentDescription?.toString().orEmpty() } catch (_: Throwable) { "" }
            val label = if (text.isNotBlank()) text else desc
            if (label.isNotBlank()) texts.add(label.trim())
            val childCount = try { node.childCount } catch (_: Throwable) { 0 }
            for (index in childCount - 1 downTo 0) {
                try { node.getChild(index) } catch (_: Throwable) { null }?.let { stack.addLast(it) }
            }
        }
        val md = MessageDigest.getInstance("SHA-256")
        md.update(pkg.toByteArray(Charsets.UTF_8))
        md.update(windowId.toString().toByteArray(Charsets.UTF_8))
        for (text in texts) {
            md.update(text.toByteArray(Charsets.UTF_8))
            md.update(byteArrayOf(0))
        }
        val hash = md.digest().joinToString("") { b -> "%02x".format(b) }
        return UiSignature(pkg, windowId, hash, texts.size)
    }

    private fun clamp(value: Int, min: Int, max: Int): Int = when {
        value < min -> min
        value > max -> max
        else -> value
    }
}
