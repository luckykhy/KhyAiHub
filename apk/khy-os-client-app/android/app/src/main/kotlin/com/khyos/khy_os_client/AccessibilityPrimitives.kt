package com.khyos.khy_os_client

import android.accessibilityservice.AccessibilityService
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.SystemClock
import android.view.Display
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.concurrent.atomic.AtomicBoolean

/** Structured accessibility operations shared by the device channel. */
internal object AccessibilityPrimitives {
    private const val MAX_NODES = 800
    private const val MAX_DEPTH = 32
    private const val TREE_BUDGET_MS = 500L
    private const val MAX_READBACK_MS = 3_000L
    private const val READBACK_POLL_MS = 50L
    private const val MAX_PARENT_HOPS = 4
    private val FINGERPRINT = Regex("^[0-9a-f]{64}$")

    internal interface NodeRequest {
        val generation: Long
        val windowId: Int
        val packageName: String
        val nodeId: String
        val fingerprint: String
        val displayId: Int
    }

    internal data class SetTextRequest(
        override val generation: Long,
        override val windowId: Int,
        override val packageName: String,
        override val nodeId: String,
        override val fingerprint: String,
        val text: String?,
        val timeoutMs: Int,
        override val displayId: Int = Display.DEFAULT_DISPLAY,
    ) : NodeRequest

    internal data class ClickRequest(
        override val generation: Long,
        override val windowId: Int,
        override val packageName: String,
        override val nodeId: String,
        override val fingerprint: String,
        override val displayId: Int = Display.DEFAULT_DISPLAY,
    ) : NodeRequest

    internal data class NodeActionRequest(
        override val generation: Long,
        override val windowId: Int,
        override val packageName: String,
        override val nodeId: String,
        override val fingerprint: String,
        val action: String,
        override val displayId: Int = Display.DEFAULT_DISPLAY,
    ) : NodeRequest

    private data class Bounds(val left: Int, val top: Int, val right: Int, val bottom: Int)

    private data class Semantics(
        val text: String,
        val contentDescription: String,
        val viewIdResourceName: String,
        val className: String,
        val bounds: Bounds,
        val editable: Boolean,
        val clickable: Boolean,
        val enabled: Boolean,
        val visibleToUser: Boolean,
        val focused: Boolean,
        val selected: Boolean,
        val checkable: Boolean,
        val checked: Boolean,
        val scrollable: Boolean,
        val longClickable: Boolean,
        val password: Boolean,
        val focusable: Boolean,
    )

    private data class WindowRead(
        val root: AccessibilityNodeInfo?,
        val packageName: String,
        val windowId: Int,
        val windowActive: Boolean,
        val windowFocused: Boolean,
        val failure: Failure?,
    )

    private data class Failure(val code: String, val message: String)

    private data class Frame(
        val node: AccessibilityNodeInfo,
        val nodeId: String,
        val parentNodeId: String?,
        val depth: Int,
        var visited: Boolean = false,
        var childCount: Int = 0,
        var nextChild: Int = 0,
    )

    private data class Preparation(
        val target: AccessibilityNodeInfo?,
        val identityFingerprint: String,
        val failure: Failure?,
    )

    fun snapshot(
        service: KhyAccessibilityService?,
        displayId: Int = Display.DEFAULT_DISPLAY,
    ): Map<String, Any?> {
        val capturedAtMs = System.currentTimeMillis()
        val generation = service?.currentGeneration(displayId) ?: 0L
        if (service == null) {
            return snapshotResult(
                false, "service_unavailable", "无障碍服务未启用", "", -1, generation,
                capturedAtMs, false, false, 0, 0, emptyList(), displayId,
            )
        }
        validateDisplay(displayId)?.let { failure ->
            return snapshotResult(
                false, failure.code, failure.message, "", -1, generation,
                capturedAtMs, false, false, 0, 0, emptyList(), displayId,
            )
        }

        val metrics = try { service.readDisplayMetrics(displayId) } catch (_: Throwable) { null }
        val screenWidth = metrics?.widthPixels ?: 0
        val screenHeight = metrics?.heightPixels ?: 0
        if (screenWidth <= 0 || screenHeight <= 0) {
            return snapshotResult(
                false, "display_metrics_unavailable", "无法读取屏幕尺寸", "", -1,
                generation, capturedAtMs, false, false, screenWidth, screenHeight, emptyList(), displayId,
            )
        }

        return try {
            val window = readWindow(service, displayId)
            if (window.failure != null) {
                return snapshotResult(
                    false, window.failure.code, window.failure.message,
                    window.packageName, window.windowId, generation, capturedAtMs,
                    window.windowActive, window.windowFocused, screenWidth, screenHeight, emptyList(), displayId,
                )
            }

            val nodes = ArrayList<Map<String, Any?>>(MAX_NODES)
            val walk = walkTree(window.root!!, treeDeadline()) { node, nodeId, parentNodeId, _ ->
                val semantics = readSemantics(node)
                nodes.add(nodeMap(nodeId, parentNodeId, semantics))
            }
            if (walk) {
                return snapshotResult(
                    false, "snapshot_limit", "界面树超出快照边界，请缩小当前界面后重试",
                    window.packageName, window.windowId, generation, capturedAtMs,
                    window.windowActive, window.windowFocused, screenWidth, screenHeight, nodes, displayId,
                )
            }
            snapshotResult(
                true, "ok", "快照成功", window.packageName, window.windowId,
                generation, capturedAtMs, window.windowActive, window.windowFocused,
                screenWidth, screenHeight, nodes, displayId,
            )
        } catch (t: Throwable) {
            snapshotResult(
                false, "snapshot_failed", "读取界面快照失败：${t.javaClass.simpleName}",
                "", -1, generation, capturedAtMs, false, false, screenWidth, screenHeight, emptyList(), displayId,
            )
        }
    }

    fun clickNode(
        service: KhyAccessibilityService?,
        request: ClickRequest,
        displayId: Int = request.displayId,
    ): Map<String, Any?> {
        val scopedRequest = request.copy(displayId = displayId)
        val invalid = validateNodeRequest(scopedRequest)
        if (invalid != null) return clickResult(scopedRequest, invalid)
        if (service == null) {
            return clickResult(scopedRequest, Failure("service_unavailable", "无障碍服务未启用"))
        }
        validateDisplay(displayId)?.let { return clickResult(scopedRequest, it) }

        var invoked = false
        var accepted = false
        return try {
            val prepared = prepareTarget(service, scopedRequest, requireEditable = false)
            if (prepared.failure != null) return clickResult(scopedRequest, prepared.failure)

            val target = findClickTarget(prepared.target!!)
            if (target == null) {
                return clickResult(scopedRequest, Failure("click_target_not_found", "目标节点及父节点均不可点击"))
            }
            if (service.currentGeneration(displayId) != scopedRequest.generation) {
                return clickResult(scopedRequest, Failure("generation_mismatch", "界面已变化，请重新获取快照"))
            }

            invoked = true
            accepted = try {
                service.clickNode(target, displayId)
            } catch (_: Throwable) {
                return clickResult(scopedRequest, Failure("dispatch_unknown", "点击调用异常，可能已派发"),
                    dispatchMayHaveOccurred = true)
            }
            if (!accepted) {
                clickResult(scopedRequest, Failure("action_rejected", "系统拒绝了点击操作"),
                    dispatchMayHaveOccurred = true)
            } else {
                clickResult(scopedRequest, Failure("ok", "点击已接受"), accepted = true)
            }
        } catch (t: Throwable) {
            clickResult(
                scopedRequest,
                Failure("internal_error", "点击失败：${t.javaClass.simpleName}"),
                accepted = accepted,
                dispatchMayHaveOccurred = invoked,
            )
        }
    }

    fun nodeAction(
        service: KhyAccessibilityService?,
        request: NodeActionRequest,
        displayId: Int = request.displayId,
    ): Map<String, Any?> {
        val scopedRequest = request.copy(displayId = displayId)
        val invalid = validateNodeRequest(scopedRequest)
            ?: validateNodeAction(scopedRequest.action)
        if (invalid != null) return nodeActionResult(scopedRequest, invalid)
        if (service == null) {
            return nodeActionResult(scopedRequest, Failure("service_unavailable", "无障碍服务未启用"))
        }
        validateDisplay(displayId)?.let { return nodeActionResult(scopedRequest, it) }

        var invoked = false
        var accepted = false
        return try {
            val prepared = prepareTarget(service, scopedRequest, requireEditable = false)
            if (prepared.failure != null) return nodeActionResult(scopedRequest, prepared.failure)

            val target = when (scopedRequest.action) {
                "scroll_forward", "scroll_backward" ->
                    findScrollTarget(prepared.target!!)
                        ?: return nodeActionResult(scopedRequest,
                            Failure("scroll_target_not_found", "目标节点及父节点均不可滚动"))
                "long_click" ->
                    findLongClickTarget(prepared.target!!)
                        ?: return nodeActionResult(scopedRequest,
                            Failure("long_click_target_not_found", "目标节点及父节点均不可长按"))
                else -> return nodeActionResult(scopedRequest,
                    Failure("invalid_action", "不支持的节点动作"))
            }
            if (service.currentGeneration(displayId) != scopedRequest.generation) {
                return nodeActionResult(scopedRequest,
                    Failure("generation_mismatch", "界面已变化，请重新获取快照"))
            }

            invoked = true
            accepted = try {
                when (scopedRequest.action) {
                    "scroll_forward" ->
                        target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
                    "scroll_backward" ->
                        target.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
                    "long_click" -> service.longClickNode(target, displayId)
                    else -> false
                }
            } catch (_: Throwable) {
                return nodeActionResult(scopedRequest,
                    Failure("dispatch_unknown", "节点动作调用异常，可能已派发"),
                    dispatchMayHaveOccurred = true)
            }
            if (!accepted) {
                nodeActionResult(scopedRequest, Failure("action_rejected", "系统拒绝了节点动作"),
                    dispatchMayHaveOccurred = true)
            } else {
                nodeActionResult(scopedRequest, Failure("ok", "节点动作已接受"), accepted = true)
            }
        } catch (t: Throwable) {
            nodeActionResult(
                scopedRequest,
                Failure("internal_error", "节点动作失败：${t.javaClass.simpleName}"),
                accepted = accepted,
                dispatchMayHaveOccurred = invoked,
            )
        }
    }

    fun setTextAndReadback(
        service: KhyAccessibilityService?,
        request: SetTextRequest,
        handler: Handler,
        callback: (Map<String, Any?>) -> Unit,
    ) {
        setTextAndReadback(service, request, handler, callback, request.displayId)
    }

    fun setTextAndReadback(
        service: KhyAccessibilityService?,
        request: SetTextRequest,
        handler: Handler,
        displayId: Int,
        callback: (Map<String, Any?>) -> Unit,
    ) {
        setTextAndReadback(service, request, handler, callback, displayId)
    }

    fun setTextAndReadback(
        service: KhyAccessibilityService?,
        request: SetTextRequest,
        handler: Handler,
        callback: (Map<String, Any?>) -> Unit,
        displayId: Int = request.displayId,
    ) {
        val scopedRequest = request.copy(displayId = displayId)
        val replied = AtomicBoolean(false)
        fun reply(payload: Map<String, Any?>) {
            if (replied.compareAndSet(false, true)) callback(payload)
        }

        val invalid = validateNodeRequest(scopedRequest)
        if (invalid != null) {
            reply(setTextResult(scopedRequest, invalid))
            return
        }
        if (scopedRequest.text == null) {
            reply(setTextResult(scopedRequest, Failure("invalid_text", "缺少要写入的文本")))
            return
        }
        if (service == null) {
            reply(setTextResult(scopedRequest, Failure("service_unavailable", "无障碍服务未启用")))
            return
        }
        validateDisplay(displayId)?.let {
            reply(setTextResult(scopedRequest, it))
            return
        }

        var invoked = false
        try {
            val prepared = prepareTarget(service, scopedRequest, requireEditable = true)
            if (prepared.failure != null) {
                reply(setTextResult(scopedRequest, prepared.failure))
                return
            }
            if (service.currentGeneration(displayId) != scopedRequest.generation) {
                reply(setTextResult(scopedRequest, Failure("generation_mismatch", "界面已变化，请重新获取快照")))
                return
            }

            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, scopedRequest.text)
            }
            invoked = true
            val accepted = try {
                prepared.target!!.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            } catch (_: Throwable) {
                reply(setTextResult(scopedRequest, Failure("dispatch_unknown", "写入调用异常，可能已派发"),
                    dispatchMayHaveOccurred = true))
                return
            }
            if (!accepted) {
                reply(setTextResult(scopedRequest, Failure("action_rejected", "系统拒绝了写入操作"),
                    dispatchMayHaveOccurred = true))
                return
            }

            val timeoutMs = scopedRequest.timeoutMs.coerceIn(0, MAX_READBACK_MS.toInt()).toLong()
            val deadline = SystemClock.elapsedRealtime() + timeoutMs
            pollReadback(service, scopedRequest, prepared.identityFingerprint, deadline, handler, "", ::reply)
        } catch (t: Throwable) {
            reply(setTextResult(
                scopedRequest,
                Failure("internal_error", "写入失败：${t.javaClass.simpleName}"),
                accepted = invoked,
                dispatchMayHaveOccurred = invoked,
            ))
        }
    }

    private fun pollReadback(
        service: KhyAccessibilityService,
        request: SetTextRequest,
        identityFingerprint: String,
        deadline: Long,
        handler: Handler,
        lastObservedText: String,
        reply: (Map<String, Any?>) -> Unit,
    ) {
        val remaining = deadline - SystemClock.elapsedRealtime()
        if (remaining <= 0L) {
            reply(setTextResult(
                request,
                Failure("readback_timeout", "写入已接受，但未能读到完全一致的文本"),
                accepted = true,
                observedText = lastObservedText,
            ))
            return
        }

        try {
            val window = readWindow(service, request.displayId)
            val windowFailure = window.failure
            if (windowFailure != null) {
                if (windowFailure.code == "root_unavailable" || windowFailure.code == "window_unknown") {
                    scheduleReadback(service, request, identityFingerprint, deadline, handler,
                        lastObservedText, reply)
                } else {
                    reply(setTextResult(request, windowFailure, accepted = true,
                        observedText = lastObservedText))
                }
                return
            }
            if (window.packageName != request.packageName || window.windowId != request.windowId) {
                reply(setTextResult(request, Failure("window_mismatch", "写入后窗口或应用已变化"),
                    accepted = true, observedText = lastObservedText))
                return
            }
            if (service.currentGeneration(request.displayId) < request.generation) {
                reply(setTextResult(request, Failure("generation_mismatch", "界面代次异常"),
                    accepted = true, observedText = lastObservedText))
                return
            }

            val node = resolvePath(window.root!!, request.nodeId)
            if (node == null || !sameNodeWindow(node, request)) {
                scheduleReadback(service, request, identityFingerprint, deadline, handler,
                    lastObservedText, reply)
                return
            }
            val semantics = readSemantics(node)
            if (!semantics.visibleToUser || !semantics.enabled || !semantics.editable ||
                identityFingerprint(semantics) != identityFingerprint) {
                scheduleReadback(service, request, identityFingerprint, deadline, handler,
                    lastObservedText, reply)
                return
            }

            val expected = request.text ?: ""
            val observed = when {
                semantics.text.isNotEmpty() -> semantics.text
                expected.isNotEmpty() -> semantics.contentDescription
                else -> semantics.text
            }
            if (observed == expected) {
                reply(setTextResult(request, Failure("ok", "写入并读回一致"), accepted = true,
                    verified = true, observedText = observed))
            } else {
                scheduleReadback(service, request, identityFingerprint, deadline, handler,
                    observed, reply)
            }
        } catch (_: Throwable) {
            scheduleReadback(service, request, identityFingerprint, deadline, handler,
                lastObservedText, reply)
        }
    }

    private fun scheduleReadback(
        service: KhyAccessibilityService,
        request: SetTextRequest,
        identityFingerprint: String,
        deadline: Long,
        handler: Handler,
        lastObservedText: String,
        reply: (Map<String, Any?>) -> Unit,
    ) {
        val delay = minOf(READBACK_POLL_MS, (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0L))
        handler.postDelayed({
            pollReadback(service, request, identityFingerprint, deadline, handler,
                lastObservedText, reply)
        }, delay)
    }

    private fun prepareTarget(
        service: KhyAccessibilityService,
        request: NodeRequest,
        requireEditable: Boolean,
    ): Preparation {
        if (service.currentGeneration(request.displayId) != request.generation) {
            return Preparation(null, "", Failure("generation_mismatch", "界面已变化，请重新获取快照"))
        }
        val window = readWindow(service, request.displayId)
        if (window.failure != null) return Preparation(null, "", window.failure)
        if (window.packageName != request.packageName) {
            return Preparation(null, "", Failure("package_mismatch", "当前应用与快照不一致"))
        }
        if (window.windowId != request.windowId) {
            return Preparation(null, "", Failure("window_mismatch", "当前窗口与快照不一致"))
        }

        val target = resolvePath(window.root!!, request.nodeId)
            ?: return Preparation(null, "", Failure("node_not_found", "当前界面中找不到目标节点"))
        if (!sameNodeWindow(target, request)) {
            return Preparation(null, "", Failure("window_mismatch", "目标节点窗口与快照不一致"))
        }
        val semantics = readSemantics(target)
        if (!semantics.visibleToUser) {
            return Preparation(null, "", Failure("node_not_visible", "目标节点当前不可见"))
        }
        if (!semantics.enabled) {
            return Preparation(null, "", Failure("node_disabled", "目标节点当前不可用"))
        }
        if (requireEditable && !semantics.editable) {
            return Preparation(null, "", Failure("node_not_editable", "目标节点不是可编辑输入框"))
        }
        val fingerprint = fingerprint(semantics)
        if (fingerprint != request.fingerprint) {
            return Preparation(null, "", Failure("fingerprint_mismatch", "目标节点内容已变化"))
        }

        var matches = 0
        val walk = walkTree(window.root, treeDeadline()) { node, _, _, _ ->
            val candidate = readSemantics(node)
            if (candidate.visibleToUser && candidate.enabled &&
                (!requireEditable || candidate.editable) && fingerprint(candidate) == fingerprint) {
                matches++
            }
        }
        if (walk) {
            return Preparation(null, "", Failure("tree_limit", "界面树超出校验边界，无法确认目标唯一"))
        }
        if (matches != 1) {
            return Preparation(null, "", Failure("node_ambiguous", "目标节点不唯一，已拒绝操作"))
        }
        if (service.currentGeneration(request.displayId) != request.generation) {
            return Preparation(null, "", Failure("generation_mismatch", "界面已变化，请重新获取快照"))
        }
        return Preparation(target, identityFingerprint(semantics), null)
    }

    private fun findClickTarget(target: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        if (target.isClickable && target.isVisibleToUser && target.isEnabled) return target
        var current = target
        repeat(MAX_PARENT_HOPS) {
            val parent = current.parent ?: return null
            if (parent.isClickable && parent.isVisibleToUser && parent.isEnabled) return parent
            current = parent
        }
        return null
    }

    private fun findScrollTarget(target: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        if (target.isScrollable && target.isVisibleToUser && target.isEnabled) return target
        var current = target
        repeat(MAX_PARENT_HOPS) {
            val parent = current.parent ?: return null
            if (parent.isScrollable && parent.isVisibleToUser && parent.isEnabled) return parent
            current = parent
        }
        return null
    }

    private fun findLongClickTarget(target: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var current = target
        var hops = 0
        while (current != null && hops < 8) {
            if (current.isLongClickable && current.isVisibleToUser && current.isEnabled) return current
            current = current.parent
            hops++
        }
        return null
    }

    private fun readWindow(service: AccessibilityService, displayId: Int): WindowRead {
        validateDisplay(displayId)?.let { return WindowRead(null, "", -1, false, false, it) }
        activeRoot(service, displayId)?.let { root ->
            findWindow(service, root.windowId, displayId)?.let { info ->
                if (info.isActive) return describeWindow(root, info)
            }
        }
        return readWindowList(service, displayId)
    }

    private fun activeRoot(service: AccessibilityService, displayId: Int): AccessibilityNodeInfo? {
        if (Build.VERSION.SDK_INT < 30 && displayId != Display.DEFAULT_DISPLAY) return null
        return try {
            val root: AccessibilityNodeInfo? = if (Build.VERSION.SDK_INT >= 33) {
                service.getRootInActiveWindow(displayId)
            } else {
                // API 30-32 can only provide the default root here.
                if (displayId == Display.DEFAULT_DISPLAY) service.rootInActiveWindow else null
            }
            root
        } catch (_: Throwable) {
            null
        }
    }
    private fun readWindowList(service: AccessibilityService, displayId: Int): WindowRead {
        val windows = windowsForDisplay(service, displayId)
        if (windows.isEmpty()) {
            return WindowRead(null, "", -1, false, false,
                Failure("window_unknown", "指定显示器上没有可用窗口"))
        }

        val active = windows.filter { it.isActive }
        val preferred = active.firstOrNull { it.isFocused && it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            ?: active.firstOrNull { it.isFocused }
            ?: active.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            ?: active.firstOrNull()
        val selected = preferred ?: windows.first()
        val root = try { selected.root } catch (_: Throwable) { null }
            ?: return WindowRead(null, "", selected.id, selected.isActive, selected.isFocused,
                Failure("root_unavailable", "当前没有可读取的活动窗口"))
        if (root.windowId != selected.id) {
            return WindowRead(root, "", root.windowId, false, false,
                Failure("window_mismatch", "窗口根节点与所属窗口不一致"))
        }
        return describeWindow(root, selected)
    }

    private fun windowsForDisplay(service: AccessibilityService, displayId: Int): List<AccessibilityWindowInfo> {
        if (Build.VERSION.SDK_INT >= 30 && displayId != Display.DEFAULT_DISPLAY) {
            val allDisplayWindows = try {
                service.getWindowsOnAllDisplays()[displayId].orEmpty()
            } catch (_: Throwable) {
                emptyList()
            }
            if (allDisplayWindows.isNotEmpty()) {
                return allDisplayWindows.filter { windowOnDisplay(it, displayId) }
            }
        }
        return try { service.windows.orEmpty() } catch (_: Throwable) {
            emptyList()
        }.filter { windowOnDisplay(it, displayId) }
    }

    private fun findWindow(
        service: AccessibilityService,
        windowId: Int,
        displayId: Int,
    ): AccessibilityWindowInfo? = try {
        windowsForDisplay(service, displayId).firstOrNull { it.id == windowId }
    } catch (_: Throwable) {
        null
    }

    private fun windowOnDisplay(info: AccessibilityWindowInfo, displayId: Int): Boolean = try {
        Build.VERSION.SDK_INT < 30 || info.displayId == displayId
    } catch (_: Throwable) {
        false
    }

    private fun describeWindow(root: AccessibilityNodeInfo, info: AccessibilityWindowInfo): WindowRead {
        val packageName = try { root.packageName?.toString().orEmpty() } catch (_: Throwable) { "" }
        if (packageName.isBlank()) {
            return WindowRead(root, "", root.windowId, false, false,
                Failure("package_unknown", "无法确定当前应用包名"))
        }
        val windowId = try { root.windowId } catch (_: Throwable) { -1 }
        if (windowId < 0 || windowId != info.id) {
            return WindowRead(root, packageName, windowId, false, false,
                Failure("window_unknown", "无法确定当前窗口"))
        }
        if (!info.isActive) {
            return WindowRead(root, packageName, windowId, false, info.isFocused,
                Failure("window_inactive", "当前窗口不是活动窗口"))
        }
        if (!info.isFocused) {
            return WindowRead(root, packageName, windowId, true, false,
                Failure("window_unfocused", "当前窗口没有焦点"))
        }
        return WindowRead(root, packageName, windowId, true, true, null)
    }

    private fun resolvePath(root: AccessibilityNodeInfo, nodeId: String): AccessibilityNodeInfo? {
        if (nodeId == "r") return root
        if (!nodeId.startsWith("r.")) return null
        val parts = nodeId.removePrefix("r.").split('.')
        if (parts.size > MAX_DEPTH) return null
        var current = root
        for (part in parts) {
            val index = part.toIntOrNull() ?: return null
            if (index < 0) return null
            current = current.getChild(index) ?: return null
        }
        return current
    }

    private fun sameNodeWindow(node: AccessibilityNodeInfo, request: NodeRequest): Boolean {
        val packageName = try { node.packageName?.toString().orEmpty() } catch (_: Throwable) { "" }
        val windowId = try { node.windowId } catch (_: Throwable) { -1 }
        return (packageName.isBlank() || packageName == request.packageName) &&
            windowId == request.windowId
    }

    private fun walkTree(
        root: AccessibilityNodeInfo,
        deadline: Long,
        visitor: (AccessibilityNodeInfo, String, String?, Int) -> Unit,
    ): Boolean {
        val stack = ArrayDeque<Frame>()
        stack.add(Frame(root, "r", null, 0))
        var visited = 0
        while (stack.isNotEmpty()) {
            if (SystemClock.elapsedRealtime() >= deadline) return true
            val frame = stack.last()
            if (!frame.visited) {
                if (visited >= MAX_NODES) return true
                visitor(frame.node, frame.nodeId, frame.parentNodeId, frame.depth)
                visited++
                frame.visited = true
                frame.childCount = frame.node.childCount
                if (frame.depth >= MAX_DEPTH && frame.childCount > 0) return true
            }
            if (frame.nextChild < frame.childCount) {
                if (visited >= MAX_NODES) return true
                val index = frame.nextChild++
                val child = frame.node.getChild(index) ?: continue
                stack.addLast(Frame(child, "${frame.nodeId}.$index", frame.nodeId, frame.depth + 1))
            } else {
                stack.removeLast()
            }
        }
        return false
    }

    private fun readSemantics(node: AccessibilityNodeInfo): Semantics {
        val rect = Rect()
        node.getBoundsInScreen(rect)
        return Semantics(
            text = node.text?.toString().orEmpty(),
            contentDescription = node.contentDescription?.toString().orEmpty(),
            viewIdResourceName = node.viewIdResourceName.orEmpty(),
            className = node.className?.toString().orEmpty(),
            bounds = Bounds(rect.left, rect.top, rect.right, rect.bottom),
            editable = node.isEditable,
            clickable = node.isClickable,
            enabled = node.isEnabled,
            visibleToUser = node.isVisibleToUser,
            focused = node.isFocused,
            selected = node.isSelected,
            checkable = node.isCheckable,
            checked = node.isChecked,
            scrollable = node.isScrollable,
            longClickable = node.isLongClickable,
            password = node.isPassword,
            focusable = node.isFocusable,
        )
    }

    private fun fingerprint(semantics: Semantics): String {
        val digest = MessageDigest.getInstance("SHA-256")
        fun putString(value: String) {
            val bytes = value.toByteArray(Charsets.UTF_8)
            digest.update(intBytes(bytes.size))
            digest.update(bytes)
        }
        fun putBoolean(value: Boolean) = digest.update(if (value) 1.toByte() else 0.toByte())
        putString(semantics.text)
        putString(semantics.contentDescription)
        putString(semantics.viewIdResourceName)
        putString(semantics.className)
        digest.update(intBytes(semantics.bounds.left))
        digest.update(intBytes(semantics.bounds.top))
        digest.update(intBytes(semantics.bounds.right))
        digest.update(intBytes(semantics.bounds.bottom))
        putBoolean(semantics.editable)
        putBoolean(semantics.clickable)
        putBoolean(semantics.enabled)
        putBoolean(semantics.visibleToUser)
        putBoolean(semantics.focused)
        putBoolean(semantics.selected)
        putBoolean(semantics.checkable)
        putBoolean(semantics.checked)
        putBoolean(semantics.scrollable)
        putBoolean(semantics.longClickable)
        putBoolean(semantics.password)
        putBoolean(semantics.focusable)
        return digest.digest().joinToString("") { byte ->
            (byte.toInt() and 0xff).toString(16).padStart(2, '0')
        }
    }

    private fun identityFingerprint(semantics: Semantics): String =
        fingerprint(semantics.copy(text = "", contentDescription = ""))

    private fun intBytes(value: Int): ByteArray = byteArrayOf(
        (value ushr 24).toByte(),
        (value ushr 16).toByte(),
        (value ushr 8).toByte(),
        value.toByte(),
    )

    private fun nodeMap(
        nodeId: String,
        parentNodeId: String?,
        semantics: Semantics,
    ): Map<String, Any?> = mapOf(
        "nodeId" to nodeId,
        "parentNodeId" to parentNodeId,
        "text" to semantics.text,
        "contentDescription" to semantics.contentDescription,
        "viewIdResourceName" to semantics.viewIdResourceName,
        "className" to semantics.className,
        "bounds" to mapOf(
            "left" to semantics.bounds.left,
            "top" to semantics.bounds.top,
            "right" to semantics.bounds.right,
            "bottom" to semantics.bounds.bottom,
        ),
        "editable" to semantics.editable,
        "clickable" to semantics.clickable,
        "scrollable" to semantics.scrollable,
        "longClickable" to semantics.longClickable,
        "selected" to semantics.selected,
        "checkable" to semantics.checkable,
        "checked" to semantics.checked,
        "focusable" to semantics.focusable,
        "password" to semantics.password,
        "enabled" to semantics.enabled,
        "visibleToUser" to semantics.visibleToUser,
        "focused" to semantics.focused,
        "fingerprint" to fingerprint(semantics),
    )

    private fun validateNodeRequest(request: NodeRequest): Failure? = when {
        request.displayId < 0 -> Failure("invalid_display", "显示器标识无效")
        Build.VERSION.SDK_INT < 30 && request.displayId != Display.DEFAULT_DISPLAY ->
            Failure("display_unsupported", "当前系统不支持指定显示器")
        request.generation <= 0L -> Failure("invalid_generation", "界面代次无效")
        request.windowId < 0 -> Failure("invalid_window", "窗口标识无效")
        request.packageName.isBlank() -> Failure("invalid_package", "应用包名无效")
        request.nodeId.isBlank() -> Failure("invalid_node", "节点标识无效")
        !FINGERPRINT.matches(request.fingerprint) -> Failure("invalid_fingerprint", "节点指纹无效")
        else -> null
    }

    private fun validateNodeAction(action: String): Failure? = when (action) {
        "scroll_forward", "scroll_backward", "long_click" -> null
        else -> Failure("invalid_action", "不支持的节点动作")
    }

    private fun validateDisplay(displayId: Int): Failure? = when {
        displayId < 0 -> Failure("invalid_display", "显示器标识无效")
        Build.VERSION.SDK_INT < 30 && displayId != Display.DEFAULT_DISPLAY ->
            Failure("display_unsupported", "当前系统不支持指定显示器")
        else -> null
    }

    private fun treeDeadline(): Long = SystemClock.elapsedRealtime() + TREE_BUDGET_MS

    private fun snapshotResult(
        success: Boolean,
        code: String,
        message: String,
        packageName: String,
        windowId: Int,
        generation: Long,
        capturedAtMs: Long,
        windowActive: Boolean,
        windowFocused: Boolean,
        screenWidth: Int,
        screenHeight: Int,
        nodes: List<Map<String, Any?>>,
        displayId: Int,
    ): Map<String, Any?> = mapOf(
        "success" to success,
        "code" to code,
        "message" to message,
        "displayId" to displayId,
        "display_id" to displayId,
        "packageName" to packageName,
        "windowId" to windowId,
        "generation" to generation,
        "capturedAtMs" to capturedAtMs,
        "windowActive" to windowActive,
        "windowFocused" to windowFocused,
        "screenWidth" to screenWidth,
        "screenHeight" to screenHeight,
        "nodes" to nodes,
    )

    private fun clickResult(
        request: ClickRequest,
        failure: Failure,
        accepted: Boolean = false,
        dispatchMayHaveOccurred: Boolean = false,
    ): Map<String, Any?> = mapOf(
        "success" to (failure.code == "ok"),
        "code" to failure.code,
        "message" to failure.message,
        "displayId" to request.displayId,
        "accepted" to accepted,
        "generation" to request.generation,
        "windowId" to request.windowId,
        "dispatchMayHaveOccurred" to dispatchMayHaveOccurred,
    )

    private fun nodeActionResult(
        request: NodeActionRequest,
        failure: Failure,
        accepted: Boolean = false,
        dispatchMayHaveOccurred: Boolean = false,
    ): Map<String, Any?> = mapOf(
        "success" to (failure.code == "ok"),
        "code" to failure.code,
        "message" to failure.message,
        "action" to request.action,
        "displayId" to request.displayId,
        "accepted" to accepted,
        "generation" to request.generation,
        "windowId" to request.windowId,
        "dispatchMayHaveOccurred" to dispatchMayHaveOccurred,
    )

    private fun setTextResult(
        request: SetTextRequest,
        failure: Failure,
        accepted: Boolean = false,
        verified: Boolean = false,
        observedText: String = "",
        dispatchMayHaveOccurred: Boolean = false,
    ): Map<String, Any?> = mapOf(
        "success" to (failure.code == "ok"),
        "code" to failure.code,
        "message" to failure.message,
        "accepted" to accepted,
        "verified" to verified,
        "observedText" to observedText,
        "displayId" to request.displayId,
        "generation" to request.generation,
        "windowId" to request.windowId,
        "dispatchMayHaveOccurred" to (dispatchMayHaveOccurred || (accepted && !verified)),
    )
}
