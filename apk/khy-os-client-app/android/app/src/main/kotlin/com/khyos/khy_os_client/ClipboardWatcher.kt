package com.khyos.khy_os_client

import android.app.Activity
import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import com.khyos.khy_os_client.bridge.LinkEvents

/**
 * Native half of F-05 clipboard sync: observes the phone clipboard while the
 * app is in the foreground and publishes changes as `clipboardLocalChange`
 * events on the shared `link_events` channel. The Dart background engine owns
 * validation, rate limiting, wire frames and acks; this class only reports what
 * the system clipboard holds and applies remote/pending text.
 *
 * Android 10+ denies clipboard reads to background apps, so the watcher reads
 * on `OnPrimaryClipChanged`, once immediately on activity resume, and via a
 * serial 1s poll while foregrounded. Everything is default-off and persisted
 * off until the user flips the settings switch.
 */
object ClipboardWatcher {
    private const val TAG = "ClipboardWatcher"
    private const val PREFS = "khy_clipboard_sync"
    private const val KEY_ENABLED = "clipboard_sync_enabled"
    private const val CHANNEL_ID = "khy_clipboard_sync"
    private const val NOTIFICATION_ID = 0x0C0B1
    private const val EXTRA_CLIPBOARD_APPLY = "khy_clipboard_apply"

    private const val EVENT_LOCAL_CHANGE = "clipboardLocalChange"
    private const val EVENT_STATE = "clipboardState"
    private const val EVENT_APPLY_PENDING = "clipboardApplyPending"

    private val lock = Any()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val echo = ClipboardWatcherPolicy.EchoLru()
    private val resumedActivities = HashSet<Activity>()

    private var appContext: Context? = null
    private var attached = false
    private var manager: ClipboardManager? = null
    private var listener: ClipboardManager.OnPrimaryClipChangedListener? = null
    private var listenerRegistered = false
    private var pollingScheduled = false
    private var enabled = false
    private var foreground = false
    private var lastObservedKey: String? = null
    private var lastLocalEvent: Map<String, Any?>? = null
    private var pending = false
    private var pendingApply = false
    private var pcDisabled = false
    private var lastStatus = ""
    private var lastCode = ""
    private var lastMessage = ""
    private var updatedAt = 0L
    private var applyingRemote = false

    private val lifecycleCallbacks = object : Application.ActivityLifecycleCallbacks {
        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
            ensureAttached(activity.applicationContext)
        }

        override fun onActivityStarted(activity: Activity) {}

        override fun onActivityResumed(activity: Activity) {
            val app = activity.applicationContext
            ensureAttached(app)
            synchronized(lock) { resumedActivities.add(activity) }
            val wantsApply = consumeApplyIntent(activity)
            setForegroundInternal(app, true, suppressResumeRead = wantsApply)
            if (wantsApply) requestPendingApply(app)
        }

        override fun onActivityPaused(activity: Activity) {
            val stillResumed = synchronized(lock) {
                resumedActivities.remove(activity)
                resumedActivities.isNotEmpty()
            }
            if (!stillResumed) setForeground(activity.applicationContext, false)
        }

        override fun onActivityStopped(activity: Activity) {}

        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

        override fun onActivityDestroyed(activity: Activity) {
            val stillResumed = synchronized(lock) {
                resumedActivities.remove(activity)
                resumedActivities.isNotEmpty()
            }
            if (!stillResumed) setForeground(activity.applicationContext, false)
        }
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            val app = appContext
            if (app == null) {
                synchronized(lock) { pollingScheduled = false }
                return
            }
            val active = synchronized(lock) { enabled && foreground }
            if (!active) {
                synchronized(lock) { pollingScheduled = false }
                return
            }
            readLocal(app, "poll")
            synchronized(lock) {
                if (enabled && foreground) {
                    // Schedule only after the read finished so two reads never overlap.
                    mainHandler.postDelayed(this, ClipboardWatcherPolicy.POLL_MS)
                } else {
                    pollingScheduled = false
                }
            }
        }
    }

    @JvmStatic
    @Synchronized
    fun ensureAttached(context: Context) {
        val app = context.applicationContext ?: return
        appContext = app
        if (attached) return
        attached = true
        enabled = readEnabledPref(app)
        try {
            (app as? Application)?.registerActivityLifecycleCallbacks(lifecycleCallbacks)
        } catch (t: Throwable) {
            Log.w(TAG, "生命周期回调注册失败: ${t.message ?: t.javaClass.simpleName}")
        }
        if (enabled) attachListener(app)
    }

    private fun readEnabledPref(app: Context): Boolean {
        return try {
            app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)
        } catch (_: Throwable) {
            false
        }
    }

    @JvmStatic
    fun setEnabled(context: Context, value: Boolean): Map<String, Any?> {
        val app = context.applicationContext
        ensureAttached(app)
        val normalized = value
        synchronized(lock) {
            enabled = normalized
            try {
                app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putBoolean(KEY_ENABLED, normalized)
                    .apply()
            } catch (t: Throwable) {
                Log.w(TAG, "剪贴板开关保存失败: ${t.message ?: t.javaClass.simpleName}")
            }
            if (normalized) {
                pending = false
                pendingApply = false
                lastLocalEvent = null
                attachListener(app)
                if (foreground) {
                    // Baseline the current clip so enabling the switch does not
                    // immediately ship whatever the user had copied earlier.
                    lastObservedKey = currentKey(app)
                    startPolling()
                }
                setStatusLocked(
                    "剪贴板同步已开启：只同步文本与 URL（上限 ${ClipboardWatcherPolicy.MAX_TEXT_CHARS} 字符）",
                    "enabled",
                    ""
                )
            } else {
                detachListener()
                stopPolling()
                lastObservedKey = null
                lastLocalEvent = null
                echo.clear()
                pending = false
                pendingApply = false
                cancelNotification(app)
                setStatusLocked("剪贴板同步已关闭：不发送也不接收剪贴板内容", "disabled", "")
            }
        }
        emitState(app)
        return buildState(app)
    }

    @JvmStatic
    fun setForeground(context: Context, value: Boolean) {
        setForegroundInternal(context.applicationContext, value, suppressResumeRead = false)
    }

    private fun setForegroundInternal(app: Context, value: Boolean, suppressResumeRead: Boolean) {
        ensureAttached(app)
        var changed = false
        synchronized(lock) {
            if (foreground == value) return
            foreground = value
            changed = true
            if (enabled) {
                if (value) {
                    attachListener(app)
                } else {
                    stopPolling()
                }
            }
        }
        if (!changed) return
        emitState(app)
        if (value) {
            if (!suppressResumeRead) readLocal(app, "resume")
            synchronized(lock) {
                if (enabled && foreground) startPolling()
            }
        }
    }

    private fun consumeApplyIntent(activity: Activity): Boolean {
        val intent = activity.intent ?: return false
        val wantsApply = try {
            intent.getBooleanExtra(EXTRA_CLIPBOARD_APPLY, false)
        } catch (_: Throwable) {
            false
        }
        if (!wantsApply) return false
        try {
            intent.removeExtra(EXTRA_CLIPBOARD_APPLY)
        } catch (_: Throwable) {
        }
        return true
    }

    /** Notification tap requested applying the pending PC clipboard text. */
    fun requestPendingApply(context: Context) {
        val app = context.applicationContext
        ensureAttached(app)
        val active = synchronized(lock) { enabled }
        if (!active) {
            cancelNotification(app)
            return
        }
        val now = System.currentTimeMillis()
        synchronized(lock) {
            pendingApply = true
            updatedAt = now
        }
        emitState(app)
        LinkEvents.emit(
            linkedMapOf<String, Any?>(
                "type" to EVENT_APPLY_PENDING,
                "ts" to now,
            )
        )
    }

    /**
     * Replay the latest local change and pending-apply request when a Dart
     * listener attaches. Covers copy-then-resume events emitted before the
     * background isolate finished booting; the engine dedupes by digest.
     */
    @JvmStatic
    fun pushCurrentToDart(context: Context) {
        val app = context.applicationContext
        ensureAttached(app)
        val local = synchronized(lock) { lastLocalEvent }
        if (local != null) LinkEvents.emit(local)
        val applyPending = synchronized(lock) { pendingApply }
        if (applyPending) {
            LinkEvents.emit(
                linkedMapOf<String, Any?>(
                    "type" to EVENT_APPLY_PENDING,
                    "ts" to System.currentTimeMillis(),
                )
            )
        }
        emitState(app)
    }

    @JvmStatic
    fun pendingApplyRequested(context: Context): Map<String, Any?> {
        ensureAttached(context)
        return mapOf("pendingApply" to synchronized(lock) { pendingApply })
    }

    @JvmStatic
    fun isForeground(context: Context): Map<String, Any?> {
        ensureAttached(context)
        return mapOf("foreground" to synchronized(lock) { foreground })
    }

    @JvmStatic
    fun state(context: Context): Map<String, Any?> {
        ensureAttached(context)
        return buildState(context.applicationContext)
    }

    private fun buildState(app: Context?): Map<String, Any?> {
        val nowEnabled = synchronized(lock) { enabled }
        return linkedMapOf(
            "ok" to true,
            "enabled" to nowEnabled,
            "foreground" to synchronized(lock) { foreground },
            "pending" to synchronized(lock) { pending },
            "pendingApply" to synchronized(lock) { pendingApply },
            "pcDisabled" to synchronized(lock) { pcDisabled },
            "lastStatus" to synchronized(lock) { lastStatus },
            "lastCode" to synchronized(lock) { lastCode },
            "lastMessage" to synchronized(lock) { lastMessage },
            "updatedAt" to synchronized(lock) { updatedAt },
        )
    }

    @JvmStatic
    fun reportState(context: Context, args: Map<*, *>?): Map<String, Any?> {
        val app = context.applicationContext
        ensureAttached(app)
        val now = System.currentTimeMillis()
        synchronized(lock) {
            boolArg(args, "pending")?.let { pending = it }
            boolArg(args, "pcDisabled")?.let { pcDisabled = it }
            strArg(args, "lastStatus")?.let { lastStatus = it }
            strArg(args, "lastCode")?.let { lastCode = it }
            strArg(args, "lastMessage")?.let { lastMessage = it }
            updatedAt = now
        }
        emitState(app)
        return mapOf("ok" to true)
    }

    private fun boolArg(args: Map<*, *>?, key: String): Boolean? {
        val value = args?.get(key) ?: return null
        return value as? Boolean
    }

    private fun strArg(args: Map<*, *>?, key: String): String? {
        val value = args?.get(key) ?: return null
        return value.toString()
    }

    @JvmStatic
    fun getClipboardText(context: Context): Map<String, Any?> {
        return try {
            val app = context.applicationContext
            val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = cm.primaryClip
            val text = clip?.getItemAt(0)?.text?.toString() ?: ""
            mapOf("success" to true, "text" to text)
        } catch (t: Throwable) {
            mapOf("success" to false, "text" to "", "message" to (t.message ?: t.javaClass.simpleName))
        }
    }

    /** Local write path (UI/tool). The watcher sees it as a normal local copy. */
    @JvmStatic
    fun setClipboardLocal(context: Context, text: String): Map<String, Any?> {
        return try {
            val app = context.applicationContext
            val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("khy-os", text))
            mapOf("success" to true, "message" to "已复制到剪贴板")
        } catch (t: Throwable) {
            mapOf("success" to false, "message" to (t.message ?: t.javaClass.simpleName))
        }
    }

    @JvmStatic
    fun applyPendingClipboard(context: Context, text: String): Map<String, Any?> {
        val app = context.applicationContext
        ensureAttached(app)
        val normalized = ClipboardWatcherPolicy.normalizeText(text)
        if (!ClipboardWatcherPolicy.isWithinLimit(normalized)) {
            val message = "写入手机剪贴板失败：内容 ${normalized.length} 字符超过上限 " +
                "${ClipboardWatcherPolicy.MAX_TEXT_CHARS}（text_too_long）；请缩短后重试"
            setNotice(app, "text_too_long", message)
            return mapOf(
                "ok" to false,
                "code" to "text_too_long",
                "message" to message,
            )
        }
        val active = synchronized(lock) { enabled }
        if (!active) {
            cancelNotification(app)
            synchronized(lock) { pendingApply = false }
            emitState(app)
            val message = "写入手机剪贴板失败：剪贴板同步已关闭，请先在手机设置中打开开关"
            return mapOf("ok" to false, "code" to "clipboard_disabled", "message" to message)
        }
        val digest = ClipboardWatcherPolicy.digestNormalized(normalized)
        try {
            synchronized(lock) {
                echo.remember(digest)
                lastObservedKey = "sha256:$digest"
                applyingRemote = true
            }
            val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("khy-os", normalized))
            synchronized(lock) {
                echo.touch(digest)
                lastObservedKey = "sha256:$digest"
                lastLocalEvent = null
                pending = false
                pendingApply = false
                setStatusLocked("已应用电脑剪贴板到手机（${normalized.length} 字符）", "applied", "")
            }
            cancelNotification(app)
            emitState(app)
            return linkedMapOf("ok" to true, "digest" to digest, "chars" to normalized.length)
        } catch (t: Throwable) {
            val message = "写入手机剪贴板失败：${t.message ?: t.javaClass.simpleName}；请解锁手机并确认系统未限制剪贴板访问后重试"
            setNotice(app, "clipboard_write_failed", message)
            return linkedMapOf("ok" to false, "code" to "clipboard_write_failed", "message" to message)
        } finally {
            synchronized(lock) { applyingRemote = false }
        }
    }

    private fun setNotice(app: Context?, code: String, message: String) {
        synchronized(lock) {
            setStatusLocked(message, code, "")
        }
        if (app != null) emitState(app)
    }

    private fun setStatusLocked(status: String, code: String, message: String) {
        lastStatus = status
        lastCode = code
        lastMessage = message
        updatedAt = System.currentTimeMillis()
    }

    @JvmStatic
    fun showPendingNotification(context: Context): Map<String, Any?> {
        val app = context.applicationContext
        ensureAttached(app)
        if (!synchronized(lock) { enabled }) {
            return mapOf("ok" to false, "code" to "clipboard_disabled", "message" to "剪贴板同步未开启")
        }
        return try {
            val nm = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= 26) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "剪贴板同步",
                    NotificationManager.IMPORTANCE_DEFAULT,
                )
                nm.createNotificationChannel(channel)
            }
            val launch = Intent(app, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                putExtra(EXTRA_CLIPBOARD_APPLY, true)
            }
            val flags = if (Build.VERSION.SDK_INT >= 23) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pi = PendingIntent.getActivity(app, NOTIFICATION_ID, launch, flags)
            // Generic content only: never render clipboard text in the shade.
            val builder = NotificationCompat.Builder(app, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("电脑端剪贴板已更新")
                .setContentText("点击应用：将电脑复制的文本写入手机剪贴板")
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(pi)
            nm.notify(NOTIFICATION_ID, builder.build())
            mapOf("ok" to true)
        } catch (t: Throwable) {
            mapOf(
                "ok" to false,
                "code" to "notify_failed",
                "message" to "发送剪贴板通知失败：${t.message ?: t.javaClass.simpleName}；请检查通知权限后重试",
            )
        }
    }

    @JvmStatic
    fun cancelPendingNotification(context: Context): Map<String, Any?> {
        val app = context.applicationContext
        cancelNotification(app)
        return mapOf("ok" to true)
    }

    private fun cancelNotification(app: Context) {
        try {
            val nm = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.cancel(NOTIFICATION_ID)
        } catch (_: Throwable) {
        }
    }

    private fun emitState(app: Context) {
        LinkEvents.emit(
            linkedMapOf<String, Any?>(
                "type" to EVENT_STATE,
                "enabled" to synchronized(lock) { enabled },
                "foreground" to synchronized(lock) { foreground },
                "pending" to synchronized(lock) { pending },
                "pendingApply" to synchronized(lock) { pendingApply },
                "pcDisabled" to synchronized(lock) { pcDisabled },
                "lastStatus" to synchronized(lock) { lastStatus },
                "lastCode" to synchronized(lock) { lastCode },
                "lastMessage" to synchronized(lock) { lastMessage },
                "updatedAt" to synchronized(lock) { updatedAt },
            )
        )
    }

    private fun attachListener(app: Context) {
        synchronized(lock) {
            if (listenerRegistered) return
            val cm = try {
                app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            } catch (_: Throwable) {
                null
            } ?: return
            manager = cm
            val cb = listener ?: ClipboardManager.OnPrimaryClipChangedListener {
                val ctx = appContext ?: return@OnPrimaryClipChangedListener
                val active = synchronized(lock) { enabled && foreground && !applyingRemote }
                if (!active) return@OnPrimaryClipChangedListener
                readLocal(ctx, "listener")
            }.also { listener = it }
            try {
                cm.addPrimaryClipChangedListener(cb)
                listenerRegistered = true
            } catch (t: Throwable) {
                Log.w(TAG, "剪贴板监听注册失败: ${t.message ?: t.javaClass.simpleName}")
            }
        }
    }

    private fun detachListener() {
        synchronized(lock) {
            if (!listenerRegistered) return
            listenerRegistered = false
            try {
                manager?.removePrimaryClipChangedListener(listener)
            } catch (_: Throwable) {
            }
            manager = null
        }
    }

    private fun startPolling() {
        synchronized(lock) {
            if (pollingScheduled) return
            pollingScheduled = true
            mainHandler.postDelayed(pollRunnable, ClipboardWatcherPolicy.POLL_MS)
        }
    }

    private fun stopPolling() {
        synchronized(lock) {
            pollingScheduled = false
            mainHandler.removeCallbacks(pollRunnable)
        }
    }

    private data class ClipSnapshot(val text: String?, val mimeTypes: List<String>)

    private fun readSnapshot(app: Context): ClipSnapshot? {
        return try {
            val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return null
            val clip = cm.primaryClip ?: return null
            if (clip.itemCount <= 0) return null
            val item = clip.getItemAt(0)
            val text = item.text?.toString()
            val desc = clip.description
            val mimes = ArrayList<String>()
            if (desc != null) {
                for (i in 0 until desc.mimeTypeCount) {
                    val mime = desc.getMimeType(i)
                    if (mime != null) mimes.add(mime)
                }
            }
            ClipSnapshot(text, mimes)
        } catch (t: Throwable) {
            Log.w(TAG, "读取剪贴板失败: ${t.message ?: t.javaClass.simpleName}")
            null
        }
    }

    private fun currentKey(app: Context): String? {
        val snap = readSnapshot(app) ?: return null
        if (!ClipboardWatcherPolicy.isTextClip(snap.text, snap.mimeTypes)) {
            return ClipboardWatcherPolicy.nonTextFingerprint(snap.text, snap.mimeTypes)
        }
        val normalized = ClipboardWatcherPolicy.normalizeText(snap.text)
        return "sha256:${ClipboardWatcherPolicy.digestNormalized(normalized)}"
    }

    private fun readLocal(app: Context, trigger: String) {
        val active = synchronized(lock) { enabled && foreground && !applyingRemote }
        if (!active) return
        val snap = readSnapshot(app) ?: return
        val now = System.currentTimeMillis()
        if (!ClipboardWatcherPolicy.isTextClip(snap.text, snap.mimeTypes)) {
            val key = ClipboardWatcherPolicy.nonTextFingerprint(snap.text, snap.mimeTypes)
            val shouldEmit = synchronized(lock) {
                if (key == lastObservedKey || !enabled || !foreground || applyingRemote) {
                    false
                } else {
                    lastObservedKey = key
                    true
                }
            }
            if (shouldEmit) {
                val payload = linkedMapOf<String, Any?>(
                    "type" to EVENT_LOCAL_CHANGE,
                    "source" to "phone",
                    "origin" to "local",
                    "trigger" to trigger,
                    "accepted" to false,
                    "reason" to "non_text",
                    "digest" to "",
                    "ts" to now,
                )
                synchronized(lock) { lastLocalEvent = payload }
                LinkEvents.emit(payload)
            }
            return
        }
        val normalized = ClipboardWatcherPolicy.normalizeText(snap.text)
        val digest = ClipboardWatcherPolicy.digestNormalized(normalized)
        val key = "sha256:$digest"
        var emit = false
        synchronized(lock) {
            if (!enabled || !foreground || applyingRemote) return
            if (key == lastObservedKey) return
            lastObservedKey = key
            if (echo.contains(digest)) {
                echo.touch(digest)
            } else {
                emit = true
            }
        }
        if (!emit) return
        val payload = linkedMapOf<String, Any?>(
            "type" to EVENT_LOCAL_CHANGE,
            "source" to "phone",
            "origin" to "local",
            "trigger" to trigger,
            "accepted" to true,
            "text" to normalized,
            "digest" to digest,
            "chars" to normalized.length,
            "ts" to now,
        )
        synchronized(lock) { lastLocalEvent = payload }
        LinkEvents.emit(payload)
    }
}
