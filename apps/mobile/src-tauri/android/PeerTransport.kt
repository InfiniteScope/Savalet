package site.infinitescope.savalet.alpha

import java.io.IOException
import java.net.Proxy
import java.security.cert.CertificateException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.Handshake
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink

private const val MAX_BYTES = 1048576
internal class DeliveryUnknown : IOException()
internal class RelayUnavailable : IOException()
internal class PeerReply(val status: Int, val text: String, val transport: String)

internal class Attempt(val origin: String, val relay: Boolean) {
    val verified = AtomicBoolean()
    val sent = AtomicBoolean()
}

// Only a failed connection/handshake permits the next route. A server response,
// including any 4xx/5xx status, is final. Never replay an ambiguous write.
internal fun <T> tryRoutes(route: PeerRoute, attempt: (Attempt) -> T): T {
    val paths = route.origins
        .filterNot { route.relayId.isNotEmpty() && localHost(it) == "127.0.0.1" }
        .map { Attempt(it, false) }.toMutableList()
    if (route.relayId.isNotEmpty()) paths.add(Attempt(route.origins.first(), true))
    var mismatch = false
    for (path in paths) {
        try {
            return attempt(path)
        } catch (error: IOException) {
            if (path.sent.get()) throw DeliveryUnknown()
            if (path.verified.get()) throw error
            if (certificateFailure(error)) mismatch = true
        }
    }
    if (mismatch) throw CertificateException("No matching certificate")
    if (route.relayId.isNotEmpty()) throw RelayUnavailable()
    throw IOException("No route")
}

private val client by lazy {
    OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .retryOnConnectionFailure(false)
        .followRedirects(false)
        .followSslRedirects(false)
        .protocols(listOf(Protocol.HTTP_1_1))
        .build()
}
private val deadlines by lazy {
    ScheduledThreadPoolExecutor(1) { task -> Thread(task, "Peer deadline").apply { isDaemon = true } }
        .apply { removeOnCancelPolicy = true }
}

internal fun post(route: PeerRoute, action: String, token: String?, bytes: ByteArray): PeerReply {
    require(bytes.size <= MAX_BYTES && action in setOf("pair", "confirm", "sync", "revoke", "chat"))
    require((action == "pair") == (token == null))
    val seconds = when (action) {
        "pair" -> 60L
        "chat" -> 105L
        else -> 15L
    }
    val payload = object : RequestBody() {
        override fun isOneShot() = true
        override fun contentType() = null
        override fun contentLength() = bytes.size.toLong()
        override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
    }
    return tryRoutes(route) { path ->
        val trust = peerTrust(route.pin, localHost(path.origin))
        val request = Request.Builder().url(path.origin + "/api/mobile/" + action)
            .header("Connection", "close")
            .header("Content-Type", "application/json")
            .header("Accept-Encoding", "identity")
            .apply { if (token != null) header("Authorization", "Bearer $token") }
            .post(payload)
            .build()
        val timeoutMs = when {
            path.relay -> 8000L
            route.origins.size == 1 && route.relayId.isEmpty() -> 8000L
            else -> 1800L
        }
        val relay = if (path.relay) PeerRelay() else null
        relay.use {
            relay?.connect(route)
            val connection = client.newBuilder()
                .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                .readTimeout(seconds, TimeUnit.SECONDS)
                .callTimeout(seconds + 10, TimeUnit.SECONDS)
                .sslSocketFactory(peerFactory(trust), trust)
                .apply { if (relay != null) socketFactory(relay.sockets) }
                .eventListener(object : EventListener() {
                    override fun secureConnectEnd(call: Call, handshake: Handshake?) {
                        if (handshake != null) path.verified.set(true)
                    }
                })
                .addNetworkInterceptor { chain ->
                    if (!path.sent.compareAndSet(false, true)) throw IOException("No automatic retry")
                    chain.proceed(chain.request())
                }
                .build().newCall(request)
            val timer = deadlines.schedule({
                if (!path.verified.get() && !path.sent.get()) connection.cancel()
            }, timeoutMs, TimeUnit.MILLISECONDS)
            try {
                connection.execute().use { response ->
                    val source = response.body.source()
                    if (source.request(MAX_BYTES + 1L)) throw IOException("Response too large")
                    PeerReply(response.code, source.readUtf8(), if (path.relay) "relay" else "direct")
                }
            } finally {
                timer.cancel(false)
            }
        }
    }
}
