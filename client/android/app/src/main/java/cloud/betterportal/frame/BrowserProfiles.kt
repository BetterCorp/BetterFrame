package cloud.betterportal.frame

import android.content.Context
import android.webkit.CookieManager
import android.webkit.WebView
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.security.MessageDigest
import java.util.UUID

/** Browser profiles and reset generations are managed on the UI thread. */
internal object BrowserProfiles {
    private const val PREFIX = "bf-entity-"
    private const val RETIRED = "retired"

    fun supported(): Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

    fun bind(view: WebView, name: String): Profile {
        WebViewCompat.setProfile(view, name)
        return WebViewCompat.getProfile(view).also { check(it.name == name) }
    }

    private fun preferences(context: Context) =
        context.getSharedPreferences("betterframe-browser-profiles", Context.MODE_PRIVATE)

    private fun digest(value: String): String =
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun key(scope: String, base: String): String = digest("$scope\n$base")

    fun name(context: Context, scope: String, base: String): String {
        val prefs = preferences(context)
        val key = key(scope, base)
        val epoch = prefs.getString("epoch", "initial")
        return PREFIX + digest("$epoch:$key:${prefs.getLong(key, 0)}").take(40)
    }

    fun resetLayout(context: Context, scope: String, bases: Collection<String>) {
        val prefs = preferences(context)
        val names = bases.map { name(context, scope, it) }.toSet()
        val retired = prefs.getStringSet(RETIRED, emptySet()).orEmpty() + names
        val editor = prefs.edit().putStringSet(RETIRED, retired)
        for (base in bases) {
            val key = key(scope, base)
            editor.putLong(key, prefs.getLong(key, 0) + 1)
        }
        check(editor.commit())
        discardRetired(context, names)
    }

    fun resetEnrollment(context: Context) {
        val prefs = preferences(context)
        val names = if (supported()) ProfileStore.getInstance().allProfileNames.filter { it.startsWith(PREFIX) }.toSet()
            else emptySet()
        val retired = prefs.getStringSet(RETIRED, emptySet()).orEmpty() + names
        check(prefs.edit().clear().putString("epoch", UUID.randomUUID().toString()).putStringSet(RETIRED, retired).commit())
        discardRetired(context, names)
    }

    fun cleanupRetired(context: Context) = discardRetired(context, emptySet())

    private fun discardRetired(context: Context, clearNow: Set<String>) {
        if (!supported()) return
        val prefs = preferences(context)
        val pending = prefs.getStringSet(RETIRED, emptySet()).orEmpty()
        if (pending.isEmpty()) return
        val store = ProfileStore.getInstance()
        val remaining = pending.filterTo(mutableSetOf()) { name ->
            // Chromium can delete unloaded profiles only. Loaded profiles are
            // unreachable under their old name and are deleted on cold start.
            val keep = runCatching { store.deleteProfile(name) }.isFailure
            if (keep && name in clearNow) {
                runCatching {
                    val profile = store.getProfile(name) ?: return@runCatching
                    if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
                        WebStorageCompat.deleteBrowsingData(profile.webStorage) {}
                    } else {
                        profile.webStorage.deleteAllData()
                        profile.cookieManager.removeAllCookies { profile.cookieManager.flush() }
                    }
                }
            }
            keep
        }
        prefs.edit().putStringSet(RETIRED, remaining).apply()
    }
}

/** Server-issued dashboard credentials are installed independently in each current profile. */
internal class DisplayBrowserSession {
    private data class Target(val origin: String, val manager: CookieManager)
    private val targets = mutableMapOf<WebView, Target>()
    private var site: String? = null
    private var cookies: List<String> = emptyList()

    fun update(origin: String, values: List<String>) {
        site = origin
        cookies = values
        targets.values.filter { it.origin == origin }.distinct().forEach { write(it) {} }
    }

    fun prepare(view: WebView, origin: String, ready: (Boolean) -> Unit) {
        if (origin != site || cookies.isEmpty()) { ready(false); return }
        val target = Target(origin, WebViewCompat.getProfile(view).cookieManager)
        targets[view] = target
        write(target, ready)
    }

    fun detach(view: WebView) { targets.remove(view) }

    fun clear() {
        site = null
        cookies = emptyList()
        targets.clear()
    }

    private fun write(target: Target, ready: (Boolean) -> Unit) {
        var pending = cookies.size
        var accepted = true
        for (cookie in cookies) {
            target.manager.setCookie(target.origin, cookie) { stored ->
                accepted = accepted && stored
                if (--pending == 0) ready(accepted)
            }
        }
    }
}
