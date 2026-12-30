package cloud.betterportal.frame

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/** A tile owns its decoders/browser and releases them synchronously before replacement. */
abstract class ViewerTile(context: Context) : FrameLayout(context) {
    private var overlay: android.webkit.WebView? = null
    private var overlayHtml: String? = null

    fun updateOverlay(html: String?) {
        val next = html?.takeUnless { it.isBlank() || it == "null" }
        if (next == overlayHtml) { overlay?.bringToFront(); return }
        overlayHtml = next
        if (next == null) { releaseOverlay(); return }
        val web = overlay ?: object : android.webkit.WebView(context) {
            override fun onTouchEvent(event: android.view.MotionEvent?) = false
        }.apply {
            setBackgroundColor(Color.TRANSPARENT)
            isFocusable = false
            isClickable = false
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            settings.javaScriptEnabled = false
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            webViewClient = object : android.webkit.WebViewClient() {
                override fun shouldOverrideUrlLoading(view: android.webkit.WebView?, request: android.webkit.WebResourceRequest?): Boolean {
                    val url = request?.url?.toString()
                    return url != "about:blank" && url != "about:srcdoc"
                }
            }
            this@ViewerTile.overlay = this
            this@ViewerTile.addView(this, FrameLayout.LayoutParams(-1, -1))
        }
        web.loadDataWithBaseURL("https://bf-overlay.invalid/", next, "text/html", "UTF-8", null)
        web.bringToFront()
    }

    fun releaseOverlay() {
        overlay?.let { removeView(it); it.stopLoading(); it.destroy() }
        overlay = null
        overlayHtml = null
    }

    abstract fun release()
    protected fun message(text: String): TextView = TextView(context).apply {
        this.text = text
        setTextColor(Color.WHITE)
        setBackgroundColor(Color.BLACK)
        textSize = 16f
        gravity = Gravity.CENTER
        setPadding(20, 20, 20, 20)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
    }

    protected fun focusBorder(view: View) {
        fun border(color: Int) = GradientDrawable().apply {
            setColor(Color.TRANSPARENT)
            setStroke((3 * resources.displayMetrics.density).toInt(), color)
        }
        view.background = StateListDrawable().apply {
            addState(intArrayOf(android.R.attr.state_focused), border(Color.rgb(56, 189, 248)))
            addState(intArrayOf(), border(Color.TRANSPARENT))
        }
    }
}

class PlaceholderTile(context: Context, label: String, reason: String, onActivate: (() -> Unit)? = null) : ViewerTile(context) {
    init {
        setBackgroundColor(Color.BLACK)
        val logo = ImageView(context).apply {
            contentDescription = "BetterFrame"
            setImageResource(R.drawable.betterframe_wordmark)
            scaleType = ImageView.ScaleType.FIT_CENTER
        }
        val name = message(label).apply {
            setPadding(4, 0, 4, 0)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            setAutoSizeTextTypeUniformWithConfiguration(12, 56, 2, android.util.TypedValue.COMPLEX_UNIT_SP)
        }
        val state = message(reason).apply {
            setPadding(4, 0, 4, 0)
            ellipsize = android.text.TextUtils.TruncateAt.END
            setAutoSizeTextTypeUniformWithConfiguration(12, 48, 2, android.util.TypedValue.COMPLEX_UNIT_SP)
        }
        val content = object : LinearLayout(context) {
            override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
                val heightDp = MeasureSpec.getSize(heightMeasureSpec) / resources.displayMetrics.density
                // Leave the whole cell for the reason when space is scarce.
                logo.visibility = if (heightDp >= 160) View.VISIBLE else View.GONE
                val showName = label.isNotBlank() && heightDp >= 96
                name.visibility = if (showName) View.VISIBLE else View.GONE
                val description = if (!showName && label.isNotBlank()) "$label. $reason" else null
                if (state.contentDescription != description) state.contentDescription = description
                super.onMeasure(widthMeasureSpec, heightMeasureSpec)
            }
        }.apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
        }
        content.addView(logo, LinearLayout.LayoutParams(-1, 0, 2f).apply {
            topMargin = (12 * resources.displayMetrics.density).toInt()
            marginStart = topMargin; marginEnd = topMargin
        })
        content.addView(name, LinearLayout.LayoutParams(-1, 0, 1f))
        content.addView(state, LinearLayout.LayoutParams(-1, 0, 2f))
        addView(content, LayoutParams(-1, -1))
        isFocusable = true
        if (onActivate != null) setOnClickListener { onActivate() }
        foreground = GradientDrawable().apply { setStroke(2, Color.DKGRAY); setColor(Color.TRANSPARENT) }
        focusBorder(this)
    }
    override fun release() = Unit
}
