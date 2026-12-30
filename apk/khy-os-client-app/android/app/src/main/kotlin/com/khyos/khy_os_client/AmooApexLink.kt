package com.khyos.khy_os_client

import android.content.Context
import android.util.Log

import com.khyos.khy_os_client.apex.ApexBridge
import com.khyos.khy_os_client.apex.ApexFallback
import com.khyos.khy_os_client.apex.ApexHiddenApiGate
import com.khyos.khy_os_client.apex.ApexHost
import com.khyos.khy_os_client.bridge.AmooLoop

import org.json.JSONObject

import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Amoo's direct view channel. ApexHost/ApexTarget/ChatText run in this APK's
 * process; no companion package, provider, broadcast or revive step is involved.
 * The public ask/result/releaseChannel/stopAsk contract is shared with AmooLoop.
 */
object AmooApexLink {
    private const val TAG = "AmooApexLink"
    private const val READ_INTERVAL_MS = 2_500L
    private const val MIN_BUDGET_MS = 15_000L
    private const val MAX_BUDGET_MS = 1_800_000L
    private const val PRE_READS = 2

    @Volatile private var appContext: Context? = null
    @Volatile private var job: String? = null
    @Volatile private var apexActive = false
    @Volatile private var state = "idle"
    @Volatile private var reply = ""
    @Volatile private var error = ""
    @Volatile private var startedAt = 0L
    @Volatile private var budgetMs = 0L
    @Volatile private var stopped = false
    @Volatile private var foregroundedOnce = false
    @Volatile private var worker: Thread? = null
    private val running = AtomicBoolean(false)

    fun isInstalled(ctx: Context): Boolean = ApexHiddenApiGate.applicationStatus(ctx) == ApexHiddenApiGate.Status.AVAILABLE

    /** null lets MainActivity use AgentBus/AmooLoop, including hidden-API denial. */
    fun ask(ctx: Context, prompt: String, timeoutMs: Long): String? {
        apexActive = false
        val body = prompt.trim()
        if (body.isEmpty()) return null
        if (!isInstalled(ctx)) return null
        if (!running.compareAndSet(false, true)) return null
        appContext = ctx.applicationContext
        ApexBridge.init(ctx)
        val id = "khy-" + UUID.randomUUID()
        job = id
        apexActive = true
        foregroundedOnce = false
        state = "running"
        reply = ""
        error = ""
        stopped = false
        startedAt = System.currentTimeMillis()
        budgetMs = timeoutMs.coerceIn(MIN_BUDGET_MS, MAX_BUDGET_MS)
        val thread = Thread({
            try {
                runAsk(id, body)
            } catch (t: Throwable) {
                fail("apex 桥异常: " + t.javaClass.simpleName)
            } finally {
                running.set(false)
            }
        }, "amoo-apex-ask").apply { isDaemon = true }
        worker = thread
        thread.start()
        return id
    }

    /** Same JSON shape as AmooLoop.askResult; null yields the channel to AmooLoop. */
    fun result(): JSONObject? {
        if (!apexActive) return null
        return JSONObject().put("ok", true).put("state", state)
            .put("ms", if (startedAt > 0) System.currentTimeMillis() - startedAt else 0)
            .apply {
                if (state == "failed") put("error", error)
                if (state == "done") put("reply", reply)
            }
    }

    fun releaseChannel() {
        apexActive = false
    }

    fun stopAsk() {
        if (job == null) return
        stopped = true
        worker?.interrupt()
        state = "failed"
        error = "aborted"
    }

    private fun runAsk(id: String, prompt: String) {
        val ctx = appContext ?: return fail("apex 桥没有 Context")
        val preamble = AmooLoop.buildAskPreamble()
        val text = if (preamble.isNotEmpty()) "$preamble\n\n$prompt" else prompt

        val baseline = LinkedHashSet<String>()
        for (i in 0 until PRE_READS) {
            if (i > 0) sleepQuietly(READ_INTERVAL_MS)
            val pre = tick("amoo_read", null)
            if (pre != null && pre.optString("pkg") == ApexHost.AMOO_PKG && pre.optBoolean("ok", false)) {
                val value = pre.optString("reply", "").trim()
                if (value.isNotEmpty()) baseline.add(value)
                if (i == 0) Log.i(TAG, "apex read shape: pkg=${pre.optString("pkg")} ok=${pre.optBoolean("ok", false)} replyChars=${value.length}")
            }
        }
        var sent = tick("amoo_send", text)
        if (sent == null || !sent.optBoolean("sent", false)) {
            bringAmooForeground(ctx)
            sent = tick("amoo_send", text)
        }
        if (sent == null || !sent.optBoolean("ok", false)) {
            val why = sent?.optString("error", "") ?: ""
            return fail(why.ifEmpty { "读不到 Amoo 的窗口，请打开 amoo 聊天页后重试" })
        }
        if (!sent.optBoolean("sent", false)) {
            return fail("Amoo 窗口里没有输入框或发送钮（hasInput="
                + sent.optBoolean("hasInput", false) + ", hasSend="
                + sent.optBoolean("hasSend", false) + "）")
        }

        var previous = ""
        var stable = 0
        var missed = 0
        var best = ""
        while (!stopped && System.currentTimeMillis() - startedAt < budgetMs) {
            sleepQuietly(READ_INTERVAL_MS)
            var read = tick("amoo_read", null)
            if (read == null || read.optString("pkg") != ApexHost.AMOO_PKG) {
                missed++
                if (missed >= 2) {
                    bringAmooForeground(ctx)
                    read = tick("amoo_read", null)
                    if (read == null || read.optString("pkg") != ApexHost.AMOO_PKG) {
                        return fail("读不到 Amoo 的窗口：已尝试打开聊天页，若仍未成功请手动打开 amoo 后再提问")
                    }
                    missed = 0
                } else continue
            }
            missed = 0
            if (!read.optBoolean("ok", false)) {
                val why = read.optString("error", "")
                if (ApexFallback.isTransportFailure(why)) return fail(why)
                continue
            }
            val current = read.optString("reply", "").trim()
            if (current.isEmpty() || baseline.contains(current)) continue
            if (current.length > best.length) best = current
            if (current == previous) stable++ else {
                stable = 0
                previous = current
            }
            if (stable >= 1) return done(best)
        }
        when {
            stopped -> fail("aborted")
            best.isEmpty() && baseline.isNotEmpty() -> fail("回复未出现：读到的内容与提问前相同（Amoo 尚未开始回答，或窗口停在旧会话上）")
            else -> fail("超时（${budgetMs}ms 内没拿到稳定回复）")
        }
    }

    private fun tick(op: String, text: String?): JSONObject? {
        if (stopped) return null
        val gate = ApexHiddenApiGate.status()
        if (gate != ApexHiddenApiGate.Status.AVAILABLE) {
            fail(ApexFallback.unavailableError(gate))
            return null
        }
        return ApexBridge.tick(op, text)
    }

    private fun bringAmooForeground(ctx: Context) {
        if (foregroundedOnce || stopped) return
        foregroundedOnce = true
        ApexHost.bringAmooForeground(ctx)
    }

    private fun sleepQuietly(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    private fun done(value: String) {
        reply = value
        error = ""
        state = "done"
    }

    private fun fail(why: String) {
        reply = ""
        error = why
        state = "failed"
    }
}
