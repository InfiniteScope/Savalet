package site.infinitescope.savalet.alpha

import java.io.IOException
import java.net.InetAddress
import java.security.cert.CertificateException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLPeerUnverifiedException
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PeerRaceTest {
    private val old = "https://192.168.1.5:3610"
    private val moved = "https://10.0.0.15:9612"
    private val route = PeerRoute(listOf(old, "https://192.168.1.8:3610"), "ab".repeat(32))

    @Test fun verificationRequiresAnExactSanAndOnlyFixedIdentitiesCanMove() {
        assertTrue(peerNames(listOf(listOf(7, "10.0.0.15")), "10.0.0.15"))
        assertTrue(peerNames(listOf(listOf(2, "peer.savalet.invalid")), "10.0.0.15"))
        for (invalid in listOf(listOf(2, "*.savalet.invalid"), listOf(2, "peer.savalet.invalid.net"),
            listOf(2, "10.0.0.15"), listOf(7, "192.168.1.5"), listOf(7, "peer.savalet.invalid"))) {
            assertFalse(peerNames(listOf(invalid), "10.0.0.15"))
        }
        assertFalse(peerNames(null, "10.0.0.15"))
    }

    @Test fun onlyValidatedPrivateAddressesMayBeUsedForRenewal() {
        val tagged = route.copy(relayId = "a".repeat(24), relayHost = "example.org")
        val updated = tagged.refreshOrigins(listOf(moved))
        assertEquals(tagged.copy(origins = listOf(moved)), updated)
        for (bad in listOf("https://example.org", "https://1.1.1.1:443", "https://127.0.0.1:3900",
            "https://10.1.1.1", "http://10.1.1.1:443", "https://10.1.1.1:443/")) {
            assertThrows(IllegalArgumentException::class.java) { tagged.refreshOrigins(listOf(bad)) }
        }
        assertThrows(IllegalArgumentException::class.java) { tagged.refreshOrigins(listOf(moved, moved)) }
        assertTrue(matchingService(route, "_savalet._tcp.", "sv-" + route.pin.take(16)))
        assertTrue(matchingService(route, "._savalet._tcp.", "sv-" + route.pin.take(16)))
        assertFalse(matchingService(route, "_web._tcp.", "sv-" + route.pin.take(16)))
        assertFalse(matchingService(route, "_savalet._tcp.", "sv-" + "aa".repeat(8)))
        val invalid = listOf("::1", "127.0.0.1", "0.0.0.0", "1.1.1.1", "fe80::1").map(InetAddress::getByName)
        assertNull(discoveryCandidate(route, 9612, invalid))
        assertEquals(moved, discoveryCandidate(route, 9612, invalid + InetAddress.getByName("10.0.0.15")))
    }

    @Test fun stalledLanDoesNotHoldUpRelayAndLosersNeverSubmit() {
        val network = route.copy(relayId = "x".repeat(24))
        val stopped = CountDownLatch(2)
        val calls = AtomicInteger()
        val result = tryRoutes(network) { path, cancelOthers ->
            if (!path.relay) {
                val stop = CountDownLatch(1)
                path.arm { stop.countDown() }
                assertTrue(stop.await(3, TimeUnit.SECONDS))
                stopped.countDown()
            }
            path.verify()
            path.beforeSend(cancelOthers)
            calls.incrementAndGet()
            path.relay
        }
        assertTrue(result)
        assertTrue(stopped.await(3, TimeUnit.SECONDS))
        assertEquals(1, calls.get())
    }

    @Test fun concurrentHandshakesNeverReleaseTwoRequestsEvenOnFailure() {
        val ready = CyclicBarrier(2)
        val writes = AtomicInteger()
        assertThrows(DeliveryUnknown::class.java) {
            tryRoutes(route) { path, cancelOthers ->
                ready.await(3, TimeUnit.SECONDS)
                path.verify()
                path.beforeSend(cancelOthers)
                writes.incrementAndGet()
                throw IOException("unknown response")
            }
        }
        assertEquals(1, writes.get())
    }

    @Test fun knownAddressDoesNotBrowseAndAFailedProbeDoesNotSendCredentials() {
        val once = route.copy(origins = listOf(old))
        val queries = AtomicInteger()
        val browser = PeerDiscovery { _, _ -> queries.incrementAndGet(); moved }
        val hint = RouteHint()
        fun request(accepted: String): String = tryRoutes(once, "owner", hint, discovery = browser) { path, stop ->
            if (path.origin != accepted) throw SSLPeerUnverifiedException("old ip belongs to someone else")
            path.verify()
            path.beforeSend(stop)
            hint.remember("owner", once, path)
            path.origin
        }
        assertEquals(old, request(old))
        assertEquals(0, queries.get())
        assertEquals(moved, request(moved))
        assertEquals(moved, request(moved))
        assertEquals(1, queries.get())
        assertThrows(CertificateException::class.java) { request("unrelated") }
        assertEquals(2, queries.get())
        hint.forget("owner")
        assertEquals(old, request(old))
        assertEquals(2, queries.get())
    }

    @Test fun cancelStopsAllHandshakesAndCannotTriggerAnotherPath() {
        val stream = PeerStream("owner", "id") { _, _ -> }
        val ready = CountDownLatch(2)
        val closed = CountDownLatch(2)
        val failure = AtomicReference<Throwable>()
        val job = thread(isDaemon = true) {
            try {
                tryRoutes(route, stream = stream) { path, stop ->
                    val stopNow = CountDownLatch(1)
                    path.arm { stopNow.countDown() }
                    ready.countDown()
                    assertTrue(stopNow.await(3, TimeUnit.SECONDS))
                    closed.countDown()
                    path.verify()
                    path.beforeSend(stop)
                    throw AssertionError("Sent a cancelled request")
                }
            } catch (error: Throwable) { failure.set(error) }
        }
        assertTrue(ready.await(3, TimeUnit.SECONDS))
        stream.cancel()
        assertTrue(closed.await(3, TimeUnit.SECONDS))
        job.join(3000)
        assertFalse(job.isAlive)
        assertTrue(failure.get() is StreamCancelled)
    }

    @Test fun relayOnlyInviteCannotReachLoopback() {
        val network = route.copy(origins = listOf("https://127.0.0.1:443"), relayId = "x".repeat(24))
        assertTrue(tryRoutes(network) { path, _ -> path.relay })
    }
}
