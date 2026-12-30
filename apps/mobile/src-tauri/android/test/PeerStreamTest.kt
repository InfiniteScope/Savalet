package site.infinitescope.savalet.alpha

import java.io.IOException
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import okio.Buffer
import okio.buffer
import okio.source
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PeerStreamTest {
    private val published = mutableListOf<JSONObject>()
    private val stream = PeerStream("private-handle", "request-01") { json, _ -> published.add(JSONObject(json)) }

    @Test fun keepsMultibyteTextAndOrderAcrossArbitraryTransportBoundaries() {
        val text = """{"type":"status","text":"Reading"}
            |{"type":"thinking","text":"想法㊙"}
            |{"type":"text","text":"**中**\n</script>","private":"discard"}
            |{"type":"done","text":"**中**","count":3}""".trimMargin().replace("\n", "\r\n")
        val input = object : InputStream() {
            private val data = text.byteInputStream()
            override fun read() = data.read()
            override fun read(bytes: ByteArray, offset: Int, size: Int) = data.read(bytes, offset, minOf(1, size))
        }
        val terminal = JSONObject(stream.receive(input.source().buffer()))
        assertEquals(3, terminal.getInt("count"))
        assertEquals("**中**", terminal.getString("text"))
        assertEquals(listOf("status","thinking","text"), published.map { frame ->
            assertEquals("savalet:mobile-stream", frame.getString("channel"))
            assertFalse(frame.toString().contains("private"))
            val detail = frame.getJSONObject("detail")
            assertEquals("request-01", detail.getString("requestId"))
            detail.getJSONObject("event").getString("type")
        })
        assertEquals("想法㊙", published[1].getJSONObject("detail").getJSONObject("event").getString("text"))
        assertEquals("**中**\n</script>", published[2].getJSONObject("detail").getJSONObject("event").getString("text"))
    }

    @Test fun firstFrameIsPublishedBeforeTheServerHasAResult() {
        val first = CountDownLatch(1)
        val done = AtomicReference<String>()
        val pipe = okio.Pipe(2048)
        val listener = PeerStream("h", "r") { _, _ -> first.countDown() }
        val worker = thread(isDaemon = true) { done.set(listener.receive(pipe.source.buffer())) }
        try {
            val line = Buffer().writeUtf8("{\"type\":\"text\",\"text\":\"a\"}\n")
            pipe.sink.write(line, line.size)
            assertTrue(first.await(3, TimeUnit.SECONDS))
            val end = Buffer().writeUtf8("{\"type\":\"done\",\"text\":\"ab\"}\n")
            pipe.sink.write(end, end.size)
            worker.join(3000)
            assertEquals("ab", JSONObject(done.get()).getString("text"))
        } finally { pipe.cancel() }
    }

    @Test fun errorIsTerminalAndUntrustedFramesAreRejected() {
        val error = """{"type":"error","error":"chat_disabled"}"""
        assertEquals(error, stream.receive(Buffer().writeUtf8(error + "\n{}\n")))
        for (invalid in listOf("", "{}", "{", """{"type":"text","text":"a"}""",
            """{"type":"done","text":true}""", """{"type":"eval","text":"code"}""",
            "a".repeat(262145), (" ".repeat(200000) + "\n").repeat(6))) {
            assertThrows(IOException::class.java) { stream.receive(Buffer().writeUtf8(invalid)) }
        }
    }

    @Test fun cancelIsScopedAndStopsLaterFrames() {
        assertFalse(stream.matches("old", "request-01"))
        assertFalse(stream.matches("private-handle","old"))
        assertTrue(stream.matches("private-handle","request-01"))
        var count = 0
        val stop = PeerStream("h", "r") { _, control -> count++; control.cancel() }
        val pending = Buffer().writeUtf8("{\"type\":\"text\",\"text\":\"a\"}\n".repeat(3))
        assertThrows(StreamCancelled::class.java) { stop.receive(pending) }
        assertEquals(1, count)
        stop.cancel()
        assertThrows(StreamCancelled::class.java) { stop.receive(pending) }
    }
}
