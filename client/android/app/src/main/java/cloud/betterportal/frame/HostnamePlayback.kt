package cloud.betterportal.frame

import android.os.Handler
import android.os.Looper
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.InetAddress
import java.net.Socket
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.SocketFactory

internal object HostnamePlayback {
    @Volatile private var routes: Map<String, String> = emptyMap()
    private val main = Handler(Looper.getMainLooper())

    fun supported(): Boolean = runCatching {
        WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)
    }.getOrDefault(false)

    fun hasOverrides(): Boolean = routes.isNotEmpty()

    fun emptyPolicy(): JSONObject = JSONObject()
        .put("revision", "0".repeat(64)).put("rules", org.json.JSONArray())

    fun clear(server: String) {
        if (!hasOverrides()) return
        routes = emptyMap()
        runCatching { NativeCore.hostnameProxy(emptyPolicy().toString(), server) }
        if (supported()) {
            ProxyController.getInstance().clearProxyOverride(java.util.concurrent.Executor { main.post(it) }) {}
        }
    }

    fun target(hostname: String): String? =
        routes[hostname.trimEnd('.').lowercase(Locale.ROOT)]

    // The session worker waits for the UI-thread WebView callback before rendering
    // a saved layout or a bundle that depends on the new routing policy.
    @android.annotation.SuppressLint("RequiresFeature") // Both required WebView features are checked in supported().
    fun apply(policy: JSONObject, server: String, active: () -> Boolean): JSONObject {
        val revision = policy.optString("revision")
        return try {
            check(supported()) { "WebView does not support hostname routing" }
            val result = JSONObject(NativeCore.hostnameProxy(policy.toString(), server))
            check(!result.has("error")) { result.optString("error") }
            val values = result.getJSONObject("routes")
            val destinations = values.keys().asSequence().associateWith { values.getString(it) }
            val applied = CountDownLatch(1)
            val success = AtomicBoolean(false)
            main.post {
                if (!active()) {
                    applied.countDown()
                    return@post
                }
                val callback = Runnable {
                    if (active()) {
                        routes = destinations
                        success.set(true)
                    }
                    applied.countDown()
                }
                try {
                    val controller = ProxyController.getInstance()
                    val executor = java.util.concurrent.Executor { main.post(it) }
                    if (destinations.isEmpty()) {
                        controller.clearProxyOverride(executor, callback)
                    } else {
                        val builder = ProxyConfig.Builder()
                            .addProxyRule("http://" + result.getString("proxy"))
                            .removeImplicitRules()
                            .setReverseBypassEnabled(true)
                        destinations.keys.forEach { builder.addBypassRule(it) }
                        controller.setProxyOverride(builder.build(), executor, callback)
                    }
                } catch (_: Exception) {
                    applied.countDown()
                }
            }
            check(applied.await(5, TimeUnit.SECONDS) && success.get()) { "WebView did not confirm hostname routing" }
            JSONObject().put("revision", revision).put("state", "applied").put("message", "")
        } catch (error: Exception) {
            JSONObject().put("revision", revision).put("state", "error")
                .put("message", error.message.orEmpty().take(256))
        }
    }

    // Change only name resolution, preserving HTTP Host, TLS SNI and certificate checks.
    // Use a fresh pool per player so a changed policy cannot reuse a stale connection.
    fun streamClient() = okhttp3.OkHttpClient.Builder()
        .proxy(java.net.Proxy.NO_PROXY)
        .dns(object : okhttp3.Dns {
            override fun lookup(hostname: String): List<InetAddress> =
                okhttp3.Dns.SYSTEM.lookup(target(hostname) ?: hostname)
        }).build()

    val cameraSockets: SocketFactory = object : SocketFactory() {
        private val default = SocketFactory.getDefault()
        override fun createSocket(host: String, port: Int): Socket =
            default.createSocket(target(host) ?: host, port)
        override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket =
            default.createSocket(target(host) ?: host, port, local, localPort)
        override fun createSocket(host: InetAddress, port: Int): Socket = default.createSocket(host, port)
        override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket =
            default.createSocket(host, port, local, localPort)
        override fun createSocket(): Socket = default.createSocket()
    }
}
