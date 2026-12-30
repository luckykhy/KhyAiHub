package com.khyos.khy_os_client.bridge

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.net.http.SslCertificate
import android.net.http.SslError
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.StandardMessageCodec
import io.flutter.plugin.platform.PlatformView
import io.flutter.plugin.platform.PlatformViewFactory
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.Locale
import java.util.concurrent.atomic.AtomicReference

/**
 * F-03 remote-control WebView: PlatformView + JS bridge + pinned TLS.
 *
 * Security invariants (mirrors Dart `pc_remote_policy.dart`):
 *   * only the creation origin's `/r` page over HTTPS may load/navigate;
 *   * subresource and WebSocket requests are restricted to the same HTTPS origin
 *     and `/r`, `/r/ws`, `/r/health`;
 *   * `onReceivedSslError` proceeds only when sha256(DER) equals the pin in
 *     creationParams, otherwise cancels and reports `ssl_pin_mismatch`;
 *   * main-frame load failures (cleartext blocked, offline, HTTP error) report
 *     `offline` / `load_failed` so the UI never hangs on a blank WebView;
 *   * getStoredToken/storeToken/clearToken/reportState verify the current URL
 *     origin equals the creation origin before reading/writing anything.
 *
 * Fail-closed: missing/invalid params never load a page and never expose the
 * JS bridge.
 */
object PcRemoteEvents {
    const val EVENT_CHANNEL = "com.khyos.khy_os_client/pc_remote_events"

    private val lock = Any()
    private val channels = mutableListOf<EventChannel>()
    private val sinks = mutableListOf<EventChannel.EventSink>()
    private val main = Handler(Looper.getMainLooper())

    @JvmStatic
    fun attachEvents(messenger: BinaryMessenger) {
        val channel = EventChannel(messenger, EVENT_CHANNEL)
        synchronized(lock) { channels.add(channel) }
        val holder = arrayOfNulls<EventChannel.EventSink>(1)
        channel.setStreamHandler(object : EventChannel.StreamHandler {
            override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                synchronized(lock) {
                    holder[0] = events
                    if (events != null && !sinks.contains(events)) sinks.add(events)
                }
            }

            override fun onCancel(arguments: Any?) {
                synchronized(lock) {
                    val sink = holder[0]
                    if (sink != null) sinks.remove(sink)
                    holder[0] = null
                }
            }
        })
    }

    fun emit(event: Map<String, Any?>) {
        main.post {
            val snapshot = synchronized(lock) { sinks.toList() }
            for (sink in snapshot) {
                try {
                    sink.success(event)
                } catch (_: Throwable) {
                    synchronized(lock) { sinks.remove(sink) }
                }
            }
        }
    }
}

class PcRemoteWebViewFactory : PlatformViewFactory(StandardMessageCodec.INSTANCE) {

    companion object {
        const val VIEW_TYPE = "khyos.pc_remote_webview"
        const val TAG = "PcRemoteWebView"
        const val JS_BRIDGE_PRIMARY = "KhyRemote"
        const val JS_BRIDGE_ALIAS = "khyosRemote"
        const val JS_BRIDGE_ALIAS_2 = "KhyRemoteBridge"
    }

    override fun create(context: Context, viewId: Int, args: Any?): PlatformView {
        val params = LinkedHashMap<String, Any?>()
        if (args is Map<*, *>) {
            for ((key, value) in args) {
                if (key != null) params[key.toString()] = value
            }
        }
        return PcRemoteWebView(context, params)
    }
}

@SuppressLint("SetJavaScriptEnabled")
private class PcRemoteWebView(context: Context, params: Map<String, Any?>) : PlatformView {
    private val webView = WebView(context)
    private var expectedOrigin: String = ""
    private var certPin: String = ""
    private val currentUrl = AtomicReference("")
    private val lastBlockedCode = AtomicReference("")
    private val lastBlockedAt = AtomicReference(0L)

    private val rawUrl = params["url"]?.toString() ?: ""
    private val rawOrigin = params["origin"]?.toString() ?: ""
    private val initialToken = params["storedToken"]?.toString() ?: ""

    init {
        try {
            val normalizedOrigin = PcRemoteWebViewPolicy.normalizeOrigin(rawOrigin)
            val pin = PcRemoteWebViewPolicy.normalizePin(params["certPinSha256"]?.toString() ?: "")
            val valid = normalizedOrigin.isNotEmpty() &&
                pin.isNotEmpty() &&
                PcRemoteWebViewPolicy.isAllowedPageUrl(rawUrl, normalizedOrigin)
            expectedOrigin = normalizedOrigin
            if (!valid) {
                emitError(
                    "invalid_params",
                    "远控 WebView 参数非法：只允许私网 origin 的 /r 页面与有效证书 pin，已拒绝加载。",
                )
            } else {
                certPin = pin
                currentUrl.set(rawUrl)
                configure()
                val bridge = JsBridge(
                    if (PcRemoteWebViewPolicy.isValidToken(initialToken)) initialToken else ""
                )
                webView.addJavascriptInterface(bridge, PcRemoteWebViewFactory.JS_BRIDGE_PRIMARY)
                webView.addJavascriptInterface(bridge, PcRemoteWebViewFactory.JS_BRIDGE_ALIAS)
                webView.addJavascriptInterface(bridge, PcRemoteWebViewFactory.JS_BRIDGE_ALIAS_2)
                webView.loadUrl(rawUrl)
            }
        } catch (t: Throwable) {
            Log.w(PcRemoteWebViewFactory.TAG, "初始化远控 WebView 失败: ${t.javaClass.simpleName}")
            emitError(
                "invalid_params",
                "电脑远控 WebView 初始化失败（${t.javaClass.simpleName}）：已拒绝加载。请更新 App 后重试。",
            )
        }
    }

    private fun configure() {
        webView.settings.apply {
            javaScriptEnabled = true
            // The legacy web page may still touch sessionStorage as a fallback;
            // the native session token store is still the only persistent copy
            // the app passes back in via creationParams.
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            builtInZoomControls = false
            displayZoomControls = false
        }
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?,
            ): Boolean {
                val url = request?.url?.toString() ?: return true
                if (PcRemoteWebViewPolicy.isAllowedNavigation(url, expectedOrigin)) return false
                reportBlocked(
                    "blocked_navigation",
                    "已拦截跨 origin 或非法路径的远控导航：只允许 $expectedOrigin 的 /r 页面。",
                )
                return true
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                val target = url ?: return true
                if (PcRemoteWebViewPolicy.isAllowedNavigation(target, expectedOrigin)) return false
                reportBlocked(
                    "blocked_navigation",
                    "已拦截跨 origin 或非法路径的远控导航：只允许 $expectedOrigin 的 /r 页面。",
                )
                return true
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse? {
                val url = request?.url?.toString() ?: return null
                if (PcRemoteWebViewPolicy.isAllowedRequest(url, expectedOrigin)) return null
                reportBlocked(
                    "blocked_request",
                    "已拦截跨 origin 或非法路径的远控请求：只允许 $expectedOrigin 的 /r、/r/ws、/r/health。",
                )
                val headers = HashMap<String, String>()
                headers["Cache-Control"] = "no-store"
                return WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    403,
                    "Forbidden",
                    headers,
                    ByteArrayInputStream(ByteArray(0)),
                )
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                if (url != null && url != "about:blank") {
                    if (!PcRemoteWebViewPolicy.isAllowedPageUrl(url, expectedOrigin)) {
                        currentUrl.set("about:blank")
                        view?.stopLoading()
                        view?.loadUrl("about:blank")
                        reportBlocked(
                            "blocked_navigation",
                            "已拦截跨 origin 或非法路径的远控页面：只允许 $expectedOrigin 的 /r。",
                        )
                        return
                    }
                    currentUrl.set(url)
                }
                super.onPageStarted(view, url, favicon)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (url != null && PcRemoteWebViewPolicy.isAllowedPageUrl(url, expectedOrigin)) {
                    currentUrl.set(url)
                }
                super.onPageFinished(view, url)
            }

            override fun onReceivedSslError(
                view: WebView?,
                handler: android.webkit.SslErrorHandler?,
                error: SslError?,
            ) {
                val der = derOfCertificate(error?.certificate)
                if (PcRemoteWebViewPolicy.sslPinMatches(der, certPin)) {
                    handler?.proceed()
                    return
                }
                handler?.cancel()
                val observed = PcRemoteWebViewPolicy.fingerprintDer(der)
                val short = when {
                    observed.length > 12 ->
                        observed.substring(0, 8) + "…" + observed.substring(observed.length - 4)
                    observed.isNotEmpty() -> observed
                    else -> "（未取得证书 DER）"
                }
                emitError(
                    "ssl_pin_mismatch",
                    "已拒绝电脑远控 HTTPS 证书（收到指纹 $short）：与 App 内置 pin 不一致，已取消加载。" +
                        "请确认连接的是正确的电脑并在电脑端核对证书后重试。",
                    observedFingerprint = observed,
                )
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?,
            ) {
                if (request?.isForMainFrame == true) {
                    reportLoadFailure(
                        "offline",
                        "远控页面加载失败（WebView 错误码 ${error?.errorCode ?: 0}：" +
                            "${error?.description ?: "网络不可达"}）",
                    )
                }
                super.onReceivedError(view, request, error)
            }

            @Deprecated("Deprecated in Java")
            override fun onReceivedError(
                view: WebView?,
                errorCode: Int,
                description: String?,
                failingUrl: String?,
            ) {
                reportLoadFailure(
                    "offline",
                    "远控页面加载失败（WebView 错误码 $errorCode：" +
                        "${description ?: "网络不可达"}）",
                )
                super.onReceivedError(view, errorCode, description, failingUrl)
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?,
            ) {
                if (request?.isForMainFrame == true) {
                    val status = errorResponse?.statusCode ?: 0
                    reportLoadFailure(
                        "load_failed",
                        "远控页面返回 HTTP $status（$expectedOrigin/r）：" +
                            "电脑端未返回可用的远控页面，请确认电脑端版本已更新且「远程控制」已启动。",
                    )
                }
                super.onReceivedHttpError(view, request, errorResponse)
            }
        }
    }

    private fun derOfCertificate(cert: SslCertificate?): ByteArray? {
        if (cert == null) return null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                val x509 = cert.x509Certificate
                if (x509 != null) return x509.encoded
            } catch (_: Throwable) {
            }
        }
        return try {
            // SslCertificate.saveState stores the original DER bytes under the
            // "x509-certificate" key and works across API levels.
            val state = SslCertificate.saveState(cert) ?: return null
            state.getByteArray("x509-certificate")
        } catch (_: Throwable) {
            null
        }
    }

    private fun originAllowed(): Boolean =
        PcRemoteWebViewPolicy.isAllowedBridgeCall(currentUrl.get(), expectedOrigin)

    @Synchronized
    private fun reportBlocked(code: String, message: String) {
        val now = System.currentTimeMillis()
        val lastCode = lastBlockedCode.get()
        val lastAt = lastBlockedAt.get()
        if (lastCode == code && now - lastAt < 1000L) return
        lastBlockedCode.set(code)
        lastBlockedAt.set(now)
        emitError(code, message)
    }

    private fun reportLoadFailure(code: String, message: String) {
        val now = System.currentTimeMillis()
        val duplicate = synchronized(this) {
            val lastCode = lastBlockedCode.get()
            val lastAt = lastBlockedAt.get()
            if (lastCode == code && now - lastAt < 1000L) {
                true
            } else {
                lastBlockedCode.set(code)
                lastBlockedAt.set(now)
                false
            }
        }
        if (duplicate) return
        emitError(code, message)
    }

    private fun emitError(code: String, message: String, observedFingerprint: String = "") {
        val event = LinkedHashMap<String, Any?>()
        event["type"] = "remoteError"
        event["origin"] = expectedOrigin
        event["code"] = code
        event["message"] = message
        if (observedFingerprint.isNotEmpty()) {
            event["observedFingerprint"] = observedFingerprint
        }
        PcRemoteEvents.emit(event)
    }

    private fun readField(obj: JSONObject?, vararg keys: String): String {
        if (obj == null) return ""
        for (key in keys) {
            if (!obj.has(key) || obj.isNull(key)) continue
            val value = obj.opt(key)
            when (value) {
                is String -> if (value.isNotBlank()) return value
                is Number, is Boolean -> return value.toString()
            }
        }
        return ""
    }

    private inner class JsBridge(initialToken: String) {
        private val token = AtomicReference(initialToken)

        @JavascriptInterface
        fun getStoredToken(): String {
            if (!originAllowed()) {
                reportBlocked(
                    "blocked_origin",
                    "已拒绝跨 origin 的 getStoredToken 调用：页面 origin 必须等于 $expectedOrigin。",
                )
                return ""
            }
            return PcRemoteWebViewPolicy.tokenForBridgeCall(
                currentUrl.get(),
                expectedOrigin,
                token.get(),
            )
        }

        @JavascriptInterface
        fun storeToken(payload: String?): Boolean {
            if (!originAllowed()) {
                reportBlocked(
                    "blocked_origin",
                    "已拒绝跨 origin 的 storeToken 调用：页面 origin 必须等于 $expectedOrigin。",
                )
                return false
            }
            val text = payload?.trim() ?: return false
            if (text.startsWith("{")) {
                val obj = try {
                    JSONObject(text)
                } catch (_: Throwable) {
                    return false
                }
                val tokenValue = readField(obj, "token")
                val roleValue = readField(obj, "role").ifEmpty { "viewer" }
                val saved = obj.optLong("savedAtMs", obj.optLong("savedAt", -1L))
                return storeTokenInternal(tokenValue, roleValue, saved)
            }
            return storeTokenInternal(text, "viewer", -1L)
        }

        @JavascriptInterface
        fun storeToken(tokenValue: String?, roleValue: String?): Boolean {
            if (!originAllowed()) {
                reportBlocked(
                    "blocked_origin",
                    "已拒绝跨 origin 的 storeToken 调用：页面 origin 必须等于 $expectedOrigin。",
                )
                return false
            }
            return storeTokenInternal(tokenValue, roleValue, -1L)
        }

        @JavascriptInterface
        fun storeToken(tokenValue: String?, roleValue: String?, savedAtMs: Double): Boolean {
            if (!originAllowed()) {
                reportBlocked(
                    "blocked_origin",
                    "已拒绝跨 origin 的 storeToken 调用：页面 origin 必须等于 $expectedOrigin。",
                )
                return false
            }
            val saved = if (savedAtMs > 0.0) savedAtMs.toLong() else -1L
            return storeTokenInternal(tokenValue, roleValue, saved)
        }

        private fun storeTokenInternal(
            tokenValue: String?,
            roleValue: String?,
            savedAtMs: Long,
        ): Boolean {
            val normalizedRole = roleValue?.trim()?.lowercase(Locale.US) ?: ""
            if (tokenValue == null ||
                !PcRemoteWebViewPolicy.canStoreTokenFromBridge(
                    currentUrl.get(),
                    expectedOrigin,
                    tokenValue,
                    normalizedRole,
                )
            ) {
                return false
            }
            token.set(tokenValue)
            val saved = if (savedAtMs > 0L) savedAtMs else System.currentTimeMillis()
            val event = LinkedHashMap<String, Any?>()
            event["type"] = "remoteSessionToken"
            event["origin"] = expectedOrigin
            event["token"] = tokenValue
            event["role"] = normalizedRole
            event["savedAtMs"] = saved
            event["cleared"] = false
            PcRemoteEvents.emit(event)
            return true
        }

        @JavascriptInterface
        fun clearToken(): Boolean {
            if (!originAllowed()) {
                reportBlocked(
                    "blocked_origin",
                    "已拒绝跨 origin 的 clearToken 调用：页面 origin 必须等于 $expectedOrigin。",
                )
                return false
            }
            token.set("")
            val event = LinkedHashMap<String, Any?>()
            event["type"] = "remoteSessionToken"
            event["origin"] = expectedOrigin
            event["token"] = ""
            event["role"] = ""
            event["savedAtMs"] = System.currentTimeMillis()
            event["cleared"] = true
            PcRemoteEvents.emit(event)
            return true
        }

        @JavascriptInterface
        fun reportState(payload: String?): Boolean {
            if (!originAllowed()) {
                reportBlocked(
                    "blocked_origin",
                    "已拒绝跨 origin 的 reportState 调用：页面 origin 必须等于 $expectedOrigin。",
                )
                return false
            }
            if (!PcRemoteWebViewPolicy.isValidStatePayload(payload)) return false
            val text = payload!!.trim()
            val obj: JSONObject? = try {
                if (text.startsWith("{")) JSONObject(text) else null
            } catch (_: Throwable) {
                return false
            }
            val nested = obj?.optJSONObject("state")
            val state = readField(obj, "state", "phase", "status")
                .ifEmpty { readField(nested, "phase", "name", "status", "kind") }
                .ifEmpty { if (obj == null) text else "" }
                .lowercase(Locale.US)
            val roleValue = readField(obj, "role")
                .ifEmpty { readField(nested, "role") }
                .lowercase(Locale.US)
            val code = readField(obj, "code", "error", "errorCode")
                .ifEmpty { readField(nested, "code", "error", "errorCode") }
            val message = readField(obj, "message", "detail")
                .ifEmpty { readField(nested, "message", "detail") }
            val observed = readField(obj, "observedFingerprint")
            if (PcRemoteWebViewPolicy.isExpiredState(state, code)) {
                token.set("")
            }
            val event = LinkedHashMap<String, Any?>()
            event["type"] = "remoteState"
            event["origin"] = expectedOrigin
            event["state"] = state
            event["role"] = roleValue
            event["code"] = code
            event["message"] = message
            event["payload"] = text
            if (observed.isNotEmpty()) event["observedFingerprint"] = observed
            PcRemoteEvents.emit(event)
            return true
        }
    }

    override fun getView(): View = webView

    override fun dispose() {
        try {
            webView.removeJavascriptInterface(PcRemoteWebViewFactory.JS_BRIDGE_PRIMARY)
            webView.removeJavascriptInterface(PcRemoteWebViewFactory.JS_BRIDGE_ALIAS)
            webView.removeJavascriptInterface(PcRemoteWebViewFactory.JS_BRIDGE_ALIAS_2)
            webView.stopLoading()
            webView.webViewClient = WebViewClient()
            webView.destroy()
        } catch (_: Throwable) {
        }
    }
}
