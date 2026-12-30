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
}
