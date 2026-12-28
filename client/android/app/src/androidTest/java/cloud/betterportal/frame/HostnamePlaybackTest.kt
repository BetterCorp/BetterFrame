package cloud.betterportal.frame

import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.net.ServerSocket
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class HostnamePlaybackTest {
    @Test fun routesWebViewAndCameraWithoutChangingTheOriginalHostname() {
        assumeTrue(HostnamePlayback.supported())
        val context = InstrumentationRegistry.getInstrumentation()
        val origin = "https://coordinator.example"
        val hostname = "betterframe-content-fixture.invalid"
        val policy = JSONObject().put("revision", "a".repeat(64)).put("rules", JSONArray().put(
            JSONObject().put("hostname", hostname).put("kind", "ip").put("value", "127.0.0.1")
        ))
        val report = HostnamePlayback.apply(policy, origin) { true }
        assertEquals(report.optString("message"), "applied", report.optString("state"))
        var web: WebView? = null
        try {
            MockWebServer().use { server ->
                server.enqueue(MockResponse().setBody("mapped"))
                server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
                context.runOnMainSync {
                    web = WebView(context.targetContext).also {
                        it.loadUrl("http://$hostname:${server.port}/mapped")
                    }
                }
                val request = server.takeRequest(12, TimeUnit.SECONDS)
                assertNotNull(request)
                assertEquals("/mapped", request!!.path)
                assertEquals("$hostname:${server.port}", request.getHeader("Host"))
            }
            MockWebServer().use { server ->
                server.enqueue(MockResponse().setBody("segment"))
                server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
                val request = okhttp3.Request.Builder().url("http://$hostname:${server.port}/live.ts").build()
                HostnamePlayback.streamClient().newCall(request).execute().use {
                    assertEquals("segment", it.body?.string())
                }
                assertEquals("$hostname:${server.port}", server.takeRequest().getHeader("Host"))
            }
            ServerSocket(0).use { server ->
                server.soTimeout = 2_000
                HostnamePlayback.cameraSockets.createSocket(hostname, server.localPort).use { camera ->
                    server.accept().use { native ->
                        camera.getOutputStream().write(65)
                        assertEquals(65, native.getInputStream().read())
                    }
                }
            }
        } finally {
            context.runOnMainSync { web?.destroy() }
            assertEquals("applied", HostnamePlayback.apply(HostnamePlayback.emptyPolicy(), origin) { true }.optString("state"))
        }
        assertNull(HostnamePlayback.target(hostname))
    }
}
