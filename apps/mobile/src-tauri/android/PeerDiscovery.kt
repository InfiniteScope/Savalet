package site.infinitescope.savalet.alpha

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

private const val SERVICE = "_savalet._tcp"

internal fun matchingService(route: PeerRoute, type: String, name: String): Boolean =
    type.trim('.').equals(SERVICE, ignoreCase = true) &&
        name.equals("sv-" + route.pin.take(16), ignoreCase = true)

internal fun discoveryCandidate(route: PeerRoute, port: Int, addresses: List<InetAddress>): String? {
    if (port !in 1..65535) return null
    for (ip in addresses) {
        if (ip !is Inet4Address || ip.isLoopbackAddress) continue
        val origin = "https://" + ip.hostAddress + ":" + port
        if (origin !in route.origins && runCatching { route.refreshOrigins(listOf(origin)) }.isSuccess)
            return origin
    }
    return null
}

// A short, on-demand, DNS-SD browse for an already paired host. Service
// metadata never carries a bearer, a relay, a replacement pin or any other
// authority. Only one new private address may enter the same TLS election.
internal fun interface PeerDiscovery {
    fun resolve(route: PeerRoute, path: Attempt): String?

    companion object {
        fun forDevice(context: Context): PeerDiscovery? {
            val manager = try { context.getSystemService(NsdManager::class.java) }
                          catch (_: RuntimeException) { null } ?: return null
            return PeerDiscovery { route, path -> browse(manager, route, path) }
        }
    }
}

@Suppress("DEPRECATION") // Android 8–13 have only resolveService and getHost.
private fun browse(manager: NsdManager, route: PeerRoute, path: Attempt): String? {
    val done = CountDownLatch(1)
    val resolving = AtomicBoolean()
    val stopped = AtomicBoolean()
    var origin: String? = null
    val lookup = object : NsdManager.ResolveListener {
        override fun onResolveFailed(info: NsdServiceInfo, code: Int) { done.countDown() }
        override fun onServiceResolved(info: NsdServiceInfo) {
            try {
                if (!stopped.get() && matchingService(route, info.serviceType.orEmpty(), info.serviceName.orEmpty())) {
                    val ips = if (Build.VERSION.SDK_INT >= 34) info.hostAddresses else listOfNotNull(info.host)
                    origin = discoveryCandidate(route, info.port, ips)
                }
            } finally { done.countDown() }
        }
    }
    val listener = object : NsdManager.DiscoveryListener {
        override fun onServiceFound(info: NsdServiceInfo) {
            if (stopped.get() || !matchingService(route, info.serviceType.orEmpty(), info.serviceName.orEmpty())
                || !resolving.compareAndSet(false, true)) return
            try { manager.resolveService(info, lookup) }
            catch (_: RuntimeException) { done.countDown() }
        }
        override fun onServiceLost(info: NsdServiceInfo) {}
        override fun onDiscoveryStarted(type: String) {}
        override fun onDiscoveryStopped(type: String) { done.countDown() }
        override fun onStartDiscoveryFailed(type: String, code: Int) { done.countDown() }
        override fun onStopDiscoveryFailed(type: String, code: Int) { done.countDown() }
    }
    path.arm { stopped.set(true); done.countDown() }
    try {
        manager.discoverServices(SERVICE, NsdManager.PROTOCOL_DNS_SD, listener)
        return if (done.await(1200, TimeUnit.MILLISECONDS) && !stopped.get()) origin else null
    } catch (_: RuntimeException) {
        // Local network permission denied or unavailable. Keep other routes.
        throw IOException("Local discovery unavailable")
    } finally {
        stopped.set(true)
        try { manager.stopServiceDiscovery(listener) } catch (_: RuntimeException) { }
        if (Build.VERSION.SDK_INT >= 34 && resolving.get()) {
            try { manager.stopServiceResolution(lookup) } catch (_: RuntimeException) { }
        }
    }
}
