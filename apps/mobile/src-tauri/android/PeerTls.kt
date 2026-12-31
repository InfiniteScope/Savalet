package site.infinitescope.savalet.alpha

import java.net.URI
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.X509TrustManager

internal val invitationCode = Regex("[A-Za-z0-9_-]{24}")
private val certificatePin = Regex("[A-Fa-f0-9]{64}")
internal const val DEFAULT_RELAY = "savalet.infinitescope.site"
private val dnsLabel = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")

internal fun relayDomain(input: String): String {
    require(input.length in 3..253 && input.all { it.code < 128 })
    val value = input.lowercase()
    val labels = value.split('.')
    require(labels.size > 1 && labels.all { dnsLabel.matches(it) })
    require(labels.last().first() in 'a'..'z' && labels.last() != "localhost")
    return value
}

internal data class PeerRoute(
    val origins: List<String>,
    val pin: String,
    val relayId: String = "",
    val relayHost: String = "",
    val legacy: Boolean = false,
) {
    init {
        require(certificatePin.matches(pin))
        require(origins.size in 1..4 && origins.distinct().size == origins.size)
        if (legacy) require(origins.size == 1 && relayId.isEmpty())
        for (origin in origins) {
            localHost(origin)
            if (!legacy) require(URI(origin).port in 1..65535)
        }
        if (relayId.isEmpty()) require(relayHost.isEmpty()) else {
            require(invitationCode.matches(relayId))
            if (relayHost.isNotEmpty()) relayDomain(relayHost)
        }
    }

    val relayUrl: String? get() = if (relayId.isEmpty()) null else
        "wss://" + relayDomain(relayHost.ifEmpty { DEFAULT_RELAY }) + "/mobile-link/v1/phone/" + relayId

    // Only the authenticated host can update these. The device identity and
    // user-approved relay room are never read from the new address list.
    fun refreshOrigins(newOrigins: List<String>): PeerRoute {
        require(!legacy && newOrigins.size in 1..4)
        require(newOrigins.none { localHost(it) == "127.0.0.1" })
        return copy(origins = newOrigins.toList())
    }
}

// The scanner must not launch a link or return arbitrary QR contents to the WebView.
internal fun validInvitation(text: String): Boolean {
    if (text.length > 512) return false
    val parts = text.split('|', limit = 7)
    return try {
        if (parts.size == 3) {
            PeerRoute(listOf(parts[0]), parts[1], legacy = true)
            invitationCode.matches(parts[2])
        } else {
            if (parts.size !in 5..6 || parts[0] != "sv3" || (parts.size == 6 && parts[5].isEmpty())) return false
            PeerRoute(parts[1].split(',', limit = 5), parts[2], parts[4], parts.getOrElse(5) { "" })
            invitationCode.matches(parts[3])
        }
    } catch (_: Exception) { false }
}

internal fun certificateFailure(error: Throwable): Boolean =
    generateSequence(error) { it.cause }.take(12)
        .any { it is CertificateException || it is SSLPeerUnverifiedException }

internal fun localHost(origin: String): String {
    val uri = URI(origin)
    val host = requireNotNull(uri.host)
    require(uri.scheme == "https" && uri.userInfo == null && uri.path.isEmpty() &&
        uri.fragment == null && uri.query == null && (uri.port == -1 || uri.port in 1..65535))
    require(origin == "https://" + host + (if (uri.port == -1) "" else ":" + uri.port))
    val octets = host.split('.').map {
        val n = it.toIntOrNull()
        require(n != null && n in 0..255 && n.toString() == it)
        n
    }
    require(octets.size == 4 && (host == "127.0.0.1" || octets[0] == 10 ||
        octets[0] == 192 && octets[1] == 168 || octets[0] == 172 && octets[1] in 16..31 ||
        octets[0] == 100 && octets[1] in 64..127))
    return host
}

// Persistent peers include a single, reserved identity SAN. A new DHCP
// address may use that identity, never an arbitrary name or wildcard. Older
// certificates still require the exact IPv4 SAN used at pairing.
internal fun peerNames(names: Collection<List<*>>?, host: String): Boolean =
    names?.any { name ->
        (name.getOrNull(0) == 7 && name.getOrNull(1) == host) ||
        (name.getOrNull(0) == 2 && name.getOrNull(1) == "peer.savalet.invalid")
    } == true

// Android's default IPv4 verifier ignores the persistent identity SAN.
// Verify the exact URL host and the single pinned leaf again, including
// on any TLS session resumption. Never modify global TLS defaults.
internal fun peerVerifier(host: String, trust: X509TrustManager) = HostnameVerifier { hostname, session ->
    if (host != hostname) return@HostnameVerifier false
    try {
        val leaf = session.peerCertificates.singleOrNull() as? X509Certificate
            ?: return@HostnameVerifier false
        trust.checkServerTrusted(arrayOf(leaf), leaf.publicKey.algorithm)
        true
    } catch (_: Exception) { false }
}

// The desktop invitation carries a SHA-256 pin for a single self-signed
// certificate. Bind trust to this connection only.
internal fun peerTrust(pin: String, host: String): X509TrustManager {
    require(certificatePin.matches(pin))
    val expected = pin.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    return object : X509TrustManager {
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
            throw CertificateException("Client authentication unsupported")
        }

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            val leaf = chain.singleOrNull() ?: throw CertificateException("Expected one peer")
            val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
            if (!MessageDigest.isEqual(expected, digest)) throw CertificateException("Unpaired certificate")
            leaf.checkValidity()
            if (!peerNames(leaf.subjectAlternativeNames, host)) {
                throw CertificateException("Wrong device address")
            }
            leaf.verify(leaf.publicKey)
        }
    }
}

internal fun peerFactory(trust: X509TrustManager): SSLSocketFactory =
    SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory
