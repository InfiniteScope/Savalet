package site.infinitescope.savalet.alpha

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.Assert.assertThrows
import java.io.IOException
import java.net.InetAddress
import javax.net.ssl.SSLPeerUnverifiedException

class PeerInvitationTest {
    private val suffix = "|" + "aB".repeat(32) + "|" + "Aa02_-".repeat(4)

    @Test fun readsQrWithoutNetwork() {
        val invitation = "https://192.168.100.128:2912$suffix"
        val image = QRCodeWriter().encode(invitation, BarcodeFormat.QR_CODE, 380, 380)
        val pixels = IntArray(image.width * image.height) { index ->
            if (image[index % image.width, index / image.width]) 0 else 0xffffff
        }
        val source = RGBLuminanceSource(image.width, image.height, pixels)
        val decoded = QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source)))
        assertEquals(invitation, decoded.text)
        assertTrue(validInvitation(decoded.text))
    }

    @Test fun acceptsOnlySupportedPrivateOrigins() {
        for (host in listOf("127.0.0.1:2912", "192.168.1.22", "10.0.0.1:65535", "172.31.0.1", "100.64.1.1")) {
            assertTrue(validInvitation("https://$host$suffix"))
        }
        for (address in listOf("http://10.0.0.1", "https://10.0.0.1/", "https://192.168.0.4?x=1",
            "https://10.0.0.1@192.168.1.1", "https://example.org", "https://172.32.1.1",
            "https://100.128.1.1", "https://127.0.0.2", "https://10.0.0.1:0", "https://10.0.0.1:65536",
            "https://192.168.000.1", "https://[::1]", "https://%", "javascript:void(0)")) {
            assertFalse(address, validInvitation(address + suffix))
        }
    }

    @Test fun rejectsPartialAndUnrelatedCodes() {
        val good = "https://10.0.0.1$suffix"
        for (bad in listOf("", "https://10.0.0.1", good.dropLast(1), good + "|", good + "a",
            good + "\n", good.replace("aB", "zB"), good.replace("_", "."), "x".repeat(4096))) {
            assertFalse(validInvitation(bad))
        }
    }

    @Test fun readsBoundedV3InvitationsAndRejectsAmbiguousEndpoints() {
        val addresses = (1..4).joinToString(",") { "https://192.168.1.$it:443" }
        val key = "sv3|" + addresses + suffix + "|"
        val room = "x".repeat(24)
        for (invite in listOf(key, key + room, key + room + "|My-Link.example.org")) {
            assertTrue(validInvitation(invite))
        }
        for (invalid in listOf(key.dropLast(1), key.replace(":443", ""), key + "short",
            key + "|my.example.org", key + room + "|", key + room + "|my.example.org|",
            key.replace(addresses, "$addresses,https://10.1.1.1:443"),
            key.replace(addresses, "https://10.1.1.1:1,https://10.1.1.1:1"))) {
            assertFalse(validInvitation(invalid))
        }
        for (host in listOf("https://example.org", "host:443", "example.org:443", "localhost",
            "bad.localhost", "127.0.0.1", "example.org/bad", ".abc", "-a.com", "a-.com",
            "a..com", "relay.12", "a.com.", "hello＠other.example", "a".repeat(64) + ".org")) {
            assertFalse(validInvitation(key + room + "|" + host))
        }
        for (ip in listOf("127.0.0.1", "192.168.1.1", "169.254.169.254", "100.64.1.1", "::1", "fd12::1")) {
            assertFalse(publicRelayAddress(InetAddress.getByName(ip)))
        }
    }

    private val route = PeerRoute(listOf("https://10.1.1.1:81", "https://10.1.1.2:82"),
        "f".repeat(64), "x".repeat(24))

    @Test fun reachesTheSecondAddressThenRelayOnlyWhenNeeded() {
        val seen = mutableListOf<String>()
        val connected = tryRoutes(route) { path, _ ->
            seen.add(path.origin)
            if (path.origin == route.origins.first()) throw IOException()
            path
        }
        assertFalse(connected.relay)
        assertEquals(route.origins, seen)
        assertTrue(tryRoutes(route) { it, _ -> if (!it.relay) throw SSLPeerUnverifiedException("unrelated host"); it.relay })
        assertEquals("wss://savalet.infinitescope.site/mobile-link/v1/phone/" + route.relayId, route.relayUrl)
        assertThrows(RelayUnavailable::class.java) { tryRoutes(route) { _, _ -> throw IOException() } }
    }

    @Test fun neverReplaysARequestAfterVerificationOrAnUncertainWrite() {
        var calls = 0
        assertThrows(DeliveryUnknown::class.java) {
            tryRoutes(route) { path, _ ->
                calls++
                path.verify(); path.beforeSend {}
                throw IOException("response lost")
            }
        }
        assertEquals(1, calls)
        assertThrows(IOException::class.java) {
            tryRoutes(route) { path, _ ->
                calls++
                path.verify()
                throw IOException("closed")
            }
        }
        assertEquals(2, calls)
        assertEquals(403, tryRoutes(route) { _, _ -> calls++; 403 })
        assertEquals(3, calls)
    }

    @Test fun recentPathsAreScopedAndRepeatedReadsCannotPostponeDirectDiscovery() {
        var clock = 0L
        val hint = RouteHint { clock }
        val direct = Attempt(route.origins[1], false)
        hint.remember("phone", route, direct)
        fun first(owner: String = "phone", peer: PeerRoute = route) = tryRoutes(peer, owner, hint) { it, _ -> it }
        assertEquals(route.origins[1], first().origin)
        assertEquals(route.origins[0], first("new phone").origin)
        assertEquals(route.origins[0], first(peer = route.copy(pin = "0".repeat(64))).origin)
        assertEquals(route.origins[0], first(peer = route.copy(relayId = "y".repeat(24))).origin)
        clock = 29_000_000_000L
        hint.remember("phone", route, direct)
        assertEquals(route.origins[1], first().origin)
        clock = 30_000_000_000L
        hint.remember("phone", route, direct)
        assertEquals(route.origins[0], first().origin)
        hint.remember("phone", route, direct)
        hint.forget("phone")
        assertEquals(route.origins[0], first().origin)
    }

    @Test fun cellularPagesSkipDeadLanProbesAndFallBackOnlyBeforeHandshake() {
        val hint = RouteHint()
        val multi = route.copy(origins = (1..4).map { "https://192.168.1.$it:8787" })
        var calls = 0
        fun read() = tryRoutes(multi, "phone", hint) { it, _ ->
            calls++
            if (!it.relay) throw IOException("No LAN")
            hint.remember("phone", multi, it)
        }
        read()
        assertEquals(5, calls)
        read()
        assertEquals(6, calls)
        assertThrows(DeliveryUnknown::class.java) {
            tryRoutes(multi, "phone", hint) { path, _ ->
                calls++
                assertTrue(path.relay)
                path.verify(); path.beforeSend {}
                throw IOException("response lost")
            }
        }
        assertEquals(7, calls)
        val fallback = tryRoutes(multi, "phone", hint) { it, _ ->
            calls++
            if (it.relay) throw IOException("No relay")
            it.origin
        }
        assertEquals(multi.origins.first(), fallback)
        assertEquals(9, calls)
    }
}
