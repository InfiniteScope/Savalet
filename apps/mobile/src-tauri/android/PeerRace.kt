package site.infinitescope.savalet.alpha

import java.io.IOException
import java.security.cert.CertificateException
import java.util.concurrent.Callable
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

// A route is only a candidate until the TLS stack has checked the leaf
// against the device pin. All candidates of a post share one election.
internal class Attempt(
    initial: String,
    val relay: Boolean,
    private val election: AtomicReference<Attempt?> = AtomicReference(),
) {
    var origin = initial
        private set
    private val cancelled = AtomicBoolean()
    private val sending = AtomicBoolean()
    @Volatile private var stop: (() -> Unit)? = null
    val sent get() = sending.get()
    val verified get() = election.get() === this

    fun arm(cleanup: () -> Unit) {
        stop = cleanup
        if (cancelled.get() || election.get()?.let { it !== this } == true) {
            cleanup()
            throw IOException("Superseded path")
        }
    }

    fun cancel() {
        if (cancelled.compareAndSet(false, true)) stop?.invoke()
    }

    fun moved(address: String) {
        check(origin.isEmpty() && !relay)
        origin = address
    }

    fun verify() {
        if (!cancelled.get()) election.compareAndSet(null, this)
    }

    fun beforeSend(closeAlternatives: () -> Unit) {
        if (cancelled.get() || !verified || !sending.compareAndSet(false, true))
            throw IOException("No automatic retry")
        closeAlternatives()
    }
}

// The bridge admits at most four in-flight operations. Workers are created
// on demand, retired after idle time and never wake up to probe a network.
private val workers by lazy {
    ThreadPoolExecutor(12, 12, 12, TimeUnit.SECONDS, LinkedBlockingQueue()) { task ->
        Thread(task, "Peer connect").apply { isDaemon = true }
    }.apply { allowCoreThreadTimeOut(true) }
}

private class Finished<T>(val path: Attempt, val result: Result<T>)

// Start on the most recent verified path. A quick rejection advances
// immediately; a silent network only delays the next start by a short
// head start. After verification wait for the one winner, even for 4xx,
// cancellation or an ambiguous delivery. No second post can be issued.
internal fun <T> tryRoutes(
    route: PeerRoute,
    owner: String = "",
    hint: RouteHint? = null,
    stream: PeerStream? = null,
    discovery: PeerDiscovery? = null,
    attempt: (Attempt, () -> Unit) -> T,
): T {
    val selected = AtomicReference<Attempt?>()
    val paths = route.origins
        .filterNot { route.relayId.isNotEmpty() && localHost(it) == "127.0.0.1" }
        .map { Attempt(it, false, selected) }.toMutableList()
    val preferred = hint?.preferred(owner, route)
    if (preferred != null && !preferred.relay) {
        val index = paths.indexOfFirst { it.origin == preferred.origin }
        if (index >= 0) paths.add(0, paths.removeAt(index))
        else if (discovery != null) paths.add(0, Attempt(preferred.origin, false, selected))
    }
    if (discovery != null) paths.add(Attempt("", false, selected))
    if (route.relayId.isNotEmpty()) {
        val relay = Attempt(route.origins.first(), true, selected)
        paths.add(if (preferred?.relay == true || paths.firstOrNull()?.origin.isNullOrEmpty()) 0 else paths.size, relay)
    }

    fun run(path: Attempt): T {
        stream?.checkpoint()
        if (selected.get() != null) throw IOException("Path selected")
        if (path.origin.isEmpty()) {
            val found = discovery?.resolve(route, path) ?: throw IOException("No local update")
            route.refreshOrigins(listOf(found))
            if (paths.any { it !== path && !it.relay && it.origin == found }) throw IOException("Already tried")
            path.moved(found)
        }
        stream?.checkpoint()
        return attempt(path) {
            for (other in paths) if (other !== path) other.cancel()
        }
    }

    var mismatch = false
    fun failed(path: Attempt, error: Throwable) {
        stream?.checkpoint()
        if (error !is IOException) throw error
        if (path.sent) throw DeliveryUnknown()
        if (path.verified) throw error
        if (certificateFailure(error)) mismatch = true
    }

    stream?.stopTransport = { paths.forEach(Attempt::cancel) }
    try {
        stream?.checkpoint()
        if (paths.size == 1) {
            val path = paths.single()
            try { return run(path) } catch (error: IOException) { failed(path, error) }
        } else {
            val finished = ExecutorCompletionService<Finished<T>>(workers)
            var active = 0
            var next = 0
            while (active > 0 || next < paths.size) {
                stream?.checkpoint()
                val pending = paths.getOrNull(next)
                val done = when {
                    active == 0 -> null
                    selected.get() != null || pending == null -> finished.take()
                    else -> {
                        val delay = when {
                            paths.first().relay -> 550L
                            pending.relay -> 260L
                            pending.origin.isEmpty() -> 180L
                            else -> 120L
                        }
                        finished.poll(delay, TimeUnit.MILLISECONDS)
                    }
                }
                if (done == null) {
                    if (selected.get() != null) continue
                    val path = paths[next++]
                    active++
                    finished.submit(Callable { Finished(path, runCatching { run(path) }) })
                    continue
                }
                active--
                val result = done.get()
                if (result.result.isSuccess) return result.result.getOrThrow()
                failed(result.path, result.result.exceptionOrNull()!!)
            }
        }
    } finally {
        stream?.stopTransport = null
        paths.forEach(Attempt::cancel)
    }
    if (mismatch) throw CertificateException("No matching certificate")
    if (route.relayId.isNotEmpty()) throw RelayUnavailable()
    throw IOException("No route")
}
