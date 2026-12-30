package site.infinitescope.savalet.alpha

import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.Call
import okio.BufferedSource
import org.json.JSONObject

private const val MAX_LINE = 256 * 1024L
internal class StreamCancelled : RuntimeException()

// An opaque stream id is only a correlation key. Both it and the WebView
// handle must match before a cancel request can affect a running operation.
internal class PeerStream(
    private val handle: String,
    private val id: String,
    private val publish: (String, PeerStream) -> Unit,
) {
    val cancelled = AtomicBoolean()
    @Volatile var call: Call? = null
    @Volatile var relay: PeerRelay? = null

    fun matches(owner: String, request: String) = owner == handle && request == id

    fun cancel() {
        cancelled.set(true)
        call?.cancel()
        relay?.close()
    }

    fun checkpoint() {
        if (cancelled.get()) throw StreamCancelled()
    }

    // Bound bytes, not characters, including CRLF and blank lines. readUtf8()
    // only sees complete lines, so split UTF-8 sequences survive relay frames.
    fun receive(source: BufferedSource): String {
        var remaining = MAX_BYTES.toLong()
        while (remaining > 0) {
            checkpoint()
            val limit = minOf(MAX_LINE, remaining)
            val newline = source.indexOf(10.toByte(), 0, limit + 1)
            val count = if (newline >= 0) newline else source.buffer.size
            val cost = count + if (newline >= 0) 1 else 0
            if (cost == 0L || count > limit || cost > remaining) throw IOException("Incomplete or oversized stream")
            val raw = source.readUtf8(count).removeSuffix("\r")
            if (newline >= 0) source.skip(1)
            remaining -= cost
            if (raw.isBlank()) continue
            val frame = try { JSONObject(raw) } catch (_: Exception) { throw IOException("Bad stream frame") }
            val type = frame.opt("type")
            checkpoint()
            when (type) {
                "done" -> if (frame.opt("text") is String) return raw else throw IOException("Missing final text")
                "error" -> if (frame.opt("error") is String) return raw else throw IOException("Missing error")
                "text", "thinking", "status", "tool" -> {
                    val text = frame.opt("text") as? String ?: throw IOException("Missing stream text")
                    val event = JSONObject().put("type", type).put("text", text)
                    val detail = JSONObject().put("requestId", id).put("event", event)
                    publish(JSONObject().put("channel", "savalet:mobile-stream").put("detail", detail).toString(), this)
                }
                else -> throw IOException("Unknown stream frame")
            }
        }
        throw IOException("Missing terminal frame")
    }
}
