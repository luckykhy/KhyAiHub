// khy-canary: Khy-20261101-022-1AVQKFT2
package com.khyos.khy_os_client

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.view.inputmethod.InputMethodManager
import com.khyos.khy_os_client.bridge.BridgeService
import com.khyos.khy_os_client.shell.PairingCodeParser
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * KhyAccessibilityService — AI assistant's "fingers".
 *
 * Capabilities:
 *   - tap(x, y) / swipe(x1,y1,x2,y2)
 *   - find UI elements by text/id/class
 *   - findAndClick / findAndLongClick
 *   - global actions: HOME / BACK / NOTIFICATIONS / RECENTS
 *   - dump UI tree for VLM decision making
 *   - typeText into focused input
 *   - listClickable elements
 */
class KhyAccessibilityService : ScreenPerceptionService() {

    private val bridgeHandler = Handler(Looper.getMainLooper())
    private var bridgeBootAttempts = 0

    companion object {
        private const val TAG = "KhyAccessibility"
        @Volatile
        var instance: KhyAccessibilityService? = null
            private set

        fun isReady(): Boolean = instance != null

        /**
         * 最近一次确实收到无障碍事件的时间（epoch ms）。
         *
         * 为什么需要它，[isReady] 不够用：[isReady] 只说"服务对象还在"。
         * 系统把无障碍服务停掉时 onDestroy/onUnbind 会跑，instance 置空——但那
         * 不是唯一的死法。更常见的是进程被冻结/挂起：对象还在，事件却不来了。
         * 这时 [isReady] 一直返回 true，而所有依赖它的功能（手势、读气泡）已经
         * 悄悄全废。
         *
         * 所以"活着"的判据必须是**最近还在收事件**，而不是"对象非空"。
         */
        @Volatile
        var lastEventAt: Long = 0L
            private set

        /** 多久没收到事件就算"可疑"。 */
        private const val STALE_AFTER_MS = 120_000L

        /** 最近一次主动健康探测成功的时间（epoch ms）。 */
        @Volatile
        var lastProbeAt: Long = 0L
            private set

        /**
         * A read-only liveness check for the watchdog.
         *
         * A quiet screen can go 120s without an accessibility event while the
         * service is still perfectly usable. Asking for the active window proves
         * the binder path answers without generating input or changing UI state.
         */
        fun probe(): Boolean {
            val svc = instance ?: return false
            return try {
                val root = svc.rootInActiveWindow
                if (root != null) {
                    root.recycle()
                    lastProbeAt = System.currentTimeMillis()
                    true
                } else {
                    val windows = svc.windows
                    if (!windows.isNullOrEmpty()) {
                        lastProbeAt = System.currentTimeMillis()
                        true
                    } else {
                        false
                    }
                }
            } catch (_: Throwable) {
                false
            }
        }

        /** 服务是否还在正常收事件。 */
        fun isAlive(): Boolean {
            val last = lastEventAt
            if (last == 0L) return isReady()
            return System.currentTimeMillis() - last < STALE_AFTER_MS
        }

        /**
         * Package name of the window that currently has focus, or "" when it
         * cannot be determined.
         *
         * WHY this exists. The reverse-proxy ask path (AmooLoop.ask) used to
         * find out the hard way that Amoo was not in the foreground: the prompt
         * landed in our OWN input box, no send button was found, the write-back
         * retried three times, fell through to a pending file, and the caller
         * waited out its whole budget for an answer that was never asked. A
         * pre-check turns that into an immediate coded error.
         *
         * Deliberately returns "" rather than throwing or guessing on failure:
         * the caller treats "" as "unknown" and proceeds, which is the honest
         * reading. A wrong package name would be worse than none.
         */
        fun foregroundPackage(): String {
            val svc = instance ?: return ""
            return try {
                val root = svc.rootInActiveWindow ?: return ""
                root.packageName?.toString() ?: ""
            } catch (_: Throwable) {
                ""
            }
        }

        @Volatile
        private var targetPackage: String = ""

        private fun homePackage(): String? {
            val svc = instance ?: return null
            return try {
                svc.packageManager.resolveActivity(
                    Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME),
                    PackageManager.MATCH_DEFAULT_ONLY,
                )?.activityInfo?.packageName
            } catch (_: Throwable) {
                null
            }
        }

        /**
         * 输入法也发 TYPE_WINDOW_STATE_CHANGED。把它记成"目标应用"有两个后果：
         * 键盘盖住真实目标；返回时 getLaunchIntentForPackage 对输入法返回 null，
         * return_to_target 直接失败。2026-12-03 真机就出现过
         * khy_target_app=com.sohu.inputmethod.sogou.oem。
         *
         * 判据用系统声明而不是包名猜测：先看 InputMethodManager 的已启用列表，
         * 再查该包是否声明了 BIND_INPUT_METHOD 服务。结果按包缓存——IME 身份
         * 不会在运行期反复变化，而这条路径在每次窗口切换都会被调用。
         */
        private val inputMethodCache = ConcurrentHashMap<String, Boolean>()

        private fun isInputMethodPackage(pkg: String): Boolean {
            if (pkg.isBlank()) return false
            inputMethodCache[pkg]?.let { return it }
            val svc = instance ?: return false
            val enabled = try {
                (svc.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)
                    ?.enabledInputMethodList
                    ?.any { it.packageName == pkg } == true
            } catch (_: Throwable) {
                false
            }
            val declaresIme = enabled || try {
                svc.packageManager.getPackageInfo(pkg, PackageManager.GET_SERVICES)
                    .services?.any {
                        it.permission == android.Manifest.permission.BIND_INPUT_METHOD
                    } == true
            } catch (_: Throwable) {
                false
            }
            inputMethodCache[pkg] = declaresIme
            return declaresIme
        }

        private fun ignoredPackage(pkg: String, home: String?): Boolean {
            val normalized = pkg.lowercase()
            return pkg == "com.khyos.khy_os_client" ||
                pkg == "com.android.systemui" ||
                pkg == "android" ||
                pkg == "com.android.settings" ||
                pkg == "com.stepos.ailauncher" ||
                pkg == "com.android.launcher" ||
                pkg == "com.miui.home" ||
                normalized.contains("launcher") ||
                isInputMethodPackage(pkg) ||
                pkg.startsWith("com.google.android.permissioncontroller") ||
                pkg.startsWith("com.stepos.permission") ||
                pkg == home
        }

        private fun rememberTargetPackage(pkg: String) {
            if (pkg.isBlank() || ignoredPackage(pkg, homePackage())) return
            targetPackage = pkg
            instance?.getSharedPreferences("khy_target_app", Context.MODE_PRIVATE)
                ?.edit()?.putString("package", pkg)?.apply()
        }

        fun lastTargetPackage(): String {
            if (targetPackage.isNotEmpty()) {
                return if (ignoredPackage(targetPackage, homePackage())) "" else targetPackage
            }
            val svc = instance ?: return ""
            val stored = svc.getSharedPreferences("khy_target_app", Context.MODE_PRIVATE)
                .getString("package", "").orEmpty()
            targetPackage = if (ignoredPackage(stored, homePackage())) "" else stored
            if (targetPackage.isEmpty()) {
                svc.getSharedPreferences("khy_target_app", Context.MODE_PRIVATE)
                    .edit().remove("package").apply()
            }
            return targetPackage
        }

        fun setTargetPackage(pkg: String): Boolean {
            val svc = instance ?: return false
            if (pkg.isBlank() || ignoredPackage(pkg, homePackage())) return false
            return try {
                if (svc.packageManager.getLaunchIntentForPackage(pkg) == null) false
                else {
                    targetPackage = pkg
                    svc.getSharedPreferences("khy_target_app", Context.MODE_PRIVATE)
                        .edit().putString("package", pkg).apply()
                    true
                }
            } catch (_: Throwable) {
                false
            }
        }

        fun returnToLastTarget(): Boolean {
            val svc = instance ?: return false
            val pkg = lastTargetPackage()
            if (pkg.isEmpty()) return false
            return try {
                val intent = svc.packageManager.getLaunchIntentForPackage(pkg)
                    ?: return false
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                svc.startActivity(intent)
                true
            } catch (_: Throwable) {
                false
            }
        }

        fun ensureTargetForeground(): Boolean {
            val pkg = lastTargetPackage()
            if (pkg.isEmpty()) return false
            return foregroundPackage() == pkg || returnToLastTarget()
        }

        fun focusedDisplayId(): Int {
            val svc = instance ?: return Display.DEFAULT_DISPLAY
            return try {
                val active = svc.windows?.firstOrNull { it.isActive }
                if (Build.VERSION.SDK_INT >= 30) active?.displayId ?: Display.DEFAULT_DISPLAY
                else Display.DEFAULT_DISPLAY
            } catch (_: Throwable) {
                Display.DEFAULT_DISPLAY
            }
        }

        private fun displayOwnerPackage(display: Display): String {
            if (Build.VERSION.SDK_INT < 30) return ""
            return try {
                display.javaClass.getMethod("getOwnerPackage")
                    .invoke(display) as? String ?: ""
            } catch (_: Throwable) {
                ""
            }
        }

        fun listDisplays(): List<Map<String, Any>> {
            val svc = instance ?: return emptyList()
            val manager = svc.getSystemService(DisplayManager::class.java)
                ?: return emptyList()
            return try {
                manager.displays.mapNotNull { display ->
                    val metrics = svc.readDisplayMetrics(display.displayId)
                        ?: return@mapNotNull null
                    val flags = display.flags
                    mapOf(
                        "id" to display.displayId,
                        "name" to if (Build.VERSION.SDK_INT >= 30) display.name else "display-${display.displayId}",
                        "isDefault" to (display.displayId == Display.DEFAULT_DISPLAY),
                        "isSecondary" to (display.displayId != Display.DEFAULT_DISPLAY),
                        "isPrivateVirtual" to ((flags and Display.FLAG_PRIVATE) != 0),
                        "width" to metrics.widthPixels,
                        "height" to metrics.heightPixels,
                        "rotation" to display.rotation,
                        "state" to display.state,
                        "ownerPackage" to displayOwnerPackage(display),
                        "topPackage" to displayTopPackage(display.displayId),
                    )
                }
            } catch (_: Throwable) {
                emptyList()
            }
        }

        /**
         * The app actually drawing on this display. `Display.getOwnerPackage` on a
         * private virtual display returns khy-os itself, so it cannot answer
         * "which app should screen_recognize target here".
         */
        private fun displayTopPackage(displayId: Int): String {
            val svc = instance ?: return ""
            return try {
                val appWindows = svc.windows.filter {
                    it.displayId == displayId &&
                        it.type == AccessibilityWindowInfo.TYPE_APPLICATION
                }
                (appWindows.firstOrNull { it.isActive } ?: appWindows.firstOrNull())
                    ?.root?.packageName?.toString().orEmpty()
            } catch (_: Throwable) {
                ""
            }
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val accessibilityGenerations = ConcurrentHashMap<Int, AtomicLong>()

    internal fun currentGeneration(): Long = currentGeneration(Display.DEFAULT_DISPLAY)

    internal fun currentGeneration(displayId: Int): Long =
        accessibilityGenerations.computeIfAbsent(displayId) { AtomicLong(1L) }.get()

    internal fun readDisplayMetrics(displayId: Int): DisplayMetrics? {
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

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        Log.i(TAG, "KhyAccessibilityService connected")
        // StepOS may suppress BOOT_COMPLETED for third-party apps that are not
        // already running. The system-bound accessibility service is a reliable
        // boot anchor; starting the bridge here is idempotent.
        ensureBridgeRunning()
    }

    /**
     * Start the bridge after boot, with a few bounded retries in case the OEM
     * rejects the first foreground-service start while the system is still busy.
     */
    private fun ensureBridgeRunning() {
        if (BridgeService.isRunning()) {
            bridgeBootAttempts = 5
            return
        }
        if (bridgeBootAttempts >= 5) return
        bridgeBootAttempts += 1
        try {
            BridgeService.start(this)
        } catch (error: Throwable) {
            Log.w(TAG, "bridge start after accessibility connect failed", error)
        }
        bridgeHandler.postDelayed({
            if (BridgeService.isRunning()) {
                bridgeBootAttempts = 5
            } else {
                ensureBridgeRunning()
            }
        }, 5_000L)
    }

    override fun onUnbind(intent: Intent?): Boolean {
        instance = null
        GestureFeedbackOverlay.clear()
        return super.onUnbind(intent)
    }

    override fun onInterrupt() {}

    override fun onDestroy() {
        bridgeHandler.removeCallbacksAndMessages(null)
        GestureFeedbackOverlay.clear()
        super.onDestroy()
        instance = null
    }

    // --- Gesture dispatch ---

    @JvmOverloads
    fun tap(x: Int, y: Int, displayId: Int = Display.DEFAULT_DISPLAY): Boolean =
        dispatchGesture(x, y, x, y, 50, displayId)

    @JvmOverloads
    fun swipe(
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        durationMs: Int,
        displayId: Int = Display.DEFAULT_DISPLAY,
    ): Boolean = dispatchGesture(x1, y1, x2, y2, maxOf(50, durationMs), displayId)

    /** Scroll the active window down without guessing gesture coordinates. */
    fun scrollForward(): Boolean {
        val svc = instance ?: return false
        val root = try { svc.rootInActiveWindow } catch (_: Throwable) { null } ?: return false
        val scrollable = walk(root) { it.isScrollable && it.isEnabled } ?: return false
        return try {
            scrollable.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
        } catch (_: Throwable) {
            false
        }
    }

    private data class GestureOutcome(
        val accepted: Boolean,
        val completed: Boolean,
        val dispatchMayHaveOccurred: Boolean,
        val code: String,
    )

    private fun dispatchGesture(
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        durationMs: Int,
        displayId: Int,
    ): Boolean = dispatchGestureDetailed(x1, y1, x2, y2, durationMs, displayId).completed

    private fun dispatchGestureDetailed(
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        durationMs: Int,
        displayId: Int,
    ): GestureOutcome {
        val svc = instance ?: return GestureOutcome(false, false, false, "service_unavailable")
        if (displayId < 0 || (Build.VERSION.SDK_INT < 30 && displayId != Display.DEFAULT_DISPLAY)) {
            return GestureOutcome(false, false, false, "invalid_display")
        }
        val path = Path().apply {
            moveTo(x1.toFloat(), y1.toFloat())
            lineTo(x2.toFloat(), y2.toFloat())
        }
        val builder = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs.toLong()))
        if (Build.VERSION.SDK_INT >= 30) builder.setDisplayId(displayId)
        val desc = builder.build()

        val feedbackSession = GestureFeedbackOverlay.show(svc, displayId, x1, y1, x2, y2, durationMs)
        val latch = CountDownLatch(1)
        val settled = AtomicBoolean(false)
        val succeeded = AtomicBoolean(false)

        val cb = object : AccessibilityService.GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription) {
                if (settled.compareAndSet(false, true)) {
                    succeeded.set(true)
                    if (feedbackSession != null) {
                        GestureFeedbackOverlay.complete(displayId, feedbackSession, true)
                    }
                    latch.countDown()
                }
            }
            override fun onCancelled(gestureDescription: GestureDescription) {
                if (settled.compareAndSet(false, true)) {
                    if (feedbackSession != null) {
                        GestureFeedbackOverlay.complete(displayId, feedbackSession, false)
                    }
                    latch.countDown()
                }
            }
        }

        val accepted = try {
            svc.dispatchGesture(desc, cb, mainHandler)
        } catch (_: Throwable) {
            if (feedbackSession != null && settled.compareAndSet(false, true)) {
                GestureFeedbackOverlay.complete(displayId, feedbackSession, false)
            }
            return GestureOutcome(false, false, true, "dispatch_unknown")
        }
        if (!accepted) {
            if (feedbackSession != null && settled.compareAndSet(false, true)) {
                GestureFeedbackOverlay.complete(displayId, feedbackSession, false)
            }
            return GestureOutcome(false, false, false, "action_rejected")
        }
        // The wait must track the gesture's own duration, not a fixed constant.
        // A hardcoded 2s made every gesture longer than ~1900ms report as
        // cancelled: the callback fires only after the stroke finishes, so a
        // 5s long press was still in flight when the latch gave up and the
        // caller saw "gesture cancelled" for a gesture that ran fine.
        // The margin covers callback delivery on a busy main thread.
        try {
            latch.await(durationMs + 500L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            if (feedbackSession != null && settled.compareAndSet(false, true)) {
                GestureFeedbackOverlay.complete(displayId, feedbackSession, false)
            }
            Thread.currentThread().interrupt()
            return GestureOutcome(true, false, true, "gesture_interrupted")
        }
        if (!settled.get()) {
            if (feedbackSession != null && settled.compareAndSet(false, true)) {
                // A timeout is an unknown result, so end with a neutral abort fade.
                // Late callbacks cannot flip the result or turn it into a success ripple.
                GestureFeedbackOverlay.complete(displayId, feedbackSession, false)
            }
            return GestureOutcome(true, false, true, "gesture_timeout")
        }
        return if (succeeded.get()) {
            GestureOutcome(true, true, false, "ok")
        } else {
            GestureOutcome(true, false, true, "gesture_cancelled")
        }
    }

    fun guardedTap(
        x: Int,
        y: Int,
        expectedGeneration: Long,
        windowId: Int,
        packageName: String,
        displayId: Int = Display.DEFAULT_DISPLAY,
    ): Map<String, Any?> {
        if (instance == null) {
            return gestureResult(false, false, false, "service_unavailable", "无障碍服务未启用")
        }
        if (displayId < 0 || (Build.VERSION.SDK_INT < 30 && displayId != Display.DEFAULT_DISPLAY)) {
            return gestureResult(false, false, false, "invalid_display", "目标显示器无效")
        }
        if (currentGeneration(displayId) != expectedGeneration) {
            return gestureResult(false, false, false, "generation_mismatch", "界面已变化，请重新获取快照")
        }
        val root = try {
            rootInActiveWindow
        } catch (_: Throwable) {
            null
        } ?: return gestureResult(false, false, false, "root_unavailable", "无法读取当前窗口")
        if (root.windowId != windowId || root.packageName?.toString() != packageName) {
            return gestureResult(false, false, false, "observation_mismatch", "窗口或应用已变化，未派发")
        }
        val metrics = readDisplayMetrics(displayId)
        if (metrics == null || x < 0 || y < 0 || x >= metrics.widthPixels || y >= metrics.heightPixels) {
            return gestureResult(false, false, false, "geometry_mismatch", "点击坐标超出当前显示器")
        }
        val outcome = dispatchGestureDetailed(x, y, x, y, 50, displayId)
        return gestureResult(
            outcome.accepted,
            outcome.completed,
            outcome.dispatchMayHaveOccurred,
            outcome.code,
            when (outcome.code) {
                "ok" -> "视觉点击已完成"
                "gesture_cancelled" -> "手势被取消，可能已派发"
                "gesture_timeout" -> "手势回调超时，结果未知"
                else -> "视觉点击未确认"
            },
        )
    }

    private fun gestureResult(
        accepted: Boolean,
        completed: Boolean,
        dispatchMayHaveOccurred: Boolean,
        code: String,
        message: String,
    ): Map<String, Any?> = mapOf(
        "success" to completed,
        "accepted" to accepted,
        "verified" to completed,
        "dispatchMayHaveOccurred" to dispatchMayHaveOccurred,
        "code" to code,
        "message" to message,
    )

    // --- Global actions ---

    fun performGlobal(action: Int): Boolean {
        val svc = instance ?: return false
        return try { svc.performGlobalAction(action) } catch (_: Throwable) { false }
    }

    // --- Find elements ---

    fun find(query: String): AccessibilityNodeInfo? {
        val svc = instance ?: return null
        val root = svc.rootInActiveWindow ?: return null
        if (query.isEmpty()) return root

        val q = query.trim()
        return when {
            q.startsWith("text=") -> findByText(root, q.removePrefix("text="))
            q.startsWith("id=") -> findById(root, q.removePrefix("id="))
            q.startsWith("class=") -> findByClass(root, q.removePrefix("class="))
            else -> findByText(root, q)
        }
    }

    private fun findByText(root: AccessibilityNodeInfo, text: String): AccessibilityNodeInfo? {
        // 框架查询在本机（PZ261A / Android 16 / 1.1.21）实测返回空，即便目标节点
        // 就在 ui_dump 同一棵树里（系统桌面的「设置」图标也找不到）。故框架结果只当
        // 快路径，落空时按 text + contentDescription 自己走一遍树。
        for (n in root.findAccessibilityNodeInfosByText(text) ?: emptyList()) {
            if (n != null) return n
        }
        val want = text.lowercase()
        return walk(root) { n ->
            val t = n.text?.toString()?.lowercase()
            val d = n.contentDescription?.toString()?.lowercase()
            (t != null && t.contains(want)) || (d != null && d.contains(want))
        }
    }

    private fun findById(root: AccessibilityNodeInfo, id: String): AccessibilityNodeInfo? {
        val hit = try {
            root.findAccessibilityNodeInfosByViewId(id)?.firstOrNull()
        } catch (_: Throwable) { null }
        if (hit != null) return hit
        return walk(root) { it.viewIdResourceName == id }
    }

    private fun findByClass(root: AccessibilityNodeInfo, className: String): AccessibilityNodeInfo? {
        return walk(root) { it.className?.toString() == className }
    }

    private fun walk(node: AccessibilityNodeInfo?, pred: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (node == null) return null
        if (pred(node)) return node
        for (i in 0 until node.childCount) {
            val r = walk(node.getChild(i), pred)
            if (r != null) return r
        }
        return null
    }

    // --- Find + action ---

    fun findAndClick(query: String): Boolean {
        val n = find(query) ?: return false
        return clickNode(n)
    }

    /** Tap the text itself so a nearby switch cannot become the click target. */
    fun findAndTapText(query: String): Boolean {
        val n = find(query) ?: return false
        val bounds = Rect()
        try {
            n.getBoundsInScreen(bounds)
        } catch (_: Throwable) {
            return false
        }
        if (bounds.isEmpty) return false
        return tap(bounds.centerX(), bounds.centerY())
    }

    /** System Settings may reject synthetic touches; prefer its accessibility action. */
    fun findAndClickSystem(query: String): Boolean {
        val n = find(query) ?: return false
        val clickable = findClickTarget(n)
        if (clickable != null) {
            try {
                if (clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true
            } catch (_: Throwable) {
                // Fall through to the coordinate path only when no action ran.
            }
        }
        return findAndTapText(query)
    }

    fun findAndLongClick(query: String): Boolean {
        val n = find(query) ?: return false
        return longClickNode(n)
    }

    /** Clicks a node through the same real gesture path as coordinate taps. */
    fun clickNode(target: AccessibilityNodeInfo?, displayId: Int = Display.DEFAULT_DISPLAY): Boolean {
        val clickable = findClickTarget(target) ?: return false
        if (!clickable.isEnabled) return false
        val center = usableCenter(clickable, displayId)
        if (center != null) {
            // Once a gesture is attempted we never fall back to ACTION_CLICK:
            // a cancelled gesture may already have reached the target app.
            return tap(center[0], center[1], displayId)
        }
        return try {
            clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        } catch (_: Throwable) {
            false
        }
    }

    fun longClickNode(target: AccessibilityNodeInfo?, displayId: Int = Display.DEFAULT_DISPLAY): Boolean {
        val clickable = findLongClickTarget(target) ?: return false
        if (!clickable.isEnabled) return false
        val center = usableCenter(clickable, displayId)
        if (center != null) {
            return swipe(center[0], center[1], center[0], center[1], 700, displayId)
        }
        return try {
            clickable.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)
        } catch (_: Throwable) {
            false
        }
    }

    private fun findClickTarget(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        var current = node
        var hops = 0
        while (current != null && hops < 8) {
            if (current.isClickable) return current
            current = current.parent
            hops++
        }
        return null
    }

    private fun findLongClickTarget(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        var current = node
        var hops = 0
        while (current != null && hops < 8) {
            if (current.isLongClickable) return current
            current = current.parent
            hops++
        }
        return null
    }

    private fun usableCenter(node: AccessibilityNodeInfo, displayId: Int): IntArray? {
        val bounds = Rect()
        try {
            node.getBoundsInScreen(bounds)
        } catch (_: Throwable) {
            return null
        }
        if (bounds.isEmpty) return null
        val metrics = readDisplayMetrics(displayId)
        if (metrics != null) {
            val x = bounds.centerX()
            val y = bounds.centerY()
            if (x < 0 || y < 0 || x >= metrics.widthPixels || y >= metrics.heightPixels) return null
        }
        return intArrayOf(bounds.centerX(), bounds.centerY())
    }

    fun findCenterBounds(query: String): IntArray? {
        val n = find(query) ?: return null
        var target = n
        if (!n.isClickable) {
            var p = n.parent
            var hops = 0
            while (p != null && hops < 4) {
                if (p.isClickable) { target = p; break }
                p = p.parent
                hops++
            }
        }
        val r = android.graphics.Rect()
        target.getBoundsInScreen(r)
        if (r.isEmpty) return null
        return intArrayOf(r.centerX(), r.centerY(), r.width(), r.height())
    }

    // --- UI dump ---

    fun dumpUi(): String {
        val svc = instance ?: return ""
        val root = svc.rootInActiveWindow ?: return ""
        val sb = StringBuilder()
        walkDump(root, sb, 0, 6)
        return sb.toString()
    }

    /**
     * Read the current system pairing dialog's one-time code. The caller must
     * have asked for auto-pairing; this method never stores or logs the code.
     */
    fun readPairingCode(): String? {
        val svc = instance ?: return null
        val root = try { svc.rootInActiveWindow } catch (_: Throwable) { null } ?: return null
        if (root.packageName?.toString() != "com.android.settings") return null
        val texts = mutableListOf<String>()
        collectPairingTexts(root, texts, 0, intArrayOf(0))
        return PairingCodeParser.parse(texts)
    }

    private fun collectPairingTexts(
        node: AccessibilityNodeInfo,
        out: MutableList<String>,
        depth: Int,
        visited: IntArray,
    ) {
        if (depth > 12 || visited[0] > 400) return
        visited[0] += 1
        val text = node.text?.toString()
        val desc = node.contentDescription?.toString()
        if (!text.isNullOrEmpty()) out.add(text)
        if (!desc.isNullOrEmpty() && desc != text) out.add(desc)
        for (i in 0 until node.childCount) {
            val child = try { node.getChild(i) } catch (_: Throwable) { null } ?: continue
            collectPairingTexts(child, out, depth + 1, visited)
        }
    }

    private fun walkDump(n: AccessibilityNodeInfo, sb: StringBuilder, depth: Int, maxDepth: Int) {
        if (depth > maxDepth) return
        val text = n.text?.toString() ?: ""
        val desc = n.contentDescription?.toString() ?: ""
        val id = n.viewIdResourceName ?: ""
        val cls = n.className?.toString()?.let { shortClass(it) } ?: ""

        if (text.isNotEmpty() || desc.isNotEmpty() || id.isNotEmpty()) {
            sb.append("  ".repeat(depth))
            if (text.isNotEmpty()) sb.append("text=\"$text\" ")
            if (desc.isNotEmpty()) sb.append("desc=\"$desc\" ")
            if (id.isNotEmpty()) sb.append("id=$id ")
            if (cls.isNotEmpty()) sb.append("class=$cls")
            sb.append("\n")
        }
        for (i in 0 until n.childCount) {
            walkDump(n.getChild(i), sb, depth + 1, maxDepth)
        }
    }

    private fun shortClass(c: String): String {
        val dot = c.lastIndexOf('.')
        return if (dot >= 0) c.substring(dot + 1) else c
    }

    // --- List clickable ---

    fun listClickable(): List<Array<String>> {
        val out = mutableListOf<Array<String>>()
        val svc = instance ?: return out
        val root = svc.rootInActiveWindow ?: return out
        walkClickable(root, out, 0, 8)
        return out
    }

    private fun walkClickable(n: AccessibilityNodeInfo, out: MutableList<Array<String>>, depth: Int, maxDepth: Int) {
        if (depth > maxDepth) return
        if (n.isClickable) {
            val text = n.text?.toString() ?: ""
            val desc = n.contentDescription?.toString() ?: ""
            val cls = n.className?.toString()?.let { shortClass(it) } ?: ""
            val label = if (text.isNotEmpty()) text else desc
            val r = android.graphics.Rect()
            n.getBoundsInScreen(r)
            if (!r.isEmpty) {
                out.add(arrayOf(label, cls, n.isClickable.toString(),
                    r.centerX().toString(), r.centerY().toString(),
                    r.width().toString(), r.height().toString()))
            }
        }
        for (i in 0 until n.childCount) {
            walkClickable(n.getChild(i), out, depth + 1, maxDepth)
        }
    }

    // --- Type text ---

    fun typeText(text: String): Boolean {
        val svc = instance ?: return false
        val root = svc.rootInActiveWindow ?: return false
        var focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        if (focused == null) {
            focused = walk(root) { it.className?.toString() == "android.widget.EditText" }
        }
        focused ?: return false
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        return focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // 每一次事件都是"我还活着"的心跳。见 lastEventAt 的注释：系统冻结进程时
        // 对象还在但事件停收，isReady() 会一直撒谎，只有时间戳能看出来。
        lastEventAt = System.currentTimeMillis()
        if (event != null && event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            rememberTargetPackage(event.packageName?.toString().orEmpty())
        }
        if (event != null && isGenerationEvent(event.eventType)) {
            val displayId = if (Build.VERSION.SDK_INT >= 30) event.displayId else Display.DEFAULT_DISPLAY
            if (displayId >= 0) {
                accessibilityGenerations.computeIfAbsent(displayId) { AtomicLong(1L) }.incrementAndGet()
            }
        }
    }

    private fun isGenerationEvent(type: Int): Boolean = when (type) {
        AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
        AccessibilityEvent.TYPE_WINDOWS_CHANGED,
        AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED,
        AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED,
        AccessibilityEvent.TYPE_VIEW_TEXT_SELECTION_CHANGED,
        AccessibilityEvent.TYPE_VIEW_SCROLLED,
        AccessibilityEvent.TYPE_VIEW_FOCUSED,
        AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED,
        AccessibilityEvent.TYPE_VIEW_CLICKED,
        AccessibilityEvent.TYPE_VIEW_LONG_CLICKED,
        AccessibilityEvent.TYPE_VIEW_SELECTED -> true
        else -> false
    }

    // --- Screenshot ---

    /**
     * 用无障碍服务截一张图，返回 base64 JPEG 与它的几何。
     *
     * 为什么在有 MediaProjection 之外还要这一条：MediaProjection 每一次都要系统
     * 弹窗确认，而这条路除了用户已经授予的无障碍服务之外**什么都不需要**。而视觉
     * 定位本来就要无障碍——点击靠 `dispatchGesture`，那也是这个服务给的。所以走
     * 这条路是从"两个同意"降到"一个同意"，而且是消掉那个每次都会挡路的系统弹窗。
     *
     * 这不是为了绕过任何确认：无障碍服务本身就是用户显式开的，`canTakeScreenshot`
     * 写在本服务的配置里，用户在系统设置里能看到。真正被绕过的那种东西（用 a11y 去
     * 点系统的同意对话框）不在这里做。
     *
     * @param maxLongSide 长边上限，超过就等比缩小。传 0 不缩小。
     * @param quality JPEG 质量 1-100。
     * @return null 表示服务没连上或截图失败——调用方应当降级，不要把"没截到"当错误。
     */
    fun screenshotBitmap(
        maxLongSide: Int = 1600,
        displayId: Int = Display.DEFAULT_DISPLAY,
    ): Bitmap? {
        val svc = instance ?: return null
        if (Build.VERSION.SDK_INT < 30 || displayId < 0) return null
        if (svc.readDisplayMetrics(displayId) == null) return null
        val latch = CountDownLatch(1)
        val out = AtomicReference<Bitmap?>(null)
        try {
            svc.takeScreenshot(
                displayId,
                java.util.concurrent.Executor { it.run() },
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                        try {
                            val hb = result.hardwareBuffer ?: return
                            val bmp = Bitmap.wrapHardwareBuffer(hb, result.colorSpace)
                            hb.close()
                            if (bmp == null) return
                            val copy = bmp.copy(Bitmap.Config.ARGB_8888, false)
                            bmp.recycle()
                            if (copy == null) return
                            if (maxLongSide > 0 &&
                                Math.max(copy.width, copy.height) > maxLongSide
                            ) {
                                val scale = maxLongSide.toDouble() /
                                    Math.max(copy.width, copy.height)
                                val width = Math.max(1, Math.round(copy.width * scale).toInt())
                                val height = Math.max(1, Math.round(copy.height * scale).toInt())
                                val scaled = Bitmap.createScaledBitmap(copy, width, height, true)
                                copy.recycle()
                                out.set(scaled)
                            } else {
                                out.set(copy)
                            }
                        } catch (t: Throwable) {
                            Log.w(TAG, "screenshotBitmap failed: ${t.message}")
                        } finally {
                            latch.countDown()
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        latch.countDown()
                    }
                },
            )
        } catch (_: Throwable) {
            return null
        }
        return if (latch.await(10, TimeUnit.SECONDS)) out.get() else null
    }

    @JvmOverloads
    fun screenshotB64(
        maxLongSide: Int,
        quality: Int,
        displayId: Int = Display.DEFAULT_DISPLAY,
    ): Map<String, Any>? {
        val svc = instance ?: return null
        if (Build.VERSION.SDK_INT < 30 || displayId < 0) return null
        if (svc.readDisplayMetrics(displayId) == null) return null

        val latch = CountDownLatch(1)
        val out = AtomicReference<Map<String, Any>?>(null)

        try {
            svc.takeScreenshot(
                displayId,
                java.util.concurrent.Executor { it.run() },
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                        try {
                            val hb = result.hardwareBuffer ?: return
                            val bmp = Bitmap.wrapHardwareBuffer(hb, result.colorSpace)
                            hb.close()
                            if (bmp == null) return
                            val copy = bmp.copy(Bitmap.Config.ARGB_8888, false)
                            bmp.recycle()
                            val originalWidth = copy.width
                            val originalHeight = copy.height
                            val scaled = if (maxLongSide > 0 &&
                                Math.max(originalWidth, originalHeight) > maxLongSide
                            ) {
                                val s = maxLongSide.toDouble() /
                                    Math.max(originalWidth, originalHeight)
                                val w = Math.max(1, Math.round(originalWidth * s).toInt())
                                val h = Math.max(1, Math.round(originalHeight * s).toInt())
                                Bitmap.createScaledBitmap(copy, w, h, true)
                            } else {
                                copy
                            }
                            val encodedWidth = scaled.width
                            val encodedHeight = scaled.height
                            val bo = ByteArrayOutputStream()
                            scaled.compress(
                                Bitmap.CompressFormat.JPEG,
                                quality.coerceIn(1, 100),
                                bo,
                            )
                            if (scaled !== copy) scaled.recycle()
                            copy.recycle()
                            out.set(
                                mapOf(
                                    "b64" to Base64.encodeToString(
                                        bo.toByteArray(), Base64.NO_WRAP,
                                    ),
                                    "display_id" to displayId,
                                    "w" to encodedWidth,
                                    "h" to encodedHeight,
                                    // Original geometry is required to map image coordinates back.
                                    "orig_w" to originalWidth,
                                    "orig_h" to originalHeight,
                                ),
                            )
                        } catch (t: Throwable) {
                            Log.w(TAG, "screenshotB64 encode failed: ${t.message}")
                        } finally {
                            latch.countDown()
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        Log.w(TAG, "screenshotB64 failed errorCode=$errorCode")
                        latch.countDown()
                    }
                },
            )
        } catch (t: Throwable) {
            Log.w(TAG, "screenshotB64 threw: ${t.message}")
            return null
        }

        // 10 秒：比 MediaProjection 那条路的 2 秒宽，因为系统侧这道调用本来就更慢，
        // 而超时降级到 MediaProjection 比让用户等一个必然失败的调用好。
        if (!latch.await(10, TimeUnit.SECONDS)) return null
        return out.get()
    }
}
