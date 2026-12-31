package site.infinitescope.savalet.alpha

import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketAddress
import java.net.UnknownHostException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.net.SocketFactory
import kotlin.concurrent.thread
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

// Resolve exactly once through OkHttp's DNS hook. A public-looking name must
// not turn a copied invitation into a request to localhost or the private LAN.
internal fun publicRelayAddress(address: InetAddress): Boolean {
    if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
        address.isSiteLocalAddress || address.isMulticastAddress) return false
    val bytes = address.address
    val a = bytes[0].toInt() and 255
    val b = bytes[1].toInt() and 255
    if (bytes.size == 16) return a in 32..63 // global unicast 2000::/3
    return a in 1..223 && !(a == 100 && b in 64..127) && !(a == 198 && b in 18..19)
}

private const val LIMIT = 3 * 1024 * 1024
private val relayClient by lazy {
    OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .dns(object : Dns {
            override fun lookup(hostname: String): List<InetAddress> =
                Dns.SYSTEM.lookup(hostname).filter(::publicRelayAddress)
                    .ifEmpty { throw UnknownHostException("No public relay address") }
        })
        .retryOnConnectionFailure(false)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(6, TimeUnit.SECONDS)
        .build()
}

// One tunnel per request. The outer WSS stream transports only encrypted TLS
// records. The same HTTPS code, certificate pin and IP SAN checks run inside.
internal class PeerRelay : WebSocketListener(), Closeable {
    private val ready = CountDownLatch(1)
    private val running = AtomicBoolean()
    private val closed = AtomicBoolean()
    private val bytes = AtomicInteger()
    @Volatile private var bridge: Socket? = null
    @Volatile private var ws: WebSocket? = null

    fun connect(route: PeerRoute) {
        val request = Request.Builder().url(requireNotNull(route.relayUrl)).build()
        if (closed.get()) throw IOException("Cancelled")
        ws = relayClient.newWebSocket(request, this)
        if (closed.get()) ws?.cancel()
        if (!ready.await(10, TimeUnit.SECONDS) || !running.get()) throw IOException("Relay unavailable")
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
        if (closed.get() || text != "ready" || !running.compareAndSet(false, true)) return close()
        ready.countDown()
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        val channel = bridge
        if (channel == null || !running.get() || bytes.size !in 1..65536 ||
            this.bytes.addAndGet(bytes.size) > LIMIT) return close()
        try {
            bytes.write(channel.getOutputStream())
        } catch (_: IOException) { close() }
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = close()
    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        // Let the TLS reader drain bytes already forwarded before seeing EOF.
        webSocket.close(1000, null)
        close()
    }

    override fun close() {
        closed.set(true)
        running.set(false)
        ready.countDown()
        try { bridge?.close() } catch (_: IOException) { /* already closed */ }
        ws?.cancel()
    }

    // Android TLS expects a real TCP socket. Create the pair only on loopback,
    // verify *both* endpoints and release the listener before forwarding bytes.
    // No credentials or HTTP payloads ever traverse this pair in cleartext.
    val sockets = object : SocketFactory() {
        override fun createSocket(): Socket = object : Socket(Proxy.NO_PROXY) {
            override fun connect(endpoint: SocketAddress?, timeout: Int) {
                if (!running.get() || bridge != null) throw IOException("Relay closed")
                val other = ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { listener ->
                    listener.soTimeout = 1500
                    super.connect(listener.localSocketAddress, 1500)
                    listener.accept()
                }
                bridge = other
                if (!running.get() || other.remoteSocketAddress != localSocketAddress ||
                    other.localSocketAddress != remoteSocketAddress) {
                    other.close()
                    throw IOException("Unverified relay socket")
                }
                thread(isDaemon = true, name = "Savalet encrypted relay") {
                    try {
                        val input = other.getInputStream()
                        val buffer = ByteArray(16384)
                        while (running.get()) {
                            val n = input.read(buffer)
                            if (n < 0 || bytes.addAndGet(n) > LIMIT ||
                                ws?.send(buffer.toByteString(0, n)) != true) break
                        }
                    } catch (_: IOException) {
                        // The request may have been cancelled or timed out.
                    } finally { this@PeerRelay.close() }
                }
            }
        }
        override fun createSocket(host: String, port: Int): Socket = throw IOException()
        override fun createSocket(host: InetAddress, port: Int): Socket = throw IOException()
        override fun createSocket(host: String, port: Int, local: InetAddress, bind: Int): Socket = throw IOException()
        override fun createSocket(host: InetAddress, port: Int, local: InetAddress, bind: Int): Socket = throw IOException()
    }
}
