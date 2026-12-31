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

internal const val MAX_BYTES = 1048576
internal class DeliveryUnknown : IOException()
internal class RelayUnavailable : IOException()
internal class PeerReply(val status: Int, val text: String, val transport: String)

internal class Attempt(val origin: String, val relay: Boolean) {
    val verified = AtomicBoolean()
    val sent = AtomicBoolean()
}

// Remember only one proven path, scoped to a local vault handle and the full
// pinned route. Never keep a bearer or reuse a socket. A fixed (not sliding)
// window lets a phone returning to Wi-Fi rediscover a direct path during use.
internal class RouteHint(private val now: () -> Long = System::nanoTime) {
    private class Entry(val owner: String, val route: PeerRoute, val origin: String,
                        val relay: Boolean, val start: Long) {
        fun fresh(time: Long) = time - start in 0 until TimeUnit.SECONDS.toNanos(30)
        fun matches(path: Attempt) = origin == path.origin && relay == path.relay
    }
    private var last: Entry? = null

    @Synchronized fun prioritize(owner: String, route: PeerRoute, paths: MutableList<Attempt>) {
        val hint = last ?: return
        if (!hint.fresh(now())) { last = null; return }
        if (hint.owner != owner || hint.route != route) return
        val index = paths.indexOfFirst(hint::matches)
        if (index > 0) paths.add(0, paths.removeAt(index))
    }

    @Synchronized fun remember(owner: String, route: PeerRoute, path: Attempt) {
        val previous = last
        // A long request that finished after expiry must not extend the hint.
        if (previous != null && previous.owner == owner && previous.route == route &&
            previous.matches(path)) return
        last = Entry(owner, route, path.origin, path.relay, now())
    }

    @Synchronized fun forget(owner: String) {
        if (last?.owner == owner) last = null
    }
}

internal val phonePath = RouteHint()

// Only a failed connection/handshake permits the next route. A server response,
// including any 4xx/5xx status, is final. Never replay an ambiguous write.
internal fun <T> tryRoutes(route: PeerRoute, owner: String = "", hint: RouteHint? = null, attempt: (Attempt) -> T): T {
    val paths = route.origins
        .filterNot { route.relayId.isNotEmpty() && localHost(it) == "127.0.0.1" }
        .map { Attempt(it, false) }.toMutableList()
    if (route.relayId.isNotEmpty()) paths.add(Attempt(route.origins.first(), true))
    hint?.prioritize(owner, route, paths)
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

internal fun post(route: PeerRoute, owner: String, action: String, token: String?, bytes: ByteArray, stream: PeerStream? = null): PeerReply {
    require(bytes.size <= MAX_BYTES && action in setOf("pair", "confirm", "sync", "revoke", "chat", "chat-stream", "knowledge", "profile", "digest", "transfer"))
    require((action == "chat-stream") == (stream != null))
    require((action == "pair") == (token == null))
    val seconds = when (action) {
        "pair" -> 60L
        "chat", "chat-stream" -> 105L
        "knowledge" -> 30L
        else -> 15L
    }
    val payload = object : RequestBody() {
        override fun isOneShot() = true
        override fun contentType() = null
        override fun contentLength() = bytes.size.toLong()
        override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
    }
    return tryRoutes(route, owner, phonePath) { path ->
        stream?.checkpoint()
        val trust = peerTrust(route.pin, localHost(path.origin))
        val request = Request.Builder().url(path.origin + "/api/mobile/" + action)
            .header("Connection", "close")
            .header("Content-Type", "application/json")
            .header("Accept", if (stream == null) "application/json" else "application/x-ndjson")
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
            stream?.relay = relay
            stream?.checkpoint()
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
                    if (stream?.cancelled?.get() == true) throw IOException("Cancelled")
                    if (!path.sent.compareAndSet(false, true)) throw IOException("No automatic retry")
                    chain.proceed(chain.request())
                }
                .build().newCall(request)
            stream?.call = connection
            stream?.checkpoint()
            val timer = deadlines.schedule({
                if (!path.verified.get() && !path.sent.get()) connection.cancel()
            }, timeoutMs, TimeUnit.MILLISECONDS)
            try {
                connection.execute().use { response ->
                    val source = response.body.source()
                    val text = if (response.code == 200 && stream != null) {
                        stream.receive(source)
                    } else {
                        if (source.request(MAX_BYTES + 1L)) throw IOException("Response too large")
                        source.readUtf8()
                    }
                    if (response.isSuccessful && path.verified.get()) phonePath.remember(owner, route, path)
                    PeerReply(response.code, text, if (path.relay) "relay" else "direct")
                }
            } finally {
                timer.cancel(false)
            }
        }
    }
}
