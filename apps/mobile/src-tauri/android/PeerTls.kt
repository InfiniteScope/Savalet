package site.infinitescope.savalet.alpha

import java.net.URI
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.X509TrustManager

internal val invitationCode = Regex("[A-Za-z0-9_-]{24}")
private val certificatePin = Regex("[A-Fa-f0-9]{64}")

// The scanner must not launch a link or return arbitrary QR contents to the WebView.
internal fun validInvitation(text: String): Boolean {
    if (text.length > 128) return false
    val parts = text.split('|', limit = 4)
    if (parts.size != 3 || !certificatePin.matches(parts[1]) || !invitationCode.matches(parts[2])) return false
    return try { localHost(parts[0]); true } catch (_: Exception) { false }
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

// The desktop invitation carries a SHA-256 pin for a single self-signed
// certificate. Bind trust to this connection only. Preserve HTTPS host checks.
internal fun peerFactory(pin: String, host: String): SSLSocketFactory {
    require(certificatePin.matches(pin))
    val expected = pin.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    val trust = object : X509TrustManager {
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
            throw CertificateException("Client authentication unsupported")
        }

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            val leaf = chain.singleOrNull() ?: throw CertificateException("Expected one peer")
            val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
            if (!MessageDigest.isEqual(expected, digest)) throw CertificateException("Unpaired certificate")
            leaf.checkValidity()
            if (leaf.subjectAlternativeNames?.any { it[0] == 7 && it[1] == host } != true) {
                throw CertificateException("Wrong device address")
            }
            leaf.verify(leaf.publicKey)
        }
    }
    return SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory
}
