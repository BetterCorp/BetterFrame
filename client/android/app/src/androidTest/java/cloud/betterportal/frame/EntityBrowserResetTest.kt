package cloud.betterportal.frame

import android.content.Intent
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class EntityBrowserResetTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    @Test fun fourSameOriginEntitiesKeepTheirOwnStateAndOnlyTheActiveLayoutResets() {
        assumeTrue(BrowserProfiles.supported())
        MockWebServer().use { site ->
            site.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val slot = request.requestUrl?.pathSegments?.lastOrNull().orEmpty()
                    return when {
                        request.path?.startsWith("/page/") == true -> MockResponse()
                            .setHeader("Content-Type", "text/html")
                            .setBody("""<script>
                                const slot = ${JSONObject.quote(slot)};
                                async function report(phase) {
                                  const value = localStorage.getItem("value");
                                  await fetch("/probe/" + phase + "/" + slot + "/" + (value || "empty"));
                                }
                                (async () => {
                                  await report("before");
                                  localStorage.setItem("value", slot);
                                  sessionStorage.setItem("value", slot);
                                  await fetch("/login/" + slot);
                                  await report("ready");
                                })();
                            </script>""")
                        request.path?.startsWith("/login/") == true -> MockResponse()
                            .setHeader("Set-Cookie", "bf_entity=$slot; Path=/; HttpOnly; Max-Age=3600")
                        else -> MockResponse().setBody("ok")
                    }
                }
            }
            site.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            val origin = site.url("/").toString().trimEnd('/')
            val prefix = UUID.randomUUID().toString()
            val activity = instrumentation.startActivitySync(Intent(instrumentation.targetContext, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
            fun plan(layout: String, slots: IntRange): JSONObject {
                val profiles = slots.map { "$prefix:$layout:${it % 4}" }
                val cells = JSONArray()
                slots.forEachIndexed { index, slot ->
                    cells.put(JSONObject().put("id", "block-$slot").put("kind", "web").put("row", 0).put("col", index)
                        .put("web", JSONObject().put("url", "$origin/page/$slot").put("profileName", profiles[index])
                            .put("browserScope", origin)))
                }
                return JSONObject().put("layoutId", layout).put("rows", 1).put("cols", slots.count())
                    .put("cells", cells).put("browserProfiles", JSONArray(profiles)).put("browserScope", origin)
            }
            val deferred = mutableListOf<RecordedRequest>()
            fun reports(phase: String, slots: IntRange, cleared: Boolean) {
                val seen = mutableSetOf<Int>()
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(18)
                while (seen.size < slots.count()) {
                    val remaining = deadline - System.nanoTime()
                    assertTrue("missing reports for $phase: $seen", remaining > 0)
                    fun matches(request: RecordedRequest): Boolean {
                        val parts = request.requestUrl?.pathSegments.orEmpty()
                        return parts.size == 4 && parts[0] == "probe" && parts[1] == phase &&
                            parts[2].toIntOrNull()?.let { it in slots } == true
                    }
                    val prior = deferred.indexOfFirst(::matches)
                    val request = if (prior >= 0) deferred.removeAt(prior)
                        else site.takeRequest(remaining, TimeUnit.NANOSECONDS) ?: error("missing $phase reports")
                    if (!matches(request)) {
                        if (request.path?.startsWith("/probe/") == true) deferred.add(request)
                        continue
                    }
                    val parts = request.requestUrl!!.pathSegments
                    val slot = parts[2].toInt()
                    assertEquals(if (cleared) "empty" else "$slot", parts[3])
                    val cookie = request.getHeader("Cookie")
                    if (cleared) assertFalse(cookie.orEmpty().contains("bf_entity="))
                    else assertEquals("bf_entity=$slot", cookie)
                    seen.add(slot)
                }
            }
            // Keep before/ready events in order. Chromium can complete a different
            // profile while the test waits for all four.
            try {
                instrumentation.runOnMainSync {
                    val field = MainActivity::class.java.getDeclaredField("session").apply { isAccessible = true }
                    (field.get(activity) as ViewerSession).stop()
                    activity.onPlan(plan("other", 4..4))
                }
                reports("ready", 4..4, cleared = false)
                instrumentation.runOnMainSync { activity.onPlan(plan("focused", 0..3)) }
                reports("ready", 0..3, cleared = false)
                instrumentation.runOnMainSync {
                    fun scan(view: View): List<WebView> = when (view) {
                        is WebView -> listOf(view)
                        is ViewGroup -> (0 until view.childCount).flatMap { scan(view.getChildAt(it)) }
                        else -> emptyList()
                    }
                    val views = scan(activity.window.decorView)
                    assertEquals(4, views.size)
                    views.forEach { it.evaluateJavascript("report('verified')", null) }
                }
                reports("verified", 0..3, cleared = false)
                deferred.removeAll { it.path?.startsWith("/probe/before/") == true }
                instrumentation.runOnMainSync {
                    assertTrue(activity.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_F5)))
                }
                reports("before", 0..3, cleared = true)
                reports("ready", 0..3, cleared = false)
                instrumentation.runOnMainSync { activity.onPlan(plan("other", 4..4)) }
                reports("before", 4..4, cleared = false)
            } finally { instrumentation.runOnMainSync { activity.finish() } }
        }
    }
}
