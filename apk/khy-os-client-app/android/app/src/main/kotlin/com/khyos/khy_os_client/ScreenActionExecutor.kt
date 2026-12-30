package com.khyos.khy_os_client

import android.accessibilityservice.AccessibilityService
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import com.khyos.khy_os_client.bridge.DeviceThawReceiver
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

/**
 * The only screen_api execution entry.
 *
 * Every action goes through parse -> guard/validation -> dispatch -> compare.
 * The session ledger lives in memory only: it stores hashes/counts, never
 * screenshot bytes, typed passwords or raw sensitive text.
 */
object ScreenActionExecutor {

    private enum class TaskStatus { IDLE, RUNNING, CANCELLED }

    private const val SETTLE_MS = 300L
    private const val MAX_LEDGER = 100
    private const val MAX_REASON_CHARS = 300
    private const val MAX_WAIT_MS = 10_000
    private const val MAX_TYPE_CHARS = 4096
    private val TOP_KEYS = setOf(
        "action", "target", "reason", "text", "direction", "amount", "ms", "status", "summary", "question",
    )

    private val lock = Any()
    @Volatile private var taskStatus: TaskStatus = TaskStatus.IDLE
    private var sessionId: Long = 0L
    private var startedAt: Long = 0L
    private var cancelledAt: Long = 0L
    private var cancelReason: String = ""
    private var lastSummary: String = ""
    private val ledger = ArrayList<JSONObject>()

    private data class ParsedAction(
        val action: String,
        val targetType: String?,
        val ref: String?,
        val targetX: Double?,
        val targetY: Double?,
        val reason: String,
        val targetObject: JSONObject?,
        val text: String?,
        val direction: String?,
        val amount: String?,
        val waitMs: Int?,
        val finishStatus: String?,
        val summaryText: String?,
        val question: String?,
    )

    private data class DispatchOutcome(
        val ok: Boolean,
        val status: String,
        val code: String,
        val message: String,
        val via: String?,
        val invoked: Boolean,
        val dispatchMayHaveOccurred: Boolean,
    )

    @JvmStatic
    fun observe(args: JSONObject?): JSONObject {
        val options = args ?: JSONObject()
        val service = ScreenPerceptionService.active()
        if (service == null) {
            return JSONObject()
                .put("ok", false)
                .put("success", false)
                .put("status", "error")
                .put("code", "service_unavailable")
                .put("message", "无障碍服务未启用：请在系统设置中启用 khy-os 无障碍服务后重试")
                .put("screenshotBase64", "")
                .put("treeNodes", JSONArray())
                .put("ocrLines", JSONArray())
                .put("treeQuality", "partial")
                .put("taskStatus", taskStatus.name)
        }
        val newSession = options.optBoolean("newSession", false)
        var showOverlay = false
        synchronized(lock) {
            if (newSession || taskStatus == TaskStatus.IDLE) {
                sessionId += 1
                startedAt = System.currentTimeMillis()
                cancelledAt = 0L
                cancelReason = ""
                lastSummary = ""
                ledger.clear()
                taskStatus = TaskStatus.RUNNING
                showOverlay = true
            }
        }
        if (showOverlay) {
            val context = service.applicationContext
            DeviceThawReceiver.startFastThaw(context)
            ScreenStopOverlay.show(context) {
                cancel(JSONObject().put("reason", "stop_button"))
            }
        } else {
            DeviceThawReceiver.touchFastThaw(service.applicationContext)
        }
        val snapshot = service.captureSnapshot(options)
        var statusNow = TaskStatus.IDLE
        var sid = 0L
        var summary = ""
        synchronized(lock) {
            statusNow = taskStatus
            sid = sessionId
            summary = lastSummary
        }
        snapshot.put("taskStatus", statusNow.name)
        snapshot.put("sessionId", sid)
        if (statusNow == TaskStatus.CANCELLED && summary.isNotEmpty()) snapshot.put("summary", summary)
        return snapshot
    }

    @JvmStatic
    fun act(args: JSONObject?): JSONObject {
        val input = args ?: JSONObject()
        val actionJson = when {
            input.has("actionJson") && !input.isNull("actionJson") ->
                input.opt("actionJson")?.toString() ?: ""
            input.has("action") && !input.isNull("action") -> {
                val a = input.opt("action")
                if (a is JSONObject) a.toString() else input.toString()
            }
            else -> input.toString()
        }
        val parsed = try {
            parseAction(actionJson)
        } catch (e: IllegalArgumentException) {
            return invalidActionResult(e.message ?: "动作不是合法的严格 JSON 协议")
        }
        val service = ScreenPerceptionService.active()
            ?: return recordFailure(
                parsed,
                "service_unavailable",
                "无障碍服务未启用：请在系统设置中启用 khy-os 无障碍服务后重试",
                dispatchMayHaveOccurred = false,
            )

        var showOverlay = false
        var cancelled = false
        var summary = ""
        synchronized(lock) {
            if (taskStatus == TaskStatus.IDLE) {
                sessionId += 1
                startedAt = System.currentTimeMillis()
                cancelledAt = 0L
                cancelReason = ""
                lastSummary = ""
                ledger.clear()
                taskStatus = TaskStatus.RUNNING
                showOverlay = true
            }
            cancelled = taskStatus == TaskStatus.CANCELLED
            summary = lastSummary
        }
        if (showOverlay) {
            val context = service.applicationContext
            DeviceThawReceiver.startFastThaw(context)
            ScreenStopOverlay.show(context) {
                cancel(JSONObject().put("reason", "stop_button"))
            }
        } else if (!cancelled) {
            DeviceThawReceiver.touchFastThaw(service.applicationContext)
        }
        if (cancelled) {
            return cancelledResult(parsed.action, parsed.reason, summary)
        }

        if (parsed.action == "finish") {
            return controlResult(parsed, "finish", parsed.finishStatus ?: "complete", parsed.summaryText ?: "")
        }
        if (parsed.action == "ask_user") {
            return controlResult(parsed, "ask_user", "ask_user", parsed.question ?: "")
        }

        val displayId = input.optInt("displayId", 0)
        val before = service.currentSignature(displayId)

        if (parsed.action == "wait") {
            val waitMs = parsed.waitMs ?: 1000
            try {
                Thread.sleep(waitMs.coerceIn(0, MAX_WAIT_MS).toLong())
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            val after = service.currentSignature(displayId)
            return recordDispatchedAction(
                parsed,
                before,
                after,
                DispatchOutcome(true, "completed", "ok", "等待完成", "wait", false, false),
                changedOverride = false,
                forceStatus = "completed",
                service = service,
                snapshot = service.lastSnapshot,
            )
        }

        val snapshot = service.lastSnapshot
        val guard = guardSensitive(service, parsed, snapshot, before)
        if (guard != null) {
            return recordAskUser(parsed, before, guard)
        }

        val outcome = when (parsed.action) {
            "tap" -> executeTap(service, parsed, snapshot, displayId)
            "type" -> executeType(service, parsed, snapshot)
            "scroll" -> executeScroll(service, parsed, snapshot, displayId)
            "back" -> executeGlobal(service, AccessibilityService.GLOBAL_ACTION_BACK)
            "home" -> executeGlobal(service, AccessibilityService.GLOBAL_ACTION_HOME)
            else -> DispatchOutcome(false, "unsupported_action", "unsupported_action", "不支持的动作", null, false, false)
        }

        if (outcome.invoked) {
            try {
                Thread.sleep(SETTLE_MS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        val after = service.currentSignature(displayId)
        return recordDispatchedAction(parsed, before, after, outcome, service = service, snapshot = snapshot)
    }

    @JvmStatic
    fun cancel(args: JSONObject?): JSONObject {
        val reason = (args ?: JSONObject()).optString("reason", "manual_cancel").trim().take(120).ifEmpty { "manual_cancel" }
        var summary = ""
        var count = 0
        var executedSnapshot = JSONArray()
        synchronized(lock) {
            if (taskStatus != TaskStatus.CANCELLED) {
                taskStatus = TaskStatus.CANCELLED
                cancelledAt = System.currentTimeMillis()
                cancelReason = reason
                lastSummary = buildSummaryLocked()
            }
            summary = lastSummary
            count = ledger.size
            executedSnapshot = ledgerArray()
        }
        ScreenStopOverlay.hide()
        try {
            ScreenPerceptionService.active()?.applicationContext?.let { DeviceThawReceiver.restoreNormalThaw(it) }
        } catch (_: Throwable) {}
        return JSONObject()
            .put("ok", true)
            .put("status", "CANCELLED")
            .put("code", "cancelled")
            .put("reason", reason)
            .put("taskStatus", "CANCELLED")
            .put("sessionId", sessionId)
            .put("executedCount", count)
            .put("executed", executedSnapshot)
            .put("incomplete", JSONArray().put("任务被用户取消，剩余未执行步骤停止"))
            .put("summary", summary)
            .put("ts", System.currentTimeMillis())
    }

    private fun parseAction(raw: String): ParsedAction {
        val obj = try {
            JSONObject(raw)
        } catch (_: Throwable) {
            throw IllegalArgumentException("动作必须是合法 JSON 对象")
        }
        val keys = obj.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (key !in TOP_KEYS) {
                throw IllegalArgumentException("协议不允许字段：$key")
            }
        }
        val action = obj.optString("action", "").trim()
        if (action.isEmpty()) throw IllegalArgumentException("缺少 action 字段")
        val reason = obj.optString("reason", "").trim().take(MAX_REASON_CHARS)
        val target = obj.optJSONObject("target")
        val targetType = target?.optString("type", "")?.trim()?.takeIf { it.isNotEmpty() }
        val ref = target?.optString("ref", "")?.trim()?.takeIf { it.isNotEmpty() }
        val targetX = if (target != null && target.has("x")) target.optDouble("x", Double.NaN) else null
        val targetY = if (target != null && target.has("y")) target.optDouble("y", Double.NaN) else null
        val text = if (obj.has("text") && !obj.isNull("text")) obj.optString("text") else null
        val direction = obj.optString("direction", "").trim().takeIf { it.isNotEmpty() }
        val amount = obj.optString("amount", "").trim().takeIf { it.isNotEmpty() }
        val waitMs = if (obj.has("ms")) obj.optInt("ms", -1) else null
        val finishStatus = obj.optString("status", "").trim().takeIf { it.isNotEmpty() }
        val summaryText = obj.optString("summary", "").trim().takeIf { it.isNotEmpty() }
        val question = obj.optString("question", "").trim().takeIf { it.isNotEmpty() }

        when (action) {
            "tap" -> {
                if (target == null) throw IllegalArgumentException("tap 必须带 target")
                if (targetType !in setOf("node", "ocr", "coordinate")) {
                    throw IllegalArgumentException("tap.target.type 只能是 node / ocr / coordinate")
                }
                if (targetType == "node" || targetType == "ocr") {
                    if (ref.isNullOrBlank()) throw IllegalArgumentException("tap($targetType) 必须给出 target.ref")
                } else {
                    if (targetX == null || targetY == null || targetX.isNaN() || targetY.isNaN()) {
                        throw IllegalArgumentException("tap(coordinate) 必须给出数值 x / y")
                    }
                    if (targetX < 0 || targetY < 0) throw IllegalArgumentException("tap(coordinate) 坐标不能为负")
                }
                if (target != null) {
                    val tk = target.keys()
                    while (tk.hasNext()) {
                        val k = tk.next()
                        if (k != "type" && k != "ref" && k != "x" && k != "y") {
                            throw IllegalArgumentException("target 不允许字段：$k")
                        }
                    }
                }
            }
            "type" -> {
                if (target == null || targetType != "node" || ref.isNullOrBlank()) {
                    throw IllegalArgumentException("type 必须带 target.type=node 与非空 target.ref")
                }
                if (text == null) throw IllegalArgumentException("type 必须带 text 字段")
                if (text.length > MAX_TYPE_CHARS) throw IllegalArgumentException("type.text 超过上限 $MAX_TYPE_CHARS")
            }
            "scroll" -> {
                if (direction !in setOf("up", "down", "left", "right")) {
                    throw IllegalArgumentException("scroll.direction 只能是 up / down / left / right")
                }
                if (amount != null && amount !in setOf("half", "full")) {
                    throw IllegalArgumentException("scroll.amount 只能是 half / full")
                }
            }
            "back", "home" -> {
                if (target != null) throw IllegalArgumentException("$action 不接受 target（无目标动作）")
            }
            "wait" -> {
                if (waitMs == null || waitMs < 0 || waitMs > MAX_WAIT_MS) {
                    throw IllegalArgumentException("wait.ms 必须是 0..$MAX_WAIT_MS 的数字")
                }
            }
            "finish" -> {
                if (finishStatus !in setOf("complete", "failed")) {
                    throw IllegalArgumentException("finish.status 只能是 complete / failed")
                }
                if (summaryText.isNullOrBlank()) throw IllegalArgumentException("finish 必须带可核查的 summary")
            }
            "ask_user" -> {
                if (question.isNullOrBlank()) throw IllegalArgumentException("ask_user 必须带 question")
            }
            else -> throw IllegalArgumentException("不支持的动作：$action")
        }
        return ParsedAction(
            action, targetType, ref, targetX, targetY, reason, target, text,
            direction, amount ?: "half", waitMs, finishStatus, summaryText, question,
        )
    }

    private fun guardSensitive(
        service: ScreenPerceptionService,
        parsed: ParsedAction,
        snapshot: ScreenPerceptionService.SnapshotRecord?,
        before: ScreenPerceptionService.UiSignature,
    ): JSONObject? {
        val pkg = snapshot?.foregroundPackage?.takeIf { it.isNotBlank() } ?: before.foregroundPackage
        if (ScreenActionPolicy.isSensitivePackage(pkg)) {
            return JSONObject()
                .put("guard", "sensitive_package")
                .put("question", "当前前台应用属于支付/银行/券商类敏感界面（$pkg）。已暂停自动执行，是否确认继续？")
                .put("foregroundPackage", pkg)
        }
        if (snapshot == null) return null
        if (parsed.action == "tap") {
            when (parsed.targetType) {
                "node" -> {
                    val node = service.resolveNodeForAction(parsed.ref ?: "", snapshot).node ?: return null
                    if (ScreenActionPolicy.isCredentialNode(
                            node.text?.toString(), node.contentDescription?.toString(),
                            node.viewIdResourceName, node.className?.toString(),
                            node.isPassword, node.isEditable,
                        )
                    ) {
                        return JSONObject()
                            .put("guard", "credential_node")
                            .put("question", "目标节点是密码或验证码输入框。自动操作已暂停，请本人确认后继续。")
                            .put("ref", parsed.ref ?: "")
                    }
                }
                "ocr" -> {
                    val line = snapshot.ocrLines.firstOrNull {
                        it.ref == parsed.ref || it.text.equals(parsed.ref, ignoreCase = true)
                    }
                    if (line != null && ScreenActionPolicy.isCredentialText(line.text)) {
                        return JSONObject()
                            .put("guard", "credential_ocr")
                            .put("question", "目标 OCR 文本包含密码/验证码类内容。自动操作已暂停，请本人确认后继续。")
                            .put("ref", line.ref)
                    }
                }
            }
        }
        if (parsed.action == "type") {
            val node = service.resolveNodeForAction(parsed.ref ?: "", snapshot).node ?: return null
            if (ScreenActionPolicy.isCredentialNode(
                    node.text?.toString(), node.contentDescription?.toString(),
                    node.viewIdResourceName, node.className?.toString(),
                    node.isPassword, node.isEditable,
                )
            ) {
                return JSONObject()
                    .put("guard", "credential_type")
                    .put("question", "目标是密码或验证码输入框。自动输入已暂停，请本人确认后继续。")
                    .put("ref", parsed.ref ?: "")
            }
        }
        return null
    }

    private fun executeTap(
        service: ScreenPerceptionService,
        parsed: ParsedAction,
        snapshot: ScreenPerceptionService.SnapshotRecord?,
        displayId: Int,
    ): DispatchOutcome {
        if (snapshot == null) {
            return DispatchOutcome(false, "stale_target", "stale_target", "尚无观察快照：请先调用 observe 再动作", null, false, false)
        }
        when (parsed.targetType) {
            "node" -> {
                val resolved = service.resolveNodeForAction(parsed.ref ?: "", snapshot)
                val node = resolved.node
                if (node == null) {
                    return DispatchOutcome(
                        false, "stale_target", "stale_target",
                        resolved.message ?: "目标节点已失效，请重新 observe", null, false, false,
                    )
                }
                val clickable = service.clickableTargetFor(node)
                var accepted = false
                var invoked = false
                var dispatchMay = false
                var via = "ACTION_CLICK"
                if (clickable != null) {
                    val clickEnabled = try { clickable.isEnabled } catch (_: Throwable) { false }
                    if (!clickEnabled) {
                        return DispatchOutcome(false, "stale_target", "stale_target", "目标可点击节点已禁用，请重新 observe", null, false, false)
                    }
                    invoked = true
                    dispatchMay = true
                    accepted = try {
                        clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    } catch (_: Throwable) {
                        false
                    }
                }
                if (!accepted) {
                    val bounds = service.boundsOf(clickable ?: node)
                    if (bounds.isEmpty) {
                        return DispatchOutcome(false, "geometry_unavailable", "geometry_unavailable", "目标节点没有可用 bounds，无法派发手势", null, invoked, dispatchMay)
                    }
                    via = "dispatchGesture"
                    invoked = true
                    dispatchMay = true
                    val gesture = service.tapWithGesture(bounds.centerX(), bounds.centerY(), snapshot.displayId)
                    if (!gesture.accepted) {
                        return DispatchOutcome(false, "gesture_rejected", "gesture_rejected", "语义点击未接受且兜底手势被系统拒绝", via, invoked, dispatchMay)
                    }
                    accepted = true
                }
                return if (accepted) {
                    DispatchOutcome(true, "dispatched", "ok", "点击已派发", via, invoked, dispatchMay)
                } else {
                    DispatchOutcome(false, "action_rejected", "action_rejected", "目标节点拒绝了 ACTION_CLICK，且兜底手势未成功", via, invoked, dispatchMay)
                }
            }
            "ocr" -> {
                val line = snapshot.ocrLines.firstOrNull {
                    it.ref == parsed.ref || it.text.equals(parsed.ref, ignoreCase = true)
                } ?: return DispatchOutcome(false, "stale_target", "stale_target", "OCR 行已失效，请重新 observe", null, false, false)
                val point = toDevicePoint(line.centerX.toDouble(), line.centerY.toDouble(), snapshot, service)
                    ?: return DispatchOutcome(false, "geometry_out_of_bounds", "geometry_out_of_bounds", "OCR 中心坐标越界或 scale 无效", null, false, false)
                val gesture = service.tapWithGesture(point.first, point.second, snapshot.displayId)
                if (!gesture.accepted) {
                    return DispatchOutcome(false, "gesture_rejected", "gesture_rejected", "OCR 点击手势被系统拒绝", "dispatchGesture", true, true)
                }
                return DispatchOutcome(true, "dispatched", "ok", "OCR 点击已派发", "dispatchGesture", true, true)
            }
            "coordinate" -> {
                val point = toDevicePoint(parsed.targetX ?: Double.NaN, parsed.targetY ?: Double.NaN, snapshot, service)
                    ?: return DispatchOutcome(false, "geometry_out_of_bounds", "geometry_out_of_bounds", "坐标越界或截图层 scale 无效", null, false, false)
                val gesture = service.tapWithGesture(point.first, point.second, snapshot.displayId)
                if (!gesture.accepted) {
                    return DispatchOutcome(false, "gesture_rejected", "gesture_rejected", "坐标点击手势被系统拒绝", "dispatchGesture", true, true)
                }
                return DispatchOutcome(true, "dispatched", "ok", "坐标点击已派发", "dispatchGesture", true, true)
            }
            else -> return DispatchOutcome(false, "invalid_action", "invalid_action", "tap 目标类型不支持", null, false, false)
        }
    }

    private fun executeType(
        service: ScreenPerceptionService,
        parsed: ParsedAction,
        snapshot: ScreenPerceptionService.SnapshotRecord?,
    ): DispatchOutcome {
        if (snapshot == null) {
            return DispatchOutcome(false, "stale_target", "stale_target", "尚无观察快照：请先调用 observe 再动作", null, false, false)
        }
        val resolved = service.resolveNodeForAction(parsed.ref ?: "", snapshot)
        val node = resolved.node
            ?: return DispatchOutcome(false, "stale_target", "stale_target", resolved.message ?: "目标节点已失效，请重新 observe", null, false, false)
        val editable = try { node.isEditable } catch (_: Throwable) { false }
        if (!editable) {
            return DispatchOutcome(false, "invalid_target", "invalid_target", "目标节点不可编辑：请选择 editable 输入框", null, false, false)
        }
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, parsed.text ?: "")
        }
        var invoked = false
        val accepted = try {
            invoked = true
            node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        } catch (_: Throwable) {
            false
        }
        if (!accepted) {
            return DispatchOutcome(false, "action_rejected", "action_rejected", "输入框拒绝了 ACTION_SET_TEXT", "ACTION_SET_TEXT", invoked, invoked)
        }
        return DispatchOutcome(true, "dispatched", "ok", "文本写入已接受（结果仅核对界面变化，不回显输入内容）", "ACTION_SET_TEXT", true, true)
    }

    private fun executeScroll(
        service: ScreenPerceptionService,
        parsed: ParsedAction,
        snapshot: ScreenPerceptionService.SnapshotRecord?,
        displayId: Int,
    ): DispatchOutcome {
        val direction = parsed.direction ?: "down"
        val amount = parsed.amount ?: "half"
        if (snapshot == null) {
            return DispatchOutcome(false, "stale_target", "stale_target", "尚无观察快照：请先调用 observe 再动作", null, false, false)
        }
        if (direction == "up" || direction == "down") {
            var semanticTarget: AccessibilityNodeInfo? = null
            for (candidate in snapshot.nodes.values) {
                if (!candidate.scrollable || !candidate.enabled || !candidate.visibleToUser) continue
                val resolved = service.resolveNodeForAction(candidate.ref, snapshot).node
                if (resolved != null) {
                    semanticTarget = resolved
                    break
                }
            }
            if (semanticTarget != null) {
                val action = if (direction == "down") {
                    AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                } else {
                    AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                }
                val via = if (direction == "down") "ACTION_SCROLL_FORWARD" else "ACTION_SCROLL_BACKWARD"
                val accepted = try { semanticTarget.performAction(action) } catch (_: Throwable) { false }
                if (accepted) {
                    return DispatchOutcome(true, "dispatched", "ok", "滚动已由节点动作接受", via, true, true)
                }
            }
        }
        val metrics = service.screenMetricsFor(displayId)
            ?: return DispatchOutcome(false, "display_metrics_unavailable", "display_metrics_unavailable", "无法读取屏幕尺寸", null, false, false)
        val cx = metrics.widthPixels / 2
        val cy = metrics.heightPixels / 2
        val fraction = if (amount == "full") 0.35 else 0.22
        val dx = (metrics.widthPixels * fraction).toInt()
        val dy = (metrics.heightPixels * fraction).toInt()
        val from: Pair<Int, Int>
        val to: Pair<Int, Int>
        when (direction) {
            "down" -> { from = cx to (cy + dy); to = cx to (cy - dy) }
            "up" -> { from = cx to (cy - dy); to = cx to (cy + dy) }
            "right" -> { from = (cx + dx) to cy; to = (cx - dx) to cy }
            else -> { from = (cx - dx) to cy; to = (cx + dx) to cy }
        }
        val gesture = service.swipeWithGesture(from.first, from.second, to.first, to.second, 300, displayId)
        if (!gesture.accepted) {
            return DispatchOutcome(false, "gesture_rejected", "gesture_rejected", "滚动手势被系统拒绝", "dispatchGesture", true, true)
        }
        return DispatchOutcome(true, "dispatched", "ok", "滚动手势已派发", "dispatchGesture", true, true)
    }

    private fun executeGlobal(service: ScreenPerceptionService, globalAction: Int): DispatchOutcome {
        val via = if (globalAction == AccessibilityService.GLOBAL_ACTION_HOME) "GLOBAL_ACTION_HOME" else "GLOBAL_ACTION_BACK"
        var invoked = false
        val ok = try {
            invoked = true
            service.performGlobalAction(globalAction)
        } catch (_: Throwable) {
            false
        }
        if (!ok) {
            return DispatchOutcome(false, "action_rejected", "action_rejected", "系统全局动作未被接受", via, invoked, invoked)
        }
        return DispatchOutcome(true, "dispatched", "ok", "系统动作已派发", via, true, true)
    }

    private fun toDevicePoint(
        xImage: Double,
        yImage: Double,
        snapshot: ScreenPerceptionService.SnapshotRecord,
        service: ScreenPerceptionService,
    ): Pair<Int, Int>? {
        if (xImage.isNaN() || yImage.isNaN() || xImage < 0 || yImage < 0) return null
        if (snapshot.imageWidth <= 0 || snapshot.imageHeight <= 0) return null
        if (xImage >= snapshot.imageWidth.toDouble() || yImage >= snapshot.imageHeight.toDouble()) return null
        if (snapshot.scaleX <= 0 || snapshot.scaleY <= 0) return null
        val dx = Math.round(xImage / snapshot.scaleX).toInt()
        val dy = Math.round(yImage / snapshot.scaleY).toInt()
        val metrics = service.screenMetricsFor(snapshot.displayId) ?: return null
        if (dx < 0 || dy < 0 || dx >= metrics.widthPixels || dy >= metrics.heightPixels) return null
        return Pair(dx, dy)
    }

    private fun recordDispatchedAction(
        parsed: ParsedAction,
        before: ScreenPerceptionService.UiSignature,
        after: ScreenPerceptionService.UiSignature,
        outcome: DispatchOutcome,
        changedOverride: Boolean? = null,
        forceStatus: String? = null,
        service: ScreenPerceptionService? = null,
        snapshot: ScreenPerceptionService.SnapshotRecord? = null,
    ): JSONObject {
        val changed = changedOverride ?: (
            outcome.ok && (
                before.foregroundPackage != after.foregroundPackage ||
                    before.windowId != after.windowId ||
                    before.keyTextsHash != after.keyTextsHash
                )
            )
        val status = when {
            forceStatus != null -> forceStatus
            !outcome.ok -> outcome.status
            changed -> "completed"
            else -> "no_effect"
        }
        val code = when {
            forceStatus != null -> outcome.code
            !outcome.ok -> outcome.code
            changed -> "ok"
            else -> "no_effect"
        }
        val message = when {
            forceStatus != null -> outcome.message
            !outcome.ok -> outcome.message
            changed -> "动作已执行且界面已变化"
            else -> "动作已派发但 ${SETTLE_MS}ms 内未观察到前台应用或关键文本变化；请重新 observe 后再决策"
        }
        var taskStatusAfter = TaskStatus.IDLE
        var executedCount = 0
        var summary = ""
        synchronized(lock) {
            val entry = JSONObject()
                .put("seq", ledger.size + 1)
                .put("action", parsed.action)
                .put("target", targetLabel(parsed))
                .put("reason", parsed.reason)
                .put("status", status)
                .put("code", code)
                .put("changed", changed)
                .put("via", outcome.via ?: JSONObject.NULL)
                .put("dispatchMayHaveOccurred", outcome.dispatchMayHaveOccurred)
                .put("before", signatureJson(before))
                .put("after", signatureJson(after))
                .put("ts", System.currentTimeMillis())
            if (parsed.action == "type") {
                entry.put("textLength", parsed.text?.length ?: 0)
                entry.put("textSha256", safeDigest(parsed.text ?: ""))
            }
            ledger.add(entry)
            while (ledger.size > MAX_LEDGER) ledger.removeAt(0)
            if (taskStatus == TaskStatus.RUNNING) lastSummary = buildSummaryLocked()
            taskStatusAfter = taskStatus
            executedCount = ledger.size
            summary = lastSummary
        }
        val result = JSONObject()
            .put("ok", if (forceStatus != null) outcome.ok else if (outcome.ok) changed else false)
            .put("status", status)
            .put("code", code)
            .put("message", message)
            .put("action", parsed.action)
            .put("target", targetLabelForResult(parsed))
            .put("reason", parsed.reason)
            .put("changed", changed)
            .put("via", outcome.via ?: JSONObject.NULL)
            .put("dispatchMayHaveOccurred", outcome.dispatchMayHaveOccurred)
            .put("before", signatureJson(before))
            .put("after", signatureJson(after))
            .put("taskStatus", taskStatusAfter.name)
            .put("sessionId", sessionId)
            .put("executedCount", executedCount)
            .put("executed", ledgerArray())
            .put("incomplete", JSONArray())
            .put("summary", summary)
            .put("ts", System.currentTimeMillis())
        if (parsed.action == "type") {
            result.put("textLength", parsed.text?.length ?: 0)
        }
        return result
    }

    private fun recordAskUser(
        parsed: ParsedAction,
        before: ScreenPerceptionService.UiSignature,
        guard: JSONObject,
    ): JSONObject {
        val question = guard.optString("question", "需要用户确认后继续")
        val guardName = guard.optString("guard", "ask_user")
        var taskStatusAfter = TaskStatus.IDLE
        var executedCount = 0
        var summary = ""
        synchronized(lock) {
            val entry = JSONObject()
                .put("seq", ledger.size + 1)
                .put("action", parsed.action)
                .put("target", targetLabel(parsed))
                .put("reason", parsed.reason)
                .put("status", "ask_user")
                .put("code", "ask_user")
                .put("guard", guardName)
                .put("changed", false)
                .put("dispatchMayHaveOccurred", false)
                .put("before", signatureJson(before))
                .put("ts", System.currentTimeMillis())
            ledger.add(entry)
            while (ledger.size > MAX_LEDGER) ledger.removeAt(0)
            if (taskStatus == TaskStatus.RUNNING) lastSummary = buildSummaryLocked()
            taskStatusAfter = taskStatus
            executedCount = ledger.size
            summary = lastSummary
        }
        val out = JSONObject()
            .put("ok", false)
            .put("status", "ask_user")
            .put("code", "ask_user")
            .put("guard", guardName)
            .put("question", question)
            .put("message", question)
            .put("action", parsed.action)
            .put("target", targetLabelForResult(parsed))
            .put("reason", parsed.reason)
            .put("changed", false)
            .put("dispatchMayHaveOccurred", false)
            .put("taskStatus", taskStatusAfter.name)
            .put("sessionId", sessionId)
            .put("executedCount", executedCount)
            .put("executed", ledgerArray())
            .put("incomplete", JSONArray().put("等待用户确认，动作未执行"))
            .put("summary", summary)
            .put("ts", System.currentTimeMillis())
        if (guard.has("ref")) out.put("ref", guard.optString("ref", ""))
        if (guard.has("foregroundPackage")) out.put("foregroundPackage", guard.optString("foregroundPackage", ""))
        return out
    }

    private fun controlResult(
        parsed: ParsedAction,
        kind: String,
        status: String,
        detail: String,
    ): JSONObject {
        var summary = ""
        var count = 0
        synchronized(lock) {
            val entry = JSONObject()
                .put("seq", ledger.size + 1)
                .put("action", parsed.action)
                .put("reason", parsed.reason)
                .put("status", status)
                .put("code", kind)
                .put("changed", false)
                .put("dispatchMayHaveOccurred", false)
                .put("ts", System.currentTimeMillis())
            if (kind == "ask_user") entry.put("questionLength", detail.length)
            if (kind == "finish") entry.put("summaryLength", detail.length)
            ledger.add(entry)
            while (ledger.size > MAX_LEDGER) ledger.removeAt(0)
            lastSummary = buildSummaryLocked()
            summary = lastSummary
            count = ledger.size
        }
        if (kind == "finish") {
            ScreenStopOverlay.hide()
            try {
                ScreenPerceptionService.active()?.applicationContext?.let { DeviceThawReceiver.restoreNormalThaw(it) }
            } catch (_: Throwable) {}
        }
        return JSONObject()
            .put("ok", true)
            .put("status", if (kind == "finish") "finished" else "ask_user")
            .put("code", kind)
            .put("action", parsed.action)
            .put("finishStatus", if (kind == "finish") status else JSONObject.NULL)
            .put("question", if (kind == "ask_user") detail else JSONObject.NULL)
            .put("summary", if (kind == "finish") detail else summary)
            .put("reason", parsed.reason)
            .put("changed", false)
            .put("dispatchMayHaveOccurred", false)
            .put("taskStatus", taskStatus.name)
            .put("sessionId", sessionId)
            .put("executedCount", count)
            .put("executed", ledgerArray())
            .put("ts", System.currentTimeMillis())
    }

    private fun targetLabel(parsed: ParsedAction): Any {
        return when (parsed.targetType) {
            "node" -> "node:${parsed.ref}"
            "ocr" -> "ocr:${parsed.ref}"
            "coordinate" -> "coordinate:${parsed.targetX},${parsed.targetY}"
            else -> JSONObject.NULL
        }
    }

    private fun targetLabelForResult(parsed: ParsedAction): Any {
        return if (parsed.targetObject != null) parsed.targetObject else JSONObject.NULL
    }

    private fun signatureJson(sig: ScreenPerceptionService.UiSignature): JSONObject =
        JSONObject()
            .put("foregroundPackage", sig.foregroundPackage)
            .put("windowId", sig.windowId)
            .put("keyTextsHash", sig.keyTextsHash)
            .put("keyTextCount", sig.keyTextCount)

    private fun ledgerArray(): JSONArray {
        val arr = JSONArray()
        for (item in ledger) arr.put(JSONObject(item.toString()))
        return arr
    }

    private fun buildSummaryLocked(): String {
        val counts = HashMap<String, Int>()
        for (item in ledger) {
            val status = item.optString("status", "unknown")
            counts[status] = (counts[status] ?: 0) + 1
        }
        val total = ledger.size
        val done = counts["completed"] ?: 0
        val noEffect = counts["no_effect"] ?: 0
        val ask = counts["ask_user"] ?: 0
        val stale = (counts["stale_target"] ?: 0) + (counts["geometry_unavailable"] ?: 0) +
            (counts["action_rejected"] ?: 0) + (counts["invalid_action"] ?: 0) +
            (counts["invalid_target"] ?: 0) + (counts["unsupported_action"] ?: 0) +
            (counts["service_unavailable"] ?: 0)
        val other = total - done - noEffect - stale - ask
        val askSuffix = if (ask > 0) "，等待用户确认 $ask" else ""
        val otherSuffix = if (other > 0) "，其他 $other" else ""
        val base = "已执行 $total 步：完成 $done，无效果 $noEffect，失效/拒绝 $stale" + askSuffix + otherSuffix
        return if (taskStatus == TaskStatus.CANCELLED) {
            "$base；任务被用户取消（$cancelReason），未完成后续动作"
        } else {
            "$base；任务进行中"
        }
    }

    private fun recordFailure(
        parsed: ParsedAction,
        code: String,
        message: String,
        dispatchMayHaveOccurred: Boolean,
    ): JSONObject {
        val now = System.currentTimeMillis()
        var taskStatusAfter = TaskStatus.IDLE
        var count = 0
        var summary = ""
        synchronized(lock) {
            if (taskStatus == TaskStatus.CANCELLED) {
                taskStatusAfter = taskStatus
            } else {
                val entry = JSONObject()
                    .put("seq", ledger.size + 1)
                    .put("action", parsed.action)
                    .put("target", targetLabel(parsed))
                    .put("reason", parsed.reason)
                    .put("status", code)
                    .put("code", code)
                    .put("changed", false)
                    .put("via", JSONObject.NULL)
                    .put("dispatchMayHaveOccurred", dispatchMayHaveOccurred)
                    .put("ts", now)
                ledger.add(entry)
                while (ledger.size > MAX_LEDGER) ledger.removeAt(0)
                lastSummary = buildSummaryLocked()
                taskStatusAfter = taskStatus
            }
            count = ledger.size
            summary = lastSummary
        }
        return JSONObject()
            .put("ok", false)
            .put("status", code)
            .put("code", code)
            .put("message", message)
            .put("action", parsed.action)
            .put("target", targetLabelForResult(parsed))
            .put("reason", parsed.reason)
            .put("changed", false)
            .put("dispatchMayHaveOccurred", dispatchMayHaveOccurred)
            .put("taskStatus", taskStatusAfter.name)
            .put("sessionId", sessionId)
            .put("executedCount", count)
            .put("executed", ledgerArray())
            .put("incomplete", JSONArray())
            .put("summary", summary)
            .put("ts", now)
    }

    private fun invalidActionResult(message: String): JSONObject {
        val count: Int
        val executed: JSONArray
        val summary: String
        synchronized(lock) {
            count = ledger.size
            executed = ledgerArray()
            summary = lastSummary
        }
        return JSONObject()
            .put("ok", false)
            .put("status", "invalid_action")
            .put("code", "invalid_action")
            .put("message", message)
            .put("changed", false)
            .put("dispatchMayHaveOccurred", false)
            .put("taskStatus", taskStatus.name)
            .put("executedCount", count)
            .put("executed", executed)
            .put("incomplete", JSONArray())
            .put("summary", summary)
            .put("ts", System.currentTimeMillis())
    }

    private fun cancelledResult(action: String, reason: String, summary: String): JSONObject {
        val count: Int
        val executed: JSONArray
        synchronized(lock) {
            count = ledger.size
            executed = ledgerArray()
        }
        return JSONObject()
            .put("ok", false)
            .put("status", "CANCELLED")
            .put("code", "cancelled")
            .put("message", "任务已取消：执行层在动作边界停止，未执行该动作")
            .put("action", action)
            .put("reason", reason)
            .put("changed", false)
            .put("dispatchMayHaveOccurred", false)
            .put("taskStatus", "CANCELLED")
            .put("sessionId", sessionId)
            .put("executedCount", count)
            .put("executed", executed)
            .put("incomplete", JSONArray().put("任务已取消，后续动作未执行"))
            .put("summary", summary)
            .put("ts", System.currentTimeMillis())
    }

    private fun safeDigest(text: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        return md.digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }
}
