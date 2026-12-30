package com.khyos.khy_os_client

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import java.io.ByteArrayInputStream
import java.io.File
import java.util.Locale

/**
 * Isolated local preview for a phone project.
 *
 * Files are served from one project directory on a fake HTTPS origin. The
 * WebView gets no JavaScript bridge, network is blocked by default, page
 * permissions are denied, and path resolution is clamped to the project root.
 */
class ProjectPreviewActivity : Activity() {
    companion object {
        const val EXTRA_ROOT = "root"
        const val EXTRA_ENTRY = "entry"
        const val EXTRA_ALLOW_NETWORK = "allowNetwork"
        private const val MAX_FILE_BYTES = 4L * 1024 * 1024
        private const val PREVIEW_ROOT = "/sdcard/khy-os/projects"
    }

    private lateinit var rootDir: File
    private lateinit var entry: String
    private var allowNetwork = false
    private lateinit var web: WebView
    private lateinit var status: TextView
    private lateinit var networkSwitch: Switch
    private val originHost: String by lazy {
        val safe = rootDir.name.replace(Regex("[^a-zA-Z0-9_-]"), "_").take(32)
        "preview-$safe.khy-preview.invalid"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val rawRoot = intent.getStringExtra(EXTRA_ROOT) ?: ""
        val entryRaw = intent.getStringExtra(EXTRA_ENTRY) ?: "index.html"
        allowNetwork = intent.getBooleanExtra(EXTRA_ALLOW_NETWORK, false)
        val root = try {
            File(rawRoot).canonicalFile
        } catch (_: Exception) {
            null
        }
        if (root == null || !root.isDirectory) {
            failAndFinish("项目目录不存在")
            return
        }
        val allowedRoot = File(PREVIEW_ROOT).canonicalFile
        if (!isWithin(allowedRoot, root) && !isWithin(allowedRoot, root.parentFile)) {
            failAndFinish("预览路径不在项目工作区内")
            return
        }
        val normalizedEntry = entryRaw.replace('\\', '/').trimStart('/')
        if (normalizedEntry.isEmpty() || normalizedEntry.contains("..")) {
            failAndFinish("项目入口不合法")
            return
        }
        rootDir = root
        entry = normalizedEntry

        val rootLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xFFF8FAFC.toInt())
        }
        rootLayout.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
                )
                v.setPadding(0, bars.top, 0, bars.bottom)
            }
            insets
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(24, 12, 16, 12)
        }
        val title = TextView(this).apply {
            text = rootDir.name
            textSize = 15f
            setTextColor(0xFF173D35.toInt())
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val networkWrap = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        networkWrap.addView(TextView(this).apply {
            text = "联网"
            textSize = 12f
            setTextColor(0xFF173D35.toInt())
        })
        networkSwitch = Switch(this).apply {
            isChecked = allowNetwork
            setOnCheckedChangeListener { _, checked ->
                allowNetwork = checked
                web.settings.blockNetworkLoads = !checked
                web.reload()
                updateStatus()
            }
        }
        networkWrap.addView(networkSwitch)
        val close = Button(this).apply {
            text = "关闭"
            textSize = 13f
            setOnClickListener { finish() }
        }
        bar.addView(title)
        bar.addView(networkWrap)
        bar.addView(close)
        rootLayout.addView(bar)

        status = TextView(this).apply {
            textSize = 12f
            setTextColor(0xFF475569.toInt())
            setPadding(24, 0, 24, 8)
        }
        rootLayout.addView(status)

        web = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.blockNetworkLoads = !allowNetwork
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.mediaPlaybackRequiresUserGesture = true
            webViewClient = PreviewClient()
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                    if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        status.text = "运行错误：${message.message()} (${message.lineNumber()})"
                    }
                    return true
                }

                override fun onPermissionRequest(request: PermissionRequest) {
                    request.deny()
                }
            }
        }
        rootLayout.addView(web, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(rootLayout)
        updateStatus()
        web.loadUrl("https://$originHost/${Uri.encode(entry)}")
    }

    private fun failAndFinish(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        finish()
    }

    private fun isWithin(parent: File, child: File?): Boolean {
        if (child == null) return false
        val parentPath = parent.path
        val childPath = child.path
        return childPath == parentPath || childPath.startsWith(parentPath + File.separator)
    }

    private fun updateStatus() {
        status.text = "隔离预览 · " + (if (allowNetwork) "已开放 HTTPS" else "默认断网") +
            " · 无原生桥接 · 权限拒绝"
    }

    private inner class PreviewClient : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView?,
            request: WebResourceRequest?
        ): WebResourceResponse? {
            val uri = request?.url ?: return blocked()
            if (uri.host != originHost || uri.scheme != "https") {
                if (allowNetwork && uri.scheme == "https") return null
                return blocked()
            }
            val rawPath = uri.path ?: ""
            val relative = if (rawPath.isEmpty() || rawPath == "/") {
                entry
            } else {
                rawPath.trimStart('/')
            }
            if (relative.contains("..") || relative.contains('\\')) return blocked()
            return try {
                val file = File(rootDir, relative).canonicalFile
                if (!isWithin(rootDir, file) || !file.isFile || file.length() > MAX_FILE_BYTES) {
                    return blocked()
                }
                val bytes = file.readBytes()
                val mime = mimeOf(file.name)
                val headers = HashMap<String, String>()
                headers["Content-Security-Policy"] =
                    "default-src 'self' data: blob:; " +
                    "script-src 'self' 'unsafe-inline'; " +
                    "style-src 'self' 'unsafe-inline'; " +
                    "img-src 'self' data: blob: https:; " +
                    "font-src 'self' data:; " +
                    "connect-src " + (if (allowNetwork) "https:" else "'self'") + "; " +
                    "frame-src 'none'; object-src 'none'; base-uri 'none'"
                headers["Cache-Control"] = "no-store"
                WebResourceResponse(mime, "UTF-8", 200, "OK", headers, ByteArrayInputStream(bytes))
            } catch (_: Exception) {
                blocked()
            }
        }

        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            val uri = request?.url ?: return true
            return !(uri.scheme == "https" && uri.host == originHost)
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            status.text = "隔离预览 · " + (if (allowNetwork) "已开放 HTTPS" else "默认断网") +
                " · 无原生桥接 · 权限拒绝"
        }
    }

    private fun blocked(): WebResourceResponse {
        return WebResourceResponse(
            "text/plain",
            "UTF-8",
            404,
            "Unavailable",
            emptyMap(),
            ByteArrayInputStream(ByteArray(0))
        )
    }

    private fun mimeOf(name: String): String {
        val lower = name.lowercase(Locale.ROOT)
        return when {
            lower.endsWith(".html") || lower.endsWith(".htm") -> "text/html"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "text/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".gif") -> "image/gif"
            lower.endsWith(".wasm") -> "application/wasm"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".txt") || lower.endsWith(".md") -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    override fun onPause() {
        if (::web.isInitialized) web.onPause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) web.onResume()
    }

    override fun onDestroy() {
        if (::web.isInitialized) {
            web.stopLoading()
            web.destroy()
        }
        super.onDestroy()
    }
}
