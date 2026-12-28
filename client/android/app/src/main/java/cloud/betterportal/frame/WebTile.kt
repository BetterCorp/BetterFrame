package cloud.betterportal.frame

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.View
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import kotlin.math.min

/** Assigned browser content never receives a native bridge or the device API key. */
class WebTile(context: Context, cell: JSONObject, private val onActivity: () -> Unit = {},
              private val onActivate: () -> Unit) : ViewerTile(context) {
    private val handler = Handler(Looper.getMainLooper())
    private val content = cell.getJSONObject("web")
    private val html = content.optString("html").takeUnless { it.isBlank() || it == "null" }
    private val url = content.optString("url")
    private val htmlBase = content.optString("baseUrl").takeIf {
        origin(it)?.let { candidate -> Uri.parse(candidate).host?.endsWith(".invalid") == true } == true
    } ?: "https://bf-html.invalid/"
    private val initialOrigin = if (html != null) origin(htmlBase) else origin(url)
    private val storage = content.optJSONObject("localStorage") ?: JSONObject()
    private val interactive = content.optBoolean("interactive", true)
    @Volatile private var browser: WebView? = null
    @Volatile private var released = false
    private var rendererFailures = 0
    private var networkRetries = 0
    private data class FailedNavigation(val url: String, var finished: Boolean = false)
    private var failedNavigation: FailedNavigation? = null
    private var pruneHistoryOnSuccess = false
    private var networkRetry: Runnable? = null
    private var rendererRetry: Runnable? = null
    private val body = android.widget.FrameLayout(context)
    private val status = message("Loading web content…")
    private val spinner = ProgressBar(context).apply {
        isIndeterminate = true
        contentDescription = "Loading web content"
    }
    private val loading = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setBackgroundColor(Color.BLACK)
        addView(spinner, LinearLayout.LayoutParams(48.dp(), 48.dp()))
        addView(status, LinearLayout.LayoutParams(-1, -2))
        // Loading feedback must never capture signage touch or remote input.
        isFocusable = false
        isClickable = false
    }
    private var loadingPageUrl: String? = null
    private var pageVisible = false
    private var pageFinished = false
    private var slowLoad: Runnable? = null
    private var loadTimeout: Runnable? = null
    private fun Int.dp() = (this * resources.displayMetrics.density).toInt()

    private fun stopLoadingFeedback() {
        slowLoad?.let(handler::removeCallbacks)
        loadTimeout?.let(handler::removeCallbacks)
        slowLoad = null
        loadTimeout = null
        spinner.visibility = View.GONE
    }

    private fun finishLoadingIfReady(web: WebView) {
        if (released || browser !== web || failedNavigation != null || !pageVisible || !pageFinished) return
        cancelNetworkRetry()
        if (pruneHistoryOnSuccess) {
            pruneHistoryOnSuccess = false
            web.clearHistory()
        }
        stopLoadingFeedback()
        loading.visibility = View.GONE
        networkRetries = 0
    }

    private fun beginLoadingFeedback(web: WebView, pageUrl: String?) {
        stopLoadingFeedback()
        loadingPageUrl = pageUrl
        pageVisible = false
        pageFinished = false
        loading.layoutParams = LayoutParams(-1, -1)
        loading.visibility = View.VISIBLE
        status.visibility = View.VISIBLE
        status.text = "Loading web content…"
        spinner.visibility = View.VISIBLE
        slowLoad = Runnable {
            if (!released && browser === web) {
                status.text = "Still loading · first-time content caching can take longer"
            }
        }.also { handler.postDelayed(it, 10_000L) }
        loadTimeout = Runnable {
            loadTimeout = null
            if (!released && browser === web) {
                if (!pageVisible) {
                    // A stalled document can retry. Once content is visible, leave its
                    // own cache/download UI alone rather than restarting its startup.
                    failedPage(web, loadingPageUrl ?: url, "page did not become visible", "Web page timed out")
                    web.stopLoading()
                } else {
                    stopLoadingFeedback()
                    loading.visibility = View.GONE
                }
            }
        }.also { handler.postDelayed(it, 90_000L) }
    }
    val contentLabel: String = cell.optString("label", "Web content")
    val assignedActionLabel: String? = when (cell.optJSONObject("action")?.optString("type")) {
        "restore" -> "Restore layout"
        "layout.switch" -> "Switch layout"
        "unsupported" -> null
        else -> "Expand content"
    }

    init {
        // Content owns the entire assigned rectangle; native controls live in the kiosk menu.
        addView(body, LayoutParams(-1, -1))
        createBrowser()
    }

    fun activateAssignedAction() { if (!released) onActivate() }

    fun reload() {
        if (released) return
        cancelNetworkRetry()
        cancelRendererRetry()
        rendererFailures = 0
        networkRetries = 0
        if (failedNavigation != null || loadTimeout != null) createBrowser()
        else browser?.let(::loadAssignedPage) ?: createBrowser()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createBrowser() {
        if (released) return
        cancelNetworkRetry()
        cancelRendererRetry()
        destroyBrowser()
        body.removeAllViews()
        body.addView(loading, LayoutParams(-1, -1))
        loading.visibility = View.VISIBLE
        status.text = "Loading web content…"
        status.visibility = View.VISIBLE
        if (initialOrigin == null) {
            stopLoadingFeedback()
            status.text = "Web content needs an HTTP or HTTPS URL"
            return
        }
        try {
            val web = object : WebView(context) {
                override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? =
                    super.onCreateInputConnection(outAttrs)?.let { connection ->
                        IdleInputConnection.wrap(connection) {
                            if (!released && browser === this) onActivity()
                        }
                    }
            }
            browser = web
            web.setBackgroundColor(Color.BLACK)
            web.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                @Suppress("DEPRECATION")
                allowFileAccessFromFileURLs = false
                @Suppress("DEPRECATION")
                allowUniversalAccessFromFileURLs = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                // Configure playback below after detecting WebView features.
                mediaPlaybackRequiresUserGesture = true
                cacheMode = WebSettings.LOAD_DEFAULT
                // Keep default offscreen preraster disabled: extra raster tiles consume
                // memory without helping this grid of already visible WebViews.
            }
            CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
            web.isFocusable = interactive
            web.isFocusableInTouchMode = interactive
            if (!interactive) web.setOnTouchListener { _, _ -> true }
            val documentStart = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
            val audio = content.optBoolean("allowAudio")
            val nativeMute = WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)
            val legacyMute = !nativeMute && !audio
            if (nativeMute) WebViewCompat.setAudioMuted(web, !audio)
            // Without early injection, keep the original gesture guard against sound before commit.
            web.settings.mediaPlaybackRequiresUserGesture = legacyMute && !documentStart
            if (legacyMute && documentStart) {
                // Only this static media policy may run in third-party frames.
                WebViewCompat.addDocumentStartJavaScript(web, legacyMediaPolicy, setOf("*"))
            }
            if (!documentStart && storage.length() > 0) {
                destroyBrowser()
                status.text = "Update Android System WebView to use this signage player"
                return
            }
            // Origin rules apply to document creation; the top-window check excludes child frames.
            val script = """
                (function() {
                  if (window !== window.top || location.origin !== ${JSONObject.quote(initialOrigin)}) return;
                  const assigned = $storage;
                  let previous = [];
                  try { previous = JSON.parse(localStorage.getItem('__bfAssignedKeys') || '[]'); } catch (_) {}
                  if (Array.isArray(previous)) previous.forEach(k => { if (!(k in assigned)) localStorage.removeItem(k); });
                  Object.keys(assigned).forEach(k => localStorage.setItem(k, assigned[k]));
                  localStorage.setItem('__bfAssignedKeys', JSON.stringify(Object.keys(assigned)));
                })();
            """.trimIndent()
            if (documentStart) WebViewCompat.addDocumentStartJavaScript(web, script, setOf(initialOrigin))
            web.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (released || browser !== view) return true
                    if (!request.isForMainFrame) return false
                    val allowed = origin(request.url.toString()) == initialOrigin
                    if (!allowed) { stopLoadingFeedback(); loading.visibility = View.VISIBLE; status.text = "Navigation outside the assigned site was blocked"; status.visibility = View.VISIBLE }
                    return !allowed
                }
                override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                    if (released || browser !== view) return
                    // Some WebViews report the redirect target's HTTP error
                    // before its start callback. That late start is still the
                    // failed navigation, not evidence that recovery succeeded.
                    // The same applies to a late start for its original redirect URL.
                    failedNavigation?.let { failure ->
                        if (failure.finished) failedNavigation = null
                    }
                    if (failedNavigation == null) beginLoadingFeedback(view, url)
                }
                override fun onPageCommitVisible(view: WebView, url: String?) {
                    if (released || browser !== view || failedNavigation != null) return
                    if (legacyMute && !documentStart) view.evaluateJavascript(legacyMediaPolicy, null)
                    pageVisible = true
                    // A document can paint well before all resources finish. Reveal it
                    // so provider-specific download progress and controls stay usable.
                    spinner.visibility = View.GONE
                    loading.layoutParams = LayoutParams(-1, -2, Gravity.BOTTOM)
                    finishLoadingIfReady(view)
                }
                override fun onPageFinished(view: WebView, url: String?) {
                    if (released || browser !== view) return
                    val failure = failedNavigation
                    if (failure != null) {
                        if (failure.url == url) failure.finished = true
                        // A late finish for an earlier redirect URL must not
                        // cancel the retry scheduled for the failed target.
                    } else {
                        // Finished is not evidence of pixels: 204/no-content pages
                        // can finish without committing a document. Keep the watchdog
                        // until both callbacks arrive, in either order.
                        pageFinished = true
                        finishLoadingIfReady(view)
                    }
                    if (legacyMute && !documentStart) view.evaluateJavascript(legacyMediaPolicy, null)
                    if (!documentStart && origin(url ?: "") == initialOrigin) view.evaluateJavascript(script, null)
                }
                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (released || browser !== view || !request.isForMainFrame) return
                    val code = error.errorCode
                    val message = when (code) {
                        WebViewClient.ERROR_HOST_LOOKUP -> "Web hostname could not be resolved"
                        WebViewClient.ERROR_CONNECT -> "Web server is unreachable"
                        WebViewClient.ERROR_TIMEOUT -> "Web page timed out"
                        WebViewClient.ERROR_FAILED_SSL_HANDSHAKE -> "Web HTTPS connection could not be verified"
                        else -> "Web content unavailable"
                    }
                    failedPage(view, request.url.toString(), "navigation error code=$code", message)
                }
                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, error: WebResourceResponse) {
                    val code = error.statusCode
                    if (released || browser !== view || !request.isForMainFrame || code < 400) return
                    failedPage(view, request.url.toString(), "HTTP status=$code", "Web server returned HTTP $code")
                }
                override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                    val failedUrl = error.url
                    val code = error.primaryError
                    if (!released && browser === view) {
                        // This callback also covers subresources. Only a failed top-level
                        // navigation should replace the tile and schedule a retry.
                        if (!pageVisible && failedUrl != null && failedUrl == loadingPageUrl) {
                            failedPage(view, failedUrl, "certificate error code=$code", "Web certificate could not be verified")
                        } else {
                            DiagnosticLogs.record("warn", "Web resource certificate error code=$code")
                        }
                    }
                    handler.cancel()
                }
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    if (released || browser !== view) return true
                    DiagnosticLogs.record("error", "Web renderer stopped (crashed=${detail.didCrash()})")
                    // Renderer death also requires a new WebView.
                    cancelNetworkRetry()
                    cancelRendererRetry()
                    destroyBrowser()
                    loading.visibility = View.VISIBLE
                    loading.layoutParams = LayoutParams(-1, -1)
                    status.visibility = View.VISIBLE
                    status.text = "Web renderer stopped"
                    rendererFailures++
                    if (rendererFailures <= 3) {
                        rendererRetry = Runnable { rendererRetry = null; createBrowser() }.also {
                            handler.postDelayed(it, 2_000L * rendererFailures)
                        }
                    } else status.text = "Web renderer repeatedly stopped · reload from the kiosk menu"
                    return true
                }
            }
            body.addView(web, 0, LayoutParams(-1, -1))
            loadAssignedPage(web)
        } catch (_: Exception) {
            destroyBrowser()
            status.text = "WebView unavailable · install or update Android System WebView"
            status.visibility = View.VISIBLE
        }
    }

    private fun loadAssignedPage(web: WebView) {
        if (released || browser !== web) return
        cancelNetworkRetry()
        failedNavigation = null
        pruneHistoryOnSuccess = true
        beginLoadingFeedback(web, if (html != null) htmlBase else url)
        try {
            web.stopLoading()
            // Retry the assigned document, never a redirect target or a page in browser history.
            if (html != null) web.loadDataWithBaseURL(htmlBase, html, "text/html", "UTF-8", null)
            else web.loadUrl(url)
        } catch (_: Exception) {
            destroyBrowser()
            status.text = "WebView unavailable · install or update Android System WebView"
        }
    }

    private fun cancelNetworkRetry() {
        networkRetry?.let(handler::removeCallbacks)
        networkRetry = null
    }

    private fun cancelRendererRetry() {
        rendererRetry?.let(handler::removeCallbacks)
        rendererRetry = null
    }

    private fun failedPage(web: WebView, failedUrl: String, reason: String, message: String) {
        if (failedNavigation?.url == failedUrl) return
        DiagnosticLogs.record("warn", "Web content failed: $reason")
        stopLoadingFeedback()
        loading.visibility = View.VISIBLE
        loading.layoutParams = LayoutParams(-1, -1)
        failedNavigation = FailedNavigation(failedUrl)
        pruneHistoryOnSuccess = false
        status.text = "$message · retrying"
        status.visibility = View.VISIBLE
        cancelNetworkRetry()
        networkRetries = min(networkRetries + 1, 6)
        networkRetry = Runnable {
            networkRetry = null
            // WebView callbacks carry no navigation ID, including same-URL retries.
            // Retire the failed browser so its late finish/commit/error callbacks
            // cannot alter the new attempt or cancel its startup watchdog.
            if (!released && browser === web) createBrowser()
        }.also { handler.postDelayed(it, min(60_000L, 1_000L shl networkRetries)) }
    }

    private fun destroyBrowser() {
        stopLoadingFeedback()
        val previous = browser ?: return
        browser = null
        body.removeView(previous)
        previous.stopLoading()
        previous.removeAllViews()
        previous.destroy()
    }

    override fun release() {
        released = true
        cancelNetworkRetry()
        cancelRendererRetry()
        destroyBrowser()
    }

    companion object {
        // Best effort on older WebViews. Never inject storage or credentials here.
        private val legacyMediaPolicy = """
            (() => {
              if (window.__bfSilent) return;
              window.__bfSilent = true;
              function mute(el) {
                if (!(el instanceof HTMLMediaElement)) return;
                if (!el.muted) el.muted = true;
                if (!el.defaultMuted) el.defaultMuted = true;
                if (el.volume !== 0) el.volume = 0;
              }
              // Detached media and shadow roots do not bubble events to document.
              const play = HTMLMediaElement.prototype.play;
              HTMLMediaElement.prototype.play = function(...args) {
                mute(this);
                this.addEventListener('volumechange', enforce);
                return play.apply(this, args);
              };
              function enforce(e) { mute(e.target); }
              function scan(root) {
                mute(root);
                if (root.querySelectorAll) root.querySelectorAll('video,audio').forEach(mute);
              }
              document.addEventListener('volumechange', e => mute(e.target), true);
              document.addEventListener('play', e => mute(e.target), true);
              new MutationObserver(records => records.forEach(r => r.addedNodes.forEach(scan)))
                .observe(document, {childList:true, subtree:true});
              scan(document);
              for (const key of ['AudioContext', 'webkitAudioContext']) {
                const Base = window[key];
                if (Base) window[key] = class extends Base {
                  constructor(...args) { super(...args); this.suspend().catch(() => {}); }
                  resume() { return Promise.resolve(); }
                };
              }
            })();
        """.trimIndent()

        fun origin(url: String): String? = runCatching {
            val uri = Uri.parse(url)
            val scheme = uri.scheme?.lowercase()
            val host = uri.host?.lowercase()?.takeUnless { it.isBlank() } ?: return null
            if (scheme != "http" && scheme != "https") return null
            if (uri.userInfo != null) return null
            val defaultPort = if (scheme == "https") 443 else 80
            val authorityHost = if (':' in host && !host.startsWith("[")) "[$host]" else host
            "$scheme://$authorityHost" + if (uri.port != -1 && uri.port != defaultPort) ":${uri.port}" else ""
        }.getOrNull()

        fun clearSessions(context: Context, onComplete: (Boolean) -> Unit = {}) {
            // Call on the UI thread after disposing live WebViews. Wait for cookie removal
            // before allowing enrollment again, so it cannot erase a new display session.
            try {
                WebStorage.getInstance().deleteAllData()
                WebView(context).apply { clearCache(true); clearHistory(); destroy() }
                CookieManager.getInstance().removeAllCookies {
                    // The removal callback's Boolean means cookies existed,
                    // not success; an already empty cookie store is also clean.
                    val success = runCatching { CookieManager.getInstance().flush() }.isSuccess
                    onComplete(success)
                }
            } catch (_: Exception) { onComplete(false) }
        }
    }
}
